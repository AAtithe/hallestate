// npm test
// Xero: signed state, encrypted tokens, refresh rotation, rate limit retry,
// receipts sync and matching, draft invoices and profit and loss. Xero itself
// is replaced by a stand-in fetch; nothing leaves the machine.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.XERO_CLIENT_ID = "client-id";
process.env.XERO_CLIENT_SECRET = "client-secret";
delete process.env.XERO_TRACKING_CATEGORY;

const X = require("../api/_lib/xeroClient");
const xero = require("../api/_lib/estate/xero");
const { store } = require("../api/_lib/store");

X.timing.sleep = async () => {};

// A stand-in for Xero. Each handler is (url, opts) => [status, body, headers] or undefined.
const calls = [];
let handlers = [];
const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  calls.push({ url: u, opts });
  for (const fn of handlers) {
    const out = fn(u, opts);
    if (out) {
      const [status, body, headers] = out;
      return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: headers || {} });
    }
  }
  throw new Error(`Unexpected fetch ${u}`);
};
test.after(() => {
  global.fetch = realFetch;
});

function header(opts, name) {
  const hs = opts.headers || {};
  const k = Object.keys(hs).find((x) => x.toLowerCase() === name.toLowerCase());
  return k ? hs[k] : undefined;
}

async function connectWith(tokens = { accessToken: "AT-1", refreshToken: "RT-1", expiresAt: Date.now() + 1800000, refreshedAt: new Date().toISOString() }) {
  await X.saveConnection({ tenantId: "tenant-1", tenantName: "Test Estate", connectedBy: "owner@example.com", connectedAt: new Date().toISOString() }, tokens);
}

test("state is signed and expires after ten minutes", () => {
  const now = Date.now();
  const s = X.signState({ userId: "owner@example.com", nonce: "n1" }, now);
  assert.equal(X.verifyState(s, now + 1000).userId, "owner@example.com");
  assert.equal(X.verifyState(s, now + 11 * 60 * 1000), null);
  const [body, sig] = s.split(".");
  const forged = Buffer.from(JSON.stringify({ userId: "x", nonce: "n1", exp: now + 999999 })).toString("base64url");
  assert.equal(X.verifyState(`${forged}.${sig}`, now), null);
  assert.equal(X.verifyState(`${body}.AAAA`, now), null);
  assert.equal(X.verifyState("nonsense", now), null);
});

test("connect is owner only and the callback stores encrypted tokens then redirects", async () => {
  const owner = await H.signIn();
  const res = await H.estate("xeroconnect", { cookie: owner });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const url = new URL(res.body.url);
  assert.equal(url.origin + url.pathname, "https://login.xero.com/identity/connect/authorize");
  assert.equal(url.searchParams.get("client_id"), "client-id");
  assert.match(url.searchParams.get("scope"), /offline_access/);
  const state = url.searchParams.get("state");

  handlers = [
    (u, o) => {
      if (u !== "https://identity.xero.com/connect/token") return undefined;
      assert.equal(header(o, "Authorization"), "Basic " + Buffer.from("client-id:client-secret").toString("base64"));
      assert.match(o.body, /grant_type=authorization_code/);
      assert.match(o.body, /code=abc123/);
      return [200, { access_token: "AT-secret", refresh_token: "RT-secret", expires_in: 1800 }];
    },
    (u, o) => (u === "https://api.xero.com/connections" ? (assert.equal(header(o, "Authorization"), "Bearer AT-secret"), [200, [{ tenantId: "tenant-1", tenantName: "Test Estate", tenantType: "ORGANISATION" }]]) : undefined),
  ];
  const cb = await H.estate("xerocallback", { query: { code: "abc123", state } });
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.location, "/admin/#/xero");

  const doc = await store.getDoc("xero:connection");
  assert.equal(doc.tenantId, "tenant-1");
  assert.equal(doc.connectedBy, "owner@example.com");
  assert.ok(doc.tokens.iv && doc.tokens.tag && doc.tokens.data);
  assert.ok(!JSON.stringify(doc).includes("RT-secret"), "refresh token must not be stored in clear");
  assert.equal(X.decrypt(doc.tokens).refreshToken, "RT-secret");

  // The same state can't be used twice.
  const again = await H.estate("xerocallback", { query: { code: "abc123", state } });
  assert.equal(again.status, 302);
  assert.match(again.headers.location, /^\/admin\/#\/xero\/error\/state/);
  const bad = await H.estate("xerocallback", { query: { code: "x", state: "forged.state" } });
  assert.match(bad.headers.location, /error\/state/);

  const st = await H.estate("xerostatus", { cookie: owner });
  assert.equal(st.body.connected, true);
  assert.equal(st.body.tenantName, "Test Estate");
});

test("an expired access token is refreshed once and the new refresh token saved", async () => {
  await connectWith({ accessToken: "AT-old", refreshToken: "RT-old", expiresAt: Date.now() - 1000, refreshedAt: "2026-11-01T00:00:00.000Z" });
  let refreshes = 0;
  handlers = [
    (u, o) => {
      if (u !== "https://identity.xero.com/connect/token") return undefined;
      refreshes++;
      assert.match(o.body, /grant_type=refresh_token/);
      assert.match(o.body, /refresh_token=RT-old/);
      return [200, { access_token: "AT-new", refresh_token: "RT-new", expires_in: 1800 }];
    },
  ];
  const [a, b] = await Promise.all([X.session(), X.session()]);
  assert.equal(a.accessToken, "AT-new");
  assert.equal(b.accessToken, "AT-new");
  assert.equal(refreshes, 1, "two requests must not both rotate the refresh token");
  const tokens = X.decrypt((await store.getDoc("xero:connection")).tokens);
  assert.equal(tokens.refreshToken, "RT-new");
  assert.ok(tokens.expiresAt > Date.now());
  assert.equal(await store.get("xero:lock", "refresh"), null, "lock released");
});

test("a 429 waits for Retry-After and tries once more", async () => {
  await connectWith();
  let n = 0;
  handlers = [
    (u, o) => {
      if (!u.startsWith("https://api.xero.com/api.xro/2.0/Contacts")) return undefined;
      assert.equal(header(o, "xero-tenant-id"), "tenant-1");
      assert.equal(header(o, "Accept"), "application/json");
      n++;
      return n === 1 ? [429, { Title: "Too many" }, { "Retry-After": "0" }] : [200, { Contacts: [] }];
    },
  ];
  const out = await X.api("Contacts");
  assert.deepEqual(out, { Contacts: [] });
  assert.equal(n, 2);
  n = 0;
  handlers = [() => [429, {}, { "Retry-After": "0" }]];
  await assert.rejects(X.api("Contacts"), /60 calls a minute/);
});

function tx(id, total, contact, reference, updated) {
  return {
    BankTransactionID: id,
    Type: "RECEIVE",
    Status: "AUTHORISED",
    Date: "/Date(1764547200000+0000)/",
    DateString: "2025-12-01T00:00:00",
    Total: total,
    Contact: { Name: contact },
    Reference: reference,
    BankAccount: { Name: "Estate current" },
    UpdatedDateUTC: updated || "/Date(1764600000000+0000)/",
  };
}

let tenancyId;
let grantId;

test("sync is idempotent and suggests rent and grant matches", async () => {
  const owner = await H.signIn();
  await connectWith();
  const prop = await H.estate("item", { method: "POST", query: { reg: "properties" }, body: { name: "Moss Cottage", kind: "dwelling" }, cookie: owner });
  const ten = await H.estate("item", { method: "POST", query: { reg: "tenancies" }, body: { property: prop.body.record.id, tenant: "Jane Fellside", rent: 840000, rentFrequency: "monthly", status: "current", startDate: "2025-01-01" }, cookie: owner });
  assert.equal(ten.status, 200, JSON.stringify(ten.body));
  tenancyId = ten.body.record.id;
  const gr = await H.estate("item", { method: "POST", query: { reg: "grants" }, body: { title: "Mid Tier", scheme: "cs-mid-tier", status: "active", annualPayment: 1234500, agreementNumber: "1234567" }, cookie: owner });
  assert.equal(gr.status, 200, JSON.stringify(gr.body));
  grantId = gr.body.record.id;

  const seen = [];
  handlers = [
    (u, o) => {
      if (!u.startsWith("https://api.xero.com/api.xro/2.0/BankTransactions")) return undefined;
      const q = new URL(u).searchParams;
      assert.equal(q.get("where"), 'Type=="RECEIVE"');
      seen.push(header(o, "If-Modified-Since") || null);
      return [200, { BankTransactions: [
        tx("bt-1", 700, "J FELLSIDE", "Moss Cottage rent"),
        tx("bt-2", 12345, "Rural Payments Agency", "CS 1234567"),
        tx("bt-3", 19.99, "Someone Else", "refund"),
      ] }];
    },
  ];
  const first = await H.estate("xerosync", { method: "POST", cookie: owner });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.added, 3);
  const second = await H.estate("xerosync", { method: "POST", cookie: owner });
  assert.equal(second.body.added, 0);
  assert.equal(seen[0], null);
  assert.ok(seen[1], "second sync sends If-Modified-Since");

  const lines = await store.list("reg:xeroLines");
  assert.equal(lines.length, 3);
  const byX = Object.fromEntries(lines.map((l) => [l.xeroId, l]));
  assert.equal(byX["bt-1"].id, xero.helpers.lineId("bt-1"));
  assert.equal(byX["bt-1"].amount, 70000);
  assert.equal(byX["bt-1"].date, "2025-12-01");
  assert.equal(byX["bt-1"].status, "suggested");
  assert.equal(byX["bt-1"].matchReg, "tenancies");
  assert.equal(byX["bt-1"].matchId, tenancyId);
  assert.equal(byX["bt-2"].status, "suggested");
  assert.equal(byX["bt-2"].matchReg, "grants");
  assert.equal(byX["bt-3"].status, "unmatched");
});

test("matching scores: rent periods, multiples and grant amounts", () => {
  const H2 = xero.helpers;
  const data = {
    tenancies: [{ id: "TN-1", tenant: "Mr A Brackenthwaite", rent: 1200000, rentFrequency: "quarterly", property: "PR-1" }],
    grants: [{ id: "GR-1", annualPayment: 500000, agreementNumber: "" }],
    expected: [{ grant: "GR-1", kind: "expected", amount: 250000 }],
    properties: new Map([["PR-1", { name: "High Barn" }]]),
  };
  assert.equal(H2.periodRent(data.tenancies[0]), 300000);
  const one = H2.scoreTenancy({ amount: 300000, contact: "BRACKENTHWAITE A", reference: "High Barn" }, data.tenancies[0], data);
  assert.equal(one.score, 100);
  const two = H2.scoreTenancy({ amount: 600000, contact: "x", reference: "" }, data.tenancies[0], data);
  assert.equal(two.score, 35);
  assert.equal(H2.scoreTenancy({ amount: 1200000, contact: "x", reference: "" }, data.tenancies[0], data).score, 0, "four periods is not counted");
  assert.equal(H2.surname("Halecat Plants Ltd"), "plants");

  const g = H2.scoreGrant({ amount: 253000, contact: "RPA", reference: "" }, data.grants[0], data);
  assert.equal(g.score, 75, "within 2% of an expected payment plus paying body");
  assert.equal(H2.scoreGrant({ amount: 498000, contact: "x", reference: "" }, data.grants[0], data).score, 45);
  assert.equal(H2.scoreGrant({ amount: 400000, contact: "x", reference: "" }, data.grants[0], data).score, 0);

  assert.equal(H2.suggestion({ amount: 300000, contact: "Somebody", reference: "" }, data).status, "unmatched", "amount alone is not enough");
  assert.equal(H2.suggestion({ amount: 300000, contact: "Brackenthwaite", reference: "" }, data).status, "suggested");
});

test("accept records rent received; assign records a grant payment", async () => {
  const owner = await H.signIn();
  const id1 = xero.helpers.lineId("bt-1");
  const acc = await H.estate("xeroaccept", { method: "POST", body: { id: id1 }, cookie: owner });
  assert.equal(acc.status, 200, JSON.stringify(acc.body));
  const rr = await store.get("reg:rentReceipts", acc.body.created.id);
  assert.equal(rr.tenancy, tenancyId);
  assert.equal(rr.amount, 70000);
  assert.equal(rr.method, "bank");
  assert.equal(rr.reference, "Xero Moss Cottage rent");
  assert.equal((await store.get("reg:xeroLines", id1)).status, "matched");
  const twice = await H.estate("xeroaccept", { method: "POST", body: { id: id1 }, cookie: owner });
  assert.equal(twice.status, 400);

  const id3 = xero.helpers.lineId("bt-3");
  const none = await H.estate("xeroaccept", { method: "POST", body: { id: id3 }, cookie: owner });
  assert.equal(none.status, 400);
  const as = await H.estate("xeroassign", { method: "POST", body: { id: id3, reg: "grants", targetId: grantId }, cookie: owner });
  assert.equal(as.status, 200, JSON.stringify(as.body));
  const gp = await store.get("reg:grantPayments", as.body.created.id);
  assert.equal(gp.grant, grantId);
  assert.equal(gp.kind, "received");
  assert.equal(gp.amount, 1999);

  const id2 = xero.helpers.lineId("bt-2");
  const ig = await H.estate("xeroignore", { method: "POST", body: { id: id2 }, cookie: owner });
  assert.equal(ig.body.line.status, "ignored");

  // A re-sync does not undo what was decided.
  handlers = [(u) => (u.includes("BankTransactions") ? [200, { BankTransactions: [tx("bt-1", 700, "J FELLSIDE", "Moss Cottage rent", "/Date(1764700000000+0000)/")] }] : undefined)];
  await H.estate("xerosync", { method: "POST", cookie: owner });
  assert.equal((await store.get("reg:xeroLines", id1)).status, "matched");
  assert.equal((await store.list("reg:xeroLines")).length, 3);
});

test("draft invoices: tax type follows the option to tax and the invoice stays a draft", async () => {
  const H2 = xero.helpers;
  const t = { rent: 1200000, rentFrequency: "quarterly", vatOnRent: true };
  const p = H2.invoicePayload(t, { name: "Unit 3 Halecat" }, "c-1", "2027-01-01", "2027-03-31");
  assert.equal(p.Type, "ACCREC");
  assert.equal(p.Status, "DRAFT");
  assert.equal(p.LineItems[0].TaxType, "OUTPUT2");
  assert.equal(p.LineItems[0].UnitAmount, 3000);
  assert.equal(p.LineItems[0].AccountCode, "200");
  assert.match(p.Reference, /^Rent Unit 3 Halecat 2027-01-01/);
  assert.equal(H2.invoicePayload({ ...t, vatOnRent: false }, null, "c-1", "2027-01-01", "2027-03-31").LineItems[0].TaxType, "EXEMPTOUTPUT");

  const owner = await H.signIn();
  await connectWith();
  const prop = await H.estate("item", { method: "POST", query: { reg: "properties" }, body: { name: "Unit 3 Halecat", kind: "commercial" }, cookie: owner });
  const ten = await H.estate("item", { method: "POST", query: { reg: "tenancies" }, body: { property: prop.body.record.id, tenant: "Garden Things Ltd", tenancyType: "business-1954-out", rent: 1200000, rentFrequency: "quarterly", status: "current" }, cookie: owner });
  let posted;
  handlers = [
    (u, o) => (u.startsWith("https://api.xero.com/api.xro/2.0/Contacts") && (o.method || "GET") === "GET" ? [200, { Contacts: [] }] : undefined),
    (u, o) => (u.startsWith("https://api.xero.com/api.xro/2.0/Contacts") && o.method === "POST" ? [200, { Contacts: [{ ContactID: "c-new", Name: JSON.parse(o.body).Contacts[0].Name }] }] : undefined),
    (u, o) => {
      if (!u.startsWith("https://api.xero.com/api.xro/2.0/Invoices")) return undefined;
      posted = JSON.parse(o.body).Invoices[0];
      return [200, { Invoices: [{ InvoiceID: "inv-1", Status: "DRAFT" }] }];
    },
  ];
  const res = await H.estate("xeroinvoice", { method: "POST", body: { tenancyId: ten.body.record.id, periodStart: "2027-01-01", periodEnd: "2027-03-31" }, cookie: owner });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.invoiceId, "inv-1");
  assert.equal(posted.Status, "DRAFT");
  assert.equal(posted.Contact.ContactID, "c-new");
  assert.equal(posted.LineItems[0].UnitAmount, 3000);
  assert.ok(!calls.some((c) => /Invoices\/.+\/Email|AUTHORISED/.test(c.url + (c.opts.body || ""))), "never approved or sent");

  const res2 = await H.estate("xeroinvoice", { method: "POST", body: { tenancyId, periodStart: "2027-01-01", periodEnd: "2027-01-31" }, cookie: owner });
  assert.equal(res2.status, 400, "dwellings are not invoiced here");
});

const SAMPLE_PL = {
  Reports: [{
    ReportID: "ProfitAndLoss",
    ReportName: "Profit and Loss",
    ReportTitles: ["Profit & Loss", "Test Estate", "1 January 2026 to 31 December 2026"],
    Rows: [
      { RowType: "Header", Cells: [{ Value: "" }, { Value: "Woodlands" }, { Value: "Halecat" }, { Value: "Total" }] },
      { RowType: "Section", Title: "Income", Rows: [
        { RowType: "Row", Cells: [{ Value: "Rent" }, { Value: "0.00" }, { Value: "12000.00" }, { Value: "12000.00" }] },
        { RowType: "Row", Cells: [{ Value: "Timber sales" }, { Value: "5400.50" }, { Value: "0.00" }, { Value: "5400.50" }] },
        { RowType: "SummaryRow", Cells: [{ Value: "Total Income" }, { Value: "5400.50" }, { Value: "12000.00" }, { Value: "17400.50" }] },
      ] },
      { RowType: "Section", Title: "Less Operating Expenses", Rows: [
        { RowType: "Row", Cells: [{ Value: "Repairs" }, { Value: "1,250.00" }, { Value: "300.00" }, { Value: "1550.00" }] },
        { RowType: "SummaryRow", Cells: [{ Value: "Total Operating Expenses" }, { Value: "1250.00" }, { Value: "300.00" }, { Value: "1550.00" }] },
      ] },
      { RowType: "Section", Title: "", Rows: [{ RowType: "Row", Cells: [{ Value: "Net Profit" }, { Value: "4150.50" }, { Value: "11700.00" }, { Value: "15850.50" }] }] },
    ],
  }],
};

test("profit and loss is parsed into sections in pence, by tracking category", async () => {
  const r = xero.helpers.parseReport(SAMPLE_PL);
  assert.deepEqual(r.columns, ["Woodlands", "Halecat", "Total"]);
  assert.equal(r.sections.length, 3);
  assert.equal(r.sections[0].title, "Income");
  assert.deepEqual(r.sections[0].rows[1], { label: "Timber sales", values: [540050, 0, 540050] });
  assert.deepEqual(r.sections[0].total.values, [540050, 1200000, 1740050]);
  assert.equal(r.sections[1].rows[0].values[0], 125000);
  assert.equal(r.sections[2].rows[0].label, "Net Profit");

  const owner = await H.signIn();
  await connectWith();
  process.env.XERO_TRACKING_CATEGORY = "Business";
  let plUrl;
  handlers = [
    (u) => (u.includes("/TrackingCategories") ? [200, { TrackingCategories: [{ TrackingCategoryID: "tc-1", Name: "Business" }] }] : undefined),
    (u) => (u.includes("/Reports/ProfitAndLoss") ? ((plUrl = new URL(u)), [200, SAMPLE_PL]) : undefined),
  ];
  const res = await H.estate("xeropl", { query: { from: "2026-01-01", to: "2026-12-31" }, cookie: owner });
  delete process.env.XERO_TRACKING_CATEGORY;
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(plUrl.searchParams.get("trackingCategoryID"), "tc-1");
  assert.equal(plUrl.searchParams.get("fromDate"), "2026-01-01");
  assert.equal(res.body.tracking, "Business");
  assert.equal(res.body.sections[0].total.values[2], 1740050);
});

test("calendar: old unmatched receipts and an ageing Xero sign-in", async () => {
  const E = require("../api/_lib/estate");
  const ctx = E.context({ today: "2026-12-20" });
  const core = require("../api/_lib/estate/core");
  await store.put("reg:xeroLines", core.create(E.REGISTERS.xeroLines, { xeroId: "bt-old", date: "2026-11-01", amount: 5000, contact: "Unknown", status: "unmatched" }, { id: xero.helpers.lineId("bt-old") }));
  await connectWith({ accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 1800000, refreshedAt: "2026-10-25T09:00:00.000Z" });
  const items = await xero.obligations(ctx);
  const stale = items.find((o) => /not yet matched/.test(o.title));
  assert.ok(stale, JSON.stringify(items));
  assert.match(stale.title, /^1 bank receipt/);
  const lapse = items.find((o) => /lapses/.test(o.title));
  assert.equal(lapse.date, "2026-12-24");

  const owner = await H.signIn();
  const summary = await H.estate("summary", { cookie: owner });
  assert.equal(summary.body.xero.connected, true);

  let revoked = false;
  handlers = [(u, o) => (u === "https://identity.xero.com/connect/revocation" ? ((revoked = /token=r/.test(o.body)), [200, undefined]) : undefined)];
  const dis = await H.estate("xerodisconnect", { method: "POST", cookie: owner });
  assert.equal(dis.status, 200);
  assert.ok(revoked, "refresh token revoked at Xero");
  assert.equal(await X.getConnection(), null);
});

test("matching: holding over tenants match; former tenants only by name and only if they owe", async () => {
  const { InputError, ...core } = require("../api/_lib/estate/core");
  const E = require("../api/_lib/estate");
  const mk = (tenant, x) => core.create(E.REGISTERS.tenancies, { property: "PR-1", tenant, rent: 1200000, rentFrequency: "monthly", startDate: "2025-01-01", rentTrackedFrom: "2025-01-01", ...x }, { by: "t" });
  const now = mk("Ann Newcome", { status: "holding-over", endDate: "2026-01-01" });
  const old = mk("Bob Oldham", { status: "ended", endDate: "2025-06-01" });
  const square = mk("Cy Settled", { status: "ended", endDate: "2025-02-01" });
  const property = { id: "PR-1", name: "Rose Cottage" };
  const data = { tenancies: [now, old, square], properties: [property], rentReceipts: [{ tenancy: square.id, date: "2025-01-02", amount: 100000 }], grants: [], grantPayments: [] };
  const ctx = { today: "2026-12-23", registers: E.REGISTERS, load: async (n) => data[n] || [], forget() {} };
  const c = await xero.helpers.candidates(ctx);
  assert.deepEqual(c.tenancies.map((t) => t.tenant), ["Ann Newcome", "Bob Oldham"]);
  const s = (contact, reference) => xero.helpers.suggestion({ amount: 100000, contact, reference }, c);
  assert.equal(s("A Newcome", "Rose Cottage").matchId, now.id);
  assert.equal(s("Bob Oldham", "").matchId, old.id);
  assert.match(s("Bob Oldham", "").matchNote, /former tenant/);
  // No name: the property's present tenant, with no doubt cast by the old one.
  assert.deepEqual([s("Bank", "Rose Cottage").matchId, s("Bank", "Rose Cottage").confidence], [now.id, 70]);
});
