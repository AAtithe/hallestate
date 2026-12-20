// Xero over plain HTTPS: OAuth 2.0 (authorization code), token storage and
// refresh, and API calls with Xero's rate limit handled. No SDK: fetch and
// crypto are enough, and keep the project free of npm dependencies.
//
// Tokens are kept in the estate store as one document, "xero:connection",
// with the tokens encrypted (AES-256-GCM) so a copy of the database alone
// does not give access to the estate's accounts.
//
// Xero rotates the refresh token on every refresh and the old one stops
// working, so two requests must never refresh at the same time: a short lock
// (store.insert, which is atomic in Redis) makes the second one wait and then
// use the tokens the first one saved.

const crypto = require("crypto");
const { store } = require("./store");

const AUTHORIZE_URL = "https://login.xero.com/identity/connect/authorize";
const TOKEN_URL = "https://identity.xero.com/connect/token";
const REVOKE_URL = "https://identity.xero.com/connect/revocation";
const CONNECTIONS_URL = "https://api.xero.com/connections";
const API_BASE = "https://api.xero.com/api.xro/2.0/";

// Apps created from March 2026 use Xero's granular scopes; set XERO_SCOPES
// to the list shown in the Xero developer portal if these are refused.
const DEFAULT_SCOPES = "offline_access accounting.transactions accounting.contacts accounting.reports.read accounting.settings.read";
const DEFAULT_REDIRECT = "https://witherslackestate.co.uk/api/estate/?r=xerocallback";

const CONNECTION_DOC = "xero:connection";
const STATE_DOC = "xero:state";
const LOCK_COLLECTION = "xero:lock";
const LOCK_ID = "refresh";
const LOCK_MS = 20000;
const STATE_MS = 10 * 60 * 1000;
const EARLY_MS = 60 * 1000; // refresh a minute before the access token runs out
const MAX_RETRY_WAIT_MS = 20000;

class XeroError extends Error {
  constructor(message, status, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

// Swappable in tests so a 429 does not slow the run.
const timing = {
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

function config() {
  return {
    clientId: process.env.XERO_CLIENT_ID || "",
    clientSecret: process.env.XERO_CLIENT_SECRET || "",
    redirectUri: process.env.XERO_REDIRECT_URI || DEFAULT_REDIRECT,
    scopes: process.env.XERO_SCOPES || DEFAULT_SCOPES,
    tenantId: process.env.XERO_TENANT_ID || "",
  };
}

function isConfigured() {
  const c = config();
  return Boolean(c.clientId && c.clientSecret && process.env.ESTATE_SESSION_SECRET);
}

function secret() {
  const s = process.env.ESTATE_SESSION_SECRET;
  if (!s) throw new XeroError("ESTATE_SESSION_SECRET is not set.", 500);
  return s;
}

// --------------------------------------------------------------------------
// Signed state and encryption
// --------------------------------------------------------------------------

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64url(s) {
  return Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function hmac(text) {
  return crypto.createHmac("sha256", secret()).update(text).digest();
}

function signState(payload, now = timing.now()) {
  const body = b64url(JSON.stringify({ ...payload, exp: now + STATE_MS }));
  return `${body}.${b64url(hmac(body))}`;
}

// Returns the payload, or null if the signature is wrong or it has expired.
function verifyState(state, now = timing.now()) {
  const [body, sig] = String(state || "").split(".");
  if (!body || !sig) return null;
  const want = hmac(body);
  const got = unb64url(sig);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  let payload;
  try {
    payload = JSON.parse(unb64url(body).toString("utf8"));
  } catch {
    return null;
  }
  if (!payload || typeof payload.exp !== "number" || payload.exp < now) return null;
  return payload;
}

function key() {
  return crypto.createHash("sha256").update(secret() + "xero").digest();
}

function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return { v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

function decrypt(box) {
  const decipher = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(box.iv, "base64"));
  decipher.setAuthTag(Buffer.from(box.tag, "base64"));
  const text = Buffer.concat([decipher.update(Buffer.from(box.data, "base64")), decipher.final()]).toString("utf8");
  return JSON.parse(text);
}

// --------------------------------------------------------------------------
// HTTP
// --------------------------------------------------------------------------

async function readBody(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// Xero's validation errors are buried; pull out the first readable message.
function errorText(body) {
  if (!body) return "";
  if (typeof body === "string") return body.slice(0, 200);
  if (body.error_description) return body.error_description;
  if (body.error) return String(body.error);
  const el = body.Elements && body.Elements[0];
  const ve = el && el.ValidationErrors && el.ValidationErrors[0];
  if (ve && ve.Message) return ve.Message;
  if (body.Detail) return body.Detail;
  if (body.Message) return body.Message;
  return "";
}

// One request; a 429 waits for Retry-After once and tries again.
async function send(url, opts) {
  for (let attempt = 0; ; attempt++) {
    const res = await globalThis.fetch(url, { ...opts, signal: AbortSignal.timeout(15000) });
    if (res.status === 429 && attempt === 0) {
      const wait = Math.min(MAX_RETRY_WAIT_MS, Math.max(0, Number(res.headers.get("retry-after")) || 1) * 1000);
      await timing.sleep(wait);
      continue;
    }
    return res;
  }
}

async function tokenRequest(params) {
  const c = config();
  const res = await send(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams(params).toString(),
  });
  const body = await readBody(res);
  if (!res.ok) throw new XeroError(`Xero sign-in failed: ${errorText(body) || res.status}`, res.status, body);
  return tokensFrom(body);
}

function tokensFrom(body, now = timing.now()) {
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: now + (Number(body.expires_in) || 1800) * 1000,
    refreshedAt: new Date(now).toISOString(),
  };
}

function authorizeUrl(state) {
  const c = config();
  const qs = new URLSearchParams({ response_type: "code", client_id: c.clientId, redirect_uri: c.redirectUri, scope: c.scopes, state });
  return `${AUTHORIZE_URL}?${qs.toString()}`;
}

function exchangeCode(code) {
  return tokenRequest({ grant_type: "authorization_code", code, redirect_uri: config().redirectUri });
}

function refreshTokens(refreshToken) {
  return tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });
}

async function connections(accessToken) {
  const res = await send(CONNECTIONS_URL, { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } });
  const body = await readBody(res);
  if (!res.ok) throw new XeroError(`Xero connections failed: ${errorText(body) || res.status}`, res.status, body);
  return Array.isArray(body) ? body : [];
}

// Best effort: the connection is removed here whatever Xero says.
async function revoke(refreshToken) {
  const c = config();
  try {
    await send(REVOKE_URL, {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ token: refreshToken }).toString(),
    });
    return true;
  } catch (err) {
    console.error("Xero revoke failed", err);
    return false;
  }
}

// --------------------------------------------------------------------------
// Stored connection
// --------------------------------------------------------------------------

async function getConnection() {
  const doc = await store.getDoc(CONNECTION_DOC);
  return doc && doc.tenantId ? doc : null;
}

async function saveConnection(doc, tokens) {
  const next = { ...doc, tokens: encrypt(tokens), refreshedAt: tokens.refreshedAt };
  await store.setDoc(CONNECTION_DOC, next);
  return next;
}

async function removeConnection() {
  await store.setDoc(CONNECTION_DOC, null);
}

async function takeLock() {
  const now = timing.now();
  if (await store.insert(LOCK_COLLECTION, { id: LOCK_ID, exp: now + LOCK_MS })) return true;
  const held = await store.get(LOCK_COLLECTION, LOCK_ID);
  if (held && held.exp < now) {
    // A request died holding it; clear and try once more.
    await store.remove(LOCK_COLLECTION, LOCK_ID);
    return store.insert(LOCK_COLLECTION, { id: LOCK_ID, exp: now + LOCK_MS });
  }
  return false;
}

function releaseLock() {
  return store.remove(LOCK_COLLECTION, LOCK_ID);
}

// A working access token and tenant id, refreshing (once, under the lock) if
// the stored one has run out.
async function session() {
  for (let tries = 0; tries < 12; tries++) {
    const conn = await getConnection();
    if (!conn) throw new XeroError("Xero is not connected.", 409);
    const tokens = decrypt(conn.tokens);
    if (tokens.expiresAt - EARLY_MS > timing.now()) return { accessToken: tokens.accessToken, tenantId: conn.tenantId, conn };
    if (await takeLock()) {
      try {
        // Another request may have refreshed between our read and the lock.
        const fresh = await getConnection();
        if (!fresh) throw new XeroError("Xero is not connected.", 409);
        const current = decrypt(fresh.tokens);
        if (current.expiresAt - EARLY_MS > timing.now()) return { accessToken: current.accessToken, tenantId: fresh.tenantId, conn: fresh };
        let next;
        try {
          next = await refreshTokens(current.refreshToken);
        } catch (err) {
          if (err.status === 400 || err.status === 401) throw new XeroError("The Xero connection has lapsed. The owner needs to connect Xero again.", 409, err.detail);
          throw err;
        }
        // Xero may not send a new refresh token; keep the old one if so.
        if (!next.refreshToken) next.refreshToken = current.refreshToken;
        const saved = await saveConnection(fresh, next);
        return { accessToken: next.accessToken, tenantId: saved.tenantId, conn: saved };
      } finally {
        await releaseLock();
      }
    }
    await timing.sleep(500);
  }
  throw new XeroError("Xero is busy refreshing its sign-in. Try again in a moment.", 503);
}

// --------------------------------------------------------------------------
// API calls
// --------------------------------------------------------------------------

// path is relative to api.xro/2.0, e.g. "Invoices". opts: query, body, method,
// ifModifiedSince (ISO). Returns the parsed JSON.
async function api(path, opts = {}) {
  const s = opts.session || (await session());
  const qs = opts.query ? "?" + new URLSearchParams(Object.entries(opts.query).filter(([, v]) => v !== undefined && v !== null && v !== "")).toString() : "";
  const headers = { Authorization: `Bearer ${s.accessToken}`, "xero-tenant-id": s.tenantId, Accept: "application/json" };
  if (opts.ifModifiedSince) headers["If-Modified-Since"] = opts.ifModifiedSince;
  if (opts.body) headers["Content-Type"] = "application/json";
  const res = await send(API_BASE + path + (qs === "?" ? "" : qs), {
    method: opts.method || "GET",
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 304) return null;
  const body = await readBody(res);
  if (res.status === 429) throw new XeroError("Xero's limit of 60 calls a minute was reached. Try again in a minute.", 429, body);
  if (res.status === 401) throw new XeroError("Xero refused the sign-in. The owner may need to connect Xero again.", 401, body);
  if (!res.ok) throw new XeroError(`Xero said: ${errorText(body) || "error " + res.status}`, res.status, body);
  return body;
}

// Xero's JSON dates look like "/Date(1764547200000+0000)/".
function parseDate(v) {
  if (!v) return null;
  const m = /\/Date\((-?\d+)([+-]\d{4})?\)\//.exec(String(v));
  if (m) return new Date(Number(m[1])).toISOString();
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

module.exports = {
  config,
  isConfigured,
  signState,
  verifyState,
  encrypt,
  decrypt,
  authorizeUrl,
  exchangeCode,
  refreshTokens,
  connections,
  revoke,
  getConnection,
  saveConnection,
  removeConnection,
  session,
  api,
  parseDate,
  tokensFrom,
  timing,
  XeroError,
  CONNECTION_DOC,
  STATE_DOC,
  DEFAULT_SCOPES,
};
