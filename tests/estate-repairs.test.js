// node --test tests/estate-repairs.test.js
// Repairs deadlines (working days, hazards), inspections rolling forward, the
// calendar, the disrepair timeline and the API.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../api/_lib/estate/core");
const R = require("../api/_lib/estate/repairs");
const E = require("../api/_lib/estate");

function fakeCtx(data, today = "2026-12-20") {
  return { today, registers: E.REGISTERS, load: async (name) => data[name] || [], forget() {} };
}

test("working days skip weekends and bank holidays", () => {
  assert.equal(R.isWorkingDay("2026-12-18"), true); // Friday
  assert.equal(R.isWorkingDay("2026-12-19"), false); // Saturday
  assert.equal(R.isWorkingDay("2026-12-25"), false); // Christmas Day
  assert.equal(R.isWorkingDay("2026-12-28"), false); // Boxing Day substitute
  // Friday plus one working day is Monday.
  assert.equal(R.addWorkingDays("2025-06-06", 1), "2025-06-09");
  // Across Easter 2026: Good Friday 3 April, Easter Monday 6 April.
  assert.equal(R.addWorkingDays("2026-04-02", 1), "2026-04-07");
  // Ten working days from Friday 18 December 2026 cross Christmas and New Year.
  assert.equal(R.addWorkingDays("2026-12-18", 10), "2027-01-06");
  assert.equal(R.BANK_HOLIDAYS.length, 32);
  for (const d of R.BANK_HOLIDAYS) assert.notEqual(new Date(`${d}T00:00:00Z`).getUTCDay() % 6, 0, `${d} is a weekend`);
});

test("hazard rules: investigate in 10 working days, summary in 3, work in 5", () => {
  const rec = { reported: "2026-12-18", category: "heating", priority: "urgent", hazard: true, status: "open" };
  let d = R.deadlinesFor(rec, "2026-12-20");
  assert.deepEqual(d.map((x) => x.key), ["investigated", "completed"]);
  assert.equal(d[0].due, "2027-01-06");
  assert.match(d[0].rule, /Awaab/);
  assert.equal(d[1].due, "2026-12-25"); // urgent: 7 days
  // Once investigated, the summary and the start of work have their own clocks.
  d = R.deadlinesFor({ ...rec, investigated: "2027-01-04" }, "2027-01-05");
  const by = Object.fromEntries(d.map((x) => [x.key, x]));
  assert.equal(by.investigated.state, "met");
  assert.equal(by.tenantUpdated.due, "2027-01-07");
  assert.equal(by.workStarted.due, "2027-01-11");
  // Damp and mould counts as a hazard even if the box isn't ticked.
  assert.equal(R.isHazard({ category: "damp-mould" }), true);
  assert.equal(R.isHazard({ category: "roof" }), false);
  // An emergency is made safe within 24 hours; a routine repair has 28 days.
  const em = R.deadlinesFor({ reported: "2026-12-18", priority: "emergency", status: "open" }, "2026-12-20");
  assert.equal(em[0].key, "madeSafe");
  assert.equal(em[0].due, "2026-12-19");
  assert.equal(em[0].state, "missed");
  const routine = R.deadlinesFor({ reported: "2026-12-01", priority: "routine", status: "open" }, "2026-12-20");
  assert.equal(routine.length, 1);
  assert.equal(routine[0].due, "2026-12-29");
  assert.equal(routine[0].state, "upcoming");
});

test("repair derive: flags, warnings, days open and validation", () => {
  const reg = E.REGISTERS.repairs;
  const ctx = { today: "2026-12-20" };
  const late = reg.derive({ reported: "2026-11-01", priority: "routine", status: "open", acknowledged: "2026-11-02" }, ctx);
  assert.equal(late._flag, "Overdue");
  assert.equal(late.daysOpen, 49);
  assert.match(late._warnings.join(" "), /Complete was due by 2026-11-29/);
  const hazard = reg.derive({ reported: "2026-12-15", category: "damp-mould", status: "open" }, ctx);
  assert.equal(hazard._flag, "Hazard");
  assert.match(hazard._warnings.join(" "), /investigation/);
  assert.equal(reg.derive({ reported: "2026-12-15", category: "roof", status: "open", acknowledged: "2026-12-15" }, ctx)._flag, "Open");
  const done = reg.derive({ reported: "2026-10-01", completed: "2026-10-10", status: "done", toConfirm: true }, ctx);
  assert.equal(done._flag, "To confirm");
  assert.equal(done.daysOpen, 9);
  assert.equal(done.nextDeadline, null);
  assert.throws(() => core.create(reg, { property: "PR-X", title: "Leak", reported: "2026-12-10", completed: "2026-12-01" }), /before the date it was reported/);
});

test("inspections roll forward six months from the date done", () => {
  const reg = E.REGISTERS.inspections;
  const rec = core.create(reg, { property: "PR-A", kind: "move-in", due: "2026-06-01", everyMonths: 6, inspector: "Estate office" });
  const { done, next } = R.completeInspection(rec, { done: "2026-06-10", condition: "poor", findings: "Mould in bathroom" }, "test", "2026-06-10");
  assert.equal(done.done, "2026-06-10");
  assert.equal(done.condition, "poor");
  assert.equal(done.next, next.id);
  assert.equal(next.due, "2026-12-10");
  assert.equal(next.kind, "routine");
  assert.equal(next.previous, rec.id);
  assert.equal(reg.derive(done, { today: "2026-06-11" })._flag, "Poor");
  assert.equal(reg.derive(done, { today: "2026-06-11" }).nextDue, "2026-12-10");
  assert.equal(reg.derive(next, { today: "2026-12-20" })._flag, "Overdue");
  assert.throws(() => R.completeInspection(done, {}, "test", "2026-06-11"), /already/);
});

const DATA = {
  properties: [
    { id: "P1", name: "Beck Cottage", kind: "dwelling", notes: [{ at: "2026-03-01T10:00:00Z", by: "office", text: "Keys returned" }] },
    { id: "P2", name: "Fell View", kind: "dwelling" },
    { id: "P3", name: "Long Field", kind: "land" },
  ],
  tenancies: [
    { id: "T1", property: "P1", tenant: "A Tenant", tenancyType: "ast", status: "current", startDate: "2025-04-01", notes: [] },
    { id: "T2", property: "P2", tenant: "B Tenant", tenancyType: "ast", status: "current", startDate: "2024-01-01", notes: [] },
    { id: "T3", property: "P3", tenant: "Grazier", tenancyType: "fbt", status: "current" },
  ],
  repairs: [
    { id: "R1", property: "P1", title: "Damp in bedroom", category: "damp-mould", priority: "routine", status: "open", reported: "2026-11-02", reportedBy: "Tenant", reportedHow: "email", description: "Black mould on the wall", acknowledged: "2026-11-03", notes: [{ at: "2026-11-04T09:00:00Z", by: "office", text: "Surveyor booked" }] },
    { id: "R2", property: "P1", title: "Boiler", category: "heating", priority: "urgent", status: "done", reported: "2026-01-10", completed: "2026-01-14", contractor: "Heating Co", cost: 25000, notes: [] },
    { id: "R3", property: "P2", title: "Gutter", category: "roof", priority: "routine", status: "open", reported: "2026-12-10", notes: [] },
  ],
  inspections: [
    { id: "I1", property: "P1", kind: "routine", done: "2026-02-01", condition: "fair", findings: "Some condensation", notes: [] },
    { id: "I2", property: "P1", kind: "routine", due: "2026-08-01", notes: [] },
  ],
  certificates: [{ id: "C1", property: "P1", certType: "gas", issued: "2026-01-14", reference: "G1" }],
};

test("obligations: missed repair deadlines, inspections due and dwellings with none booked", async () => {
  const items = await R.obligations(fakeCtx(DATA));
  const titles = items.map((i) => i.title);
  assert.ok(titles.includes("Investigate: Damp in bedroom, Beck Cottage"));
  const inv = items.find((i) => i.title.startsWith("Investigate"));
  assert.equal(inv.date, "2026-11-16");
  assert.match(inv.note, /10 working days/);
  assert.ok(titles.includes("Complete: Gutter, Fell View"));
  assert.ok(!titles.some((t) => t.includes("Boiler"))); // done
  assert.ok(items.some((i) => i.kind === "inspection" && i.date === "2026-08-01"));
  const none = items.find((i) => i.title === "No inspection booked: Fell View");
  assert.equal(none.date, "2026-12-20");
  assert.ok(!titles.some((t) => t.includes("Long Field")));
});

test("summary counts", async () => {
  const s = await R.summary(fakeCtx(DATA));
  assert.equal(s.openRepairs, 2);
  assert.equal(s.hazardsOpen, 1);
  assert.equal(s.deadlinesMissed, 2); // damp: investigate and complete
  assert.equal(s.averageDaysToComplete, 4);
  assert.equal(s.inspectionsOverdue, 1);
  assert.equal(s.letDwellings, 2);
  assert.equal(s.dwellingsNeverInspected, 1);
});

test("disrepair timeline is in date order and covers every source", async () => {
  const t = await R.disrepairTimeline("P1", fakeCtx(DATA));
  const dates = t.events.map((e) => e.date);
  assert.deepEqual(dates, dates.slice().sort());
  const kinds = new Set(t.events.map((e) => e.kind));
  for (const k of ["tenancy", "repair", "inspection", "certificate", "note"]) assert.ok(kinds.has(k), k);
  // Steps of one repair keep their order on the same date.
  const boiler = t.events.filter((e) => e.ref && e.ref.id === "R2").map((e) => e.step);
  assert.deepEqual(boiler, ["reported", "completed"]);
  const first = t.events[0];
  assert.equal(first.title, "Tenancy began: A Tenant");
  const reported = t.events.find((e) => e.ref && e.ref.id === "R1" && e.step === "reported");
  assert.match(reported.detail, /By Tenant by email\. Black mould/);
  assert.ok(t.events.some((e) => e.kind === "note" && e.detail === "Surveyor booked"));
  assert.equal(t.repairs.length, 2);
  await assert.rejects(R.disrepairTimeline("NOPE", fakeCtx(DATA)), /not found/);
});

test("repairs board groups open repairs with the worst first", async () => {
  const b = await R.repairsBoard(fakeCtx(DATA));
  assert.deepEqual(b.groups.map((g) => g.status), ["open", "in-progress"]);
  assert.deepEqual(b.groups[0].repairs.map((r) => r.id), ["R1", "R3"]);
  assert.equal(b.groups[0].repairs[0].deadlineState, "missed");
  assert.equal(b.counts.open, 2);
  assert.equal(b.counts.missed, 1);
  assert.equal(b.counts.hazards, 1);
});

test("API: add a repair, step it through, inspect, timeline and board", async () => {
  const owner = await H.signIn();
  const prop = await H.estate("item", { method: "POST", query: { reg: "properties" }, body: { name: "Moss Cottage", kind: "dwelling" }, cookie: owner });
  assert.equal(prop.status, 200, JSON.stringify(prop.body));
  const pid = prop.body.record.id;
  const ten = await H.estate("item", { method: "POST", query: { reg: "tenancies" }, body: { property: pid, tenant: "C Tenant", tenancyType: "ast", status: "current", startDate: "2026-01-01" }, cookie: owner });
  assert.equal(ten.status, 200, JSON.stringify(ten.body));

  const made = await H.estate("item", { method: "POST", query: { reg: "repairs" }, body: { property: pid, title: "Mould in kitchen", category: "damp-mould", priority: "routine", reported: "2026-12-01", reportedHow: "phone", status: "open" }, cookie: owner });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const id = made.body.record.id;
  assert.match(id, /^RP-/);
  const bad = await H.estate("item", { method: "POST", query: { reg: "repairs" }, body: { property: pid, title: "x", reported: "2026-12-01", reportedHow: "pigeon" }, cookie: owner });
  assert.equal(bad.status, 400);

  const patched = await H.estate("item", { method: "PATCH", query: { reg: "repairs", id }, body: { acknowledged: "2026-12-01", investigated: "2026-12-03" }, cookie: owner });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  const item = await H.estate("item", { query: { reg: "repairs", id }, cookie: owner });
  assert.equal(item.status, 200);
  assert.ok(item.body.record.deadlines.some((d) => d.key === "workStarted"));
  assert.ok(Array.isArray(item.body.related.otherRepairs));
  assert.equal(item.body.related.lastInspection, null);

  const insp = await H.estate("item", { method: "POST", query: { reg: "inspections" }, body: { property: pid, kind: "routine", due: "2026-12-05" }, cookie: owner });
  assert.equal(insp.status, 200, JSON.stringify(insp.body));
  const doneRes = await H.estate("inspectiondone", { method: "POST", body: { id: insp.body.record.id, done: "2026-12-05", condition: "fair", findings: "Mould treated" }, cookie: owner });
  assert.equal(doneRes.status, 200, JSON.stringify(doneRes.body));
  assert.equal(doneRes.body.next.due, "2027-06-05");
  assert.equal((await H.estate("inspectiondone", { method: "POST", body: { id: insp.body.record.id }, cookie: owner })).status, 400);

  const tl = await H.estate("disrepair", { query: { property: pid }, cookie: owner });
  assert.equal(tl.status, 200, JSON.stringify(tl.body));
  assert.deepEqual(tl.body.events.map((e) => e.date), tl.body.events.map((e) => e.date).slice().sort());
  assert.ok(tl.body.events.some((e) => e.kind === "inspection" && e.date === "2026-12-05"));
  assert.equal((await H.estate("disrepair", { cookie: owner })).status, 400);

  const board = await H.estate("repairsboard", { cookie: owner });
  assert.equal(board.status, 200);
  assert.ok(board.body.groups[0].repairs.some((r) => r.id === id));

  const list = await H.estate("list", { query: { reg: "repairs", "f.status": "open" }, cookie: owner });
  assert.ok(list.body.records.some((r) => r.id === id && r._property === "Moss Cottage"));

  const s = await H.estate("summary", { cookie: owner });
  assert.equal(s.body.repairs.openRepairs >= 1, true);
  const cal = await H.estate("calendar", { cookie: owner });
  assert.ok(cal.body.items.some((i) => i.module === "repairs"));

  assert.equal((await H.estate("repairsboard")).status, 401);
});
