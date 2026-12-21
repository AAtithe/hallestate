// Rent reviews: rules by tenancy type, earliest start dates (section 13, FBT,
// 1986 Act, regulated), bulk proposals, checks, applying a review, calendar
// and overview.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../api/_lib/estate/core");
const E = require("../api/_lib/estate");
const R = require("../api/_lib/estate/rentreview");
const notices = require("../api/_lib/estate/notices");
const { today: todayIso } = require("../assets/js/stays");

const TODAY = "2026-12-20";

function fakeCtx(data, today = TODAY) {
  return { today, registers: E.REGISTERS, load: (n) => Promise.resolve(data[n] || []), forget() {} };
}
function make(regName, input) {
  return core.create(E.REGISTERS[regName], input, { by: "test" });
}
function tenancy(input) {
  return make("tenancies", { property: "PR-1", tenant: "A Tenant", status: "current", rentFrequency: "monthly", ...input });
}

test("a rule for every tenancy type, with the statute and who decides", () => {
  const types = E.REGISTERS.tenancies.fields.find((f) => f.key === "tenancyType").options.map((o) => o[0]);
  for (const t of types) {
    const r = R.ruleFor(t);
    assert.ok(r && r.how && r.statute && r.interval && r.notice && r.decides && r.explain, t);
  }
  assert.equal(R.ruleFor("ast").key, "section13");
  assert.equal(R.ruleFor("periodic").key, "section13");
  assert.match(R.ruleFor("ast").explain, /Form 4A/);
  assert.match(R.ruleFor("ast").explain, /cannot set it above/);
  assert.equal(R.ruleFor("regulated").key, "fair-rent");
  assert.match(R.ruleFor("regulated").statute, /Maximum Fair Rent\) Order 1999/);
  assert.equal(R.ruleFor("fbt").key, "fbt");
  assert.match(R.ruleFor("fbt").explain, /check the lease/);
  assert.equal(R.ruleFor("ahah-1986").key, "ahah");
  assert.equal(R.ruleFor("business-1954-protected").key, "business");
  assert.equal(R.ruleFor("licence").key, "licence");
  assert.match(R.ruleFor("service").explain, /half the market rent/);
  assert.equal(R.eligibility(tenancy({ tenancyType: "family-use" }), TODAY).status, "not-applicable");
  assert.equal(R.eligibility(tenancy({ tenancyType: "other" }), TODAY).status, "check-lease");
});

test("section 13: reuses the notice rules, 52 weeks since the last increase and two months' notice", () => {
  // Last increase long ago: two months from today, then the next rent day.
  const old = tenancy({ tenancyType: "ast", rent: 900000, startDate: "2019-04-01", lastIncrease: "2024-04-01" });
  const e = R.eligibility(old, TODAY);
  assert.equal(e.status, "can-increase-now");
  const s13 = notices.section13Dates(old, TODAY);
  assert.equal(s13.earliest, "2027-02-20");
  assert.equal(e.earliestStart, notices.nextPeriodDate(old, s13.earliest));
  assert.equal(e.earliestStart, "2027-03-01");

  // Increased in June 2026: not before 52 weeks later.
  const recent = tenancy({ tenancyType: "periodic", rent: 900000, startDate: "2019-04-15", lastIncrease: "2026-06-15" });
  const r = R.eligibility(recent, TODAY);
  assert.equal(r.status, "not-yet");
  assert.equal(r.earliestStart, "2027-06-15");
  assert.equal(r.windowOpens, "2027-04-15");
  assert.match(r.notes[0], /52 weeks/);
});

test("FBT: three years since the last increase, notice 12 to 24 months before the review date", () => {
  const t = tenancy({ tenancyType: "fbt", rent: 2000000, startDate: "2020-03-25", rentFrequency: "half-yearly" });
  const e = R.eligibility(t, TODAY);
  // 2023 is three years on, but notice must leave 12 months: next is 25 March 2028.
  assert.equal(e.earliestStart, "2028-03-25");
  assert.equal(e.windowOpens, "2026-03-25");
  assert.equal(e.serveBy, "2027-03-25");
  assert.equal(e.status, "window-open");

  const reviewed = tenancy({ tenancyType: "fbt", rent: 2000000, startDate: "2020-03-25", lastIncrease: "2026-03-25" });
  const r = R.eligibility(reviewed, TODAY);
  assert.equal(r.earliestStart, "2029-03-25");
  assert.equal(r.windowOpens, "2027-03-25");
  assert.equal(r.status, "not-yet");

  const aha = R.eligibility(tenancy({ tenancyType: "ahah-1986", rent: 1500000, startDate: "1988-09-29", lastIncrease: "2022-09-29" }), TODAY);
  assert.equal(aha.earliestStart, "2028-09-29");
  assert.equal(aha.serveBy, "2027-09-29");
  assert.equal(aha.status, "window-open");
});

test("regulated: two years since the last registration, apply to the Rent Officer", () => {
  const due = R.eligibility(tenancy({ tenancyType: "regulated", rent: 300000, registeredRent: 300000, lastIncrease: "2024-06-01" }), TODAY);
  assert.equal(due.earliestStart, "2026-06-01");
  assert.equal(due.status, "needs-tribunal-or-officer");
  assert.equal(due.action, "Apply to the Rent Officer");
  const early = R.eligibility(tenancy({ tenancyType: "regulated", rent: 300000, lastIncrease: "2025-06-01" }), TODAY);
  assert.equal(early.status, "not-yet");
  assert.equal(early.earliestStart, "2027-06-01");
});

test("plan: market gap, staff housing policy, totals and open reviews", async () => {
  const a = tenancy({ tenancyType: "ast", rent: 900000, marketRent: 1080000, lastIncrease: "2023-01-01", startDate: "2020-01-01" });
  const staff = tenancy({ tenancyType: "service", rent: 300000, marketRent: 900000, staffHousing: true, startDate: "2015-01-01" });
  const ended = tenancy({ tenancyType: "ast", rent: 500000, status: "ended" });
  const b = tenancy({ tenancyType: "ast", rent: 600000, startDate: "2020-01-01" });
  const open = make("rentReviews", { tenancy: b.id, proposedRent: 660000, currentRent: 600000, status: "served" });
  const p = await R.plan(fakeCtx({ tenancies: [a, staff, ended, b], rentReviews: [open] }));
  assert.equal(p.rows.length, 3);
  const ra = p.rows.find((r) => r.id === a.id);
  assert.equal(ra.gapToMarket, 180000);
  assert.equal(ra.gapPercent, 20);
  assert.equal(ra.monthsSince, 47);
  const rs = p.rows.find((r) => r.id === staff.id);
  assert.equal(rs.staff.state, "below");
  assert.equal(rs.staff.policyRent, 450000);
  assert.equal(p.rows.find((r) => r.id === b.id).openReview.id, open.id);
  assert.equal(p.totals.rentRoll, 1800000);
  assert.equal(p.totals.potentialUplift, 180000); // service is not eligible; only a counts
  assert.equal(p.totals.byStatus["can-increase-now"], 2);
});

test("monthly-pound rounding keeps the monthly rent whole pounds", () => {
  assert.equal(R.roundMonthlyPound(945000, 900000), 945600); // £787.50 a month rounds to £788
  assert.equal(R.roundMonthlyPound(900100, 900000), 901200); // never rounds an increase away
});

test("validateAsync: refuses a decrease, a start too early and a second open review", async () => {
  const t = tenancy({ tenancyType: "ast", rent: 900000, startDate: "2020-01-01", lastIncrease: "2026-06-15" });
  const ctx = fakeCtx({ tenancies: [t], rentReviews: [] });
  const v = E.REGISTERS.rentReviews.validateAsync;
  const down = make("rentReviews", { tenancy: t.id, method: "percent", proposedRent: 800000, effectiveDate: "2027-07-01" });
  await assert.rejects(() => v(down, ctx), /not higher than the current rent/);
  assert.equal(down.currentRent, 900000);
  const fair = make("rentReviews", { tenancy: t.id, method: "fair-rent", proposedRent: 800000, effectiveDate: "2027-07-01" });
  await v(fair, ctx);

  const early = make("rentReviews", { tenancy: t.id, method: "percent", proposedRent: 950000, effectiveDate: "2027-02-01" });
  await assert.rejects(() => v(early, ctx), /Too early.*2027-06-14/);
  const ok = make("rentReviews", { tenancy: t.id, method: "percent", proposedRent: 950000, effectiveDate: "2027-07-01" });
  await v(ok, ctx);

  const ctx2 = fakeCtx({ tenancies: [t], rentReviews: [ok] });
  const again = make("rentReviews", { tenancy: t.id, method: "percent", proposedRent: 950000, effectiveDate: "2027-07-01" });
  await assert.rejects(() => v(again, ctx2), /already an open rent review/);
  await v(make("rentReviews", { tenancy: t.id, proposedRent: 950000, status: "withdrawn" }), ctx2);
});

test("derive: uplift, income change and warnings", async () => {
  const t = tenancy({ tenancyType: "ast", rent: 900000, marketRent: 950000 });
  const rec = make("rentReviews", { tenancy: t.id, currentRent: 900000, proposedRent: 990000, status: "approved", serveBy: "2026-12-01", effectiveDate: "2026-12-10" });
  const d = await E.derived(E.REGISTERS.rentReviews, rec, fakeCtx({ tenancies: [t] }));
  assert.equal(d.uplift, 90000);
  assert.equal(d.upliftPercent, 10);
  assert.equal(d.annualChange, 90000);
  assert.equal(d._warnings.length, 3);
  assert.match(d._warnings.join(" "), /should have been served/);
  assert.match(d._warnings.join(" "), /above the recorded market rent/);
  const ch = make("rentReviews", { tenancy: t.id, currentRent: 900000, proposedRent: 940000, determinedRent: 920000, status: "challenged" });
  const dc = await E.derived(E.REGISTERS.rentReviews, ch, fakeCtx({ tenancies: [t] }));
  assert.equal(dc.annualChange, 20000);
  assert.match(dc._warnings.join(" "), /no remarks/);
});

test("obligations and summary", async () => {
  const fbt = tenancy({ tenancyType: "fbt", rent: 2000000, startDate: "2020-03-25" });
  const old = tenancy({ tenancyType: "ast", rent: 600000, startDate: "2018-01-01" });
  const t = tenancy({ tenancyType: "ast", rent: 900000, startDate: "2024-01-01", lastIncrease: "2025-01-01", staffHousing: true, marketRent: 1600000 });
  const prop = make("rentReviews", { tenancy: t.id, currentRent: 900000, proposedRent: 960000, status: "proposed", serveBy: "2027-01-01", effectiveDate: "2027-03-01" });
  const done = make("rentReviews", { tenancy: old.id, currentRent: 500000, proposedRent: 600000, status: "in-effect", effectiveDate: "2026-04-01" });
  const ctx = fakeCtx({ tenancies: [fbt, old, t], rentReviews: [prop, done] });
  const items = await R.obligations(ctx);
  assert.ok(items.some((o) => o.date === "2027-01-01" && /Serve rent review notice/.test(o.title)));
  assert.ok(items.some((o) => o.date === "2027-03-25" && /FBT statutory review notice/.test(o.title)));
  const stale = items.find((o) => /no rent increase for over 3 years/.test(o.title));
  assert.equal(stale.date, TODAY);
  assert.match(stale.title, /^2 tenancies/); // the FBT and the 2018 AST

  const s = await R.summary(ctx);
  assert.equal(s.open, 1);
  assert.equal(s.byStatus.proposed, 1);
  assert.equal(s.upliftInProgress, 60000);
  assert.equal(s.upliftInEffectThisYear, 100000);
  assert.equal(s.noIncrease3Years, 2);
  assert.equal(s.staffAbovePolicy, 1);
  assert.equal(s.eligibleNow, 2); // the FBT window and the old AST; t has an open review
});

test("API: plan, bulk proposals with skips, apply updates the tenancy", async () => {
  const owner = await H.signIn();
  const today = todayIso();
  const post = (reg, body) => H.estate("item", { method: "POST", query: { reg }, body, cookie: owner });
  const p = (await post("properties", { name: "Keeper's Cottage", kind: "dwelling" })).body.record;
  const mk = async (body) => (await post("tenancies", { property: p.id, status: "current", rentFrequency: "monthly", ...body })).body.record;
  const a = await mk({ tenant: "Test Tenant A", tenancyType: "ast", rent: 900000, startDate: "2019-01-01", lastIncrease: core.addMonthsExact(today, -24) });
  const b = await mk({ tenant: "Test Tenant B", tenancyType: "ast", rent: 600000, startDate: "2019-01-01", lastIncrease: core.addMonthsExact(today, -3) });
  const c = await mk({ tenant: "Test Tenant C", tenancyType: "periodic", rent: 700000, startDate: "2019-01-01" });

  const plan = await H.estate("rentplan", { cookie: owner });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  assert.ok(plan.body.rules.length >= 8);
  assert.equal(plan.body.rows.find((r) => r.id === b.id).status, "not-yet");

  const body = { tenancyIds: [a.id, b.id, c.id], method: "percent", value: 5, round: "monthly-pound" };
  const preview = await H.estate("rentpropose", { method: "POST", body: { ...body, preview: true }, cookie: owner });
  assert.equal(preview.body.created.length, 2);
  assert.equal((await H.estate("list", { query: { reg: "rentReviews" }, cookie: owner })).body.records.length, 0);

  const toMarket = await H.estate("rentpropose", { method: "POST", body: { tenancyIds: [a.id], method: "to-market" }, cookie: owner });
  assert.match(toMarket.body.skipped[0].reason, /No market rent/);

  const res = await H.estate("rentpropose", { method: "POST", body, cookie: owner });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.created.length, 2);
  const ra = res.body.created.find((r) => r.tenancy === a.id);
  assert.equal(ra.proposedRent, 945600); // £787.50 a month rounds to £788
  assert.equal(ra.proposedRent % 1200, 0);
  assert.equal(ra.effectiveDate, plan.body.rows.find((r) => r.id === a.id).earliestStart);
  assert.equal(ra.serveBy, core.addMonthsExact(ra.effectiveDate, -2) < today ? today : core.addMonthsExact(ra.effectiveDate, -2));
  assert.match(res.body.skipped.find((s) => s.id === b.id).reason, /Not eligible/);

  const again = await H.estate("rentpropose", { method: "POST", body, cookie: owner });
  assert.equal(again.body.created.length, 0);
  assert.ok(again.body.skipped.every((s) => /open review|Not eligible/.test(s.reason)));

  // Not yet agreed: refused.
  const refused = await H.estate("rentreviewapply", { method: "POST", body: { id: ra.id }, cookie: owner });
  assert.equal(refused.status, 400);

  // An agreed review dated today, on a tenancy whose last increase is over a year ago.
  const d = await mk({ tenant: "Test Tenant D", tenancyType: "fbt", rent: 1000000, startDate: "2018-01-01" });
  const rv = (await post("rentReviews", { tenancy: d.id, method: "agreed", proposedRent: 1100000, status: "agreed", effectiveDate: today })).body.record;
  assert.equal(rv.currentRent, 1000000);
  const dup = await post("rentReviews", { tenancy: d.id, method: "agreed", proposedRent: 1200000 });
  assert.equal(dup.status, 400);
  const applied = await H.estate("rentreviewapply", { method: "POST", body: { id: rv.id }, cookie: owner });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.record.status, "in-effect");
  const t = (await H.estate("item", { query: { reg: "tenancies", id: d.id }, cookie: owner })).body.record;
  assert.equal(t.rent, 1100000);
  assert.equal(t.lastIncrease, today);
  assert.match(t.history.at(-1).detail, new RegExp(`rent review ${rv.id}`));
  assert.match(applied.body.record.history.at(-1).detail, /tenancy rent set to/);

  const future = (await post("rentReviews", { tenancy: b.id, method: "agreed", proposedRent: 700000, status: "agreed", effectiveDate: core.addMonthsExact(today, 3) })).body.record;
  const tooSoon = await H.estate("rentreviewapply", { method: "POST", body: { id: future.id }, cookie: owner });
  assert.equal(tooSoon.status, 400);
  assert.match(tooSoon.body.error, /Apply it on or after/);

  const rec = await H.estate("item", { query: { reg: "rentReviews", id: rv.id }, cookie: owner });
  assert.equal(rec.body.related.rule.key, "fbt");
  const summary = await H.estate("summary", { cookie: owner });
  assert.equal(summary.body.rentreview.upliftInEffectThisYear, 100000);
});
