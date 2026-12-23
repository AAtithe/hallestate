// node --test tests/estate-finance.test.js
// Finance: periods, rent accrued over part periods, insurance shares by sum
// insured and equally, net yield ranking with workings and uncoded Xero
// spend, reversion with the date rent can move, budget against actual with
// variance and forecast, and the 13-week cash forecast. Invented data only.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../api/_lib/estate/core");
const F = require("../api/_lib/estate/finance");
const E = require("../api/_lib/estate");
const Perm = require("../api/_lib/permissions");

// Until the lead adds "finance" to index.js MODULES and the permission maps,
// put it in place here the same way, before the router is first loaded.
if (!E.MODULES.some((m) => m.name === "finance")) {
  E.MODULES.push({ name: "finance", ...F });
  for (const reg of F.registers) E.REGISTERS[reg.name] = { ...reg, area: reg.area || F.area, module: "finance" };
}
for (const reg of F.registers) if (!Perm.REGISTER_GROUP[reg.name]) Perm.REGISTER_GROUP[reg.name] = "finance";
if (!Perm.MODULE_GROUP.finance) Perm.MODULE_GROUP.finance = "finance";

const TODAY = "2026-12-20";
const R = (name) => E.REGISTERS[name];

function fakeCtx(data, today = TODAY) {
  return { today, registers: E.REGISTERS, load: async (name) => data[name] || [], forget() {} };
}

// An estate small enough to work out by hand.
function estate() {
  const p = (id, f) => ({ id, archived: false, ...f });
  return {
    properties: [
      p("PR-BECK", { name: "Beck Cottage", kind: "dwelling", capitalValue: 30000000 }),
      p("PR-BARN", { name: "Moss Barn", kind: "commercial" }),
      p("PR-FLD", { name: "Low Field", kind: "land", capitalValue: 10000000 }),
    ],
    tenancies: [
      p("TN-A", { property: "PR-BECK", tenant: "A. Tester", tenancyType: "periodic", rent: 1200000, rentFrequency: "monthly", startDate: "2020-01-01", status: "current" }),
      p("TN-B", { property: "PR-BARN", tenant: "Barn Workshop Ltd", tenancyType: "business-1954-out", rent: 600000, rentFrequency: "quarterly", startDate: "2026-06-21", reviewDate: "2027-06-21", status: "current", vatOnRent: true }),
      p("TN-C", { property: "PR-FLD", tenant: "C. Grazier", tenancyType: "fbt", rent: 500000, rentFrequency: "yearly", startDate: "2010-03-25", endDate: "2026-03-24", status: "ended" }),
      p("TN-D", { property: "PR-FLD", tenant: "D. Grazier", tenancyType: "fbt", rent: 600000, rentFrequency: "yearly", startDate: "2026-03-25", status: "current" }),
    ],
    rentReceipts: [
      ...["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11"].map((m) => p(`RR-A${m}`, { tenancy: "TN-A", date: `2026-${m}-05`, amount: 100000 })),
      p("RR-B1", { tenancy: "TN-B", date: "2026-07-01", amount: 150000 }),
      p("RR-OLD", { tenancy: "TN-A", date: "2025-12-05", amount: 100000 }), // before the 12 months
    ],
    repairs: [
      p("RP-1", { property: "PR-BECK", title: "Roof slates", status: "done", reported: "2026-05-01", completed: "2026-06-01", cost: 150000 }),
      p("RP-2", { property: "PR-BECK", title: "Broken door", status: "done", reported: "2026-07-01", completed: "2026-07-02", cost: 50000, recharge: true }),
      p("RP-3", { property: "PR-BECK", title: "Old gutter", status: "done", reported: "2025-10-01", completed: "2025-11-01", cost: 99999 }),
      p("RP-4", { property: "PR-BECK", title: "Damp in bedroom", status: "open", priority: "routine", reported: "2026-12-10", cost: 80000 }),
      p("RP-5", { property: "PR-BARN", title: "Burst pipe", status: "in-progress", priority: "emergency", reported: "2026-11-01", cost: 20000 }),
    ],
    workOrders: [
      p("JB-1", { property: "PR-BECK", title: "Boiler service", status: "done", done: "2026-03-01", cost: 20000 }),
      p("JB-2", { property: "PR-BECK", title: "Sweep", status: "planned", due: "2026-12-01", cost: 0 }),
    ],
    maintenancePlans: [
      p("MP-1", { title: "Oil boiler service", everyMonths: 12, lastDone: "2026-01-15", season: "any", active: "yes", estimatedCost: 25000, property: "PR-BECK" }),
      p("MP-2", { title: "Paused job", everyMonths: 12, lastDone: "2026-01-15", active: "no", estimatedCost: 99999 }),
    ],
    xeroLines: [
      p("XL-1", { date: "2026-05-01", amount: -30000, contact: "Slater", property: "PR-BECK", status: "unmatched" }),
      p("XL-2", { date: "2026-07-01", amount: -45000, contact: "Lakeland Broker", reference: "Insurance top-up", status: "unmatched" }),
      p("XL-3", { date: "2026-07-02", amount: -1000, contact: "Ignored", status: "ignored" }),
      p("XL-4", { date: "2025-01-01", amount: -2000, contact: "Old" }),
      p("XL-5", { date: "2026-07-03", amount: 5000, contact: "Money in" }),
    ],
    policies: [
      p("PO-1", { title: "Let property", premium: 120000, renewal: "2027-03-01", covers: ["Beck Cottage", "Moss Barn"], sumsInsured: "Beck Cottage: £300,000\nMoss Barn: £100,000" }),
      p("PO-2", { title: "Estate liability", premium: 36500, renewal: "2027-09-01", covers: [] }),
    ],
    parcels: [
      p("LP-1", { name: "Low Field north", tenancy: "TN-D", areaHa: 10 }),
      p("LP-2", { name: "Low Field south", tenancy: "TN-D", hectaresStated: 5 }),
    ],
    grants: [
      p("GR-1", { title: "Moss higher tier", scheme: "cs-higher-tier", status: "active", annualPayment: 400000, nextClaimDue: "2027-01-31" }),
      p("GR-2", { title: "Woodland management", scheme: "woodland", status: "active", annualPayment: 200000, starts: "2024-02-01", ends: "2029-01-31", paymentMonthDay: "02-15" }),
    ],
    grantPayments: [
      p("GP-1", { grant: "GR-1", kind: "expected", date: "2026-05-01", amount: 400000, year: 3 }),
      p("GP-2", { grant: "GR-1", kind: "received", date: "2026-05-10", amount: 400000, year: 3 }),
      p("GP-3", { grant: "GR-1", kind: "expected", date: "2027-01-15", amount: 400000, year: 4 }),
      p("GP-4", { grant: "GR-2", kind: "received", date: "2026-06-10", amount: 200000, year: 3 }),
    ],
    obligations: [
      p("OB-1", { title: "Corporation tax", due: "2027-01-31", status: "open", amount: 50000 }),
      p("OB-2", { title: "No amount", due: "2027-01-20", status: "open" }),
    ],
    valuations: [],
    budgets: [],
    cashLines: [],
  };
}

// ---------------------------------------------------------------------------
// Periods and rent
// ---------------------------------------------------------------------------

test("registers: prefixes VA, BU and CF, money fields in pence", () => {
  assert.equal(R("valuations").prefix, "VA");
  assert.equal(R("budgets").prefix, "BU");
  assert.equal(R("cashLines").prefix, "CF");
  const b = R("budgets").fields;
  assert.equal(b.filter((f) => /^m\d+$/.test(f.key) && f.type === "money").length, 12);
  assert.ok(R("cashLines").fields.find((f) => f.key === "amount").negative);
});

test("periods: last 12 months, year to 5 April, year to 31 March, custom", () => {
  const a = F.periodFor({}, TODAY);
  assert.deepEqual([a.from, a.to, a.days, a.yearDays, a.partYear], ["2025-12-21", "2026-12-20", 365, 365, false]);
  const tax = F.periodFor({ basis: "apr5" }, TODAY);
  assert.deepEqual([tax.from, tax.to, tax.days, tax.yearDays, tax.partYear], ["2026-04-06", "2026-12-20", 259, 365, true]);
  assert.ok(Math.abs(tax.annualise - 365 / 259) < 1e-9);
  const last = F.periodFor({ basis: "apr5", year: "2026" }, TODAY);
  assert.deepEqual([last.from, last.to, last.partYear], ["2025-04-06", "2026-04-05", false]);
  const mar = F.periodFor({ basis: "mar31", year: "2024" }, TODAY);
  assert.deepEqual([mar.from, mar.to, mar.days], ["2023-04-01", "2024-03-31", 366]);
  assert.equal(mar.yearDays, 366); // a leap year still gives exactly a year's rent
  assert.throws(() => F.periodFor({ basis: "custom", from: "2026-05-01", to: "2026-04-01" }, TODAY), /starts after it ends/);
  assert.throws(() => F.periodFor({ basis: "weekly" }, TODAY));
});

test("rent accrued: full year, part period at each end, ended with no end date", () => {
  const per = F.periodFor({}, TODAY);
  assert.deepEqual(F.rentAccrued({ rent: 1200000, startDate: "2020-01-01" }, per.from, per.to, per.yearDays), { amount: 1200000, days: 365 });
  // Started part way: 183 days of 365.
  assert.deepEqual(F.rentAccrued({ rent: 600000, startDate: "2026-06-21" }, per.from, per.to, per.yearDays), { amount: 300822, days: 183 });
  // Ended part way: 94 days, end date counts.
  assert.deepEqual(F.rentAccrued({ rent: 500000, startDate: "2010-03-25", endDate: "2026-03-24", status: "ended" }, per.from, per.to, per.yearDays), { amount: 128767, days: 94 });
  assert.equal(F.rentAccrued({ rent: 500000, status: "ended" }, per.from, per.to, per.yearDays).unknownEnd, true);
  assert.equal(F.rentAccrued({ rent: 0 }, per.from, per.to, per.yearDays).amount, 0);
  // Leap year in a 31 March year.
  const mar = F.periodFor({ basis: "mar31", year: "2024" }, TODAY);
  assert.equal(F.rentAccrued({ rent: 1000000 }, mar.from, mar.to, mar.yearDays).amount, 1000000);
});

test("rent due dates: in advance from the start date, split to the penny, none on or after the end", () => {
  const q = F.rentDueDates({ rent: 100000, rentFrequency: "quarterly", startDate: "2026-01-31" }, "2026-01-01", "2026-12-31");
  assert.deepEqual(q.map((d) => d.date), ["2026-01-31", "2026-04-30", "2026-07-31", "2026-10-31"]);
  assert.deepEqual(q.map((d) => d.amount), [25000, 25000, 25000, 25000]);
  const m = F.rentDueDates({ rent: 100001, rentFrequency: "monthly", startDate: "2025-01-01" }, "2026-01-01", "2026-12-31");
  assert.equal(m.length, 12);
  assert.equal(m.reduce((s, d) => s + d.amount, 0), 100001);
  const ending = F.rentDueDates({ rent: 120000, startDate: "2025-01-10", endDate: "2026-03-10" }, "2026-01-01", "2026-12-31");
  assert.deepEqual(ending.map((d) => d.date), ["2026-01-10", "2026-02-10"]);
  // No start date: from 1 January.
  assert.equal(F.rentDueDates({ rent: 1200, rentFrequency: "yearly" }, "2026-01-01", "2026-06-30")[0].date, "2026-01-01");
});

// ---------------------------------------------------------------------------
// Insurance
// ---------------------------------------------------------------------------

test("insurance: sums insured read from the box, shares by sum insured or equally", () => {
  assert.equal(F.sumOnLine("Beck Cottage: £1,250,000"), 125000000);
  assert.equal(F.sumOnLine("Barn 450k"), 45000000);
  assert.equal(F.sumOnLine("House 1.2m, contents £20,000"), 120000000);
  assert.equal(F.sumOnLine("nothing here"), 0);
  const props = estate().properties;
  const byValue = F.policyShares(estate().policies[0], props);
  assert.equal(byValue.method, "sum insured");
  assert.equal(byValue.shares.get("PR-BECK"), 0.75);
  assert.equal(byValue.shares.get("PR-BARN"), 0.25);
  // One property with no figure: shared equally.
  const eq = F.policyShares({ covers: ["Beck Cottage", "Moss Barn", "Low Field"], sumsInsured: "Beck Cottage: £300,000" }, props);
  assert.equal(eq.method, "equally");
  assert.equal(eq.shares.get("PR-FLD"), 1 / 3);
  assert.equal(F.policyShares({ covers: [] }, props).method, "none");
  // Covers by id as well as name.
  assert.equal(F.policyShares({ covers: ["PR-FLD"] }, props).shares.get("PR-FLD"), 1);
});

test("insurance: premium spread by day, from a later start, to a lapsed renewal", () => {
  const per = F.periodFor({}, TODAY);
  assert.equal(F.premiumInPeriod({ premium: 36500, renewal: "2027-03-01" }, per, TODAY), 36500);
  assert.equal(F.premiumInPeriod({ premium: 36500, starts: "2026-12-11", renewal: "2027-12-11" }, per, TODAY), 1000);
  // Lapsed on 1 June: 162 days from 21 December to 31 May.
  assert.equal(F.premiumInPeriod({ premium: 36500, renewal: "2026-06-01" }, per, TODAY), 16200);
  assert.equal(F.premiumInPeriod({ premium: 0 }, per, TODAY), 0);
});

// ---------------------------------------------------------------------------
// Net yield
// ---------------------------------------------------------------------------

test("net yield: workings per property, worst first, no capital value last", async () => {
  const y = await F.netYield(fakeCtx(estate()), {});
  assert.deepEqual(y.rows.map((r) => r.property), ["PR-BECK", "PR-FLD", "PR-BARN"]);
  assert.deepEqual(y.rows.map((r) => r.rank), [1, 2, 3]);

  const beck = y.rows[0];
  assert.equal(beck.rentDue, 1200000);
  assert.equal(beck.rentReceived, 1100000);
  assert.equal(beck.collected, 91.67);
  // Repair 1,500 (not the recharge, not last year's), job 200, Xero 300, insurance 75% of 1,200.
  assert.deepEqual(beck.costs, { repairs: 150000, maintenance: 20000, xero: 30000, insurance: 90000, total: 290000 });
  assert.equal(beck.netIncome, 910000);
  assert.equal(beck.grossYield, 4);
  assert.equal(beck.netYield, 3.03);
  assert.ok(beck.workings.some((w) => w.kind === "insurance" && w.estimate && /75% of £1,200.00, sum insured/.test(w.text)));
  assert.equal(beck.workings.filter((w) => w.kind === "repair").length, 1);
  assert.ok(beck.hasEstimate);

  const barn = y.rows[2];
  assert.equal(barn.rentDue, 300822); // part period
  assert.equal(barn.costs.insurance, 30000);
  assert.equal(barn.capitalValue, null);
  assert.equal(barn.grossYield, null);
  assert.equal(barn.netYield, null);
  assert.ok(barn.warnings.some((w) => /No capital value/.test(w)));
  assert.ok(barn.workings.some((w) => /183 of 365 days/.test(w.text)));

  const field = y.rows[1];
  assert.equal(field.rentDue, 128767 + 445479);
  assert.equal(field.grossYield, 5.74);
  assert.equal(field.hectares, 15);
  assert.equal(field.passingRent, 600000);
  assert.equal(field.rentPerHa, 40000);
  assert.equal(field.businessLine, "lettings");

  // Uncoded Xero spend: the broker line only.
  assert.equal(y.uncoded.count, 1);
  assert.equal(y.uncoded.amount, 45000);
  assert.equal(y.uncoded.lines[0].id, "XL-2");
  assert.deepEqual(y.insuranceUnallocated.map((u) => [u.id, u.amount]), [["PO-2", 36500]]);
  assert.equal(y.totals.insuranceUnallocated, 36500);

  // Totals and roll-ups take yields over valued properties only.
  assert.equal(y.totals.valued, 2);
  assert.equal(y.totals.capitalValue, 40000000);
  assert.equal(y.totals.rentDue, 1200000 + 300822 + 574246);
  assert.equal(y.totals.netYield, Math.round(((910000 + 574246) / 40000000) * 10000) / 100);
  const lettings = y.byBusinessLine.find((g) => g.key === "lettings");
  assert.equal(lettings.count, 3);
  assert.equal(lettings.valued, 2);
  const kinds = Object.fromEntries(y.byKind.map((g) => [g.key, g.count]));
  assert.deepEqual(kinds, { dwelling: 1, commercial: 1, land: 1 });
});

test("net yield: part year is annualised, Xero coded through a tenancy, ended tenancy with no date", async () => {
  const d = estate();
  d.xeroLines.push({ id: "XL-9", date: "2026-08-01", amount: -10000, matchReg: "tenancies", matchId: "TN-D", status: "matched" });
  d.tenancies.push({ id: "TN-E", property: "PR-FLD", tenant: "E. Gone", rent: 100000, status: "ended" });
  const y = await F.netYield(fakeCtx(d), { basis: "apr5" });
  assert.equal(y.period.partYear, true);
  const field = y.rows.find((r) => r.property === "PR-FLD");
  assert.equal(field.costs.xero, 10000);
  assert.ok(field.warnings.some((w) => /E. Gone: ended with no end date/.test(w)));
  // 259 days of D. Grazier's rent, annualised back to a year less the Xero cost.
  assert.equal(field.rentDue, Math.round((600000 * 259) / 365));
  assert.equal(field.annualGross, Math.round(field.rentDue * (365 / 259)));
  assert.ok(y.notes.some((n) => /annualised/.test(n)));
});

test("net yield: CSV has a row per property", async () => {
  const y = await F.netYield(fakeCtx(estate()), {});
  const csv = F.yieldCsv(y).trim().split("\r\n");
  assert.equal(csv.length, 4);
  assert.match(csv[1], /^1,Beck Cottage,dwelling,lettings,300000.00,12000.00,11000.00,1500.00,200.00,300.00,900.00,2900.00,9100.00,4,3.03/);
});

// ---------------------------------------------------------------------------
// Reversion
// ---------------------------------------------------------------------------

test("reversion: latest ERV, ranked by pounds, earliest date rent can move", async () => {
  const d = estate();
  const v = (id, f) => ({ id, archived: false, basis: "comparables", ...f });
  d.valuations = [
    v("VA-1", { tenancy: "TN-A", erv: 1300000, date: "2024-01-10" }),
    v("VA-2", { tenancy: "TN-A", erv: 1500000, date: "2026-01-10", valuer: "Fell Agents" }),
    v("VA-3", { tenancy: "TN-B", erv: 550000, date: "2024-06-01", basis: "agent-opinion" }),
  ];
  const r = await F.reversion(fakeCtx(d));
  assert.deepEqual(r.rows.map((x) => [x.id, x.reversion]), [["TN-A", 300000], ["TN-B", -50000]]);
  assert.equal(r.rows[0].valuation, "VA-2");
  assert.equal(r.rows[0].reversionPct, 25);
  // Periodic: section 13 rules give the earliest start.
  assert.equal(r.rows[0].moveFrom, "rent review rules");
  assert.equal(r.rows[0].moveDate, "2027-03-01");
  assert.equal(r.rows[1].moveDate, "2027-06-21");
  assert.equal(r.rows[1].stale, true);
  assert.equal(r.rows[0].stale, false);
  assert.deepEqual(r.missing.map((m) => m.id), ["TN-D"]);
  assert.equal(r.totals.reversion, 300000);
  assert.equal(r.totals.overRented, -50000);
  assert.equal(r.totals.within12Months, 300000);
});

test("reversion: move date falls back to the lease review, review date, then end date", () => {
  assert.deepEqual(F.moveDate({ tenancyType: "other", reviewDate: "2027-05-01" }, TODAY), { date: "2027-05-01", from: "lease review" });
  assert.deepEqual(F.moveDate({ tenancyType: "licence", endDate: "2027-08-01" }, TODAY).date, "2027-08-01");
  assert.deepEqual(F.moveDate({ tenancyType: "other" }, TODAY), { date: null, from: null });
});

test("valuations register: reversion derived, stale flagged, ERV must be positive", async () => {
  const reg = R("valuations");
  const rec = core.create(reg, { tenancy: "TN-A", erv: 1400000, basis: "indexation", date: "2023-06-01" });
  const der = await reg.derive(rec, fakeCtx(estate()));
  assert.equal(der.reversion, 200000);
  assert.match(der._flag, /Over 2 years old/);
  assert.throws(() => core.create(reg, { tenancy: "TN-A", erv: 0, basis: "indexation", date: "2026-06-01" }), /more than nothing|is needed/);
});

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

function budget(id, f, months) {
  const rec = { id, archived: false, year: 2026, startMonth: "4", actualFrom: "none", ...f };
  (months || []).forEach((v, i) => (rec[`m${i + 1}`] = v));
  return rec;
}

test("budget months: from the start month across the year end", () => {
  const m = F.budgetMonths(2026, "4");
  assert.equal(m[0], "2026-04");
  assert.equal(m[8], "2026-12");
  assert.equal(m[11], "2027-03");
  assert.deepEqual([F.budgetMonths(2026, "1")[0], F.budgetMonths(2026, "1")[11]], ["2026-01", "2026-12"]);
});

test("budget against actual: rent, repairs, grants by line, Xero by match, variance and forecast", async () => {
  const d = estate();
  d.budgets = [
    budget("BU-1", { businessLine: "lettings", kind: "income", category: "Rent", actualFrom: "rent" }, Array(12).fill(100000)),
    budget("BU-2", { businessLine: "lettings", kind: "cost", category: "Repairs", actualFrom: "repairs" }, Array(12).fill(10000)),
    budget("BU-3", { businessLine: "grants", kind: "income", category: "Stewardship", actualFrom: "grants" }, [0, 350000]),
    budget("BU-4", { businessLine: "overheads", kind: "cost", category: "Insurance", actualFrom: "xero", xeroMatch: "broker, insurance" }, [0, 0, 0, 40000]),
    budget("BU-5", { businessLine: "woodlands", kind: "income", category: "Woodland grant", actualFrom: "grants" }, [0, 0, 200000]),
    budget("BU-OLD", { year: 2025, businessLine: "lettings", kind: "income", category: "Rent", actualFrom: "rent" }, Array(12).fill(1)),
  ];
  const b = await F.budgetActual(fakeCtx(d), {});
  assert.equal(b.year, 2026);
  assert.deepEqual(b.years, [2025, 2026]);
  assert.equal(b.monthLabels[0], "Apr 26");
  assert.equal(b.rows.length, 5);
  assert.deepEqual(b.warnings, []);

  const rent = b.rows.find((r) => r.id === "BU-1");
  // Apr to Nov closed: 8 months of A. Tester plus Barn Workshop's 1,500 in July.
  assert.equal(rent.actual[3], 250000);
  assert.equal(rent.actual[8], null); // December not closed
  assert.equal(rent.ytdBudget, 800000);
  assert.equal(rent.ytdActual, 950000);
  assert.equal(rent.variance, 150000);
  assert.equal(rent.favourable, true);
  assert.equal(rent.fullYear, 1200000);
  assert.equal(rent.forecast, 950000 + 4 * 100000);
  assert.equal(rent.monthVariance[3], 150000);

  const repairs = b.rows.find((r) => r.id === "BU-2");
  assert.equal(repairs.ytdActual, 150000); // the recharge is not a cost
  assert.equal(repairs.variance, 70000);
  assert.equal(repairs.favourable, false);

  assert.equal(b.rows.find((r) => r.id === "BU-3").ytdActual, 400000); // not the woodland payment
  assert.equal(b.rows.find((r) => r.id === "BU-5").ytdActual, 200000);
  assert.equal(b.rows.find((r) => r.id === "BU-4").actual[3], 45000);

  const lettings = b.groups.find((g) => g.key === "lettings");
  assert.equal(lettings.ytdActual, 950000 - 150000);
  assert.equal(lettings.actual[3], 250000);
  assert.equal(b.totals.fullYear, 1200000 - 120000 + 350000 - 40000 + 200000);

  // An earlier year on request.
  const old = await F.budgetActual(fakeCtx(d), { year: "2025" });
  assert.equal(old.rows.length, 1);
  assert.equal(old.rows[0].forecast, old.rows[0].ytdActual); // all months closed
});

test("budget: two lines taking the same actuals are warned about, wrong source refused", async () => {
  const d = estate();
  d.budgets = [
    budget("BU-1", { businessLine: "lettings", kind: "income", category: "Rent", actualFrom: "rent" }),
    budget("BU-2", { businessLine: "lettings", kind: "income", category: "Rent again", actualFrom: "rent" }),
  ];
  const b = await F.budgetActual(fakeCtx(d), {});
  assert.equal(b.warnings.length, 1);
  assert.match(b.warnings[0], /counted twice/);
  assert.throws(() => core.create(R("budgets"), { year: 2026, businessLine: "lettings", kind: "cost", category: "X", actualFrom: "rent" }), /income line/);
  assert.throws(() => core.create(R("budgets"), { year: 2026, businessLine: "lettings", kind: "income", category: "X", actualFrom: "repairs" }), /cost line/);
  const ok = core.create(R("budgets"), { year: 2026, businessLine: "halecat", kind: "income", category: "Rooms", m1: 1000, m12: 2000 });
  assert.equal(R("budgets").derive(ok).total, 3000);
});

test("budget: Xero receipts already matched to rent are not counted again", () => {
  const months = F.budgetMonths(2026, "4");
  const data = {
    xeroLines: [
      { id: "XL-1", date: "2026-05-01", amount: 100000, contact: "Rent payer", status: "matched", matchReg: "tenancies", businessLine: "lettings" },
      { id: "XL-2", date: "2026-05-02", amount: 7000, contact: "Wayleave", businessLine: "lettings" },
      { id: "XL-3", date: "2026-05-03", amount: 9000, contact: "Wayleave", businessLine: "orchards" },
    ],
    propById: new Map(), tenById: new Map(), grantById: new Map(),
  };
  const a = F.actualsFor({ kind: "income", businessLine: "lettings", actualFrom: "xero" }, months, data);
  assert.equal(a[1], 7000);
});

// ---------------------------------------------------------------------------
// Cash forecast
// ---------------------------------------------------------------------------

test("cash lines: repeat weekly, monthly to month ends, quarterly, and stop", () => {
  assert.deepEqual(F.lineDates({ date: "2026-12-24", recurs: "weekly", until: "2027-01-14" }, "2026-12-20", "2027-03-19"), ["2026-12-24", "2026-12-31", "2027-01-07", "2027-01-14"]);
  assert.deepEqual(F.lineDates({ date: "2026-11-30", recurs: "monthly" }, "2026-12-20", "2027-03-19"), ["2026-12-30", "2027-01-30", "2027-02-28"]);
  assert.deepEqual(F.lineDates({ date: "2026-10-15", recurs: "quarterly" }, "2026-12-20", "2027-03-19"), ["2027-01-15"]);
  assert.deepEqual(F.lineDates({ date: "2027-05-01" }, "2026-12-20", "2027-03-19"), []);
  assert.throws(() => core.create(R("cashLines"), { date: "2026-12-18", amount: 100, isBalance: true, recurs: "weekly" }), /does not repeat/);
  assert.equal(core.create(R("cashLines"), { date: "2026-12-18", amount: -4500, description: "Wages" }).amount, -4500);
});

test("cash forecast: 13 weeks from the last bank balance, every source, lowest point", async () => {
  const d = estate();
  const c = (id, f) => ({ id, archived: false, recurs: "none", ...f });
  d.cashLines = [
    c("CF-B0", { date: "2026-12-01", amount: 500000, isBalance: true }),
    c("CF-B1", { date: "2026-12-18", amount: 1000000, isBalance: true }),
    c("CF-B2", { date: "2027-01-10", amount: 1, isBalance: true }), // after the first day: not the opening
    c("CF-W", { date: "2026-12-24", amount: -60000, recurs: "weekly", until: "2027-01-14", description: "Wages" }),
    c("CF-M", { date: "2026-11-30", amount: -10000, recurs: "monthly", description: "Phone" }),
    c("CF-Q", { date: "2026-10-15", amount: 5000, recurs: "quarterly", description: "Wayleave" }),
  ];
  const f = await F.cashForecast(fakeCtx(d), {});
  assert.equal(f.from, TODAY);
  assert.equal(f.to, "2027-03-20");
  assert.equal(f.weeks.length, 13);
  assert.deepEqual(f.opening, { amount: 1000000, date: "2026-12-18", id: "CF-B1" });

  const items = f.weeks.flatMap((w) => w.items);
  const find = (re) => items.filter((i) => re.test(i.text));
  // Rent: A. Tester monthly on the 1st; Barn quarterly with VAT on 21 Dec (and 21 Mar is outside).
  assert.deepEqual(find(/Rent A. Tester/).map((i) => [i.date, i.amount]), [["2027-01-01", 100000], ["2027-02-01", 100000], ["2027-03-01", 100000]]);
  assert.deepEqual(find(/Rent Barn Workshop/).map((i) => [i.date, i.amount]), [["2026-12-21", 180000]]);
  assert.equal(find(/C. Grazier/).length, 0); // ended
  // Grants: expected payment, schedule estimate for the woodland grant, claim date.
  assert.deepEqual(find(/Grant Moss higher tier/).map((i) => [i.date, i.amount]), [["2027-01-15", 400000]]);
  const wood = find(/Grant Woodland management/);
  assert.deepEqual(wood.map((i) => [i.date, i.amount, i.estimate]), [["2027-02-15", 200000, true]]);
  assert.deepEqual(find(/Claim due/).map((i) => [i.date, i.amount]), [["2027-01-31", 0]]);
  // Repairs: routine 28 days from report; overdue emergency in the first week.
  assert.deepEqual(find(/Repair: Damp/).map((i) => [i.date, i.amount, i.estimate]), [["2027-01-07", -80000, true]]);
  assert.deepEqual(find(/Repair: Burst pipe/).map((i) => i.date), [TODAY]);
  // Maintenance at estimated cost; paused plans and nil-cost jobs left out.
  assert.deepEqual(find(/Oil boiler service/).map((i) => [i.date, i.amount]), [["2027-01-15", -25000]]);
  assert.equal(find(/Paused|Sweep/).length, 0);
  // Insurance renewal and an obligation with an amount.
  assert.deepEqual(find(/Insurance renewal: Let property/).map((i) => [i.date, i.amount]), [["2027-03-01", -120000]]);
  assert.deepEqual(find(/Corporation tax/).map((i) => i.amount), [-50000]);
  assert.equal(find(/No amount/).length, 0);
  assert.equal(find(/Wages/).length, 4);
  assert.equal(find(/Phone/).length, 3);
  assert.equal(find(/Wayleave/).length, 1);

  // Week one: Barn rent 1,800, burst pipe -200, wages -600.
  assert.equal(f.weeks[0].start, "2026-12-20");
  assert.equal(f.weeks[0].end, "2026-12-26");
  assert.equal(f.weeks[0].receipts, 180000);
  assert.equal(f.weeks[0].payments, -80000);
  assert.equal(f.weeks[0].closing, 1100000);
  assert.equal(f.weeks[1].opening, 1100000);
  // The balance carries week to week and ends at opening plus every item.
  const all = items.reduce((s, i) => s + i.amount, 0);
  assert.equal(f.totals.closing, 1000000 + all);
  const min = Math.min(...f.weeks.map((w) => w.closing));
  assert.equal(f.lowest.closing, min);
  assert.equal(f.weeks.filter((w) => w.lowest).length, 1);
  assert.ok(f.totals.estimated < 0);
  assert.deepEqual(f.warnings, []);
});

test("cash forecast: no balance starts at nil and going below nil is warned and dated", async () => {
  const d = estate();
  d.tenancies = [];
  d.grants = [];
  d.cashLines = [{ id: "CF-1", date: "2027-01-05", amount: -500000, recurs: "none", description: "Loan" }];
  const f = await F.cashForecast(fakeCtx(d), {});
  assert.equal(f.opening, null);
  assert.ok(f.warnings.some((w) => /No bank balance/.test(w)));
  assert.ok(f.warnings.some((w) => /below nil/.test(w)));
  assert.ok(f.lowest.closing < 0);
  const ob = await F.obligations(fakeCtx(d));
  assert.ok(ob.some((o) => /below nil/.test(o.title) && o.kind === "finance"));
  // A stale balance asks for this week's.
  d.cashLines.push({ id: "CF-2", date: "2026-11-01", amount: 9000000, isBalance: true });
  const g = await F.cashForecast(fakeCtx(d), {});
  assert.ok(g.warnings.some((w) => /more than two weeks ago/.test(w)));
});

test("summary and digest give the headline figures", async () => {
  const s = await F.summary(fakeCtx(estate()));
  assert.equal(s.properties, 3);
  assert.equal(s.uncodedLines, 1);
  assert.equal(typeof s.cashLowest, "number");
  assert.equal(s.budgetVariance, null);
  const lines = await F.digest(fakeCtx(estate()));
  assert.ok(lines.some((l) => /^Cash: lowest point/.test(l)));
  assert.ok(lines.some((l) => /not coded to a property/.test(l)));
});

// ---------------------------------------------------------------------------
// Through the router
// ---------------------------------------------------------------------------

test("API: registers and routes work for the owner and are closed to others", async () => {
  const owner = await H.signIn();
  const api = (r, opts = {}) => H.estate(r, { ...opts, cookie: owner });
  const prop = await api("item", { method: "POST", query: { reg: "properties" }, body: { name: "Test House", kind: "dwelling", capitalValue: 20000000 } });
  assert.equal(prop.status, 200, JSON.stringify(prop.body));
  const pid = prop.body.record.id;
  const ten = await api("item", { method: "POST", query: { reg: "tenancies" }, body: { property: pid, tenant: "T. Person", rent: 1000000, rentFrequency: "monthly", startDate: "2024-01-01", status: "current", tenancyType: "periodic" } });
  assert.equal(ten.status, 200, JSON.stringify(ten.body));
  const val = await api("item", { method: "POST", query: { reg: "valuations" }, body: { tenancy: ten.body.record.id, erv: 1100000, basis: "comparables", date: "2026-10-01" } });
  assert.equal(val.status, 200, JSON.stringify(val.body));
  const bal = await api("item", { method: "POST", query: { reg: "cashLines" }, body: { date: "2026-01-01", amount: 250000, isBalance: true } });
  assert.equal(bal.status, 200, JSON.stringify(bal.body));

  const y = await api("netyield");
  assert.equal(y.status, 200, JSON.stringify(y.body));
  assert.ok(y.body.rows.some((r) => r.property === pid));
  const rv = await api("reversion");
  assert.equal(rv.status, 200);
  assert.ok(rv.body.rows.some((r) => r.reversion === 100000));
  const ba = await api("budgetactual");
  assert.equal(ba.status, 200);
  const cf = await api("cashforecast");
  assert.equal(cf.status, 200);
  assert.equal(cf.body.weeks.length, 13);
  const csv = await api("netyieldcsv");
  assert.equal(csv.status, 200);
  assert.match(csv.text, /Test House/);
  const bad = await api("netyield", { query: { basis: "weekly" } });
  assert.equal(bad.status, 400);

  // Finance is its own group: a lettings-only member cannot see it.
  assert.equal(Perm.canRoute({ role: "member", permissions: { lettings: "edit" } }, "GET", "GET netyield", "finance"), false);
  assert.equal(Perm.canRoute({ role: "member", permissions: { finance: "view" } }, "GET", "GET cashforecast", "finance"), true);
  assert.equal(Perm.canRegister({ role: "member", permissions: { finance: "view" } }, "budgets", "edit"), false);
});
