// node --test tests/estate-maintenance.test.js
// Planned maintenance: next dates with seasons, statutory plans, raising jobs
// twice, marking a job done, the budget with sub-annual cycles and the
// five-year view, standard plans, calendar items and the API.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../api/_lib/estate/core");
const M = require("../api/_lib/estate/maintenance");
const E = require("../api/_lib/estate");

const PLANS = E.REGISTERS.maintenancePlans;
const JOBS = E.REGISTERS.workOrders;

function fakeCtx(data, today = "2026-12-20") {
  return { today, registers: E.REGISTERS, load: async (name) => data[name] || [], forget() {} };
}
function plan(fields) {
  return core.create(PLANS, { title: "Job", task: "other", everyMonths: 12, active: "yes", ...fields });
}

test("registers: prefixes MP and JB, every task has guidance and a cycle", () => {
  assert.equal(PLANS.prefix, "MP");
  assert.equal(JOBS.prefix, "JB");
  for (const [key, t] of Object.entries(M.TASKS)) {
    assert.ok(t.label, key);
    assert.ok(Number.isInteger(t.months) && t.months > 0, key);
    if (key !== "other") assert.ok(t.guidance.length > 20, `${key} guidance`);
  }
  assert.equal(M.TASKS["oil-boiler-service"].months, 12);
  assert.match(M.TASKS["oil-boiler-service"].guidance, /OFTEC/);
  assert.match(M.TASKS["chimney-sweep"].guidance, /HETAS/);
  assert.match(M.TASKS["tree-safety-survey"].guidance, /Wildlife and Countryside Act 1981/);
  assert.match(M.TASKS["septic-tank-empty"].guidance, /Typically every 12 months, but it depends/);
  assert.equal(M.TASKS["external-decoration"].months, 72);
  // Linked certificate types must be real compliance types.
  const C = require("../api/_lib/estate/compliance");
  for (const t of Object.values(M.TASKS)) if (t.certType) assert.ok(C.RULES[t.certType], t.certType);
});

test("next due: from last done, from start date, and blank", () => {
  assert.equal(M.nextDue({ everyMonths: 12, lastDone: "2026-03-15" }), "2027-03-15");
  assert.equal(M.nextDue({ everyMonths: 6, lastDone: "2026-08-31" }), "2027-02-28");
  assert.equal(M.nextDue({ everyMonths: 60, startFrom: "2027-01-10" }), "2027-01-10");
  // Once done, the start date no longer counts.
  assert.equal(M.nextDue({ everyMonths: 12, startFrom: "2025-01-01", lastDone: "2026-05-01" }), "2027-05-01");
  assert.equal(M.nextDue({ everyMonths: 12 }), null);
});

test("seasons move the next date into the window", () => {
  // Gutters done in March, autumn preferred: the nearer window edge is the
  // end of November this year, not next September.
  assert.equal(M.nextDue({ everyMonths: 12, season: "autumn", lastDone: "2026-03-10" }), "2026-11-30");
  // Then it stays in the window.
  assert.equal(M.nextDue({ everyMonths: 12, season: "autumn", lastDone: "2026-11-30" }), "2027-11-30");
  // Already in the window: unchanged.
  assert.equal(M.nextDue({ everyMonths: 12, season: "autumn", lastDone: "2025-10-04" }), "2026-10-04");
  // Chimney sweep done in June: the next window starts in September.
  assert.equal(M.nextDue({ everyMonths: 12, season: "autumn", lastDone: "2026-06-20" }), "2027-09-01");
  // Winter wraps the year: a tree survey due in May moves back to February.
  assert.equal(M.nextDue({ everyMonths: 24, season: "winter", lastDone: "2025-05-10" }), "2027-02-28");
  // A first job from a start date is never moved earlier.
  assert.equal(M.nextDue({ everyMonths: 12, season: "autumn", startFrom: "2027-01-15" }), "2027-09-01");
  // Cycles under a year are not moved.
  assert.equal(M.nextDue({ everyMonths: 6, season: "summer", lastDone: "2026-01-10" }), "2026-07-10");
  // "Any" leaves it alone.
  assert.equal(M.nextDue({ everyMonths: 12, season: "any", lastDone: "2026-03-10" }), "2027-03-10");
});

test("statutory plans are never moved later than the legal date", () => {
  // Due in July; an autumn window would push it to September. Statutory: earlier instead.
  const p = { everyMonths: 12, season: "autumn", statutory: true, lastDone: "2026-07-15" };
  assert.equal(M.nextDue(p), "2026-11-30");
  // If the earlier window is not after the last job, it stays on the legal date.
  const q = { everyMonths: 12, season: "summer", statutory: true, lastDone: "2026-02-10" };
  assert.equal(M.nextDue(q), "2026-08-31");
  const r = { everyMonths: 12, season: "spring", statutory: true, lastDone: "2026-01-20" };
  assert.ok(M.nextDue(r) <= "2027-01-20");
  // Derive flags a statutory overdue plan separately.
  const ctx = { today: "2026-12-20" };
  const over = PLANS.derive(plan({ title: "Gas safety", task: "gas-safety-annual", statutory: true, lastDone: "2025-11-01" }), ctx);
  assert.equal(over.dueState, "overdue");
  assert.equal(over._flag, "Statutory overdue");
  assert.match(over._warnings.join(" "), /Required by law and overdue/);
  const plain = PLANS.derive(plan({ title: "Gutters", lastDone: "2025-11-01", contractor: "A Builder" }), ctx);
  assert.equal(plain._flag, "Overdue");
  const soon = PLANS.derive(plan({ lastDone: "2026-01-15", contractor: "X" }), ctx);
  assert.equal(soon.dueState, "due");
  assert.equal(soon._flag, "Due soon");
  const noContractor = PLANS.derive(plan({ lastDone: "2026-10-01" }), ctx);
  assert.equal(noContractor._flag, "No contractor");
  const paused = PLANS.derive(plan({ lastDone: "2024-10-01", active: "no" }), ctx);
  assert.equal(paused.dueState, "paused");
  assert.equal(paused._warnings, undefined);
  // Tree work in the nesting season is warned about.
  const tree = PLANS.derive(plan({ task: "tree-safety-survey", everyMonths: 12, startFrom: "2027-04-10", contractor: "X" }), ctx);
  assert.match(tree._warnings.join(" "), /nesting season.*Wildlife and Countryside Act 1981/);
});

test("raising jobs is safe to repeat", () => {
  const ctx = { today: "2026-12-20", registers: E.REGISTERS };
  const due = plan({ title: "Oil boiler", lastDone: "2026-01-05", contractor: "Heat Co" });
  const later = plan({ title: "Decoration", everyMonths: 72, lastDone: "2024-06-01" });
  const paused = plan({ title: "Paused", lastDone: "2020-01-01", active: "no" });
  const first = M.raiseJobs([due, later, paused], [], {}, ctx, "test");
  assert.equal(first.created.length, 1);
  const job = first.created[0];
  assert.equal(job.plan, due.id);
  assert.equal(job.status, "planned");
  assert.equal(job.due, "2027-01-05");
  assert.equal(job.contractor, "Heat Co");
  assert.match(job.id, /^JB-/);
  const second = M.raiseJobs([due, later, paused], first.created, {}, ctx, "test");
  assert.equal(second.created.length, 0);
  assert.equal(second.skipped[0].reason, "a job is already open");
  // Named plans are raised whatever the window; paused ones are not.
  const named = M.raiseJobs([due, later, paused], first.created, { planIds: [later.id, paused.id, "MP-NOPE"] }, ctx, "test");
  assert.equal(named.created.length, 1);
  assert.equal(named.created[0].plan, later.id);
  assert.deepEqual(named.skipped.map((s) => s.reason).sort(), ["not found", "paused"]);
  // A wider window catches the decoration (due 2030).
  assert.equal(M.raiseJobs([later], [], { withinDays: 730 }, ctx, "test").created.length, 0);
  assert.throws(() => M.raiseJobs([later], [], { withinDays: "soon" }, ctx, "test"), /must be a number/);
});

test("marking a job done rolls the plan on and gives hints", () => {
  const p = plan({ title: "Oil boiler service", task: "oil-boiler-service", lastDone: "2025-12-01", linkedCertType: "oil-tank", property: "PR-A" });
  const job = core.create(JOBS, { plan: p.id, property: "PR-A", title: p.title, due: "2026-12-01", status: "booked", contractor: "Heat Co" });
  const res = M.completeJob(job, p, { done: "2026-12-10", cost: 18500, outcome: "Serviced. Tank bund cracked, needs repair." }, "test", "2026-12-20");
  assert.equal(res.record.status, "done");
  assert.equal(res.record.done, "2026-12-10");
  assert.equal(res.record.cost, 18500);
  assert.equal(res.plan.lastDone, "2026-12-10");
  assert.equal(res.nextDue, "2027-12-10");
  assert.match(res.plan.history[res.plan.history.length - 1].detail, /Last done 2025-12-01 to 2026-12-10/);
  assert.equal(res.certificate.certType, "oil-tank");
  assert.equal(res.certificate.preset.issued, "2026-12-10");
  assert.equal(res.repair.preset.category, "heating");
  assert.equal(res.repair.preset.reportedHow, "inspection");
  assert.equal(res.repair.preset.property, "PR-A");
  // Done twice is refused; a future date is refused; no defect, no repair hint.
  assert.throws(() => M.completeJob(res.record, res.plan, {}, "test", "2026-12-20"), /already marked done/);
  const job2 = core.create(JOBS, { plan: p.id, title: "x", status: "planned" });
  assert.throws(() => M.completeJob(job2, p, { done: "2027-01-01" }, "test", "2026-12-20"), /future/);
  const ok = M.completeJob(job2, res.plan, { done: "2026-12-01", outcome: "All fine." }, "test", "2026-12-20");
  assert.equal(ok.repair, undefined);
  // An older job does not wind the plan back.
  assert.equal(ok.plan.lastDone, "2026-12-10");
});

test("budget: sub-annual cycles count each time, actuals by month, unplanned repairs, five-year view", async () => {
  const alarm = plan({ title: "Fire alarm", task: "fire-alarm-service", everyMonths: 6, lastDone: "2026-11-10", estimatedCost: 12000, property: "PR-H" });
  const sweep = plan({ title: "Sweep", task: "chimney-sweep", everyMonths: 12, season: "autumn", lastDone: "2026-10-01", estimatedCost: 8000, property: "PR-A" });
  const deco = plan({ title: "External decoration", task: "external-decoration", everyMonths: 72, lastDone: "2023-07-01", estimatedCost: 450000, property: "PR-A" });
  const wood = plan({ title: "Tree survey", task: "tree-safety-survey", everyMonths: 24, season: "winter", startFrom: "2027-01-10", estimatedCost: 150000 });
  const off = plan({ title: "Paused", everyMonths: 1, lastDone: "2026-12-01", estimatedCost: 99999, active: "no" });
  const doneJob = core.create(JOBS, { plan: sweep.id, property: "PR-A", title: "Sweep", status: "done", done: "2027-10-02", cost: 8500 });
  const oldJob = core.create(JOBS, { plan: sweep.id, property: "PR-A", title: "Sweep", status: "done", done: "2026-10-01", cost: 7000 });
  const repair = { id: "RP-1", property: "PR-A", reported: "2027-03-01", completed: "2027-03-05", cost: 30000 };
  const ctx = fakeCtx({
    properties: [{ id: "PR-A", name: "Bank Cottage" }, { id: "PR-H", name: "The Hall" }],
    maintenancePlans: [alarm, sweep, deco, wood, off],
    workOrders: [doneJob, oldJob],
    repairs: [repair],
  });
  const b = await M.budget(ctx, 2027);
  assert.equal(b.months.length, 12);
  // Fire alarm in May and November, sweep in October, tree survey (winter, from 10 Jan) in January.
  assert.equal(b.months[4].planned, 12000);
  assert.equal(b.months[10].planned, 12000);
  assert.equal(b.months[9].planned, 8000);
  assert.equal(b.months[0].planned, 150000);
  assert.equal(b.totals.planned, 12000 * 2 + 8000 + 150000);
  assert.equal(b.totals.actual, 8500);
  assert.equal(b.months[9].actual, 8500);
  assert.equal(b.totals.unplanned, 30000);
  assert.equal(b.months[2].unplanned, 30000);
  const hall = b.byProperty.find((r) => r.property === "PR-H");
  assert.equal(hall.planned, 24000);
  const estateWide = b.byProperty.find((r) => r.property === null);
  assert.equal(estateWide.name, "Estate-wide");
  assert.equal(b.byTask.find((r) => r.task === "chimney-sweep").actual, 8500);
  // Five years: decoration falls in 2029 (2023 + 6 years, moved into summer).
  const f = b.forward;
  assert.deepEqual(f.years, [2027, 2028, 2029, 2030, 2031]);
  const decoRow = f.rows.find((r) => r.plan === deco.id);
  assert.deepEqual(decoRow.counts, [0, 0, 1, 0, 0]);
  assert.equal(decoRow.costs[2], 450000);
  assert.equal(f.rows.find((r) => r.plan === alarm.id).counts[0], 2);
  // Tree survey every two years: 2027, 2029, 2031.
  assert.deepEqual(f.rows.find((r) => r.plan === wood.id).counts, [1, 0, 1, 0, 1]);
  assert.equal(f.totals[2], 24000 + 8000 + 450000 + 150000);
  assert.equal(f.rows.some((r) => r.plan === off.id), false);
  // The current year includes the done occurrence of the year.
  const now = await M.budget(ctx, 2026);
  assert.equal(now.months[9].planned, 8000);
  assert.equal(now.months[9].actual, 7000);
  // Without a repairs register there is no unplanned line.
  const bare = await M.budget({ ...ctx, registers: { ...E.REGISTERS, repairs: undefined } }, 2027);
  assert.equal(bare.unplanned, null);
});

test("standard plans: skip what exists, preview saves nothing", async () => {
  const props = [
    { id: "PR-A", name: "Bank Cottage", kind: "dwelling", heating: "oil" },
    { id: "PR-B", name: "Beck Cottage", kind: "dwelling", heating: "wood" },
    { id: "PR-U", name: "Unit 4", kind: "commercial" },
  ];
  const existing = plan({ property: "PR-A", task: "gutters-and-downpipes", title: "Gutters" });
  const ctx = fakeCtx({ properties: props, maintenancePlans: [existing] });
  const res = await M.applyTemplate({ template: "let-cottage-oil", propertyIds: ["PR-A", "PR-B", "PR-X"], startFrom: "2027-01-01", preview: true, privateDrainage: true }, ctx, "test");
  assert.equal(res.preview, true);
  const tasksFor = (pid) => res.plans.filter((p) => p.property === pid).map((p) => p.task);
  assert.ok(tasksFor("PR-A").includes("oil-boiler-service"));
  assert.ok(tasksFor("PR-A").includes("septic-tank-empty"));
  assert.ok(!tasksFor("PR-A").includes("chimney-sweep"), "no stove recorded");
  assert.ok(!tasksFor("PR-A").includes("gutters-and-downpipes"), "already planned");
  assert.ok(tasksFor("PR-B").includes("chimney-sweep"), "wood stove");
  const deco = res.plans.find((p) => p.property === "PR-A" && p.task === "external-decoration");
  assert.equal(deco.everyMonths, 72);
  assert.equal(deco.season, "summer");
  assert.equal(deco.nextDue, "2027-06-01");
  const eicr = res.plans.find((p) => p.task === "eicr-5-yearly");
  assert.equal(eicr.statutory, true);
  assert.equal(eicr.linkedCertType, "eicr");
  assert.deepEqual(res.skipped.map((s) => s.reason).sort(), ["already planned", "property not found"]);
  // Holiday let: fire safety jobs are statutory, the EICR is not (holiday lets sit outside the 2020 regulations).
  const hol = await M.applyTemplate({ template: "holiday-let", propertyIds: ["PR-B"], preview: true }, ctx, "test");
  assert.equal(hol.plans.find((p) => p.task === "fire-alarm-service").statutory, true);
  assert.equal(hol.plans.find((p) => p.task === "fire-alarm-service").everyMonths, 6);
  assert.equal(hol.plans.find((p) => p.task === "eicr-5-yearly").statutory, false);
  // Woodland is estate-wide without properties.
  const wood = await M.applyTemplate({ template: "woodland-and-estate", propertyIds: [], preview: true }, ctx, "test");
  assert.ok(wood.plans.every((p) => p.property === null));
  assert.ok(wood.plans.some((p) => p.task === "tree-safety-survey" && p.season === "winter"));
  await assert.rejects(M.applyTemplate({ template: "castle", propertyIds: ["PR-A"] }, ctx, "test"), /standard set/);
  await assert.rejects(M.applyTemplate({ template: "commercial-unit", propertyIds: [] }, ctx, "test"), /at least one property/);
});

test("calendar: due plans with statutory first, passed bookings, no contractor", async () => {
  const gas = plan({ title: "Gas safety", task: "gas-safety-annual", statutory: true, lastDone: "2026-01-30", property: "PR-A", contractor: "Gas Co" });
  const gutters = plan({ title: "Gutters", lastDone: "2026-01-10", property: "PR-A" });
  const far = plan({ title: "Decoration", everyMonths: 72, lastDone: "2025-06-01" });
  const far2 = plan({ title: "Drains", everyMonths: 60, lastDone: "2025-06-01" });
  const booked = core.create(JOBS, { plan: gutters.id, property: "PR-A", title: "Gutters", status: "booked", bookedFor: "2026-12-01" });
  const ctx = fakeCtx({ properties: [{ id: "PR-A", name: "Bank Cottage" }], maintenancePlans: [gas, gutters, far, far2], workOrders: [booked] });
  const items = await M.calendarItems(ctx);
  assert.equal(items[0].title, "Required by law: Gas safety, Bank Cottage");
  assert.equal(items[1].title, "Gutters, Bank Cottage");
  assert.match(items[1].note, /No contractor/);
  assert.ok(items.some((i) => i.title.startsWith("Booked job not marked done") && i.date === "2026-12-01"));
  const tail = items[items.length - 1];
  assert.equal(tail.date, null);
  assert.match(tail.title, /^2 planned maintenance jobs have no contractor/);
  const mod = E.MODULES.find((m) => m.name === "maintenance");
  const s = await mod.summary(ctx);
  assert.equal(s.plans, 4);
  assert.equal(s.dueIn60, 2);
  assert.equal(s.jobsOpen, 1);
  assert.equal(s.jobsBookedPassed, 1);
  assert.equal(s.overdue, 0);
});

test("programme puts overdue plans in the first month", () => {
  const over = { ...plan({ title: "Sweep", lastDone: "2025-09-01" }), _property: "Bank Cottage" };
  const p = M.programme([over], "2026-12-20");
  assert.equal(p.months[0], "2026-12");
  assert.equal(p.months.length, 12);
  assert.equal(p.rows[0].cells[0][0].state, "overdue");
  assert.equal(p.rows[0].cells[0][0].date, "2026-09-01");
});

test("API: template, raise, job done, budget and the property panel", async () => {
  const owner = await H.signIn();
  const call = (r, opts) => H.estate(r, { cookie: owner, ...opts });
  const prop = await call("item", { method: "POST", query: { reg: "properties" }, body: { name: "Fell Cottage", kind: "dwelling", heating: "oil" } });
  assert.equal(prop.status, 200, JSON.stringify(prop.body));
  const pid = prop.body.record.id;
  const today = require("../assets/js/stays").today();

  const preview = await call("maintenancetemplate", { method: "POST", body: { template: "let-cottage-oil", propertyIds: [pid], startFrom: today, preview: true } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.ok(preview.body.plans.length >= 5);
  let list = await call("list", { query: { reg: "maintenancePlans" } });
  assert.equal(list.body.records.length, 0, "preview saves nothing");

  const made = await call("maintenancetemplate", { method: "POST", body: { template: "let-cottage-oil", propertyIds: [pid], startFrom: today } });
  assert.equal(made.body.plans.length, preview.body.plans.length);
  const again = await call("maintenancetemplate", { method: "POST", body: { template: "let-cottage-oil", propertyIds: [pid], startFrom: today } });
  assert.equal(again.body.plans.length, 0);
  assert.equal(again.body.skipped.length, made.body.plans.length);
  list = await call("list", { query: { reg: "maintenancePlans", "f.task": "oil-boiler-service" } });
  assert.equal(list.body.records.length, 1);
  const boiler = list.body.records[0];
  assert.equal(boiler._property, "Fell Cottage");
  assert.equal(boiler.nextDue, today);

  const raised = await call("maintenanceraise", { method: "POST", body: {} });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  assert.ok(raised.body.created.length >= 1);
  const again2 = await call("maintenanceraise", { method: "POST", body: {} });
  assert.equal(again2.body.created.length, 0);
  const job = raised.body.created.find((j) => j.plan === boiler.id);
  assert.ok(job);

  const done = await call("jobdone", { method: "POST", body: { id: job.id, done: today, cost: 21000, outcome: "Serviced. Flue seal worn, replace." } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.plan.lastDone, today);
  assert.equal(done.body.nextDue, core.addMonthsExact(today, 12));
  assert.equal(done.body.certificate.certType, "oil-tank");
  assert.equal(done.body.repair.preset.property, pid);
  const twice = await call("jobdone", { method: "POST", body: { id: job.id } });
  assert.equal(twice.status, 400);

  const item = await call("item", { query: { reg: "maintenancePlans", id: boiler.id } });
  assert.equal(item.body.record.lastDone, today);
  assert.equal(item.body.related.jobs.length, 1);
  assert.match(item.body.record.history.map((x) => x.detail || "").join(" "), new RegExp(`job ${job.id} done`));
  const jobItem = await call("item", { query: { reg: "workOrders", id: job.id } });
  assert.equal(jobItem.body.related.plan.id, boiler.id);

  const budget = await call("maintenancebudget", { query: { year: today.slice(0, 4) } });
  assert.equal(budget.status, 200);
  assert.equal(budget.body.totals.actual, 21000);
  assert.equal(budget.body.forward.years.length, 5);

  const panel = await call("maintenancefor", { query: { property: pid } });
  assert.equal(panel.body.plans.length, made.body.plans.length);
  const pageData = await call("maintenance");
  assert.equal(pageData.status, 200);
  assert.equal(pageData.body.programme.months.length, 12);
  assert.ok(pageData.body.tasks.length > 20);

  const summary = await call("summary");
  assert.ok(summary.body.maintenance);
  assert.equal(summary.body.maintenance.budgetActual, 21000);
  const cal = await call("calendar", { query: { from: today } });
  assert.ok(cal.body.items.some((i) => i.module === "maintenance"));

  const bad = await call("item", { method: "POST", query: { reg: "maintenancePlans" }, body: { title: "x", everyMonths: 1.5 } });
  assert.equal(bad.status, 400);
});
