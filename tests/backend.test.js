// npm test
// The estate backend: records and money, settings, sign-in and the admin API,
// run against a throwaway file database.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "estate-"));
process.env.ESTATE_DATA_FILE = path.join(dir, "estate.json");
process.env.ESTATE_SESSION_SECRET = crypto.randomBytes(32).toString("hex");
process.env.ESTATE_OWNER_EMAIL = "owner@example.com";
delete process.env.KV_REST_API_URL;
delete process.env.RESEND_API_KEY;

const auth = require("../api/_lib/auth");
process.env.ESTATE_OWNER_PASSWORD_HASH = auth.hashPassword("owner-password-1");

const R = require("../api/_lib/records");
const settings = require("../api/_lib/settings");
const { message } = require("../api/_lib/notify");
const admin = require("../api/admin");
const S = require("../assets/js/stays");

const halecat = settings.defaults("halecat");
const woodlands = settings.defaults("woodlands");
const orchards = settings.defaults("orchards");

// A minimal stand-in for Vercel's request and response.
function call(handler, { method = "GET", query = {}, body, cookie, headers = {} } = {}) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      status(c) { this.statusCode = c; return this; },
      json(data) { resolve({ status: this.statusCode, body: data, headers: this.headers }); },
      end(text) { resolve({ status: this.statusCode, text, headers: this.headers }); },
    };
    const req = {
      method,
      query,
      body,
      rawBody: typeof body === "string" ? body : undefined,
      url: "/api/admin",
      headers: { host: "localhost:8000", "x-forwarded-for": `10.0.0.${Math.floor(Math.random() * 250)}`, cookie, ...(method !== "GET" ? { "x-estate-admin": "1" } : {}), ...headers },
    };
    handler(req, res);
  });
}
function cookieFrom(res) {
  return String(res.headers["set-cookie"]).split(";")[0];
}
// Two-step sign-in is on by default; these tests are not about it, so they
// start as if the owner had turned it off (see tests/helpers.js).
async function signIn(email = "owner@example.com", password = "owner-password-1") {
  const { store } = require("../api/_lib/store");
  if (!(await store.getDoc("settings:security"))) await store.setDoc("settings:security", { requireMfa: false });
  const res = await call(admin, { method: "POST", query: { r: "login" }, body: { email, password } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return cookieFrom(res);
}

// ---------------------------------------------------------------------------
// Records and money
// ---------------------------------------------------------------------------

test("a booking works out its departure and nights from the stay type", () => {
  const rec = R.create("booking", { customer: { name: "Ann Guest", email: "ANN@example.com" }, details: { stay: "week", arrival: "2027-05-07", guests: 4 } }, halecat);
  assert.match(rec.id, /^HC-[2-9A-Z]{6}$/);
  assert.equal(rec.details.departure, "2027-05-14");
  assert.equal(rec.details.nights, 7);
  assert.equal(rec.customer.email, "ann@example.com");
  assert.equal(rec.status, "requested");
  assert.equal(rec.amount, null);
  assert.equal(R.balance(rec), null);
});

test("payments reduce the balance and are kept as a cash book", () => {
  let rec = R.create("firewood", { customer: { name: "Bob" }, details: { product: "logs", bags: 2, method: "collect" }, amount: 19000 }, woodlands);
  rec = R.addPayment(rec, { amount: 5000, method: "cash", date: "2026-11-02" }, "test");
  rec = R.addPayment(rec, { amount: 10000, method: "bacs", date: "2026-12-01", reference: "BOB LOGS" }, "test");
  assert.equal(R.paid(rec), 15000);
  assert.equal(R.balance(rec), 4000);
  const csv = R.paymentsCsv([rec], "2026-12-01", "2026-12-31");
  assert.match(csv, /2026-12-01,woodlands,WF-\w+,Bob,.*,bacs,BOB LOGS,100\.00/);
  assert.doesNotMatch(csv, /2026-11-02/);
  rec = R.removePayment(rec, rec.payments[0].id, "test");
  assert.equal(R.balance(rec), 9000);
  assert.throws(() => R.addPayment(rec, { amount: 100, method: "gold" }, "test"), /how it was paid/);
});

test("updates are checked and written to the history", () => {
  const rec = R.create("booking", { customer: { name: "Cat" }, details: { stay: "weekend", arrival: "2027-06-04" } }, halecat);
  const next = R.update(rec, { status: "confirmed", amount: 95000 }, halecat, "elaine@example.com");
  assert.equal(next.status, "confirmed");
  assert.equal(rec.status, "requested", "the original is not changed");
  assert.match(next.history.at(-1).detail, /status requested to confirmed; amount not set to £950\.00/);
  assert.throws(() => R.update(rec, { status: "lost" }, halecat, "x"), /Unknown status/);
  assert.throws(() => R.update(rec, { amount: -5 }, halecat, "x"), /between/);
  assert.throws(() => R.update(rec, { details: { departure: "2027-06-01" } }, halecat, "x"), /Departure must be after arrival/);
});

test("confirmed bookings that share a night clash; back-to-back ones don't", () => {
  const make = (arrival, departure, status = "confirmed") => ({ ...R.create("booking", { customer: { name: "X" }, details: { arrival, departure } }, halecat), status });
  const a = make("2027-07-02", "2027-07-09");
  const b = make("2027-07-09", "2027-07-12");
  const c = make("2027-07-05", "2027-07-06", "requested");
  assert.deepEqual(R.clashes(b, [a, b, c]), []);
  assert.deepEqual(R.clashes(c, [a, b, c]).map((r) => r.id), [a.id]);
  assert.deepEqual(R.bookedRanges([a, c], "2027-01-01"), [{ start: "2027-07-02", end: "2027-07-09" }]);
});

test("shop orders price themselves when everything has a price", () => {
  const priced = settings.merge("orchards", orchards, { products: { "apple-juice": { price: 4.5 } }, fulfilment: { post: { price: 6.95 } } });
  const rec = R.create("shop", { customer: { name: "Dee" }, details: { items: [{ id: "apple-juice", qty: 3 }], fulfilment: "post" } }, priced);
  assert.equal(rec.amount, 1350 + 695);
  const unpriced = R.create("shop", { customer: { name: "Dee" }, details: { items: [{ id: "damson-gin", qty: 1 }], fulfilment: "collect" } }, priced);
  assert.equal(unpriced.amount, null);
});

test("the overview counts work to do, money owed and takings by month", () => {
  const today = "2027-03-10";
  let booking = R.create("booking", { customer: { name: "Eve" }, details: { arrival: "2027-03-19", departure: "2027-03-22", guests: 6 }, amount: 120000, status: "confirmed" }, halecat);
  booking = R.addPayment(booking, { amount: 40000, method: "bacs", date: "2027-02-14" }, "t");
  const request = R.create("booking", { customer: { name: "Fay" }, details: { arrival: "2027-04-02", departure: "2027-04-09" } }, halecat);
  let wood = R.create("firewood", { customer: { name: "Gus" }, details: { product: "logs", bags: 3, method: "delivery", postcode: "LA11 6RT", scheduledFor: "2027-03-12" }, status: "scheduled" }, woodlands);
  wood = R.addPayment({ ...wood, amount: 30000 }, { amount: 30000, method: "card", date: "2027-03-01" }, "t");
  const s = R.summary([booking, request, wood], today);
  assert.equal(s.halecat.requests, 1);
  assert.equal(s.halecat.arrivals.length, 1);
  assert.equal(s.halecat.owed, 80000);
  assert.equal(s.woodlands.scheduled[0].date, "2027-03-12");
  assert.deepEqual(s.takings.map((t) => [t.month, t.halecat, t.woodlands, t.total]), [["2027-02", 40000, 0, 40000], ["2027-03", 0, 30000, 30000]]);
  const people = R.customers([booking, request, wood]);
  assert.equal(people.length, 3);
});

test("CSV cells can't be turned into spreadsheet formulas", () => {
  const rec = R.create("firewood", { customer: { name: "=HYPERLINK(\"x\")" }, details: { product: "logs", bags: 1, method: "collect" } }, woodlands);
  assert.match(R.recordsCsv([rec]), /"'=HYPERLINK\(""x""\)"/);
});

test("customer emails say what changed and sign off from the right business", () => {
  const rec = { ...R.create("booking", { customer: { name: "Hal Guest", email: "hal@example.com" }, details: { stay: "week", arrival: "2027-05-07" }, amount: 150000 }, halecat), status: "confirmed" };
  const m = message(rec, 100000);
  assert.match(m.subject, /confirmed/);
  assert.match(m.text, /^Dear Hal,/);
  assert.match(m.text, /Friday,? 7 May 2027 to Friday,? 14 May 2027/);
  assert.match(m.text, /balance to pay is £1,000\.00/);
  assert.equal(message({ ...rec, status: "requested" }, null), null);
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

test("settings accept only the fields that may change, and lay them over the files", () => {
  const clean = settings.validate("orchards", { products: { "apple-juice": { price: "4.50", available: false, name: "Hacked" }, nope: { price: 1 } }, secret: true });
  assert.deepEqual(clean, { products: { "apple-juice": { price: 4.5, available: false } } });
  const live = settings.merge("orchards", orchards, clean);
  assert.equal(live.products[0].price, 4.5);
  assert.equal(live.products[0].available, false);
  assert.equal(live.products[0].name, "Apple juice");
  assert.throws(() => settings.validate("woodlands", { deliveryDistricts: { "NOT A DISTRICT": 5 } }), /not a postcode district/);
  assert.throws(() => settings.validate("halecat", { blocked: [{ start: "2027-01-10", end: "2027-01-05" }] }), /end after it starts/);
  const h = settings.merge("halecat", halecat, settings.validate("halecat", { blocked: [{ start: "2027-01-04", end: "2027-01-15", note: "Decorating" }], stayPrices: { week: 1500 } }));
  assert.equal(h.blocked.length, 1);
  assert.equal(S.stayType(h, "week").price, 1500);
});

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------

test("passwords are hashed and sessions can't be forged", () => {
  const hash = auth.hashPassword("correct horse battery");
  assert.match(hash, /^scrypt\$/);
  assert.equal(auth.verifyPassword("correct horse battery", hash), true);
  assert.equal(auth.verifyPassword("wrong", hash), false);
  const token = auth.sign({ sub: "owner", v: 0, exp: Date.now() + 60000 });
  assert.equal(auth.unsign(token).sub, "owner");
  const [body] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ sub: "owner", v: 0, exp: Date.now() + 1e9 })).toString("base64url");
  assert.equal(auth.unsign(`${forged}.${token.split(".")[1]}`), null);
  assert.equal(auth.unsign(`${body}.AAAA`), null);
  assert.equal(auth.unsign(auth.sign({ sub: "owner", v: 0, exp: Date.now() - 1 })), null);
});

// ---------------------------------------------------------------------------
// The admin API
// ---------------------------------------------------------------------------

test("admin API: sign-in, records, payments, settings and exports", async () => {
  // Nothing without signing in, and a wrong password gets nowhere.
  assert.equal((await call(admin, { query: { r: "summary" } })).status, 401);
  assert.equal((await call(admin, { method: "POST", query: { r: "login" }, body: { email: "owner@example.com", password: "nope-nope-nope" } })).status, 401);
  const owner = await signIn();

  // Changes need the admin header, so another site can't post a form at it.
  const noHeader = await call(admin, { method: "POST", query: { r: "records", kind: "booking" }, cookie: owner, body: {}, headers: { "x-estate-admin": undefined } });
  assert.equal(noHeader.status, 403);

  const session = await call(admin, { query: { r: "session" }, cookie: owner });
  assert.equal(session.body.user.role, "owner");
  assert.equal(session.body.user.passwordHash, undefined);

  // A phone booking, then a second that overlaps it.
  const first = await call(admin, { method: "POST", query: { r: "records", kind: "booking" }, cookie: owner, body: { customer: { name: "Ivy" }, status: "confirmed", details: { arrival: "2027-08-06", departure: "2027-08-13", guests: 8 }, amount: 180000 } });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const id = first.body.record.id;
  const second = await call(admin, { method: "POST", query: { r: "records", kind: "booking" }, cookie: owner, body: { customer: { name: "Jo" }, status: "requested", details: { arrival: "2027-08-10", departure: "2027-08-12" } } });
  const clash = await call(admin, { method: "PATCH", query: { r: "record", kind: "booking", id: second.body.record.id }, cookie: owner, body: { status: "confirmed" } });
  assert.equal(clash.status, 409);
  assert.match(clash.body.error, new RegExp(id));
  const detail = await call(admin, { query: { r: "record", kind: "booking", id: second.body.record.id }, cookie: owner });
  assert.equal(detail.body.clashes[0].id, id);

  const paid = await call(admin, { method: "POST", query: { r: "payment", kind: "booking", id }, cookie: owner, body: { amount: 60000, method: "bacs", date: "2026-12-18" } });
  assert.equal(paid.body.record.balance, 120000);

  const list = await call(admin, { query: { r: "records", kind: "booking", status: "owed" }, cookie: owner });
  assert.deepEqual(list.body.records.map((r) => r.id), [id]);

  const summary = await call(admin, { query: { r: "summary" }, cookie: owner });
  assert.equal(summary.body.halecat.owed, 120000);

  // A price change reaches the public settings endpoint.
  const saved = await call(admin, { method: "PUT", query: { r: "settings", business: "orchards" }, cookie: owner, body: { products: { "apple-juice": { price: 4.5 } } } });
  assert.equal(saved.status, 200);
  settings.clearCache();
  const pub = await call(require("../api/settings"), { query: { site: "orchards" } });
  assert.equal(pub.body.products.find((p) => p.id === "apple-juice").price, 4.5);
  const bad = await call(admin, { method: "PUT", query: { r: "settings", business: "orchards" }, cookie: owner, body: { maxPerItem: 0 } });
  assert.equal(bad.status, 400);

  const csv = await call(admin, { query: { r: "export", type: "payments" }, cookie: owner });
  assert.equal(csv.headers["content-type"], "text/csv; charset=utf-8");
  assert.match(csv.text, /2026-12-18,halecat,HC-\w+,Ivy,.*,bacs,,600\.00/);

  const activity = await call(admin, { query: { r: "activity" }, cookie: owner });
  assert.ok(activity.body.activity.some((a) => a.action === "payment" && a.ref === id));
});

test("admin API: a manager sees only their own business, and switching them off signs them out", async () => {
  const owner = await signIn();
  const added = await call(admin, { method: "POST", query: { r: "users" }, cookie: owner, body: { name: "Woodyard", email: "Yard@Example.com", password: "logs-logs-logs", businesses: ["woodlands"] } });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(added.body.user.email, "yard@example.com");
  const yard = await signIn("yard@example.com", "logs-logs-logs");

  assert.equal((await call(admin, { query: { r: "records", kind: "booking" }, cookie: yard })).status, 403);
  assert.equal((await call(admin, { query: { r: "records", kind: "firewood" }, cookie: yard })).status, 200);
  assert.equal((await call(admin, { query: { r: "users" }, cookie: yard })).status, 403);
  const summary = await call(admin, { query: { r: "summary" }, cookie: yard });
  assert.deepEqual(Object.keys(summary.body).filter((k) => ["halecat", "woodlands", "orchards"].includes(k)), ["woodlands"]);

  await call(admin, { method: "PATCH", query: { r: "user", id: added.body.user.id }, cookie: owner, body: { active: false } });
  assert.equal((await call(admin, { query: { r: "records", kind: "firewood" }, cookie: yard })).status, 401);
});

test("website booking requests are saved to the backend, even with no email set up", async () => {
  const handler = require("../api/booking-request");
  // The next Friday at least two weeks away.
  let arrival = S.addDays(S.today(), 14);
  while (S.weekday(arrival) !== 5) arrival = S.addDays(arrival, 1);
  const res = await call(handler, { method: "POST", body: { stay: "weekend", arrival, name: "Kit Guest", email: "kit@example.com", guests: 3, dogs: 1 } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.body.ref, /^HC-/);
  const owner = await signIn();
  const rec = await call(admin, { query: { r: "record", kind: "booking", id: res.body.ref }, cookie: owner });
  assert.equal(rec.body.record.customer.name, "Kit Guest");
  assert.equal(rec.body.record.source, "website");

  // Once confirmed, those nights are taken on the public calendar.
  await call(admin, { method: "PATCH", query: { r: "record", kind: "booking", id: res.body.ref }, cookie: owner, body: { status: "confirmed" } });
  const avail = await call(require("../api/availability"), {});
  assert.ok(avail.body.booked.some((b) => b.start === arrival));
  const again = await call(handler, { method: "POST", body: { stay: "weekend", arrival, name: "Lou", email: "lou@example.com", guests: 2 } });
  assert.equal(again.status, 409);
});

test("a paid Stripe order is filed once, with its card payment", async () => {
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
  const hook = require("../api/stripe-webhook");
  const event = {
    id: "evt_1",
    type: "checkout.session.completed",
    data: { object: { id: "cs_test_123", payment_status: "paid", amount_total: 2045, payment_intent: "pi_123", created: 1766000000, customer_details: { name: "Max Buyer", email: "max@example.com" }, metadata: { fulfilment: "post", summary: "3 x Apple juice", basket: "apple-juice:3:450" } } },
  };
  const raw = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", "whsec_test").update(`${t}.${raw}`).digest("hex");
  const send = () => call(hook, { method: "POST", body: raw, headers: { "stripe-signature": `t=${t},v1=${sig}` } });
  // No email set up: the order is still filed, and a repeat doesn't duplicate it.
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  const owner = await signIn();
  const list = await call(admin, { query: { r: "records", kind: "shop", q: "Max" }, cookie: owner });
  assert.equal(list.body.records.length, 1);
  const rec = list.body.records[0];
  assert.equal(rec.amount, 2045);
  assert.equal(rec.balance, 0);
  assert.equal(rec.details.delivery, 2045 - 1350);
  assert.equal(rec.payments[0].method, "stripe");
});
