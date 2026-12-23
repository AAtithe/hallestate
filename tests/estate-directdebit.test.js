// node --test tests/estate-directdebit.test.js
// Direct Debit through GoCardless: rent periods in a month, webhook
// signatures (good, bad, replayed), mandate set-up, an idempotent collection
// run, rent receipts made on confirmation and reversed on a chargeback, and
// the arrears exception list. GoCardless is a stand-in transport; nothing
// leaves the machine.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.GOCARDLESS_ACCESS_TOKEN = "sandbox-test-token";
process.env.GOCARDLESS_WEBHOOK_SECRET = "whsec-test";
delete process.env.GOCARDLESS_ENV;
delete process.env.GOCARDLESS_REDIRECT_URI;

const G = require("../api/_lib/gocardless");
const DD = require("../api/_lib/estate/directdebit");
const E = require("../api/_lib/estate");
const Perm = require("../api/_lib/permissions");
const core = require("../api/_lib/estate/core");
const { store } = require("../api/_lib/store");

// Until the lead adds "directdebit" to index.js MODULES and the permission
// maps, put it in place here the same way, before the router is first loaded.
if (!E.MODULES.some((m) => m.name === "directdebit")) {
  E.MODULES.push({ name: "directdebit", ...DD });
  for (const reg of DD.registers) E.REGISTERS[reg.name] = { ...reg, area: reg.area || DD.area, module: "directdebit" };
}
for (const r of ["mandates", "ddPayments"]) if (!Perm.REGISTER_GROUP[r]) Perm.REGISTER_GROUP[r] = "finance";
if (!Perm.MODULE_GROUP.directdebit) Perm.MODULE_GROUP.directdebit = "finance";

const estateHandler = require("../api/estate");
const { today } = require("../assets/js/stays");

// A stand-in GoCardless. Handlers are (method, path, body, headers) => [status, json] or undefined.
const calls = [];
let handlers = [];
G.io.sleep = async () => {};
G.io.transport = async (method, url, headers, body) => {
  const path = url.replace(G.BASES.sandbox, "");
  const parsed = body ? JSON.parse(body) : undefined;
  calls.push({ method, path, url, headers, body: parsed });
  for (const fn of handlers) {
    const out = fn(method, path, parsed, headers);
    if (out) return { status: out[0], headers: { get: () => null }, json: out[1] };
  }
  throw new Error(`Unexpected GoCardless call ${method} ${path}`);
};

let owner;
test.before(async () => { owner = await H.signIn(); });
const api = (r, opts = {}) => H.estate(r, { ...opts, cookie: owner });

function signed(events, secret = "whsec-test") {
  const raw = JSON.stringify({ events });
  return { raw, sig: G.signatureFor(raw, secret) };
}
function hook(raw, sig) {
  return H.call(estateHandler, { method: "POST", query: { r: "gcwebhook" }, body: raw, headers: sig === undefined ? {} : { "webhook-signature": sig } });
}
let evn = 0;
const ev = (resource_type, action, links, details) => ({ id: `EV${String(++evn).padStart(4, "0")}`, created_at: new Date().toISOString(), resource_type, action, links, details });

// ---------------------------------------------------------------------------
// Pure parts
// ---------------------------------------------------------------------------

test("rent periods in a month follow the rent position's split", () => {
  const P = DD.helpers.periodsInMonth;
  assert.deepEqual(P({ rent: 120000, rentFrequency: "monthly", startDate: "2026-03-15" }, "2027-01"), [{ date: "2027-01-15", amount: 10000 }]);
  // Before the start, on or after the end: nothing.
  assert.deepEqual(P({ rent: 120000, startDate: "2027-03-01" }, "2027-01"), []);
  assert.deepEqual(P({ rent: 120000, startDate: "2026-03-01", endDate: "2027-01-01" }, "2027-01"), []);
  // A quarterly year adds up to the yearly rent exactly.
  const t = { rent: 100001, rentFrequency: "quarterly", startDate: "2025-02-01" };
  let sum = 0;
  for (const m of ["2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12", "2027-01"]) {
    for (const p of P(t, m)) sum += p.amount;
  }
  assert.equal(sum, 100001);
  assert.deepEqual(P(t, "2026-05").map((p) => p.date), ["2026-05-01"]);
  // The 31st clamps the way addMonthsExact does.
  assert.deepEqual(P({ rent: 120000, startDate: "2026-01-31" }, "2026-02"), [{ date: "2026-02-28", amount: 10000 }]);
  assert.equal(DD.helpers.paymentId("TN-ABC", "2027-01-15"), "DP-TN-ABC-2027-01-15");
  assert.equal(DD.helpers.nextMonth("2026-12-23"), "2027-01");
  assert.deepEqual(DD.helpers.splitName("Mr John Smith"), { givenName: "John", familyName: "Smith" });
});

test("webhook signatures: constant-time HMAC over the exact body", () => {
  const raw = '{"events":[]}';
  const sig = G.signatureFor(raw, "s3cret");
  assert.equal(G.verifySignature(raw, sig, "s3cret"), true);
  assert.equal(G.verifySignature(raw, sig.toUpperCase(), "s3cret"), true);
  assert.equal(G.verifySignature(raw + " ", sig, "s3cret"), false);
  assert.equal(G.verifySignature(raw, sig, "other"), false);
  assert.equal(G.verifySignature(raw, "abc", "s3cret"), false);
  assert.equal(G.verifySignature(raw, "", "s3cret"), false);
  assert.equal(G.verifySignature(raw, sig, ""), false);
});

test("client: headers, idempotency key, 409 conflict returns the first payment, errors read well", async () => {
  calls.length = 0;
  handlers = [
    (m, p) => (m === "POST" && p === "/payments" ? [409, { error: { message: "A resource has already been created with this idempotency key", errors: [{ reason: "idempotent_creation_conflict", links: { conflicting_resource_id: "PM0EXIST" } }] } }] : undefined),
    (m, p) => (m === "GET" && p === "/payments/PM0EXIST" ? [200, { payments: { id: "PM0EXIST", status: "pending_submission" } }] : undefined),
    (m, p) => (m === "GET" && p === "/mandates/MDBAD" ? [404, { error: { message: "Resource not found", errors: [{ field: "id", message: "not found" }] } }] : undefined),
  ];
  const pay = await G.createPayment({ amount: 100, mandateId: "MD1" }, "key-1");
  assert.equal(pay.id, "PM0EXIST");
  assert.equal(calls[0].headers["Idempotency-Key"], "key-1");
  assert.equal(calls[0].headers["GoCardless-Version"], "2015-07-06");
  assert.equal(calls[0].headers.Authorization, "Bearer sandbox-test-token");
  assert.ok(calls[0].url.startsWith("https://api-sandbox.gocardless.com/"));
  await assert.rejects(G.getMandate("MDBAD"), (e) => e instanceof G.GoCardlessError && /Resource not found: id not found/.test(e.message) && !/sandbox-test-token/.test(e.message));
});

// ---------------------------------------------------------------------------
// The whole flow through the router
// ---------------------------------------------------------------------------

const T = today();
const month = T.slice(0, 7);
const first = `${month}-01`;
const ago = (n) => core.addMonthsExact(first, -n);

test("set up, collect once, confirm into a receipt, charge back into arrears", async () => {
  // Not set up: a clean state, not an error.
  const saved = process.env.GOCARDLESS_ACCESS_TOKEN;
  delete process.env.GOCARDLESS_ACCESS_TOKEN;
  const off = await api("ddstatus");
  assert.equal(off.status, 200);
  assert.equal(off.body.configured, false);
  process.env.GOCARDLESS_ACCESS_TOKEN = saved;

  const prop = (await api("item", { method: "POST", query: { reg: "properties" }, body: { name: "Beck Cottage", kind: "dwelling" } })).body.record;
  const ten = (await api("item", {
    method: "POST", query: { reg: "tenancies" },
    body: { property: prop.id, tenant: "Alex Example", rent: 1200000, rentFrequency: "monthly", startDate: ago(6), rentTrackedFrom: ago(2), status: "current", tenantEmail: "alex@example.com" },
  })).body.record;
  const other = (await api("item", {
    method: "POST", query: { reg: "tenancies" },
    body: { property: prop.id, tenant: "Sam Sample", rent: 600000, rentFrequency: "monthly", startDate: ago(6), rentTrackedFrom: ago(1), status: "current" },
  })).body.record;
  // Two earlier months paid by bank: only this month is outstanding.
  for (const n of [2, 1]) {
    await api("item", { method: "POST", query: { reg: "rentReceipts" }, body: { tenancy: ten.id, date: ago(n), amount: 100000, method: "bank" } });
  }

  // 1. Set-up link.
  handlers = [
    (m, p, b) => (m === "POST" && p === "/billing_requests" ? (assert.equal(b.billing_requests.mandate_request.metadata.tenancy, ten.id), [201, { billing_requests: { id: "BRQ001" } }]) : undefined),
    (m, p, b) => (m === "POST" && p === "/billing_request_flows" ? (assert.equal(b.billing_request_flows.prefilled_customer.email, "alex@example.com"), [201, { billing_request_flows: { id: "BRF001", authorisation_url: "https://pay-sandbox.gocardless.com/billing/static/flow?id=BRF001" } }]) : undefined),
  ];
  const set = await api("ddsetup", { method: "POST", body: { tenancy: ten.id, send: true } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.match(set.body.url, /BRF001/);
  assert.equal(set.body.emailed, false);
  assert.match(set.body.emailNote, /not set up/);
  const mandateRec = set.body.mandate;
  assert.equal(mandateRec.status, "pending");

  // 2. Webhooks: a bad signature is refused and changes nothing.
  const fulfil = signed([ev("billing_requests", "fulfilled", { billing_request: "BRQ001", mandate_request_mandate: "MD001", customer: "CU001" })]);
  assert.equal((await hook(fulfil.raw, "0".repeat(64))).status, 498);
  assert.equal((await hook(fulfil.raw)).status, 498);
  assert.equal((await hook(fulfil.raw, G.signatureFor(fulfil.raw, "wrong"))).status, 498);
  assert.equal((await store.get("reg:mandates", mandateRec.id)).mandateId, null);

  const ok = await hook(fulfil.raw, fulfil.sig);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.results.fulfilled, 1);
  // The same delivery again: seen, not acted on twice.
  const replay = await hook(fulfil.raw, fulfil.sig);
  assert.deepEqual(replay.body.results, { seen: 1 });

  const act = signed([ev("mandates", "active", { mandate: "MD001" }), ev("mandates", "submitted", { mandate: "MD001" })]);
  await hook(act.raw, act.sig);
  let m = await store.get("reg:mandates", mandateRec.id);
  assert.equal(m.status, "active", "a late submitted event does not undo active");
  assert.equal(m.mandateId, "MD001");
  assert.equal(m.customerId, "CU001");

  // 3. Collection: preview, refuse a stale key, commit, and never twice.
  calls.length = 0;
  let pmCount = 0;
  handlers = [(meth, p, b, h) => (meth === "POST" && p === "/payments" ? [201, { payments: { id: `PM00${++pmCount}`, status: "pending_submission", charge_date: b.payments.charge_date, key: h["Idempotency-Key"] } }] : undefined)];
  const pv = await api("ddcollect", { method: "POST", body: { month } });
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  const row = pv.body.rows.find((r) => r.tenancy === ten.id);
  assert.equal(row.action, "collect");
  assert.equal(row.amount, 100000);
  assert.equal(row.periodDate, first);
  assert.equal(row.chargeDate, T > first ? T : first);
  assert.ok(!pv.body.rows.some((r) => r.tenancy === other.id), "no mandate, not in the run");
  assert.equal(calls.length, 0, "a preview calls nobody");

  const stale = await api("ddcollect", { method: "POST", body: { month, commit: true, key: "nope" } });
  assert.equal(stale.status, 400);
  assert.match(stale.body.error, /Preview it again/);

  const done = await api("ddcollect", { method: "POST", body: { month, commit: true, key: pv.body.key } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.created, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers["Idempotency-Key"], DD.helpers.paymentId(ten.id, first));
  assert.equal(calls[0].body.payments.links.mandate, "MD001");

  const again = await api("ddcollect", { method: "POST", body: { month } });
  assert.equal(again.body.rows.find((r) => r.tenancy === ten.id).action, "skip");
  assert.match(again.body.rows.find((r) => r.tenancy === ten.id).reason, /Already asked for/);
  const twice = await api("ddcollect", { method: "POST", body: { month, commit: true, key: again.body.key } });
  assert.equal(twice.body.created, 0);
  assert.equal(calls.length, 1, "GoCardless asked once only");
  const payId = DD.helpers.paymentId(ten.id, first);
  assert.equal((await store.get("reg:ddPayments", payId)).gcPaymentId, "PM001");
  assert.equal((await store.get("reg:mandates", mandateRec.id)).nextCollection, row.chargeDate);

  // 4. Exceptions: Alex's month is in flight, so not listed; Sam has no mandate.
  let ex = await api("arrearsexceptions");
  assert.equal(ex.status, 200);
  assert.ok(!ex.body.rows.some((r) => r.tenancy === ten.id));
  assert.equal(ex.body.inFlightExcluded, 1);
  const sam = ex.body.rows.find((r) => r.tenancy === other.id);
  assert.equal(sam.reason, "no-mandate");
  assert.equal(sam.arrears, 100000);
  // A tolerance above the shortfall clears it.
  ex = await api("arrearsexceptions", { query: { tolerance: "100000" } });
  assert.ok(!ex.body.rows.some((r) => r.tenancy === other.id));
  assert.equal((await api("arrearsexceptions", { query: { tolerance: "-1" } })).status, 400);

  // 5. Confirmed: one rent receipt, however many events say so.
  const conf = signed([ev("payments", "submitted", { payment: "PM001" }), ev("payments", "confirmed", { payment: "PM001" }), ev("payments", "paid_out", { payment: "PM001" }), ev("payments", "confirmed", { payment: "PM001" })]);
  const cr = await hook(conf.raw, conf.sig);
  assert.equal(cr.status, 200, JSON.stringify(cr.body));
  let pay = await store.get("reg:ddPayments", payId);
  assert.equal(pay.status, "paid_out", "a late confirmed does not undo paid out");
  assert.equal(pay.rentReceipt, "RR-PM001");
  let receipts = (await store.list("reg:rentReceipts")).filter((r) => r.tenancy === ten.id && !r.archived);
  assert.equal(receipts.length, 3);
  const rr = receipts.find((r) => r.id === "RR-PM001");
  assert.equal(rr.amount, 100000);
  assert.match(rr.reference, /PM001/);
  let item = await api("item", { query: { reg: "tenancies", id: ten.id } });
  assert.equal(item.body.record.arrears, 0);

  // 6. Charged back: the receipt is reversed, a note goes on the tenancy,
  // and Alex is an exception again with the reason.
  const cb = signed([ev("payments", "charged_back", { payment: "PM001" }, { cause: "payment_charged_back", description: "The customer asked their bank to refund this payment." })]);
  await hook(cb.raw, cb.sig);
  pay = await store.get("reg:ddPayments", payId);
  assert.equal(pay.status, "charged_back");
  assert.match(pay.failureReason, /refund/);
  assert.equal((await store.get("reg:rentReceipts", "RR-PM001")).archived, true);
  item = await api("item", { query: { reg: "tenancies", id: ten.id } });
  assert.equal(item.body.record.arrears, 100000);
  assert.match(item.body.record.notes.at(-1).text, /charged back/);
  assert.equal(item.body.record.notes.at(-1).by, "GoCardless");
  ex = await api("arrearsexceptions");
  const alex = ex.body.rows.find((r) => r.tenancy === ten.id);
  assert.equal(alex.reason, "failed-payment");
  assert.match(alex.failure, /refund/);

  // A chargeback reversed by the bank puts the receipt back.
  const undo = signed([ev("payments", "chargeback_cancelled", { payment: "PM001" })]);
  await hook(undo.raw, undo.sig);
  assert.equal((await store.get("reg:ddPayments", payId)).status, "paid_out");
  assert.equal((await store.get("reg:rentReceipts", "RR-PM001")).archived, false);

  // 7. The mandate is cancelled: noted, and the next run skips it.
  const can = signed([ev("mandates", "cancelled", { mandate: "MD001" }, { cause: "bank_account_closed", description: "The bank account was closed." })]);
  await hook(can.raw, can.sig);
  assert.equal((await store.get("reg:mandates", mandateRec.id)).status, "cancelled");
  const st = await api("ddstatus");
  assert.equal(st.body.configured, true);
  assert.equal(st.body.env, "sandbox");
  assert.ok(st.body.withoutMandate.some((t) => t.id === ten.id));
  const one = await api("ddstatus", { query: { tenancy: ten.id } });
  assert.equal(one.body.mandates.length, 1);
  assert.equal(one.body.payments[0].id, payId);

  // Unknown or unsigned events never touch anything.
  const stray = signed([ev("payments", "confirmed", { payment: "PMNOTOURS" }), { nope: true }]);
  const sr = await hook(stray.raw, stray.sig);
  assert.equal(sr.body.results["unknown payment"], 1);
  assert.equal(sr.body.results.ignored, 1);
});

test("a failure while acting on an event lets GoCardless retry it", async () => {
  // A payment whose receipt cannot be made (no tenancy): the event fails.
  const broken = { id: "DP-BROKEN", reg: "ddPayments", tenancy: null, mandate: "DM-X", periodDate: "2026-01-01", amount: 100, status: "submitted", gcPaymentId: "PMX", archived: false, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", notes: [], history: [] };
  await store.put("reg:ddPayments", broken);
  const e = ev("payments", "confirmed", { payment: "PMX" });
  await assert.rejects(DD.helpers.processEvent(e, E.context()), /Tenancy is needed/);
  // The claim was released, so GoCardless's retry is acted on once fixed.
  await store.put("reg:ddPayments", { ...broken, tenancy: "TN-FIXED" });
  assert.equal(await DD.helpers.processEvent(e, E.context()), "confirmed");
  assert.equal(await DD.helpers.processEvent(e, E.context()), "seen");
  assert.equal((await store.get("reg:rentReceipts", "RR-PMX")).amount, 100);
});

test("set-up needs GoCardless, a live tenancy and no active mandate; refused for those without finance", async () => {
  const bad = await api("ddsetup", { method: "POST", body: { tenancy: "TN-NOPE" } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /not found/);
  const saved = process.env.GOCARDLESS_ACCESS_TOKEN;
  delete process.env.GOCARDLESS_ACCESS_TOKEN;
  const off = await api("ddcollect", { method: "POST", body: { month, commit: true, key: "x" } });
  assert.equal(off.status, 400);
  assert.match(off.body.error, /not set up/);
  process.env.GOCARDLESS_ACCESS_TOKEN = saved;
  // Webhook with no secret: not set up, nothing read.
  delete process.env.GOCARDLESS_WEBHOOK_SECRET;
  const w = signed([]);
  assert.equal((await hook(w.raw, w.sig)).status, 503);
  process.env.GOCARDLESS_WEBHOOK_SECRET = "whsec-test";
  // Permission rules as the lead will wire them.
  assert.equal(Perm.canRoute({ role: "member", permissions: { lettings: "edit" } }, "POST", "POST ddcollect", "directdebit"), false);
  assert.equal(Perm.canRoute({ role: "member", permissions: { finance: "edit" } }, "POST", "POST ddcollect", "directdebit"), true);
  assert.equal(Perm.canRoute({ role: "member", permissions: { finance: "view" } }, "POST", "POST ddcollect", "directdebit"), false);
});
