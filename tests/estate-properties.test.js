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
  // quarters due 25 Mar, 25 Jun, 25 Sep = £750. Receipts are recorded from
  // 25 Mar 2026, so an earlier one doesn't count.
  const q = make("tenancies", { property: "PR-1", tenant: "Q", rent: 100000, rentFrequency: "quarterly", startDate: "2015-03-25", rentTrackedFrom: "2026-03-25" });
  const pos = P.rentPosition(q, [receipt(q, "2026-01-10", 25000), receipt(q, "2026-03-25", 25000)], TODAY);
  assert.equal(pos.rentYearStart, "2026-03-25");
  assert.equal(pos.rentDueToDate, 75000);
  assert.equal(pos.arrears, 50000);
  assert.equal(pos.arrearsSince, "2026-06-25");
  assert.equal(pos.nextRentDue, "2026-12-25");

  // Yearly with no start date: due 1 Jan, paid in full, next due 1 Jan.
  const y = make("tenancies", { property: "PR-1", tenant: "Y", rent: 50000, rentFrequency: "yearly", rentTrackedFrom: "2026-01-01" });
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

// Every position must balance: brought forward + due - received = arrears - credit.
function balances(pos) {
  assert.equal(pos.broughtForward + pos.rentDueToDate - pos.receivedToDate, pos.arrears - pos.credit);
  return pos;
}

test("arrears carry over the anniversary, and are cleared by later receipts", () => {
  // £12,000 a year monthly from 1 Mar 2025. Seven of twelve months paid: £5,000 owed.
  const t = make("tenancies", { property: "PR-1", tenant: "C", rent: 1200000, rentFrequency: "monthly", startDate: "2025-03-01", rentTrackedFrom: "2025-03-01" });
  const paid = [3, 4, 5, 6, 7, 8, 9].map((m) => receipt(t, `2025-0${m}-01`, 100000));
  assert.equal(balances(P.rentPosition(t, paid, "2026-02-28")).arrears, 500000);
  // The next day is the anniversary: £5,000 brought forward plus March's rent.
  const after = balances(P.rentPosition(t, paid, "2026-03-01"));
  assert.equal(after.rentYearStart, "2026-03-01");
  assert.equal(after.broughtForward, 500000);
  assert.equal(after.rentDueToDate, 100000);
  assert.equal(after.arrears, 600000);
  assert.equal(after.arrearsSince, "2025-10-01");
  // Two years on it is still there.
  assert.equal(balances(P.rentPosition(t, paid, "2028-03-01")).arrears, 3000000);
  // A payment in the new year clears the oldest rent first.
  const later = balances(P.rentPosition(t, [...paid, receipt(t, "2026-03-05", 500000)], "2026-03-10"));
  assert.equal(later.arrears, 100000);
  assert.equal(later.arrearsSince, "2026-03-01");
});

test("credit carries forward, and an ended tenancy still owes", () => {
  const t = make("tenancies", { property: "PR-1", tenant: "C", rent: 120000, rentFrequency: "yearly", startDate: "2025-01-01", rentTrackedFrom: "2025-01-01" });
  const pos = balances(P.rentPosition(t, [receipt(t, "2025-01-01", 150000)], "2026-01-01"));
  assert.equal(pos.broughtForward, -30000);
  assert.equal(pos.arrears, 90000);
  assert.equal(balances(P.rentPosition(t, [receipt(t, "2025-01-01", 300000)], "2026-01-01")).credit, 60000);
  const ended = make("tenancies", { property: "PR-1", tenant: "E", rent: 120000, rentFrequency: "yearly", startDate: "2023-01-01", endDate: "2024-01-01", status: "ended", rentTrackedFrom: "2023-01-01" });
  assert.equal(balances(P.rentPosition(ended, [], TODAY)).arrears, 120000);
});

test("tracking from mid-tenancy, with and without a start date", () => {
  const t = make("tenancies", { property: "PR-1", tenant: "T", rent: 120000, rentFrequency: "monthly", startDate: "2010-06-15", rentTrackedFrom: "2025-11-01" });
  // 15 Nov 2025 to 15 Dec 2026 is 14 periods.
  assert.equal(balances(P.rentPosition(t, [], TODAY)).arrears, 140000);
  const n = make("tenancies", { property: "PR-1", tenant: "N", rent: 120000, rentFrequency: "monthly", rentTrackedFrom: "2025-11-01" });
  assert.equal(balances(P.rentPosition(n, [], TODAY)).arrears, 140000);
  assert.equal(P.rentPosition(n, [], TODAY).broughtForward, 20000);
});

test("a rent increase does not reprice rent already due", () => {
  const reg = E.REGISTERS.tenancies;
  const ctx = fakeCtx({}, "2026-07-10");
  const t = make("tenancies", { property: "PR-1", tenant: "I", rent: 120000, rentFrequency: "monthly", startDate: "2025-01-01", rentTrackedFrom: "2025-01-01" });
  const paid = [];
  for (let k = 0; k < 18; k++) paid.push(receipt(t, core.addMonthsExact("2025-01-01", k), 10000));
  assert.equal(P.rentPosition(t, paid, "2026-06-30").arrears, 0);

  const up = core.update(reg, t, { rent: 180000, lastIncrease: "2026-07-01" }, "t", { ctx });
  assert.deepEqual(up.pastRents, ["2026-07-01, 1200.00"]);
  assert.match(up.history.at(-1).detail, /Earlier rents/);
  assert.equal(P.rentPosition(up, paid, "2026-06-30").arrears, 0);
  assert.equal(balances(P.rentPosition(up, paid, "2026-07-10")).arrears, 15000);

  // Correcting the new rent the same day keeps the original old rent.
  const fixed = core.update(reg, { ...up }, { rent: 150000, lastIncrease: "2026-07-01" }, "t", { ctx: fakeCtx({}, "2026-07-01") });
  assert.deepEqual(fixed.pastRents, ["2026-07-01, 1200.00"]);
  // A second increase adds a second line; with no date given it runs from today.
  const twice = core.update(reg, up, { rent: 240000 }, "t", { ctx: fakeCtx({}, "2027-07-01") });
  assert.deepEqual(twice.pastRents, ["2026-07-01, 1200.00", "2027-07-01, 1800.00"]);
  assert.deepEqual(["2026-06-30", "2026-07-01", "2027-06-30", "2027-07-01"].map((d) => P.rentOn(twice, d)), [120000, 180000, 180000, 240000]);
  // Taking the line out by hand is respected, and nothing is kept before recording starts.
  assert.deepEqual(core.update(reg, up, { pastRents: [], rent: 130000 }, "t", { ctx }).pastRents, []);
  const untracked = make("tenancies", { property: "PR-1", tenant: "U", rent: 120000, rentTrackedFrom: null });
  assert.ok(!(core.update(reg, untracked, { rent: 130000 }, "t", { ctx }).pastRents || []).length);

  // Direct Debit asks for the same amounts.
  const { periodsInMonth } = require("../api/_lib/estate/directdebit").helpers;
  assert.equal(periodsInMonth(up, "2026-06")[0].amount, 10000);
  assert.equal(periodsInMonth(up, "2026-07")[0].amount, 15000);
});

test("earlier rents are checked, and a missing one is flagged", async () => {
  const base = { property: "PR-1", tenant: "W", rent: 120000, startDate: "2025-01-01", rentTrackedFrom: "2025-01-01", lastIncrease: "2026-02-01" };
  assert.throws(() => make("tenancies", { ...base, pastRents: "last year 900" }), /Earlier rents line 1/);
  assert.throws(() => make("tenancies", { ...base, pastRents: "2026-02-31, 900" }), /must be a date/);
  assert.throws(() => make("tenancies", { ...base, pastRents: "2026-02-01, 900\n2026-02-01, 800" }), /same date twice/);
  const derive = (t) => E.REGISTERS.tenancies.derive(t, fakeCtx({}));
  assert.ok((await derive(make("tenancies", base)))._warnings.some((w) => /Add it under Earlier rents/.test(w)));
  const ok = make("tenancies", { ...base, pastRents: "2026-02-01, £1,000.50" });
  assert.deepEqual(ok.pastRents, ["2026-02-01, 1000.50"]);
  assert.ok(!(await derive(ok))._warnings.some((w) => /Earlier rents/.test(w)));
  assert.ok((await derive(make("tenancies", { ...base, status: "ended" })))._warnings.some((w) => /no end date/.test(w)));
});

test("statement opens with the balance brought forward; the letter lists old periods", async () => {
  const t = make("tenancies", { property: "PR-1", tenant: "S", status: "current", rent: 120000, rentFrequency: "monthly", startDate: "2025-01-01", rentTrackedFrom: "2025-11-01" });
  const ctx = fakeCtx({ tenancies: [t], properties: [], rentReceipts: [receipt(t, "2025-11-01", 10000), receipt(t, "2026-02-01", 5000)] }, "2026-02-10");
  const s = await P.notice({ tenancy: t.id, type: "statement" }, ctx);
  assert.deepEqual(s.lines[0], { date: "2026-01-01", text: "Balance brought forward", charge: 10000, paid: 0, balance: 10000 });
  assert.equal(s.balance, 25000);
  assert.equal(s.lines.at(-1).balance, s.totals.arrears);
  const a = await P.notice({ tenancy: t.id, type: "arrears" }, ctx);
  assert.deepEqual(a.periods.map((p) => [p.date, p.outstanding]), [["2025-12-01", 5000], ["2026-01-01", 10000], ["2026-02-01", 10000]]);
  assert.equal(a.periods.reduce((x, p) => x + p.outstanding, 0), a.amount);
});

test("holding over: rent runs past the end date, and survives the tenant leaving", async () => {
  const reg = E.REGISTERS.tenancies;
  const base = { property: "PR-1", tenant: "H", rent: 120000, rentFrequency: "monthly", startDate: "2025-01-01", endDate: "2026-01-01", rentTrackedFrom: "2025-01-01" };
  const year = Array.from({ length: 12 }, (_, k) => ({ date: core.addMonthsExact("2025-01-01", k), amount: 10000 }));
  const t = make("tenancies", { ...base, status: "current" });
  const paid = year.map((r) => receipt(t, r.date, r.amount));
  assert.equal(P.rentPosition(t, paid, "2026-04-10").arrears, 0);
  assert.ok((await reg.derive(t, fakeCtx({ rentReceipts: paid }, "2026-04-10")))._warnings.some((w) => /no rent is charged after it/.test(w)));

  // January to April have fallen due since the end date.
  const held = core.update(reg, t, { status: "holding-over" }, "t", { ctx: fakeCtx({}, "2026-04-10") });
  const pos = balances(P.rentPosition(held, paid, "2026-04-10"));
  assert.equal(pos.arrears, 40000);
  assert.equal(pos.arrearsSince, "2026-01-01");
  assert.equal(pos.nextRentDue, "2026-05-01");

  // Leaving on 10 April keeps that debt and stops there.
  const gone = core.update(reg, held, { status: "ended" }, "t", { ctx: fakeCtx({}, "2026-04-10") });
  assert.equal(gone.rentStops, "2026-04-10");
  assert.match(gone.history.at(-1).detail, /Rent stopped on/);
  assert.equal(balances(P.rentPosition(gone, paid, "2028-01-01")).arrears, 40000);
  // The real leaving date can be put in, at the time or later.
  assert.equal(core.update(reg, held, { status: "ended", rentStops: "2026-02-15" }, "t", { ctx: fakeCtx({}, "2026-04-10") }).rentStops, "2026-02-15");
  assert.equal(P.rentPosition(core.update(reg, gone, { rentStops: "2026-02-15" }, "t"), paid, "2028-01-01").arrears, 20000);
  // Marked ended by mistake: put back, rent runs again.
  const back = core.update(reg, gone, { status: "holding-over" }, "t", { ctx: fakeCtx({}, "2026-06-10") });
  assert.equal(back.rentStops, null);
  assert.equal(P.rentPosition(back, paid, "2026-06-10").arrears, 60000);

  // Direct Debit and the cash forecast follow the same rule.
  const DD = require("../api/_lib/estate/directdebit").helpers;
  const F = require("../api/_lib/estate/finance");
  const dates = F.rentDueDates || F.helpers.rentDueDates;
  assert.equal(DD.periodsInMonth(held, "2026-04").length, 1);
  assert.equal(DD.periodsInMonth(gone, "2026-05").length, 0);
  assert.equal(dates(held, "2026-04-01", "2026-06-30").length, 3);
  assert.equal(dates(gone, "2026-04-01", "2026-06-30").length, 1);
});

test("ending a tenancy early or with no end date stops the rent; a normal end needs nothing", async () => {
  const reg = E.REGISTERS.tenancies;
  const ctx = fakeCtx({}, "2026-06-10");
  const base = { property: "PR-1", tenant: "E", rent: 120000, startDate: "2025-01-01", rentTrackedFrom: "2025-01-01", status: "current" };
  assert.equal(core.update(reg, make("tenancies", { ...base, endDate: "2030-01-01" }), { status: "ended" }, "t", { ctx }).rentStops, "2026-06-10");
  assert.equal(core.update(reg, make("tenancies", base), { status: "ended" }, "t", { ctx }).rentStops, "2026-06-10");
  assert.ok(!core.update(reg, make("tenancies", { ...base, endDate: "2026-05-31" }), { status: "ended" }, "t", { ctx }).rentStops);
  assert.ok(!core.update(reg, make("tenancies", base), { status: "ended", endDate: "2026-05-01" }, "t", { ctx }).rentStops);
  assert.throws(() => make("tenancies", { ...base, rentStops: "2024-01-01" }), /before the start date/);
  // Entered as ended with a date still to come: flagged, not hidden.
  const odd = make("tenancies", { ...base, status: "ended", endDate: "2030-01-01" });
  const data = { tenancies: [odd], properties: [], rentReceipts: [] };
  assert.ok((await reg.derive(odd, fakeCtx(data)))._warnings.some((w) => /still to come/.test(w)));
  assert.equal((await P.rentRoll(fakeCtx(data))).former[0].check, true);
});

test("former tenants: listed apart from the roll, counted in arrears everywhere", async () => {
  const prop = make("properties", { name: "Rose Cottage", kind: "dwelling" });
  const mk = (tenant, x) => make("tenancies", { property: prop.id, tenant, rent: 120000, rentFrequency: "yearly", startDate: "2025-01-01", rentTrackedFrom: "2025-01-01", ...x });
  const live = mk("Live", { status: "current", startDate: "2026-06-01" });
  const owes = mk("Owes", { status: "ended", endDate: "2026-01-01" });
  const refund = mk("Refund", { status: "ended", endDate: "2026-01-01" });
  const clear = mk("Clear", { status: "ended", endDate: "2026-01-01" });
  const ctx = fakeCtx({ properties: [prop], tenancies: [live, owes, refund, clear], rentReceipts: [receipt(live, "2026-06-01", 90000), receipt(owes, "2025-02-01", 20000), receipt(refund, "2025-02-01", 125000), receipt(clear, "2025-02-01", 120000)] });
  const roll = await P.rentRoll(ctx);
  assert.deepEqual(roll.rows.map((r) => r.tenant), ["Live"]);
  assert.equal(roll.totals.rent, 120000);
  assert.equal(roll.totals.arrears, 30000);
  assert.deepEqual(roll.former.map((r) => [r.tenant, r.arrears, r.credit, r.check]), [["Owes", 100000, 0, false], ["Refund", 0, 5000, false]]);
  assert.equal(roll.totals.allArrears, 130000);
  assert.equal(roll.totals.allCredit, 5000);
  const s = await P.summary(ctx);
  assert.deepEqual([s.arrears, s.formerArrears, s.inArrears, s.rentRoll], [130000, 100000, 2, 120000]);
  assert.ok((await P.obligations(ctx)).some((o) => /Former tenant owes £1,000\.00: Owes, Rose Cottage/.test(o.title)));
  const dd = await require("../api/_lib/estate/directdebit").helpers.arrearsExceptions(ctx);
  assert.equal(dd.rows.find((r) => r.tenant === "Owes").reason, "former-tenant");
  assert.equal(dd.total, 130000);

  // The CSV keeps every row the same width, with former tenants below the total.
  const res = { headers: {}, setHeader() {}, status() { return this; }, end(t) { this.text = t; } };
  await P.routes["GET rentrollcsv"]({ res, q: {}, ctx });
  const lines = res.text.trim().split("\r\n").map((l) => l.split(","));
  assert.ok(lines.every((l) => l.length === lines[0].length));
  const col = lines[0].indexOf("arrears");
  assert.equal(lines.at(-1)[1], "All arrears and credit");
  assert.equal(lines.at(-1)[col], "1300.00");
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

// --------------------------------------------------------------------------
// Location, VAT and the option to tax
// --------------------------------------------------------------------------

test("location and option to tax are validated", () => {
  assert.throws(() => make("properties", { name: "Cottage", kind: "dwelling", optionToTax: true, optedOn: "2020-01-01" }), /dwelling cannot be opted/);
  assert.throws(() => make("properties", { name: "Unit 1", kind: "commercial", optionToTax: true }), /date the option to tax was made/);
  const unit = make("properties", { name: "Unit 1", kind: "commercial", optionToTax: true, optedOn: "2020-01-01" });
  assert.equal(unit.optionToTax, true);
  assert.throws(() => core.update(E.REGISTERS.properties, unit, { kind: "dwelling" }, "t"), /dwelling cannot be opted/);

  assert.throws(() => make("properties", { name: "Field", kind: "land", lat: 54.25 }), /both latitude and longitude/);
  assert.throws(() => make("properties", { name: "Field", kind: "land", lat: 95, lng: -2.8 }), /at most 90/);
  assert.throws(() => make("properties", { name: "Field", kind: "land", boundary: "54.25,-2.87\nnot a point\n54.26,-2.88" }), /Boundary line 2/);
  assert.throws(() => make("properties", { name: "Field", kind: "land", boundary: "54.25,-2.87\n54.26,-2.88" }), /at least three points/);
  const field = make("properties", { name: "Field", kind: "land", lat: 54.25, lng: -2.87, boundary: " 54.25 , -2.87\n54.26 -2.88\n54.255,-2.86" });
  assert.deepEqual(field.boundary, ["54.25,-2.87", "54.26,-2.88", "54.255,-2.86"]);

  const key = (reg, k) => E.REGISTERS[reg].fields.find((f) => f.key === k);
  for (const k of ["lat", "lng", "locationApprox", "boundary", "documentsFolder", "optionToTax", "optedOn"]) assert.ok(key("properties", k), k);
  assert.equal(key("properties", "lat").group, "Location");
  assert.equal(key("properties", "boundary").type, "list");
  assert.match(key("properties", "optionToTax").help, /VAT1614A/);
  assert.match(key("properties", "documentsFolder").help, /One folder per property/);
  for (const k of ["vatOnRent", "lastIncrease", "leaseUrl"]) assert.ok(key("tenancies", k), k);
});

test("option to tax warnings: cooling-off and HMRC notice", async () => {
  const derive = (p) => E.REGISTERS.properties.derive(p, fakeCtx({}));
  const recent = await derive(make("properties", { name: "Unit 2", kind: "commercial", optionToTax: true, optedOn: "2026-11-01" }));
  assert.ok(recent._warnings.some((w) => /less than three months ago.*tax adviser/.test(w)));
  assert.ok(recent._warnings.some((w) => /VAT1614A/.test(w)));
  const old = await derive(make("properties", { name: "Unit 3", kind: "commercial", optionToTax: true, optedOn: "2020-01-01", hmrcNotified: "2020-01-20" }));
  assert.equal(old._warnings.length, 0);
  const notOpted = await derive(make("properties", { name: "Unit 4", kind: "commercial" }));
  assert.equal(notOpted._warnings.length, 0);
});

test("tenancy VAT follows the property's option", async () => {
  const opted = make("properties", { name: "Unit 5", kind: "commercial", optionToTax: true, optedOn: "2020-01-01", hmrcNotified: "2020-01-10" });
  const exempt = make("properties", { name: "Unit 6", kind: "commercial" });
  const house = make("properties", { name: "House", kind: "dwelling" });
  const ctx = fakeCtx({ properties: [opted, exempt, house] });
  const derive = (input) => E.REGISTERS.tenancies.derive(make("tenancies", { tenant: "T", rent: 100, status: "current", startDate: "2026-12-01", ...input }), ctx);
  const vatWarn = (d) => d._warnings.filter((w) => /VAT/.test(w));

  assert.match(vatWarn(await derive({ property: opted.id }))[0], /opted to tax, but VAT is not marked/);
  assert.equal(vatWarn(await derive({ property: opted.id, vatOnRent: true })).length, 0);
  assert.match(vatWarn(await derive({ property: exempt.id, vatOnRent: true }))[0], /not recorded as opted/);
  assert.equal(vatWarn(await derive({ property: exempt.id })).length, 0);
  assert.match(vatWarn(await derive({ property: house.id, vatOnRent: true }))[0], /dwelling is exempt/);
  assert.equal(vatWarn(await derive({ property: house.id })).length, 0);
});

test("rent roll: VAT column and net, VAT and gross totals", async () => {
  const unit = make("properties", { name: "Unit 7", kind: "commercial", optionToTax: true, optedOn: "2020-01-01" });
  const house = make("properties", { name: "House 7", kind: "dwelling" });
  const a = make("tenancies", { property: unit.id, tenant: "Shop", status: "current", rent: 1000000, vatOnRent: true });
  const b = make("tenancies", { property: house.id, tenant: "Family", status: "current", rent: 600000 });
  const roll = await P.rentRoll(fakeCtx({ properties: [unit, house], tenancies: [a, b] }));
  assert.equal(P.VAT_RATE, 0.2);
  assert.equal(roll.rows.find((r) => r.id === a.id).vat, 200000);
  assert.equal(roll.rows.find((r) => r.id === a.id).gross, 1200000);
  assert.equal(roll.rows.find((r) => r.id === b.id).vat, 0);
  assert.equal(roll.totals.net, 1600000);
  assert.equal(roll.totals.vat, 200000);
  assert.equal(roll.totals.gross, 1800000);
  assert.equal(roll.totals.rent, 1600000);
});

// --------------------------------------------------------------------------
// Notices
// --------------------------------------------------------------------------

function noticeCtx(tenancyInput, extra = {}, today = TODAY) {
  const p = make("properties", { name: "Notice Cottage", kind: "dwelling", address: "1 Test Lane", postcode: "LA11 6ZZ" });
  const t = make("tenancies", { property: p.id, tenant: "Ann Example", status: "current", tenancyType: "periodic", rent: 120000, rentFrequency: "monthly", ...tenancyInput });
  const receipts = (extra.receipts || []).map((r) => receipt(t, r[0], r[1]));
  return { t, p, ctx: fakeCtx({ properties: [p], tenancies: [t], rentReceipts: receipts }, today) };
}

test("section 13: monthly tenancy, Renters' Rights Act two months is the floor", async () => {
  const { t, ctx } = noticeCtx({ startDate: "2025-01-15" });
  const d = await P.notice({ tenancy: t.id, type: "section13", newRent: "132000", startDate: "2027-01-25" }, ctx);
  const rule = (name) => d.rules.find((r) => r.rule === name);
  assert.equal(rule("notice").date, "2027-01-20");
  assert.equal(rule("52-weeks").date, "2026-01-14");
  assert.equal(rule("rra-two-months").date, "2027-02-20");
  assert.equal(d.earliestStart, "2027-02-20");
  assert.equal(d.earliestPeriodStart, "2027-03-15");
  assert.equal(d.errors.length, 1);
  assert.match(d.errors[0], /two months' notice/);
  assert.equal(d.ok, false);
  assert.equal(d.newRentPerPeriod, 11000);
  assert.equal(d.currentRentPerPeriod, 10000);
  assert.equal(d.increasePercent, 10);
  assert.equal(d.landlord.name, "Witherslack Hall Estate");
  assert.equal(d.prescribedForm, "Form 4A");
  assert.ok(d.notes.some((n) => /Form 4A.*Renters' Rights Act 2025.*not the notice/.test(n)));

  // No start date given: the earliest rent period date is used and nothing is wrong.
  const ok = await P.notice({ tenancy: t.id, type: "section13", newRent: "132000" }, ctx);
  assert.equal(ok.startDate, "2027-03-15");
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.ok, true);
});

test("section 13: yearly, quarterly, last increase and pre-2026 service", async () => {
  const yearly = noticeCtx({ startDate: "2020-04-01", rentFrequency: "yearly" });
  const y = await P.notice({ tenancy: yearly.t.id, type: "section13", newRent: "130000", startDate: "2027-04-01" }, yearly.ctx);
  assert.equal(y.earliestStart, "2027-06-20");
  assert.equal(y.earliestPeriodStart, "2028-04-01");
  assert.ok(y.errors.some((e) => /six months' notice/.test(e)));

  const quarterly = noticeCtx({ startDate: "2020-03-25", rentFrequency: "quarterly" });
  const q = await P.notice({ tenancy: quarterly.t.id, type: "section13", newRent: "130000" }, quarterly.ctx);
  assert.equal(q.rules.find((r) => r.rule === "notice").date, "2027-03-20");
  assert.equal(q.earliestStart, "2027-03-20");
  assert.equal(q.earliestPeriodStart, "2027-03-25");

  const raised = noticeCtx({ startDate: "2024-06-01", lastIncrease: "2026-06-01" });
  const r = await P.notice({ tenancy: raised.t.id, type: "section13", newRent: "130000", startDate: "2027-04-01" }, raised.ctx);
  assert.equal(r.rules.find((x) => x.rule === "52-weeks").date, "2027-05-31");
  assert.equal(r.earliestStart, "2027-05-31");
  assert.equal(r.earliestPeriodStart, "2027-06-01");
  assert.ok(r.errors.some((e) => /52 weeks after the last increase/.test(e)));
  assert.equal(r.errors.length, 1);

  // Served before 1 May 2026: no two-month rule, one month for a monthly tenancy.
  const before = noticeCtx({ startDate: "2020-01-10" }, {}, "2026-02-01");
  const b = await P.notice({ tenancy: before.t.id, type: "section13", newRent: "130000", served: "2026-02-01" }, before.ctx);
  assert.ok(!b.rules.some((x) => x.rule === "rra-two-months"));
  assert.equal(b.earliestStart, "2026-03-01");
  assert.equal(b.earliestPeriodStart, "2026-03-10");

  // Wrong tenancy type, and a rent that does not go up.
  const fbt = noticeCtx({ tenancyType: "fbt", startDate: "2020-01-10" });
  const f = await P.notice({ tenancy: fbt.t.id, type: "section13", newRent: "100000" }, fbt.ctx);
  assert.ok(f.errors.some((e) => /assured periodic/.test(e)));
  assert.ok(f.errors.some((e) => /not higher/.test(e)));
  await assert.rejects(P.notice({ tenancy: fbt.t.id, type: "eviction" }, fbt.ctx), /Choose a notice/);
  await assert.rejects(P.notice({ tenancy: "TN-NONE", type: "statement" }, fbt.ctx), /Tenancy not found/);
});

test("rent statement and arrears letter", async () => {
  const { t, ctx } = noticeCtx({ startDate: "2026-10-01" }, { receipts: [["2026-10-01", 10000], ["2026-11-03", 5000]] });
  const s = await P.notice({ tenancy: t.id, type: "statement" }, ctx);
  assert.equal(s.from, "2026-10-01");
  assert.equal(s.lines.length, 5);
  assert.deepEqual(s.lines.map((l) => l.balance), [10000, 0, 10000, 5000, 15000]);
  assert.equal(s.balance, 15000);
  assert.deepEqual(s.totals, { broughtForward: 0, due: 30000, received: 15000, arrears: 15000, credit: 0 });
  assert.equal(s.property.address, "1 Test Lane, LA11 6ZZ");

  const a = await P.notice({ tenancy: t.id, type: "arrears" }, ctx);
  assert.equal(a.amount, 15000);
  assert.equal(a.since, "2026-11-01");
  assert.deepEqual(a.periods, [
    { date: "2026-11-01", due: 10000, paid: 5000, outstanding: 5000 },
    { date: "2026-12-01", due: 10000, paid: 0, outstanding: 10000 },
  ]);
  const text = JSON.stringify(a.paragraphs);
  assert.match(text, /£150\.00/);
  assert.match(text, /Citizens Advice/);
  assert.match(text, /get in touch/);
  assert.doesNotMatch(text, /court|evict|possession|legal action|bailiff/i);
  assert.equal(a.salutation, "Dear Ann Example,");

  // Landlord details come from the environment when set.
  process.env.ESTATE_LANDLORD_NAME = "Test Estate";
  try {
    assert.equal((await P.notice({ tenancy: t.id, type: "arrears" }, ctx)).landlord.name, "Test Estate");
  } finally {
    delete process.env.ESTATE_LANDLORD_NAME;
  }

  const paid = noticeCtx({ startDate: "2026-12-01" }, { receipts: [["2026-12-01", 10000]] });
  await assert.rejects(P.notice({ tenancy: paid.t.id, type: "arrears" }, paid.ctx), /no arrears/);
  const untracked = noticeCtx({ startDate: "2026-12-01", rentTrackedFrom: null });
  await assert.rejects(P.notice({ tenancy: untracked.t.id, type: "statement" }, untracked.ctx), /not being recorded/);
});

// --------------------------------------------------------------------------
// Documents
// --------------------------------------------------------------------------

test("document check lists records with nothing linked", async () => {
  const filed = make("properties", { name: "Filed", kind: "dwelling", documentsFolder: "https://example.sharepoint.com/filed" });
  const bare = make("properties", { name: "Bare", kind: "dwelling" });
  const leased = make("tenancies", { property: filed.id, tenant: "Leased", status: "current", rent: 100, leaseUrl: "https://example.sharepoint.com/lease" });
  const noLease = make("tenancies", { property: filed.id, tenant: "No Lease", status: "current", rent: 100 });
  const ended = make("tenancies", { property: bare.id, tenant: "Gone", status: "ended", rent: 100 });
  const certs = E.REGISTERS.certificates ? [
    make("certificates", { property: filed.id, certType: "gas", issued: "2026-06-01", expires: "2027-06-01", documentUrl: "https://example.sharepoint.com/gas" }),
    make("certificates", { property: bare.id, certType: "eicr", issued: "2024-06-01", expires: "2029-06-01" }),
  ] : [];
  const ctx = fakeCtx({ properties: [filed, bare], tenancies: [leased, noLease, ended], certificates: certs });
  const d = await P.documentCheck(ctx);
  assert.deepEqual(d.properties.map((p) => p.name), ["Bare"]);
  assert.deepEqual(d.tenancies.map((t) => t.tenant), ["No Lease"]);
  if (E.REGISTERS.certificates) {
    assert.equal(d.certificates.length, 1);
    assert.equal(d.certificates[0].propertyName, "Bare");
  }
  const one = await P.documentCheck(ctx, filed.id);
  assert.equal(one.properties.length, 0);
  assert.equal(one.tenancies.length, 1);
  assert.equal(one.counts.certificates, 0);
});

test("notice and document routes through the API", async () => {
  const owner = await H.signIn();
  const post = (reg, body) => H.estate("item", { method: "POST", query: { reg }, body, cookie: owner }).then((r) => {
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.record;
  });
  const p = await post("properties", { name: "Route Cottage", kind: "dwelling" });
  const t = await post("tenancies", { property: p.id, tenant: "Route Tenant", tenancyType: "periodic", status: "current", rent: 120000, startDate: "2024-01-01", rentTrackedFrom: "2024-01-01" });
  const s13 = await H.estate("notice", { query: { tenancy: t.id, type: "section13", newRent: "126000" }, cookie: owner });
  assert.equal(s13.status, 200, JSON.stringify(s13.body));
  assert.equal(s13.body.type, "section13");
  assert.ok(s13.body.earliestStart > todayIso());
  const bad = await H.estate("notice", { query: { tenancy: t.id, type: "nope" }, cookie: owner });
  assert.equal(bad.status, 400);
  const bad2 = await H.estate("item", { method: "POST", query: { reg: "properties" }, body: { name: "Opted House", kind: "dwelling", optionToTax: true, optedOn: "2026-01-01" }, cookie: owner });
  assert.equal(bad2.status, 400);
  const docs = await H.estate("documentcheck", { query: { property: p.id }, cookie: owner });
  assert.equal(docs.status, 200);
  assert.equal(docs.body.properties.length, 1);
  assert.equal(docs.body.tenancies[0].tenant, "Route Tenant");
});
