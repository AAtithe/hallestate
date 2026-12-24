// node --test tests/estate-natcap.test.js
// Natural capital: the rates and their sources, carbon issuance and income,
// BNG uplift, allocation and monitoring, scheme options against the
// agreement, cliff edges and replacement planning, the timber forecast, the
// ten-year table, the calendar, and the routes with their permissions. All
// figures are invented.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");

const NC = require("../api/_lib/estate/natcap");
const E = require("../api/_lib/estate");
const Perm = require("../api/_lib/permissions");

// These scenarios are written around fixed dates, so the clock stands still.
test.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T10:00:00Z") });

// Until the lead adds "natcap" to index.js MODULES and the permission maps,
// put it in place here the same way, before the router is first loaded.
if (!E.MODULES.some((m) => m.name === "natcap")) {
  E.MODULES.push({ name: "natcap", ...NC });
  for (const reg of NC.registers) E.REGISTERS[reg.name] = { ...reg, area: reg.area || NC.area, module: "natcap" };
}
for (const reg of NC.registers) if (!Perm.REGISTER_GROUP[reg.name]) Perm.REGISTER_GROUP[reg.name] = "grants";
if (!Perm.MODULE_GROUP.natcap) Perm.MODULE_GROUP.natcap = "grants";

const admin = require("../api/admin");
const N = NC.helpers;

// Rates with prices set, as a person would after getting quotes.
const PRICED = N.resolveRates({
  rates: {
    carbonPiuPrice: { value: 1500, source: "Test quote", asOf: "2026-11-01" },
    carbonWcuPrice: { value: 2500, source: "Test quote", asOf: "2026-11-01" },
    bngAreaPrice: { value: 2000000, source: "Test sale", asOf: "2026-10-01" },
    bngHedgerowPrice: { value: 3000000, source: "Test sale", asOf: "2026-10-01" },
    timberSawlogPrice: { value: 4000, source: "Test", asOf: "2026-09-01" },
    timberRoundwoodPrice: { value: 1500, source: "Test", asOf: "2026-09-01" },
    timberFirewoodPrice: { value: 2500, source: "Test", asOf: "2026-09-01" },
  },
});

function fakeCtx(today, data, rates = PRICED) {
  return { today, natcapRates: rates, load: async (name) => data[name] || [], forget() {} };
}

const parcels = [
  { id: "LP-A", name: "Low Moss", parcelId: "SD4382 1001", hectaresStated: 10, landUse: "moss-wetland" },
  { id: "LP-B", name: "High Wood", parcelId: "SD4382 1002", areaHa: 20, landUse: "woodland" },
  { id: "LP-C", name: "Long Meadow", parcelId: "SD4382 1003", hectaresStated: 5, landUse: "meadow" },
  { id: "LP-D", name: "Beck Field", parcelId: "SD4382 1004", hectaresStated: 4, landUse: "pasture" },
];

// ---------------------------------------------------------------------------
// Rates
// ---------------------------------------------------------------------------

test("rates: defaults are unconfirmed, prices start blank, a change needs a source", () => {
  const r = N.resolveRates(null);
  assert.equal(r.values.carbonWcuPrice, null);
  assert.equal(r.values.carbonBufferPct, 20);
  assert.equal(r.confirmed, 0);
  assert.equal(r.total, NC.RATE_DEFS.length + 1);
  assert.ok(r.list.every((x) => x.isDefault && !x.confirmed));
  assert.match(r.sequestration.source, /Placeholder/);

  assert.throws(() => N.applyRateChange(null, { key: "carbonWcuPrice", value: 2500 }, "a@x", "2026-12-23"), /where the figure comes from/);
  assert.throws(() => N.applyRateChange(null, { key: "nope", value: 1, source: "x" }, "a@x", "2026-12-23"), /no rate/);
  assert.throws(() => N.applyRateChange(null, { key: "carbonBufferPct", value: 120, source: "x" }, "a@x", "2026-12-23"), /between 0 and 100/);
  assert.throws(() => N.applyRateChange(null, { key: "carbonWcuPrice", value: 12.5, source: "x" }, "a@x", "2026-12-23"), /whole number of pence/);
  assert.throws(() => N.applyRateChange(null, { key: "carbonWcuPrice", value: 1, source: "x", asOf: "2027-01-01" }, "a@x", "2026-12-23"), /future/);
  assert.throws(() => N.applyRateChange(null, { key: "bngMonitoringYears", value: "soon", source: "x" }, "a@x", "2026-12-23"), /years as numbers/);

  let doc = N.applyRateChange(null, { key: "carbonWcuPrice", value: 2500, source: "Broker quote" }, "a@x", "2026-12-23");
  let rr = N.resolveRates(doc);
  assert.equal(rr.values.carbonWcuPrice, 2500);
  const line = rr.list.find((x) => x.key === "carbonWcuPrice");
  assert.equal(line.asOf, "2026-12-23");
  assert.equal(line.source, "Broker quote");
  assert.equal(line.confirmed, true);
  assert.equal(rr.confirmed, 1);

  doc = N.applyRateChange(doc, { key: "sequestration", source: "WCC lookup", asOf: "2026-06-01", rows: { broadleaf: [0, 5, 8, 6, 3], conifer: [1, 10, 14, 9, 4], mixed: [1, 7, 10, 7, 3], peatland: [3, 3, 3, 3, 3] } }, "a@x", "2026-12-23");
  rr = N.resolveRates(doc);
  assert.deepEqual(rr.sequestration.rows.broadleaf, [0, 5, 8, 6, 3]);
  assert.equal(rr.sequestration.confirmed, true);
  assert.throws(() => N.applyRateChange(doc, { key: "sequestration", source: "x", rows: { broadleaf: [1, 2] } }, "a@x", "2026-12-23"), /each of the 5 age bands/);

  doc = N.applyRateChange(doc, { key: "carbonWcuPrice", reset: true }, "a@x", "2026-12-23");
  assert.equal(N.resolveRates(doc).values.carbonWcuPrice, null);
  assert.deepEqual(N.parseYears("1, 2,5,10,10, 0, 99"), [1, 2, 5, 10]);
});

// ---------------------------------------------------------------------------
// Carbon
// ---------------------------------------------------------------------------

test("carbon: sequestration by age band, cycles at year 5 then every 10, buffer taken off", () => {
  const rows = { broadleaf: [1, 6, 9, 7, 4], conifer: [2, 12, 15, 10, 5], mixed: [1, 1, 1, 1, 1], peatland: [2, 2, 2, 2, 2] };
  assert.equal(N.seqRate(rows, "broadleaf", -1), 0);
  assert.equal(N.seqRate(rows, "broadleaf", 0), 1);
  assert.equal(N.seqRate(rows, "broadleaf", 10), 1);
  assert.equal(N.seqRate(rows, "broadleaf", 11), 6);
  assert.equal(N.seqRate(rows, "conifer", 85), 5);

  const values = { carbonBufferPct: 20, carbonFirstVerification: 5, carbonVerificationEvery: 10 };
  const p = { scheme: "wcc", speciesGroup: "broadleaf", plantingYear: 2020, startDate: "2020-03-01", durationYears: 30 };
  const c = N.issuanceCycles(p, 10, values, rows);
  // 2020-2024: ages 0-4 at 1 t/ha x 10 ha = 50 t, less 20% = 40 units.
  assert.deepEqual(c[0], { from: 2020, to: 2024, verificationYear: 2025, grossTonnes: 50, units: 40 });
  // 2025-2034: ages 5-10 at 1 (6 years) and 11-14 at 6 (4 years) = (6 + 24) x 10 = 300 t, 240 units.
  assert.deepEqual(c[1], { from: 2025, to: 2034, verificationYear: 2035, grossTonnes: 300, units: 240 });
  // The project runs to 2049, so the last cycle is cut short and verified in 2050.
  const last = c[c.length - 1];
  assert.equal(last.to, 2049);
  assert.equal(last.verificationYear, 2050);
  assert.equal(c.length, 4);
  // Peatland uses its own row whatever the species group.
  const peat = N.issuanceCycles({ scheme: "peatland", speciesGroup: "conifer", startDate: "2024-01-01", durationYears: 5 }, 10, values, rows);
  assert.deepEqual(peat.map((x) => x.units), [80]);
  // No start or no area: nothing.
  assert.deepEqual(N.issuanceCycles({ scheme: "wcc" }, 10, values, rows), []);
  assert.deepEqual(N.issuanceCycles(p, 0, values, rows), []);
});

test("carbon income: recorded sales by year, forward-sold PIUs used up before future units are priced", () => {
  const cycles = [
    { from: 2020, to: 2024, verificationYear: 2025, units: 40 },
    { from: 2025, to: 2034, verificationYear: 2035, units: 240 },
    { from: 2035, to: 2044, verificationYear: 2045, units: 300 },
  ];
  const units = [
    { unitType: "piu", quantity: 400, sold: 100, pricePerUnit: 1500, saleDate: "2026-05-01" },
    { unitType: "wcu", quantity: 40, sold: 40, pricePerUnit: 2200, saleDate: "2025-08-01" },
  ];
  const p = { lastVerificationDate: "2025-07-01" };
  const inc = N.carbonIncome(p, units, cycles, { carbonWcuPrice: 2500 }, "2026-12-23");
  assert.deepEqual(inc.recorded, { 2025: 88000, 2026: 150000 });
  // 2035: 240 units less the 100 sold forward = 140 at £25.
  assert.deepEqual(inc.estimateUnits, { 2035: 140, 2045: 300 });
  assert.deepEqual(inc.estimate, { 2035: 350000, 2045: 750000 });
  assert.equal(inc.soldPiu, 100);
  // No price: units still forecast, money nil, flagged unpriced.
  const bare = N.carbonIncome(p, [], cycles, { carbonWcuPrice: null }, "2026-12-23");
  assert.equal(bare.priced, false);
  assert.equal(bare.estimate[2035], 0);

  const t = N.unitTotals(units);
  assert.deepEqual(t, { issued: 440, sold: 140, held: 300, piu: 400, verified: 40, soldValue: 238000 });
});

test("carbon project: derived area from parcels, next verification and warnings", async () => {
  const proj = { id: "NCC-1", name: "Low Moss", scheme: "wcc", status: "validated", speciesGroup: "broadleaf", parcels: ["SD4382 1001", "LP-B", "SD9999 0000"], plantingYear: 2022, startDate: "2022-04-01" };
  const units = [{ id: "U1", project: "NCC-1", unitType: "piu", quantity: 500, sold: 200 }];
  const ctx = fakeCtx("2026-12-23", { carbonProjects: [proj], carbonUnits: units, parcels });
  const d = await E.REGISTERS.carbonProjects.derive(proj, ctx);
  assert.equal(d.areaUsed, 30);
  assert.equal(d.nextVerification, "2027");
  assert.equal(d.unitsHeld, 300);
  assert.ok(d._warnings.some((w) => /Not on the parcel register: SD9999 0000/.test(w)));
  assert.ok(d._warnings.some((w) => /no validation date/.test(w)));
  assert.ok(d._warnings.some((w) => /registry id/.test(w)));
  assert.throws(() => require("../api/_lib/estate/core").create(E.REGISTERS.carbonUnits, { project: "NCC-1", vintage: "2026-2030", unitType: "piu", quantity: 10, sold: 11 }), /More units sold/);
});

// ---------------------------------------------------------------------------
// BNG
// ---------------------------------------------------------------------------

const site = {
  id: "NCB-1", name: "Moss Edge bank", parcels: ["LP-C"],
  baselineAreaUnits: 10, proposedAreaUnits: 25.5, baselineHedgerowUnits: 2, proposedHedgerowUnits: 4, proposedWatercourseUnits: 0,
  legalType: "conservation-covenant", legalStatus: "signed", registerRef: "BGS-001", managementStart: "2025-03-01", expectedSaleYear: 2028,
};

test("bng: uplift by type, allocations, over-allocation and income", async () => {
  assert.deepEqual(N.bngUplift(site), { area: 15.5, hedgerow: 2, watercourse: 0 });
  const allocs = [
    { id: "A1", site: "NCB-1", unitType: "area", units: 5, pricePerUnit: 1800000, status: "paid", date: "2026-02-01", developer: "Dev One" },
    { id: "A2", site: "NCB-1", unitType: "area", units: 3, pricePerUnit: 1900000, status: "reserved", date: "2027-06-01", developer: "Dev Two" },
    { id: "A3", site: "NCB-1", unitType: "area", units: 9, pricePerUnit: 1900000, status: "cancelled", date: "2027-06-01", developer: "Dev Three" },
  ];
  const pos = N.bngPosition(site, allocs);
  assert.deepEqual(pos.allocated, { area: 8, hedgerow: 0, watercourse: 0 });
  assert.deepEqual(pos.available, { area: 7.5, hedgerow: 2, watercourse: 0 });
  const inc = N.bngIncome(site, allocs, PRICED.values);
  assert.deepEqual(inc.recorded, { 2026: 9000000 });
  // 2027: the reservation; 2028: 7.5 area units at £20,000 and 2 hedgerow at £30,000.
  assert.deepEqual(inc.estimate, { 2027: 5700000, 2028: 15000000 + 6000000 });
  assert.deepEqual(inc.missing, []);
  const noPrice = N.bngIncome(site, [], N.resolveRates(null).values);
  assert.deepEqual(noPrice.missing.sort(), ["bngAreaPrice", "bngHedgerowPrice"]);

  const over = [{ id: "A9", site: "NCB-1", unitType: "hedgerow", units: 3, status: "allocated", date: "2026-01-01" }];
  const d = await E.REGISTERS.bngSites.derive(site, fakeCtx("2026-12-23", { bngSites: [site], bngAllocations: over, parcels }));
  assert.equal(d._flag.includes("Over-allocated"), true);
  assert.ok(d._warnings.some((w) => /Hedgerow: 3 units allocated but the uplift is 2/.test(w)));
  assert.equal(d.managementEnds, "2055-03-01");
});

test("bng: monitoring reports from the management start, done ones dropped, overdue flagged, in the calendar", async () => {
  const sched = N.monitoringSchedule(site, { bngMonitoringYears: "1,2,5" });
  assert.deepEqual(sched.map((r) => r.date), ["2026-03-01", "2027-03-01", "2030-03-01"]);
  assert.ok(sched.every((r) => !r.done));
  const own = N.monitoringSchedule({ ...site, monitoringYears: "3", lastMonitoringReport: "2026-04-01" }, { bngMonitoringYears: "1,2" });
  assert.deepEqual(own.map((r) => r.date), ["2028-03-01"]);

  const ctx = fakeCtx("2026-12-23", { bngSites: [site], parcels });
  const d = await E.REGISTERS.bngSites.derive(site, ctx);
  assert.ok(d._flag.includes("Report overdue"));
  assert.equal(d.nextMonitoring, "2026-03-01");

  const items = await NC.obligations(ctx);
  const reports = items.filter((o) => /monitoring report/.test(o.title));
  assert.equal(reports.length, 8);
  assert.equal(reports[0].date, "2026-03-01");
  assert.deepEqual(reports[0].ref, { reg: "bngSites", id: "NCB-1" });
  assert.ok(items.some((o) => o.date === "2055-03-01" && /30-year/.test(o.title)));

  const sent = { ...site, lastMonitoringReport: "2026-03-10" };
  const later = await NC.obligations(fakeCtx("2026-12-23", { bngSites: [sent], parcels }));
  assert.equal(later.filter((o) => /monitoring report/.test(o.title)).length, 7);
});

// ---------------------------------------------------------------------------
// Scheme options
// ---------------------------------------------------------------------------

const csGrant = { id: "GR-CS", title: "Witherslack CS", agreementNumber: "CS-1234", scheme: "cs-mid-tier", status: "active", starts: "2022-01-01", ends: "2026-12-31", annualPayment: 1000000 };
const sfiGrant = { id: "GR-SFI", title: "SFI 2024", scheme: "sfi", status: "active", starts: "2024-07-01", ends: "2027-06-30", annualPayment: 300000 };
const options = [
  { id: "O1", grant: "GR-CS", optionCode: "GS6", quantity: 5, unit: "ha", annualRate: 18200, parcels: ["LP-C"] }, // £910
  { id: "O2", grant: "GR-CS", optionCode: "BE3", quantity: 1000, unit: "m", annualRate: 1090, parcels: ["SD4382 1004"] }, // £10,900? see below
  { id: "O3", grant: "GR-SFI", optionCode: "CSAM1", quantity: 1, unit: "item", annualRate: 300000, parcels: ["LP-D"], ends: "2027-06-30" },
];

test("scheme options: annual amounts and reconciliation with a variance warning", () => {
  assert.equal(N.optionAnnual(options[0]), 91000);
  assert.equal(N.optionAnnual(options[1]), 1090000);
  assert.equal(N.optionAnnual({ quantity: 2.5, annualRate: 333 }), 833);
  const r = N.reconcile(csGrant, options.slice(0, 2), { schemeTolerancePct: 1 }, "2026-12-23");
  assert.equal(r.optionsTotal, 1181000);
  assert.equal(r.variance, 181000);
  assert.equal(r.ok, false);
  assert.match(r.warning, /over by £1,810.00/);
  // Within 1%: fine.
  const close = N.reconcile({ ...csGrant, annualPayment: 1175000 }, options.slice(0, 2), { schemeTolerancePct: 1 }, "2026-12-23");
  assert.equal(close.ok, true);
  // Options not running today do not count; with none running nothing is compared.
  const ended = N.reconcile(csGrant, [{ ...options[0], ends: "2025-12-31" }], { schemeTolerancePct: 1 }, "2026-12-23");
  assert.equal(ended.running, 0);
  assert.equal(ended.variance, null);
  assert.equal(ended.ok, true);
});

test("scheme income by year: options pro rata, agreement total where none, other schemes left out", () => {
  const fipl = { id: "GR-F", title: "FiPL", scheme: "fipl", status: "pending", starts: "2027-01-01", ends: "2027-12-31", annualPayment: 50000 };
  const rhi = { id: "GR-R", title: "RHI", scheme: "rhi", status: "active", starts: "2020-01-01", ends: "2030-12-31", annualPayment: 999900 };
  const rows2027 = N.schemeIncome([csGrant, sfiGrant, fipl, rhi], options, 2027);
  // The CS agreement ended in 2026; SFI runs to 30 June 2027 (181 of 365 days).
  assert.deepEqual(rows2027.map((r) => [r.id, r.basis, r.amount]), [["GR-SFI", "options", Math.round((300000 * 181) / 365)], ["GR-F", "agreement", 50000]]);
  const rows2026 = N.schemeIncome([csGrant], options, 2026);
  assert.equal(rows2026[0].amount, 1181000);
  assert.equal(N.amountInYear(36500, "2028-01-01", null, 2028), 36500);
  assert.equal(N.amountInYear(36600, "2028-12-31", null, 2028), 100);
  assert.equal(N.amountInYear(36500, null, "2026-12-31", 2027), 0);
});

test("cliff edges and replacement planning: what ends when, and the parcels left with nothing", () => {
  const edges = N.cliffEdges([csGrant, sfiGrant], options, parcels, "2026-12-23", 24);
  assert.deepEqual(edges.map((e) => [e.date, e.grant, e.annual, e.hectares, e.wholeAgreement]), [
    ["2026-12-31", "GR-CS", 1181000, 9, true],
    ["2027-06-30", "GR-SFI", 300000, 4, true],
  ]);
  assert.equal(edges[0].followedOn, false);
  const follow = { id: "GR-NEW", title: "CS renewal", status: "pending", replaces: "GR-CS", starts: "2027-01-01", ends: "2031-12-31" };
  assert.equal(N.cliffEdges([csGrant, sfiGrant, follow], options, parcels, "2026-12-23", 24)[0].followedOn, true);
  // Outside a 3-month horizon the SFI end is not shown.
  assert.equal(N.cliffEdges([csGrant, sfiGrant], options, parcels, "2026-12-23", 3).length, 1);

  const plan = N.replacementPlanning([csGrant, sfiGrant], options, parcels, "2026-12-23", 24);
  assert.deepEqual(plan.parcels.map((p) => [p.id, p.ends, p.hectares]), [["LP-C", "2026-12-31", 5], ["LP-D", "2027-06-30", 4]]);
  assert.equal(plan.hectares, 9);
  // A new option on Beck Field running past the horizon keeps it in agreement.
  const newGrant = { ...follow, status: "active" };
  const more = options.concat([{ id: "O4", grant: "GR-NEW", optionCode: "GS4", quantity: 4, unit: "ha", annualRate: 10000, parcels: ["LP-D"] }]);
  const plan2 = N.replacementPlanning([csGrant, sfiGrant, newGrant], more, parcels, "2026-12-23", 24);
  assert.deepEqual(plan2.parcels.map((p) => p.id), ["LP-C"]);
  const bad = N.replacementPlanning([csGrant], [{ ...options[0], parcels: ["SD0000 0000"] }], parcels, "2026-12-23", 24);
  assert.deepEqual(bad.unmatched, ["SD0000 0000"]);
});

test("scheme option record: annual amount, totals warning and too many hectares", async () => {
  const o = { ...options[0], quantity: 6 };
  const ctx = fakeCtx("2026-06-01", { grants: [csGrant], schemeOptions: [o, options[1]], parcels });
  const d = await E.REGISTERS.schemeOptions.derive(o, ctx);
  assert.equal(d.annualAmount, 109200);
  assert.equal(d.effectiveEnds, "2026-12-31");
  assert.equal(d._flag, "Totals differ");
  assert.ok(d._warnings.some((w) => /6 ha claimed on parcels measuring 5 ha/.test(w)));
});

// ---------------------------------------------------------------------------
// Timber
// ---------------------------------------------------------------------------

test("timber: price blend, growth by yield class, thinning share and felling, licence warnings", async () => {
  const v = PRICED.values;
  const blend = N.blendedPrice({ sawlogPct: 50, firewoodPct: 20 }, v);
  // 50% at £40 + 20% at £25 + 30% at £15 = £29.50.
  assert.equal(blend.perM3, 2950);
  assert.equal(blend.roundwoodPct, 30);
  const dflt = N.blendedPrice({}, v);
  assert.equal(dflt.sawlogPct, 40);
  assert.equal(dflt.firewoodPct, 30);
  assert.deepEqual(N.blendedPrice({ sawlogPct: 100 }, N.resolveRates(null).values).missing, ["timberSawlogPrice"]);

  const t = { id: "NCT-1", compartment: "18", species: "Sitka spruce", area: 10, yieldClass: 14, standingVolume: 2000, surveyDate: "2025-10-01", thinningYear: 2027, thinningPct: 25, fellingYear: 2030, sawlogPct: 50, firewoodPct: 20 };
  const f = N.timberForecast(t, 10, v, "2026-12-23", 2035);
  // 2026: 2140. 2027: 2280, thin 570, leaves 1710. 2028 1850, 2029 1990, 2030 2130 felled.
  assert.equal(f.standingNow, 2140);
  assert.deepEqual(f.events.map((e) => [e.year, e.kind, e.volume, e.value]), [[2027, "thinning", 570, 570 * 2950], [2030, "felling", 2130, 2130 * 2950]]);
  // Repeat thinnings every five years, no felling within the horizon.
  const r = N.timberForecast({ ...t, fellingYear: null, thinningEvery: 5 }, 10, v, "2026-12-23", 2037);
  assert.deepEqual(r.events.map((e) => e.year), [2027, 2032, 2037]);

  const ctx = fakeCtx("2026-12-23", { timberInventory: [t], parcels });
  const d = await E.REGISTERS.timberInventory.derive(t, ctx);
  assert.equal(d._flag, "Licence needed");
  assert.equal(d.nextOperation, "Thinning 2027, 570 m3");
  const items = await NC.obligations(ctx);
  assert.ok(items.some((o) => o.date === "2026-07-01" && /Felling licence needed/.test(o.title)));
  const licensed = { ...t, licenceRef: "FL-001", licenceExpires: "2027-03-31" };
  const d2 = await E.REGISTERS.timberInventory.derive(licensed, fakeCtx("2026-12-23", { timberInventory: [licensed], parcels }));
  assert.ok(d2._warnings.some((w) => /expires on 2027-03-31, before the work planned for 2027/.test(w)));
});

// ---------------------------------------------------------------------------
// The ten-year table
// ---------------------------------------------------------------------------

test("income table: four lines by year, estimate against recorded, feasibility left out, missing rates named", async () => {
  const proj = { id: "NCC-1", name: "High Wood", scheme: "wcc", status: "validated", speciesGroup: "broadleaf", parcels: ["LP-B"], plantingYear: 2020, startDate: "2020-01-01", lastVerificationDate: "2025-05-01" };
  const feas = { id: "NCC-2", name: "Moss idea", scheme: "peatland", status: "feasibility", hectares: 10, startDate: "2027-01-01" };
  const units = [{ id: "U1", project: "NCC-1", unitType: "wcu", quantity: 100, sold: 100, pricePerUnit: 2000, saleDate: "2026-03-01" }];
  const t = { id: "NCT-1", compartment: "18", species: "Larch", area: 10, yieldClass: 10, standingVolume: 1000, surveyDate: "2026-01-01", fellingYear: 2028 };
  const data = { carbonProjects: [proj, feas], carbonUnits: units, bngSites: [site], bngAllocations: [], schemeOptions: options, timberInventory: [t], grants: [csGrant, sfiGrant], parcels };
  const page = await N.natcapPage({}, fakeCtx("2026-12-23", data));
  assert.equal(page.years.length, 10);
  assert.equal(page.years[0].year, 2026);
  const y26 = page.years[0];
  assert.equal(y26.carbon, 200000);
  assert.equal(y26.schemes, 1181000 + 300000);
  assert.equal(y26.recorded, y26.total);
  const y28 = page.years[2];
  // BNG: 15.5 area units at £20,000 and 2 hedgerow units at £30,000, all unsold, in 2028.
  assert.equal(y28.bng, 31000000 + 6000000);
  // Timber felled in 2028: 1000 + 2 years at 100 m3 = 1200 m3 at the default blend.
  const perM3 = 0.4 * 4000 + 0.3 * 2500 + 0.3 * 1500;
  assert.equal(y28.timber, Math.round(1200 * perM3));
  assert.equal(y28.estimate, y28.bng + y28.timber);
  for (const y of page.years) assert.equal(y.total, y.carbon + y.bng + y.schemes + y.timber);
  // The verification in 2035 is priced; feasibility is listed but not counted.
  assert.ok(page.years[9].carbon > 0);
  assert.equal(page.notCounted.length, 1);
  assert.equal(page.notCounted[0].id, "NCC-2");
  assert.deepEqual(page.missingRates, []);
  assert.equal(page.reconciliation.find((r) => r.grant === "GR-CS").ok, false);
  const ps = page.parcelsByScheme.find((x) => x.reg === "grants" && x.id === "GR-CS");
  assert.deepEqual(ps.parcels.map((p) => p.id), ["LP-C", "LP-D"]);

  // With no prices set the same registers name what is missing.
  const bare = await N.natcapPage({}, fakeCtx("2026-12-23", data, N.resolveRates(null)));
  const keys = bare.missingRates.map((m) => m.key).sort();
  assert.deepEqual(keys, ["bngAreaPrice", "bngHedgerowPrice", "carbonWcuPrice", "timberFirewoodPrice", "timberRoundwoodPrice", "timberSawlogPrice"]);
  assert.equal(bare.years[2].timber, 0);
});

// ---------------------------------------------------------------------------
// Routes and permissions
// ---------------------------------------------------------------------------

let owner;
test.before(async () => { owner = await H.signIn(); });
const api = (r, opts = {}) => H.estate(r, { ...opts, cookie: opts.cookie || owner });

let n = 0;
async function member(permissions) {
  n += 1;
  const email = `natcap${n}@example.com`;
  const res = await H.call(admin, { method: "POST", query: { r: "users" }, cookie: owner, body: { name: `Natcap ${n}`, email, password: "member-password-1", permissions } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return H.signIn(email, "member-password-1");
}

test("routes: registers through the generic routes, rates saved with source, the page and natcapfor", async () => {
  const p = await api("item", { method: "POST", query: { reg: "parcels" }, body: { name: "Route Meadow", parcelId: "SD1111 2222", hectaresStated: 3 } });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const g = await api("item", { method: "POST", query: { reg: "grants" }, body: { title: "Route CS", scheme: "cs-mid-tier", status: "active", starts: "2024-01-01", ends: "2028-12-31", annualPayment: 60000 } });
  const grantId = g.body.record.id;
  const o = await api("item", { method: "POST", query: { reg: "schemeOptions" }, body: { grant: grantId, optionCode: "GS2", quantity: 3, unit: "ha", annualRate: 20000, parcels: "SD1111 2222" } });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.match(o.body.record.id, /^NCO-/);

  const item = await api("item", { query: { reg: "schemeOptions", id: o.body.record.id } });
  assert.equal(item.body.record.annualAmount, 60000);
  assert.equal(item.body.related.reconciliation.ok, true);

  const before = await api("natcaprates");
  assert.equal(before.body.confirmed, 0);
  const bad = await api("natcaprates", { method: "POST", body: { key: "timberSawlogPrice", value: 4000 } });
  assert.equal(bad.status, 400);
  const saved = await api("natcaprates", { method: "POST", body: { key: "timberSawlogPrice", value: 4000, source: "Merchant quote", asOf: "2026-11-30" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const after = await api("natcaprates");
  const line = after.body.rates.find((r) => r.key === "timberSawlogPrice");
  assert.equal(line.value, 4000);
  assert.equal(line.source, "Merchant quote");
  assert.equal(line.by, "owner@example.com");

  const page = await api("natcap");
  assert.equal(page.status, 200, JSON.stringify(page.body));
  assert.equal(page.body.years.length, 10);
  assert.ok(page.body.reconciliation.some((r) => r.grant === grantId && r.ok));

  const forParcel = await api("natcapfor", { query: { reg: "parcels", id: p.body.record.id } });
  assert.equal(forParcel.body.options[0].optionCode, "GS2");
  const forGrant = await api("natcapfor", { query: { reg: "grants", id: grantId } });
  assert.equal(forGrant.body.options.length, 1);
  assert.equal(forGrant.body.reconciliation.optionsTotal, 60000);

  const sum = await api("summary");
  assert.ok(sum.body.natcap && !sum.body.natcap.error, JSON.stringify(sum.body.natcap));
});

test("permissions: grants view reads natural capital but cannot change rates; land only sees nothing", async () => {
  const viewer = await member({ grants: "view" });
  assert.equal((await api("natcap", { cookie: viewer })).status, 200);
  assert.equal((await api("list", { cookie: viewer, query: { reg: "timberInventory" } })).status, 200);
  const no = await api("natcaprates", { cookie: viewer, method: "POST", body: { key: "carbonWcuPrice", value: 1, source: "x" } });
  assert.equal(no.status, 403);
  const editor = await member({ grants: "edit" });
  assert.equal((await api("natcaprates", { cookie: editor, method: "POST", body: { key: "carbonWcuPrice", value: 2600, source: "Broker", asOf: "2026-12-01" } })).status, 200);
  const landOnly = await member({ land: "edit" });
  assert.equal((await api("natcap", { cookie: landOnly })).status, 403);
  assert.equal((await api("list", { cookie: landOnly, query: { reg: "carbonProjects" } })).status, 403);
});
