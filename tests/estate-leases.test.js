// Lease schedule: lease events for each kind of letting, WAULT, income by
// year, the schedule routes with their filters and flags, and the lease terms
// added to the tenancies register.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../api/_lib/estate/core");
const E = require("../api/_lib/estate");
const L = require("../api/_lib/estate/leases");

const TODAY = "2026-12-20";

function fakeCtx(data, today = TODAY) {
  return { today, registers: E.REGISTERS, load: (n) => Promise.resolve(data[n] || []), forget() {} };
}
function make(regName, input) {
  return core.create(E.REGISTERS[regName], input, { by: "test" });
}
const ofType = (events, type) => events.filter((e) => e.type === type).map((e) => e.date);

test("lease terms fields and their validation", () => {
  const ten = E.REGISTERS.tenancies;
  const key = (k) => ten.fields.find((f) => f.key === k);
  for (const k of ["reviewCycleYears", "reviewBasis", "firstReviewDate", "breakDates", "termYears", "repairing", "serviceCharge", "insuranceRent", "rentDeposit", "guarantor", "permittedUse",
    "breakNoticeMonths", "breakParty", "upwardOnly", "indexBase", "turnoverPercent", "s25Served", "s26Received", "contractedOutConfirmed"]) {
    assert.ok(key(k), k);
    assert.equal(key(k).group, "Lease terms", k);
  }
  const values = (f) => f.options.map((o) => o[0]);
  assert.deepEqual(values(key("reviewBasis")), ["open-market-upward-only", "open-market", "rpi", "cpi", "fixed-steps", "turnover", "statutory", "none"]);
  assert.deepEqual(values(key("repairing")), ["fri", "iri", "internal", "landlord", "other"]);
  assert.deepEqual(values(key("breakParty")), ["landlord", "tenant", "mutual"]);
  assert.match(key("contractedOutConfirmed").help, /warning notice and the tenant's declaration/);

  const base = { property: "PR-1", tenant: "Unit 4", tenancyType: "business-1954-out", startDate: "2024-01-01", termYears: 6 };
  assert.throws(() => make("tenancies", { ...base, firstReviewDate: "2023-06-01" }), /first review date must be after the start/);
  assert.throws(() => make("tenancies", { ...base, breakDates: ["not a date"] }), /must be a date/);
  assert.throws(() => make("tenancies", { ...base, breakDates: ["2031-01-01"] }), /after the end of the term \(2029-12-31\)/);
  assert.throws(() => make("tenancies", { ...base, breakDates: ["2023-01-01"] }), /not after the start/);
  const ok = make("tenancies", { ...base, breakDates: ["2027-01-01", "2026-01-01", "2027-01-01"] });
  assert.deepEqual(ok.breakDates, ["2026-01-01", "2027-01-01"]);
  // Records with none of the new fields still save as before.
  assert.ok(make("tenancies", { property: "PR-1", tenant: "Plain" }).id);
});

test("events: 5 year open market reviews, break with notice, expiry", () => {
  const t = { id: "TN-A", tenant: "Workshop", tenancyType: "business-1954-out", rent: 600000, startDate: "2022-04-01", termYears: 15,
    reviewCycleYears: 5, reviewBasis: "open-market-upward-only", breakDates: ["2032-04-01"], breakNoticeMonths: 6, breakParty: "tenant" };
  const ev = L.leaseEvents(t, TODAY, 20);
  assert.deepEqual(ofType(ev, "review"), ["2027-04-01", "2032-04-01"]);
  assert.deepEqual(ofType(ev, "expiry"), ["2037-03-31"]);
  assert.deepEqual(ofType(ev, "break"), ["2032-04-01"]);
  assert.deepEqual(ofType(ev, "break-notice"), ["2031-10-01"]);
  assert.match(ev.find((e) => e.type === "review").note, /Open market, upward only/);
  assert.match(ev.find((e) => e.type === "expiry").note, /no right to a new lease/);
  assert.equal(ofType(ev, "s25-window-opens").length, 0);
  // Horizon cuts later events off.
  assert.deepEqual(ofType(L.leaseEvents(t, TODAY, 5), "review"), ["2027-04-01"]);
  assert.equal(L.nextReview(t, TODAY), "2027-04-01");
  assert.equal(L.lastReview(t, TODAY), null);
  assert.equal(L.unexpiredYears(t, TODAY), Math.round((core.daysBetween(TODAY, "2037-03-31") / 365.25) * 100) / 100);
  assert.equal(L.unexpiredYears(t, TODAY, true), Math.round((core.daysBetween(TODAY, "2032-04-01") / 365.25) * 100) / 100);
  // A first review date moves the cycle.
  assert.deepEqual(ofType(L.leaseEvents({ ...t, firstReviewDate: "2025-06-24" }, TODAY, 20), "review"), ["2025-06-24", "2030-06-24", "2035-06-24"]);
});

test("events: FBT statutory 3 year review with the 12 to 24 month notice window", () => {
  const t = { id: "TN-F", tenant: "Farmer", tenancyType: "fbt", rent: 1500000, startDate: "2021-03-25", endDate: "2031-03-24" };
  const ev = L.leaseEvents(t, TODAY, 10);
  assert.deepEqual(ofType(ev, "review"), ["2024-03-25", "2027-03-25", "2030-03-25"]);
  assert.deepEqual(ofType(ev, "review-notice-deadline"), ["2023-03-25", "2026-03-25", "2029-03-25"]);
  assert.deepEqual(ofType(ev, "review-notice-window-opens"), ["2022-03-26", "2025-03-26", "2028-03-26"]);
  assert.match(ev.find((e) => e.type === "review-notice-deadline").note, /at least 12 months.*ATA 1995 s\.10/);
  assert.match(ev.find((e) => e.type === "expiry").note, /year to year/);
  // A lease cycle overrides 3 years; index-linked rent excludes the statutory notices.
  assert.deepEqual(ofType(L.leaseEvents({ ...t, reviewCycleYears: 5 }, TODAY, 10), "review"), ["2026-03-25"]);
  const cpi = L.leaseEvents({ ...t, reviewBasis: "cpi", reviewCycleYears: 1, indexBase: "CPI Jan 2024" }, TODAY, 10);
  assert.equal(ofType(cpi, "review-notice-deadline").length, 0);
  assert.match(cpi.find((e) => e.type === "review").note, /CPI, base CPI Jan 2024/);
  assert.equal(L.nextReview(t, TODAY), "2027-03-25");
  assert.equal(L.lastReview(t, TODAY), "2024-03-25");
});

test("events: 1986 Act arbitration review with 12 months' demand, no expiry", () => {
  const t = { id: "TN-H", tenant: "Old Farm", tenancyType: "ahah-1986", rent: 2000000, startDate: "1979-02-02", endDate: "1990-02-01", reviewBasis: "statutory" };
  const ev = L.leaseEvents(t, TODAY, 6);
  const future = ofType(ev, "review").filter((d) => d >= TODAY);
  assert.deepEqual(future, ["2027-02-02", "2030-02-02"]);
  assert.ok(ofType(ev, "review-notice-deadline").includes("2026-02-02"));
  assert.match(ev.find((e) => e.type === "review-notice-deadline").note, /demand for arbitration.*AHA 1986 s\.12/);
  assert.equal(ofType(ev, "expiry").length, 0);
  assert.equal(L.unexpiredYears(t, TODAY), null);
});

test("events: 1954 protected lease section 25 window", () => {
  const t = { id: "TN-S", tenant: "School", tenancyType: "business-1954-protected", rent: 9000000, startDate: "2018-09-01", endDate: "2028-08-31", reviewCycleYears: 5 };
  const ev = L.leaseEvents(t, TODAY, 10);
  assert.deepEqual(ofType(ev, "s25-window-opens"), ["2027-08-31"]);
  assert.deepEqual(ofType(ev, "s25-window-closes"), ["2028-02-29"]);
  assert.match(ev.find((e) => e.type === "s25-window-opens").note, /section 25 notice.*section 26 request/);
  assert.match(ev.find((e) => e.type === "expiry").note, /stay on/);
  assert.deepEqual(ofType(ev, "review"), ["2023-09-01"]);
  // Sorted by date.
  assert.deepEqual(ev.map((e) => e.date), ev.map((e) => e.date).slice().sort());
});

test("WAULT is weighted by passing rent and leaves out leases with no end", () => {
  const today = "2027-01-01";
  const a = { tenancyType: "business-1954-out", rent: 300000, startDate: "2026-01-01", endDate: "2037-01-01", breakDates: ["2032-01-01"] }; // 10 years, 5 to break
  const b = { tenancyType: "business-1954-out", rent: 100000, startDate: "2026-01-01", endDate: "2029-01-01" }; // 2 years
  const c = { tenancyType: "ahah-1986", rent: 500000, startDate: "1980-01-01" }; // no end
  const d = { tenancyType: "licence", rent: 0, startDate: "2026-01-01", endDate: "2030-01-01" }; // no rent
  const w = L.wault([a, b, c, d], today);
  const ya = L.unexpiredYears(a, today);
  const yb = L.unexpiredYears(b, today);
  assert.equal(w.years, Math.round(((ya * 300000 + yb * 100000) / 400000) * 100) / 100);
  assert.ok(Math.abs(w.years - 8) < 0.02);
  assert.equal(w.weighting, "passing rent");
  assert.equal(w.counted, 2);
  assert.equal(w.rentCounted, 400000);
  assert.deepEqual(w.noEnd, { count: 1, rent: 500000 });
  assert.equal(w.noRent.count, 1);
  const wb = L.wault([a, b, c], today, { toBreak: true });
  assert.ok(Math.abs(wb.years - 4.25) < 0.02);
  assert.equal(L.wault([c], today).years, null);
});

test("income by year is pro rata by days to expiry", () => {
  const t = { id: "TN-1", tenant: "Ends mid year", rent: 365000, startDate: "2025-07-01", endDate: "2027-06-30", reviewBasis: "fixed-steps" };
  const open = { id: "TN-2", tenant: "No end", rent: 100000, startDate: "2020-01-01" };
  const inc = L.incomeByYear([t, open], 2026, 3);
  assert.deepEqual(inc.years.map((y) => y.year), [2026, 2027, 2028]);
  assert.equal(inc.years[0].rent, 365000 + 100000);
  assert.equal(inc.years[1].rent, Math.round((365000 * 181) / 365) + 100000);
  assert.equal(inc.years[2].rent, 100000);
  assert.deepEqual(inc.years[1].ending.map((e) => e.date), ["2027-06-30"]);
  assert.equal(inc.fixedSteps.length, 1);
  assert.match(inc.fixedSteps[0].note, /review dates only/);
  // A lease starting part way through a year.
  const late = L.incomeByYear([{ id: "x", rent: 366000, startDate: "2028-07-01", endDate: "2040-01-01" }], 2028, 1);
  assert.equal(late.years[0].rent, Math.round((366000 * 184) / 366));
});

test("schedule routes: scopes, flags, totals, timeline, CSV, record events", async () => {
  const owner = await H.signIn();
  const post = (reg, body) => H.estate("item", { method: "POST", query: { reg }, body, cookie: owner }).then((r) => {
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.record;
  });
  const now = require("../assets/js/stays").today();
  const yr = Number(now.slice(0, 4));
  const unit = await post("properties", { name: "Lease Unit 7", kind: "commercial", acres: 0.5 });
  const farm = await post("properties", { name: "Lease Farm", kind: "farm", acres: 200 });
  const moor = await post("properties", { name: "Lease Stalking", kind: "sporting" });
  const cottage = await post("properties", { name: "Lease Cottage", kind: "dwelling" });

  const shop = await post("tenancies", { property: unit.id, tenant: "Lease Potter", tenancyType: "business-1954-out", status: "current", rent: 480000,
    startDate: `${yr - 2}-01-01`, termYears: 6, reviewCycleYears: 3, reviewBasis: "open-market-upward-only", repairing: "iri", rentDeposit: 120000 });
  const expired = await post("tenancies", { property: unit.id, tenant: "Lease Holdover", tenancyType: "business-1954-protected", status: "holding-over", rent: 600000,
    startDate: `${yr - 10}-01-01`, endDate: `${yr - 1}-12-31`, leaseUrl: "https://example.com/lease.pdf" });
  const fbt = await post("tenancies", { property: farm.id, tenant: "Lease Farmer", tenancyType: "fbt", status: "current", rent: 2000000, startDate: `${yr - 1}-03-25`, endDate: `${yr + 9}-03-24` });
  await post("tenancies", { property: moor.id, tenant: "Lease Stalker", tenancyType: "licence", status: "current", rent: 150000, startDate: `${yr}-01-01` });
  await post("tenancies", { property: cottage.id, tenant: "Lease Lodger", tenancyType: "licence", status: "current", rent: 100 });
  await post("tenancies", { property: unit.id, tenant: "Lease Gone", tenancyType: "business-1954-out", status: "ended", rent: 100 });

  const all = await H.estate("leaseschedule", { cookie: owner });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  const tenants = all.body.rows.map((r) => r.tenant);
  for (const n of ["Lease Potter", "Lease Holdover", "Lease Farmer", "Lease Stalker"]) assert.ok(tenants.includes(n), n);
  assert.ok(!tenants.includes("Lease Lodger"), "licence on a dwelling is residential");
  assert.ok(!tenants.includes("Lease Gone"), "ended lets are left off");

  const row = (n) => all.body.rows.find((r) => r.tenant === n);
  const flags = (n) => row(n).flags.map((f) => f.key);
  assert.ok(flags("Lease Potter").includes("contracted-out"));
  assert.ok(flags("Lease Potter").includes("no-lease"));
  assert.ok(flags("Lease Holdover").includes("holding-over"));
  assert.ok(flags("Lease Holdover").includes("s25-open"));
  assert.ok(!flags("Lease Holdover").includes("no-lease"));
  assert.equal(row("Lease Holdover").unexpired, 0);
  assert.equal(row("Lease Potter").end, `${yr + 3}-12-31`);
  assert.equal(row("Lease Potter").endFromTerm, true);
  assert.equal(row("Lease Potter").nextReview, `${yr + 1}-01-01`);
  assert.equal(row("Lease Potter").status1954, "Contracted out, evidence not confirmed");
  assert.equal(row("Lease Farmer").rentPerAcre, 10000);
  assert.equal(row("Lease Farmer").reviewCycleYears, 3);
  assert.equal(row("Lease Stalker").scope, "sporting");
  assert.ok(all.body.totals.rent >= 480000 + 600000 + 2000000 + 150000);
  assert.equal(all.body.totals.wault.weighting, "passing rent");
  assert.ok(all.body.totals.wault.noEnd.count >= 1);
  assert.ok(all.body.byType.some((g) => g.key === "fbt"));
  assert.ok(all.body.byKind.some((g) => g.key === "commercial"));
  assert.equal(all.body.income.years.length, 10);

  const com = await H.estate("leaseschedule", { query: { scope: "commercial" }, cookie: owner });
  assert.ok(com.body.rows.length >= 2 && com.body.rows.every((r) => r.scope === "commercial"));
  const ag = await H.estate("leaseschedule", { query: { scope: "agricultural" }, cookie: owner });
  assert.ok(ag.body.rows.every((r) => ["fbt", "ahah-1986"].includes(r.tenancyType)));
  const bad = await H.estate("leaseschedule", { query: { scope: "houses" }, cookie: owner });
  assert.equal(bad.status, 400);

  const tl = await H.estate("leasetimeline", { query: { years: 10 }, cookie: owner });
  assert.equal(tl.status, 200);
  assert.equal(tl.body.from, `${yr}-01-01`);
  const farmLine = tl.body.rows.find((r) => r.id === fbt.id);
  assert.ok(farmLine.events.some((e) => e.type === "review-notice-deadline"));
  assert.ok(farmLine.events.every((e) => e.date >= tl.body.from && e.date <= tl.body.to));

  const csv = await H.estate("leasecsv", { query: { scope: "commercial" }, cookie: owner });
  assert.match(csv.headers["content-type"], /text\/csv/);
  assert.match(csv.text, /Lease Unit 7,commercial,commercial,Lease Potter/);
  assert.match(csv.text, /4800\.00/);

  const ev = await H.estate("leaseevents", { query: { tenancy: shop.id }, cookie: owner });
  assert.equal(ev.status, 200);
  assert.ok(ev.body.events.length >= 1 && ev.body.events.length <= 10);
  assert.ok(ev.body.events.every((e) => e.date >= now && e.label));

  const summary = await H.estate("summary", { cookie: owner });
  assert.ok(summary.body.leases.lets >= 4);
  assert.ok(summary.body.leases.holdingOver >= 1);
  void expired;
});

test("obligations: lease events with notes, without repeating the properties calendar", async () => {
  const p = make("properties", { name: "Halecat Unit 2", kind: "commercial" });
  const f = make("properties", { name: "High Farm", kind: "farm" });
  const school = make("tenancies", { property: p.id, tenant: "Test School", tenancyType: "business-1954-protected", status: "current", rent: 100, startDate: "2018-01-01", termYears: 10, reviewCycleYears: 5 });
  const fbt = make("tenancies", { property: f.id, tenant: "Test Farmer", tenancyType: "fbt", status: "current", rent: 100, startDate: "2025-03-25", endDate: "2035-03-24" });
  const unit = make("tenancies", { property: p.id, tenant: "Test Maker", tenancyType: "business-1954-out", status: "current", rent: 100, startDate: "2024-06-24", endDate: "2034-06-23", reviewCycleYears: 3, reviewDate: "2027-06-24", breakDates: ["2029-06-24"], breakNoticeMonths: 6, breakParty: "mutual" });
  const items = await L.obligations(fakeCtx({ properties: [p, f], tenancies: [school, fbt, unit] }));
  const find = (re) => items.filter((o) => re.test(o.title));
  // The school's end comes from its term, so the s.25 window is ours to show.
  assert.equal(find(/Section 25 window opens: Test School/)[0].date, "2026-12-31");
  assert.equal(find(/Section 25 window closes: Test School/)[0].date, "2027-06-30");
  assert.match(find(/Lease expiry: Test School/)[0].note, /1954 Act/);
  assert.equal(find(/Review notice deadline: Test Farmer/)[0].date, "2027-03-25");
  assert.equal(find(/Rent review: Test Farmer/)[0].date, "2028-03-25");
  assert.equal(find(/Last day for break notice: Test Maker/)[0].date, "2028-12-24");
  assert.ok(find(/Break date: Test Maker/).length === 1);
  // The recorded review date is already in the properties calendar.
  assert.ok(!find(/Rent review: Test Maker/).some((o) => o.date === "2027-06-24"));
  assert.ok(items.every((o) => o.kind === "lettings" && o.date >= TODAY && o.note && o.ref.reg === "tenancies"));
});
