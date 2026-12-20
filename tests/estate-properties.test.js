// Property, tenancies and rent: field contract, rent maths, warnings,
// calendar items, the rent roll route and record page links.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../api/_lib/estate/core");
const E = require("../api/_lib/estate");
const P = require("../api/_lib/estate/properties");
const { today: todayIso } = require("../assets/js/stays");

const TODAY = "2026-12-20";

function fakeCtx(data, today = TODAY) {
  return { today, registers: E.REGISTERS, load: (n) => Promise.resolve(data[n] || []), forget() {} };
}
// Tenancies in these tests record receipts from the start, unless a test says otherwise.
function make(regName, input) {
  const withTracking = regName === "tenancies" && !("rentTrackedFrom" in input) ? { rentTrackedFrom: "2000-01-01", ...input } : input;
  return core.create(E.REGISTERS[regName], withTracking, { by: "test" });
}
function receipt(tenancy, date, amount) {
  return make("rentReceipts", { tenancy: tenancy.id, date, amount });
}
const values = (f) => f.options.map((o) => (Array.isArray(o) ? o[0] : o));

test("field contract keys and option values are kept", () => {
  const props = E.REGISTERS.properties;
  const key = (reg, k) => reg.fields.find((f) => f.key === k);
  for (const k of ["name", "kind", "address", "postcode", "acres", "titleNumber", "capitalValue", "valuationSource", "valuationDate", "conditionallyExempt", "toConfirm"]) assert.ok(key(props, k), k);
  assert.deepEqual(values(key(props, "kind")), ["dwelling", "farm", "land", "commercial", "sporting", "other"]);
  assert.equal(key(props, "capitalValue").type, "money");

  const ten = E.REGISTERS.tenancies;
  for (const k of ["property", "tenant", "tenancyType", "rent", "startDate", "endDate", "reviewDate", "breakDate", "status", "toConfirm", "source", "rentFrequency", "depositAmount", "depositScheme", "noticeGiven", "staffHousing", "marketRent", "disputeNote"]) assert.ok(key(ten, k), k);
  assert.deepEqual(values(key(ten, "tenancyType")), ["ast", "periodic", "regulated", "service", "business-1954-out", "business-1954-protected", "fbt", "ahah-1986", "licence", "long-lease", "family-use", "other"]);
  assert.deepEqual(values(key(ten, "status")), ["current", "ended", "holding-over", "in-dispute"]);
  assert.deepEqual(values(key(ten, "rentFrequency")), ["monthly", "quarterly", "half-yearly", "yearly"]);
  assert.equal(key(ten, "property").ref, "properties");
  assert.match(key(ten, "staffHousing").help, /half market rent and free wood/);

  const rr = E.REGISTERS.rentReceipts;
  assert.ok(key(rr, "tenancy").required && key(rr, "date").required && key(rr, "amount").required);
  assert.throws(() => make("rentReceipts", { tenancy: "TN-X", date: TODAY }), /Amount is needed/);
});

test("arrears: monthly rent in advance from the start date", () => {
  // £1,200 a year monthly from 1 Oct 2026: Oct, Nov, Dec due by 20 Dec = £300.
  const t = make("tenancies", { property: "PR-1", tenant: "A Tenant", rent: 120000, rentFrequency: "monthly", startDate: "2026-10-01" });
  const paid = [receipt(t, "2026-10-01", 10000), receipt(t, "2026-11-01", 10000)];
  const pos = P.rentPosition(t, paid, TODAY);
  assert.equal(pos.rentYearStart, "2026-10-01");
  assert.equal(pos.periodsDue, 3);
  assert.equal(pos.rentDueToDate, 30000);
  assert.equal(pos.receivedToDate, 20000);
  assert.equal(pos.arrears, 10000);
  assert.equal(pos.arrearsSince, "2026-12-01");
  assert.equal(pos.nextRentDue, "2027-01-01");
});

test("arrears: quarterly and yearly, rent year from the latest anniversary", () => {
  // Quarterly £1,000 from 25 Mar 2015: this rent year starts 25 Mar 2026,
  // quarters due 25 Mar, 25 Jun, 25 Sep = £750. A receipt before the rent year doesn't count.
  const q = make("tenancies", { property: "PR-1", tenant: "Q", rent: 100000, rentFrequency: "quarterly", startDate: "2015-03-25" });
  const pos = P.rentPosition(q, [receipt(q, "2026-01-10", 25000), receipt(q, "2026-03-25", 25000)], TODAY);
  assert.equal(pos.rentYearStart, "2026-03-25");
  assert.equal(pos.rentDueToDate, 75000);
  assert.equal(pos.arrears, 50000);
  assert.equal(pos.arrearsSince, "2026-06-25");
  assert.equal(pos.nextRentDue, "2026-12-25");

  // Yearly with no start date: due 1 Jan, paid in full, next due 1 Jan.
  const y = make("tenancies", { property: "PR-1", tenant: "Y", rent: 50000, rentFrequency: "yearly" });
  const ypos = P.rentPosition(y, [receipt(y, "2026-01-05", 50000)], TODAY);
  assert.equal(ypos.rentDueToDate, 50000);
  assert.equal(ypos.arrears, 0);
  assert.equal(ypos.nextRentDue, "2027-01-01");

  // Pennies: £100 a year monthly over a whole year adds up to exactly £100.
  const m = make("tenancies", { property: "PR-1", tenant: "M", rent: 10000, rentFrequency: "monthly", startDate: "2026-01-01" });
  assert.equal(P.rentPosition(m, [], "2026-12-31").rentDueToDate, 10000);

  // Not started yet, and ended: nothing due after the end date.
  const later = make("tenancies", { property: "PR-1", tenant: "L", rent: 120000, startDate: "2027-02-01" });
  assert.equal(P.rentPosition(later, [], TODAY).rentDueToDate, 0);
  assert.equal(P.rentPosition(later, [], TODAY).nextRentDue, "2027-02-01");
  const ended = make("tenancies", { property: "PR-1", tenant: "E", rent: 120000, startDate: "2026-01-01", endDate: "2026-03-15" });
  assert.equal(P.rentPosition(ended, [], TODAY).rentDueToDate, 30000);
  assert.equal(P.rentPosition(ended, [], TODAY).nextRentDue, null);
});

test("tenancy warnings and flags", async () => {
  const reg = E.REGISTERS.tenancies;
  const derive = (t, data = {}) => reg.derive(t, fakeCtx(data));

  const noRent = await derive(make("tenancies", { property: "PR-1", tenant: "N", status: "current", tenancyType: "periodic", toConfirm: true }));
  assert.ok(noRent._warnings.some((w) => /No rent recorded/.test(w)));
  assert.equal(noRent._flag, "To confirm");
  const family = await derive(make("tenancies", { property: "PR-1", tenant: "F", status: "current", tenancyType: "family-use" }));
  assert.ok(!family._warnings.some((w) => /No rent/.test(w)));

  const stale = await derive(make("tenancies", { property: "PR-1", tenant: "S", status: "current", rent: 100, reviewDate: "2026-06-01", endDate: "2026-11-30", startDate: "2026-12-01" }));
  assert.ok(stale._warnings.some((w) => /review date/.test(w)));
  assert.ok(stale._warnings.some((w) => /end date .* has passed/.test(w)));

  const cheap = await derive(make("tenancies", { property: "PR-1", tenant: "C", status: "current", rent: 400000, marketRent: 1000000, startDate: "2026-12-01" }));
  assert.ok(cheap._warnings.some((w) => /under half the market rent/.test(w)));
  const staff = await derive(make("tenancies", { property: "PR-1", tenant: "C", status: "current", rent: 400000, marketRent: 1000000, staffHousing: true, startDate: "2026-12-01" }));
  assert.ok(!staff._warnings.some((w) => /market rent/.test(w)));

  assert.ok((await derive(make("tenancies", { property: "PR-1", tenant: "R", tenancyType: "regulated", rent: 100 })))._warnings.some((w) => /Rent Officer/.test(w)));
  assert.ok((await derive(make("tenancies", { property: "PR-1", tenant: "B", tenancyType: "business-1954-protected", rent: 100 })))._warnings.some((w) => /security of tenure/.test(w)));
  assert.ok((await derive(make("tenancies", { property: "PR-1", tenant: "A", tenancyType: "ast", rent: 100 })))._warnings.some((w) => /section 21 is not available/.test(w)));
  const fbt = await derive(make("tenancies", { property: "PR-1", tenant: "F", tenancyType: "fbt", rent: 100, startDate: "2017-03-25", endDate: "2027-03-25" }));
  assert.ok(fbt._warnings.some((w) => /12 months' notice deadline/.test(w)));

  const owing = make("tenancies", { property: "PR-1", tenant: "O", status: "in-dispute", rent: 120000, startDate: "2026-10-01" });
  const d = await derive(owing, { rentReceipts: [receipt(owing, "2026-10-02", 10000)] });
  assert.equal(d.arrears, 20000);
  assert.equal(d._flag, "In dispute, Arrears £200.00");
});

test("property derive: tenant, occupancy, rent, vacant warning", async () => {
  const cottage = make("properties", { name: "Test Cottage", kind: "dwelling", marketRent: 900000 });
  const field = make("properties", { name: "Low Field", kind: "land" });
  const let1 = make("tenancies", { property: cottage.id, tenant: "T One", status: "current", rent: 800000 });
  const old = make("tenancies", { property: field.id, tenant: "Gone", status: "ended", rent: 5000 });
  const ctx = fakeCtx({ tenancies: [let1, old] });
  const c = await E.REGISTERS.properties.derive(cottage, ctx);
  assert.equal(c.currentTenant, "T One");
  assert.equal(c.occupancy, "Let");
  assert.equal(c.annualRent, 800000);
  assert.equal(c._warnings.length, 0);

  const empty = make("properties", { name: "Empty Cottage", kind: "dwelling", marketRent: 900000 });
  const e = await E.REGISTERS.properties.derive(empty, ctx);
  assert.equal(e.occupancy, "Vacant");
  assert.match(e._warnings[0], /Vacant dwelling.*£9,000\.00/);
  assert.equal((await E.REGISTERS.properties.derive(field, ctx)).occupancy, "In hand");
});

test("obligations: reviews, ends, breaks, FBT notice, arrears", async () => {
  const p = make("properties", { name: "Test Farm", kind: "farm" });
  const fbt = make("tenancies", { property: p.id, tenant: "Farmer", tenancyType: "fbt", status: "current", rent: 1200000, rentFrequency: "half-yearly", startDate: "2020-03-25", endDate: "2028-03-25", reviewDate: "2027-03-25", breakDate: "2027-09-29" });
  const owing = make("tenancies", { property: p.id, tenant: "Late", status: "current", rent: 120000, startDate: "2026-09-01" });
  const items = await P.obligations(fakeCtx({ properties: [p], tenancies: [fbt, owing] }));
  const find = (re) => items.find((o) => re.test(o.title));
  assert.equal(find(/Rent review/).date, "2027-03-25");
  assert.equal(find(/Tenancy ends: Farmer/).date, "2028-03-25");
  assert.equal(find(/Break date/).date, "2027-09-29");
  assert.equal(find(/FBT notice/).date, "2027-03-25");
  assert.match(find(/FBT notice/).title, /Farmer, Test Farm/);
  const arrears = find(/Rent arrears .*: Late/);
  assert.equal(arrears.date, "2026-09-01");
  assert.match(arrears.title, /£400\.00/);
  assert.deepEqual(arrears.ref, { reg: "tenancies", id: owing.id });
  assert.ok(items.every((o) => o.kind === "lettings"));
});

test("summary counts", async () => {
  const a = make("properties", { name: "A", kind: "dwelling" });
  const b = make("properties", { name: "B", kind: "dwelling", toConfirm: true });
  const c = make("properties", { name: "C", kind: "commercial" });
  const t = make("tenancies", { property: a.id, tenant: "X", status: "current", rent: 600000, reviewDate: "2027-01-15", rentFrequency: "yearly", startDate: "2026-01-01" });
  const s = await P.summary(fakeCtx({ properties: [a, b, c], tenancies: [t] }));
  assert.equal(s.properties, 3);
  assert.equal(s.byKind.dwelling, 2);
  assert.deepEqual(s.dwellings, { occupied: 1, vacant: 1 });
  assert.equal(s.rentRoll, 600000);
  assert.equal(s.arrears, 600000);
  assert.equal(s.reviewsDue, 1);
  assert.equal(s.toConfirm, 1);
});

test("rent roll route, CSV and related records through the API", async () => {
  const owner = await H.signIn();
  const post = (reg, body) => H.estate("item", { method: "POST", query: { reg }, body: reg === "tenancies" ? { rentTrackedFrom: "2000-01-01", ...body } : body, cookie: owner }).then((r) => {
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.record;
  });
  const now = todayIso();
  const cottage = await post("properties", { name: "Roll Cottage", kind: "dwelling" });
  const farm = await post("properties", { name: "Roll Farm", kind: "farm" });
  const t1 = await post("tenancies", { property: cottage.id, tenant: "Roll Tenant", tenancyType: "periodic", status: "current", rent: 1200000, rentFrequency: "yearly", startDate: now });
  await post("tenancies", { property: farm.id, tenant: "Roll Farmer", tenancyType: "fbt", status: "current", rent: 2400000, rentFrequency: "yearly", startDate: now });
  await post("tenancies", { property: farm.id, tenant: "Old Farmer", tenancyType: "fbt", status: "ended", rent: 100 });
  await post("rentReceipts", { tenancy: t1.id, date: now, amount: 200000, method: "bank" });

  const roll = await H.estate("rentroll", { cookie: owner });
  assert.equal(roll.status, 200);
  const row = roll.body.rows.find((r) => r.id === t1.id);
  assert.equal(row.propertyName, "Roll Cottage");
  assert.equal(row.rentDueToDate, 1200000);
  assert.equal(row.receivedToDate, 200000);
  assert.equal(row.arrears, 1000000);
  assert.ok(!roll.body.rows.some((r) => r.tenant === "Old Farmer"));
  assert.ok(roll.body.totals.rent >= 3600000);
  assert.ok(roll.body.byType.some((g) => g.type === "fbt"));

  const farmsOnly = await H.estate("rentroll", { query: { kind: "farm" }, cookie: owner });
  assert.ok(farmsOnly.body.rows.length >= 1 && farmsOnly.body.rows.every((r) => r.kind === "farm"));
  const fbtOnly = await H.estate("rentroll", { query: { type: "fbt" }, cookie: owner });
  assert.ok(fbtOnly.body.rows.every((r) => r.tenancyType === "fbt"));

  const csv = await H.estate("rentrollcsv", { cookie: owner });
  assert.match(csv.headers["content-type"], /text\/csv/);
  assert.match(csv.text, /Roll Cottage,dwelling,Roll Tenant/);
  assert.match(csv.text, /12000\.00/);

  // Record pages: a property lists its tenancies, a tenancy its receipts.
  const pItem = await H.estate("item", { query: { reg: "properties", id: farm.id }, cookie: owner });
  assert.equal(pItem.body.related.tenancies.length, 2);
  assert.equal(pItem.body.record.currentTenant, "Roll Farmer");
  const tItem = await H.estate("item", { query: { reg: "tenancies", id: t1.id }, cookie: owner });
  assert.equal(tItem.body.related.receipts.length, 1);
  assert.equal(tItem.body.related.rent.arrears, 1000000);
  assert.equal(tItem.body.record._property, "Roll Cottage");
  assert.match(tItem.body.record._flag, /Arrears £10,000\.00/);

  const list = await H.estate("list", { query: { reg: "tenancies", "f.tenancyType": "fbt" }, cookie: owner });
  assert.ok(list.body.records.every((r) => r.tenancyType === "fbt"));
  const summary = await H.estate("summary", { cookie: owner });
  assert.ok(summary.body.properties.rentRoll >= 3600000);
});

test("no arrears are reported until receipts are being recorded", () => {
  const t = make("tenancies", { property: "PR-1", tenant: "New", rent: 120000, startDate: "2020-01-01", rentTrackedFrom: null });
  const pos = P.rentPosition(t, [], TODAY);
  assert.equal(pos.tracked, false);
  assert.equal(pos.arrears, 0);
  // Tracking from 1 December: only December's rent is due so far.
  const from = make("tenancies", { property: "PR-1", tenant: "From", rent: 120000, rentFrequency: "monthly", startDate: "2020-01-01", rentTrackedFrom: "2026-12-01" });
  assert.equal(P.rentPosition(from, [], "2026-12-20").arrears, 10000);
});
