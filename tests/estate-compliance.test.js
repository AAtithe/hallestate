// node --test tests/estate-compliance.test.js
// Certificates, the gaps check, recurring obligations, the calendar and the digest.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../api/_lib/estate/core");
const C = require("../api/_lib/estate/compliance");
const E = require("../api/_lib/estate");
const { today: todayIso } = require("../assets/js/stays");

const TODAY = todayIso();
const ago = (m) => core.addMonthsExact(TODAY, -m);
const ahead = (m) => core.addMonthsExact(TODAY, m);

// A context over fixed records, without the database.
function fakeCtx(data, today = "2026-12-20") {
  return {
    today,
    registers: E.REGISTERS,
    load: async (name) => data[name] || [],
    forget() {},
  };
}

test("expiry is worked out from the issue date and the rule", () => {
  assert.equal(C.expiryOf({ certType: "gas", issued: "2026-03-31" }), "2027-03-31");
  assert.equal(C.expiryOf({ certType: "eicr", issued: "2024-02-29" }), "2029-02-28");
  assert.equal(C.expiryOf({ certType: "epc", issued: "2020-06-01" }), "2030-06-01");
  assert.equal(C.expiryOf({ certType: "legionella", issued: "2025-01-10" }), "2027-01-10");
  // A date given wins; types with no interval don't expire.
  assert.equal(C.expiryOf({ certType: "gas", issued: "2026-03-31", expires: "2027-01-01" }), "2027-01-01");
  assert.equal(C.expiryOf({ certType: "deposit", issued: "2026-03-31" }), null);
  for (const [k, r] of Object.entries(C.RULES)) assert.ok(r.label && typeof r.explain === "string", k);
});

test("expiry urgency: expired, due soon and fine", () => {
  const reg = E.REGISTERS.certificates;
  const ctx = { today: "2026-12-20" };
  const expired = reg.derive({ certType: "gas", issued: "2025-12-01" }, ctx);
  assert.equal(expired._flag, "Expired");
  assert.ok(expired.daysLeft < 0);
  assert.match(expired._warnings.join(" "), /expired on 2026-12-01/);
  const soon = reg.derive({ certType: "gas", issued: "2026-01-10", documentUrl: "https://x" }, ctx);
  assert.equal(soon._flag, "Due soon");
  assert.equal(soon.daysLeft, 21);
  const fine = reg.derive({ certType: "eicr", issued: "2024-05-01", documentUrl: "https://x" }, ctx);
  assert.equal(fine._flag, undefined);
  assert.equal(fine._warnings, undefined);
  assert.equal(fine.expiresOn, "2029-05-01");
  assert.match(reg.derive({ certType: "epc", issued: "2024-01-01", rating: "F" }, ctx)._warnings.join(" "), /MEES/);
  assert.throws(() => core.create(reg, { property: "PR-X", certType: "gas", issued: "2026-01-01", expires: "2025-01-01" }), /before the issue date/);
});

test("gaps: a fake estate finds what each let property is missing", async () => {
  const data = {
    properties: [
      { id: "P1", name: "Beck Cottage", kind: "dwelling" },
      { id: "P2", name: "Fell View", kind: "dwelling", heating: "oil" },
      { id: "P3", name: "Empty Barn", kind: "dwelling" },
      { id: "P4", name: "Unit 2", kind: "commercial" },
      { id: "P5", name: "Long Field", kind: "land" },
    ],
    tenancies: [
      { id: "T1", property: "P1", tenant: "A Tenant", tenancyType: "ast", status: "current", startDate: "2025-06-01", depositAmount: 120000 },
      { id: "T2", property: "P2", tenant: "B Tenant", tenancyType: "service", status: "current", startDate: "2024-01-01" },
      { id: "T3", property: "P3", tenant: "Old Tenant", tenancyType: "ast", status: "ended" },
      { id: "T4", property: "P5", tenant: "Grazier", tenancyType: "fbt", status: "current" },
    ],
    certificates: [
      { id: "C1", property: "P1", certType: "gas", issued: "2025-11-01" }, // expired
      { id: "C2", property: "P1", certType: "epc", issued: "2020-01-01", rating: "D" },
      { id: "C3", property: "P1", certType: "smoke-co", issued: "2024-01-01" }, // before this tenancy
      { id: "C4", property: "P2", certType: "eicr", issued: "2023-01-01" },
      { id: "C5", property: "P2", certType: "epc", issued: "2022-01-01" },
      { id: "C6", property: "P2", certType: "smoke-co", issued: "2024-01-01", tenancy: "T2" },
      { id: "C7", property: "P4", certType: "asbestos", issued: "2010-01-01" },
    ],
  };
  const g = await C.gaps(fakeCtx(data));
  assert.equal(g.checked, 3); // two let dwellings and the commercial unit
  const p1 = g.properties.find((p) => p.property === "P1");
  assert.deepEqual(p1.missing.map((m) => `${m.certType}:${m.problem}`).sort(), ["deposit:missing", "eicr:missing", "gas:expired", "right-to-rent:missing", "smoke-co:missing"]);
  // Oil heated, service occupancy: no gas, deposit or right to rent needed, and the rest is in order.
  assert.ok(!g.properties.find((p) => p.property === "P2"));
  const p4 = g.properties.find((p) => p.property === "P4");
  assert.deepEqual(p4.missing.map((m) => m.certType).sort(), ["eicr", "fire-risk"]);
  assert.ok(!g.properties.find((p) => p.property === "P3" || p.property === "P5"));
  assert.equal(g.total, 7);

  // Missing registers don't break the check.
  const bare = await C.gaps({ today: "2026-12-20", registers: {}, load: async () => { throw new Error("no"); } });
  assert.deepEqual(bare, { checked: 0, properties: [], total: 0 });
});

test("gaps through the API, with records made by the register forms", async () => {
  const owner = await H.signIn();
  const add = async (reg, body) => {
    const res = await H.estate("item", { method: "POST", query: { reg }, body, cookie: owner });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.record;
  };
  const house = await add("properties", { name: "Gaps Test House", kind: "dwelling" });
  const ten = await add("tenancies", { property: house.id, tenant: "Test Tenant", tenancyType: "ast", status: "current", startDate: ago(6), rent: 900000 });
  let res = await H.estate("gaps", { cookie: owner });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  let mine = res.body.properties.find((p) => p.property === house.id);
  assert.ok(mine, "the house shows up");
  assert.ok(mine.missing.some((m) => m.certType === "gas" && m.problem === "missing"));
  assert.ok(res.body.rules.gas.law.includes("1998"));

  for (const certType of ["gas", "eicr", "epc"]) await add("certificates", { property: house.id, certType, issued: ago(1), documentUrl: "https://example.com/doc.pdf" });
  for (const certType of ["deposit", "smoke-co", "right-to-rent"]) await add("certificates", { property: house.id, tenancy: ten.id, certType, issued: ago(6) });
  res = await H.estate("gaps", { cookie: owner });
  mine = res.body.properties.find((p) => p.property === house.id);
  assert.equal(mine, undefined, JSON.stringify(mine));

  const list = await H.estate("list", { query: { reg: "certificates" }, cookie: owner });
  const gas = list.body.records.find((r) => r.property === house.id && r.certType === "gas");
  assert.equal(gas.expiresOn, ahead(11));
  assert.equal(gas._property, "Gaps Test House");
});

test("marking a recurring obligation done makes the next one", async () => {
  const owner = await H.signIn();
  const made = await H.estate("item", { method: "POST", query: { reg: "obligations" }, body: { title: "VAT return", category: "tax", due: "2027-02-07", owner: "Office", recurs: "quarterly", status: "open" }, cookie: owner });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const res = await H.estate("obligationdone", { method: "POST", body: { id: made.body.record.id }, cookie: owner });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.record.status, "done");
  assert.equal(res.body.record.doneOn, TODAY);
  assert.equal(res.body.record.next, res.body.next.id);
  assert.ok(res.body.record.history.some((x) => x.action === "rolled forward"));
  assert.equal(res.body.next.due, "2027-05-07");
  assert.equal(res.body.next.status, "open");
  assert.equal(res.body.next.owner, "Office");
  assert.equal(res.body.next.previous, made.body.record.id);
  // Done twice is refused; a one-off makes nothing new.
  assert.equal((await H.estate("obligationdone", { method: "POST", body: { id: made.body.record.id }, cookie: owner })).status, 400);
  const once = await H.estate("item", { method: "POST", query: { reg: "obligations" }, body: { title: "Lease renewal", due: "2027-01-31", recurs: "none" }, cookie: owner });
  const doneOnce = await H.estate("obligationdone", { method: "POST", body: { id: once.body.record.id }, cookie: owner });
  assert.equal(doneOnce.body.next, null);

  // The month end doesn't drift.
  const rec = core.create(E.REGISTERS.obligations, { title: "Insurance", due: "2027-01-31", recurs: "monthly", status: "open" });
  assert.equal(C.completeObligation(rec, "t", "2027-01-20").next.due, "2027-02-28");
});

test("calendar items: expiries, missing certificates and open obligations", async () => {
  const data = {
    properties: [{ id: "P1", name: "Beck Cottage", kind: "dwelling" }],
    tenancies: [{ id: "T1", property: "P1", tenant: "A Tenant", tenancyType: "periodic", status: "current", depositAmount: 0 }],
    certificates: [
      { id: "C0", property: "P1", certType: "eicr", issued: "2019-01-01" }, // superseded
      { id: "C1", property: "P1", certType: "eicr", issued: "2024-01-01", reference: "E-1" },
    ],
    obligations: [
      { id: "O1", title: "Insurance renewal", due: "2027-01-05", owner: "Office", status: "open", category: "insurance" },
      { id: "O2", title: "Filed", due: "2026-01-05", status: "done" },
    ],
  };
  const items = await C.obligations(fakeCtx(data));
  const exp = items.filter((o) => o.kind === "certificate");
  assert.equal(exp.length, 1);
  assert.equal(exp[0].date, "2029-01-01");
  assert.deepEqual(exp[0].ref, { reg: "certificates", id: "C1" });
  const gaps = items.filter((o) => o.kind === "gap");
  assert.ok(gaps.some((o) => o.title === "No gas safety certificate on file: Beck Cottage" && o.date === "2026-12-20"));
  assert.ok(!gaps.some((o) => /deposit/i.test(o.title)), "no deposit taken, none needed");
  const ob = items.filter((o) => o.kind === "obligation");
  assert.equal(ob.length, 1);
  assert.equal(ob[0].owner, "Office");
  assert.deepEqual(ob[0].ref, { reg: "obligations", id: "O1" });

  const s = await C.summary(fakeCtx(data));
  assert.equal(s.dwellingsWithGaps, 1);
  assert.equal(s.obligationsDue, 1);
  assert.equal(s.certificatesExpired, 0);
});

test("the digest reports not configured without email, and builds its lines", async () => {
  delete process.env.RESEND_API_KEY;
  process.env.ESTATE_DIGEST_TO = "office@example.com";
  const ctx = fakeCtx({ obligations: [{ id: "O1", title: "Rates", due: "2026-12-01", status: "open" }] });
  const out = await C.sendDigest(ctx, {});
  assert.equal(out.sent, false);
  assert.match(out.reason, /not set up/);
  process.env.RESEND_API_KEY = "test-key";
  delete process.env.ESTATE_DIGEST_TO;
  assert.match((await C.sendDigest(ctx, {})).reason, /recipients/);
  delete process.env.RESEND_API_KEY;
  const lines = await C.digest(ctx);
  assert.ok(lines.some((l) => l.includes("Rates")));
  assert.ok(lines.some((l) => l.includes("https://witherslackestate.co.uk/admin/#/calendar")));
});

test("the overview carries the compliance summary", async () => {
  const owner = await H.signIn();
  const s = await H.estate("summary", { cookie: owner });
  assert.equal(s.status, 200);
  assert.equal(typeof s.body.compliance.dwellingsWithGaps, "number");
});
