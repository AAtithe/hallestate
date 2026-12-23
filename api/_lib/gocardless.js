// GoCardless over plain HTTPS: Direct Debit mandates and payments for rent.
// No SDK, fetch and crypto are enough, and the project keeps no npm
// dependencies.
//
// Set up by environment variables:
//   GOCARDLESS_ACCESS_TOKEN     the API access token (read-write)
//   GOCARDLESS_ENV              "live" or "sandbox" (anything else is sandbox,
//                               so a test token never moves real money)
//   GOCARDLESS_WEBHOOK_SECRET   the webhook endpoint's secret, for signatures
//   GOCARDLESS_REDIRECT_URI     optional: where the tenant lands after setting
//                               up the mandate on GoCardless's page
//
// All HTTP goes through `transport`, which tests replace. The token is only
// ever put in the Authorization header; it is never logged or returned.

const crypto = require("crypto");

const BASES = { live: "https://api.gocardless.com", sandbox: "https://api-sandbox.gocardless.com" };
const VERSION = "2015-07-06";
const MAX_RETRY_WAIT_MS = 10000;

class GoCardlessError extends Error {
  constructor(message, status, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

function config() {
  const env = process.env.GOCARDLESS_ENV === "live" ? "live" : "sandbox";
  return {
    env,
    base: BASES[env],
    token: process.env.GOCARDLESS_ACCESS_TOKEN || "",
    webhookSecret: process.env.GOCARDLESS_WEBHOOK_SECRET || "",
    redirectUri: process.env.GOCARDLESS_REDIRECT_URI || "",
  };
}

function isConfigured() {
  return Boolean(config().token);
}

// --------------------------------------------------------------------------
// Transport, swappable in tests
// --------------------------------------------------------------------------

// (method, url, headers, body) => { status, headers: { get(name) }, json }
async function fetchTransport(method, url, headers, body) {
  const res = await globalThis.fetch(url, { method, headers, body, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text.slice(0, 200) };
    }
  }
  return { status: res.status, headers: res.headers, json };
}

const io = {
  transport: fetchTransport,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

// GoCardless errors come as { error: { message, errors: [{ field, message }] } }.
function errorText(json) {
  const e = json && json.error;
  if (!e) return "";
  const first = Array.isArray(e.errors) && e.errors[0];
  const detail = first && first.message ? `${first.field ? first.field + " " : ""}${first.message}` : "";
  return [e.message, detail].filter(Boolean).join(": ").slice(0, 300);
}

// One API call. Creates carry an Idempotency-Key so a retry (ours, or a
// collection run started twice) never takes the money twice. A 429 waits for
// the rate limit to reset once and tries again.
async function request(method, path, { body, query, idempotencyKey } = {}) {
  const c = config();
  if (!c.token) throw new GoCardlessError("GoCardless is not set up (GOCARDLESS_ACCESS_TOKEN).", 503);
  const qs = query ? new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== "")).toString() : "";
  const url = `${c.base}${path}${qs ? `?${qs}` : ""}`;
  const headers = {
    Authorization: `Bearer ${c.token}`,
    "GoCardless-Version": VERSION,
    Accept: "application/json",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (idempotencyKey) headers["Idempotency-Key"] = String(idempotencyKey);
  for (let attempt = 0; ; attempt++) {
    const res = await io.transport(method, url, headers, body === undefined ? undefined : JSON.stringify(body));
    if (res.status === 429 && attempt === 0) {
      const reset = res.headers && typeof res.headers.get === "function" ? Date.parse(res.headers.get("ratelimit-reset") || "") : NaN;
      const wait = Number.isFinite(reset) ? Math.min(MAX_RETRY_WAIT_MS, Math.max(0, reset - Date.now())) : 1000;
      await io.sleep(wait);
      continue;
    }
    if (res.status >= 200 && res.status < 300) return res.json || {};
    const json = res.json || {};
    const err = new GoCardlessError(`GoCardless: ${errorText(json) || `HTTP ${res.status}`}`, res.status, json);
    // A create repeated with the same key: GoCardless names the record it made the first time.
    const conflict = json.error && Array.isArray(json.error.errors) && json.error.errors.find((e) => e.reason === "idempotent_creation_conflict");
    if (res.status === 409 && conflict && conflict.links && conflict.links.conflicting_resource_id) err.conflictId = conflict.links.conflicting_resource_id;
    throw err;
  }
}

// --------------------------------------------------------------------------
// Calls
// --------------------------------------------------------------------------

// A billing request asking for a Bacs mandate. metadata (up to 3 keys) is
// copied onto the mandate, which is how a webhook finds its tenancy.
async function createBillingRequest({ metadata }, idempotencyKey) {
  const body = {
    billing_requests: {
      mandate_request: { scheme: "bacs", currency: "GBP", metadata: metadata || {} },
      metadata: metadata || {},
    },
  };
  return (await request("POST", "/billing_requests", { body, idempotencyKey })).billing_requests;
}

// The hosted page the tenant opens to set up the mandate. Returns the flow
// with its authorisation_url.
async function createBillingRequestFlow({ billingRequestId, email, givenName, familyName }, idempotencyKey) {
  const c = config();
  const flow = { links: { billing_request: billingRequestId } };
  if (c.redirectUri) {
    flow.redirect_uri = c.redirectUri;
    flow.exit_uri = c.redirectUri;
  }
  const prefilled = {};
  if (email) prefilled.email = email;
  if (givenName) prefilled.given_name = givenName;
  if (familyName) prefilled.family_name = familyName;
  if (Object.keys(prefilled).length) flow.prefilled_customer = prefilled;
  return (await request("POST", "/billing_request_flows", { body: { billing_request_flows: flow }, idempotencyKey })).billing_request_flows;
}

async function getMandate(id) {
  return (await request("GET", `/mandates/${encodeURIComponent(id)}`)).mandates;
}

async function getPayment(id) {
  return (await request("GET", `/payments/${encodeURIComponent(id)}`)).payments;
}

// amount in pence. chargeDate "YYYY-MM-DD" or omitted for the earliest date.
async function createPayment({ amount, chargeDate, mandateId, reference, description, metadata }, idempotencyKey) {
  const body = {
    payments: {
      amount,
      currency: "GBP",
      charge_date: chargeDate || undefined,
      reference: reference || undefined,
      description: description || undefined,
      metadata: metadata || {},
      links: { mandate: mandateId },
    },
  };
  try {
    return (await request("POST", "/payments", { body, idempotencyKey })).payments;
  } catch (err) {
    // Already made under this key: carry on with the one GoCardless has.
    if (err.conflictId) return getPayment(err.conflictId);
    throw err;
  }
}

// One page of payments; pass { mandate, after, limit } as GoCardless names them.
async function listPayments(query = {}) {
  const out = await request("GET", "/payments", { query });
  return { payments: out.payments || [], after: (out.meta && out.meta.cursors && out.meta.cursors.after) || null };
}

async function cancelPayment(id) {
  return (await request("POST", `/payments/${encodeURIComponent(id)}/actions/cancel`, { body: { data: {} } })).payments;
}

async function retryPayment(id) {
  return (await request("POST", `/payments/${encodeURIComponent(id)}/actions/retry`, { body: { data: {} } })).payments;
}

// --------------------------------------------------------------------------
// Webhooks
// --------------------------------------------------------------------------

// GoCardless signs the exact body with HMAC SHA256 of the endpoint secret and
// sends the hex digest in Webhook-Signature. Compared in constant time.
function signatureFor(rawBody, secret) {
  return crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

function verifySignature(rawBody, header, secret = config().webhookSecret) {
  if (!secret || typeof rawBody !== "string" || !header) return false;
  const want = Buffer.from(signatureFor(rawBody, secret), "utf8");
  const got = Buffer.from(String(header).trim().toLowerCase(), "utf8");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

module.exports = {
  config,
  isConfigured,
  request,
  createBillingRequest,
  createBillingRequestFlow,
  getMandate,
  getPayment,
  createPayment,
  listPayments,
  cancelPayment,
  retryPayment,
  signatureFor,
  verifySignature,
  io,
  GoCardlessError,
  VERSION,
  BASES,
};
