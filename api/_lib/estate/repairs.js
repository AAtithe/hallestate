// Repairs and inspections: the record of what a tenant reported, when the
// estate answered, and what was done.
//
// Why this matters: the defence to a housing disrepair claim is evidence. A
// court asks when the landlord had notice of the defect, how quickly it
// responded and what it did. Each dated step on a repair (acknowledged,
// investigated, tenant updated, made safe, work started, completed) is that
// evidence, and the disrepair route lays it out for one property in date order.
//
// The law the timings come from:
//   - Landlord and Tenant Act 1985 s.11: the landlord keeps the structure,
//     exterior and the installations for water, gas, electricity, heating and
//     sanitation in repair, once on notice, within a reasonable time.
//   - Landlord and Tenant Act 1985 s.9A (inserted by the Homes (Fitness for
//     Human Habitation) Act 2018): a dwelling must be fit for human habitation
//     at the start of and throughout the tenancy.
//   - Awaab's Law: Social Housing Regulation Act 2023 s.42 and the Hazards in
//     Social Housing (Prescribed Requirements) (England) Regulations 2025. The
//     Renters' Rights Act 2025 extends it to private renting, but the date it
//     starts for private landlords is still to be set by regulations. The
//     estate follows the timings now, as the standard a court will look to.

const core = require("./core");
const S = require("../../../assets/js/stays");

// --------------------------------------------------------------------------
// Timings
// --------------------------------------------------------------------------

// Awaab's Law timings, as applied to social housing. Commencement for the
// private rented sector is still to be set by regulations under the Renters'
// Rights Act 2025, so these are constants to change if the private-sector
// regulations differ.
const AWAAB = {
  emergencyCalendarDays: 1, // emergency hazards made safe within 24 hours
  investigateWorkingDays: 10, // significant hazards investigated within 10 working days
  summaryWorkingDays: 3, // written summary to the tenant within 3 working days of the investigation
  startWorkWorkingDays: 5, // safety work started within 5 working days of the investigation
};

// The estate's own standards for finishing a repair: "a reasonable time"
// under s.11, which the estate sets at 28 days for routine work.
const COMPLETE_DAYS = { emergency: 7, urgent: 7, routine: 28 };

// How often a let dwelling is inspected, in months.
const INSPECTION_MONTHS = 6;
const INSPECTION_HELP =
  "Let dwellings are inspected every 6 months. The estate decided this after a let property was found left in poor condition, so a problem is seen early and recorded.";

const DUE_SOON_DAYS = 3; // a repair deadline this close shows as due
const INSPECTION_SOON_DAYS = 30;

// England and Wales bank holidays, 2025 to 2028, from the published lists
// (with substitute days where a holiday falls at a weekend). Extend this list
// before 2029.
const BANK_HOLIDAYS = [
  "2025-01-01", "2025-04-18", "2025-04-21", "2025-05-05", "2025-05-26", "2025-08-25", "2025-12-25", "2025-12-26",
  "2026-01-01", "2026-04-03", "2026-04-06", "2026-05-04", "2026-05-25", "2026-08-31", "2026-12-25", "2026-12-28",
  "2027-01-01", "2027-03-26", "2027-03-29", "2027-05-03", "2027-05-31", "2027-08-30", "2027-12-27", "2027-12-28",
  "2028-01-03", "2028-04-14", "2028-04-17", "2028-05-01", "2028-05-29", "2028-08-28", "2028-12-25", "2028-12-26",
];
const HOLIDAY_SET = new Set(BANK_HOLIDAYS);

// --------------------------------------------------------------------------
// Options
// --------------------------------------------------------------------------

const CATEGORIES = [
  ["damp-mould", "Damp and mould"],
  ["heating", "Heating and hot water"],
  ["electrical", "Electrical"],
  ["plumbing", "Plumbing and drainage"],
  ["roof", "Roof and gutters"],
  ["structure", "Walls, floors and structure"],
  ["windows-doors", "Windows and doors"],
  ["fire-safety", "Fire safety and alarms"],
  ["other", "Other"],
];
const PRIORITIES = [["emergency", "Emergency"], ["urgent", "Urgent"], ["routine", "Routine"]];
const STATUSES = [["open", "Open"], ["in-progress", "In progress"], ["done", "Done"], ["closed-no-action", "Closed, no action"]];
const OPEN = ["open", "in-progress"];
const PRIORITY_LABEL = Object.fromEntries(PRIORITIES);
const HOW = [["phone", "Phone"], ["email", "Email"], ["text", "Text message"], ["in-person", "In person"], ["inspection", "Found on inspection"], ["letter", "Letter"]];
const INSPECTION_KINDS = [["routine", "Routine"], ["move-in", "Move in"], ["move-out", "Move out"], ["safety", "Safety"], ["post-repair", "After a repair"]];
const CONDITIONS = [["good", "Good"], ["fair", "Fair"], ["poor", "Poor"]];

// The dated steps of a repair, in the order they normally happen.
const STEPS = [
  ["reported", "Reported"],
  ["acknowledged", "Acknowledged"],
  ["investigated", "Investigated"],
  ["tenantUpdated", "Tenant given written update"],
  ["madeSafe", "Made safe"],
  ["workStarted", "Work started"],
  ["completed", "Completed"],
];

// Tenancies under which the estate is landlord of someone's home.
const LIVE_STATUS = ["current", "holding-over", "in-dispute"];
const NOT_LANDLORD = ["family-use", "long-lease"];

// --------------------------------------------------------------------------
// Working days
// --------------------------------------------------------------------------

function weekday(iso) {
  return new Date(`${iso}T00:00:00Z`).getUTCDay();
}

function addDays(iso, n) {
  const t = new Date(`${iso}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

function isWorkingDay(iso) {
  const d = weekday(iso);
  return d !== 0 && d !== 6 && !HOLIDAY_SET.has(iso);
}

// The date n working days after iso. The day itself doesn't count, as with
// "within 10 working days of the report".
function addWorkingDays(iso, n) {
  let d = iso;
  let left = n;
  while (left > 0) {
    d = addDays(d, 1);
    if (isWorkingDay(d)) left--;
  }
  return d;
}

// --------------------------------------------------------------------------
// Deadlines
// --------------------------------------------------------------------------

function isOpen(rec) {
  return OPEN.includes(rec.status || "open");
}

// Damp and mould is always treated as a possible hazard: it is the case
// Awaab's Law was written for and the commonest disrepair complaint.
function isHazard(rec) {
  return Boolean(rec.hazard) || rec.category === "damp-mould";
}

// Every deadline that applies to a repair, with the rule behind it.
function deadlines(rec) {
  const out = [];
  const r = rec.reported;
  if (!r) return out;
  const hazard = isHazard(rec);
  if (rec.priority === "emergency") {
    out.push({
      key: "madeSafe",
      label: "Make safe",
      due: addDays(r, AWAAB.emergencyCalendarDays),
      rule: "Emergency: made safe within 24 hours of the report (Awaab's Law timing, applied by the estate to all emergencies).",
    });
  }
  if (hazard) {
    out.push({
      key: "investigated",
      label: "Investigate",
      due: addWorkingDays(r, AWAAB.investigateWorkingDays),
      rule: `Hazard: investigate within ${AWAAB.investigateWorkingDays} working days of the report (Awaab's Law; LTA 1985 s.9A fitness for habitation).`,
    });
    if (rec.investigated) {
      out.push({
        key: "tenantUpdated",
        label: "Written summary to tenant",
        due: addWorkingDays(rec.investigated, AWAAB.summaryWorkingDays),
        rule: `Hazard: written summary of the findings to the tenant within ${AWAAB.summaryWorkingDays} working days of the investigation (Awaab's Law).`,
      });
      out.push({
        key: "workStarted",
        label: "Start safety work",
        due: addWorkingDays(rec.investigated, AWAAB.startWorkWorkingDays),
        rule: `Hazard: safety work started within ${AWAAB.startWorkWorkingDays} working days of the investigation (Awaab's Law).`,
      });
    }
  }
  const days = COMPLETE_DAYS[rec.priority] || COMPLETE_DAYS.routine;
  out.push({
    key: "completed",
    label: "Complete",
    due: addDays(r, days),
    rule: `${PRIORITY_LABEL[rec.priority] || "Routine"}: completed within ${days} days, the estate's standard for a reasonable time (LTA 1985 s.11).`,
  });
  return out;
}

// met, late (done after the deadline), missed (not done, deadline passed),
// due (not done, deadline today or within DUE_SOON_DAYS), upcoming, or
// not-recorded (a closed repair with no date for this step).
function deadlineState(d, rec, today) {
  const done = rec[d.key] || null;
  if (done) return { ...d, done, state: done > d.due ? "late" : "met" };
  if (!isOpen(rec)) return { ...d, done: null, state: "not-recorded" };
  const left = core.daysBetween(today, d.due);
  return { ...d, done: null, daysLeft: left, state: left < 0 ? "missed" : left <= DUE_SOON_DAYS ? "due" : "upcoming" };
}

function deadlinesFor(rec, today) {
  return deadlines(rec).map((d) => deadlineState(d, rec, today));
}

function stepLabel(key) {
  const s = STEPS.find((x) => x[0] === key);
  return s ? s[1] : key;
}

// --------------------------------------------------------------------------
// Loading
// --------------------------------------------------------------------------

function live(rec) {
  return rec && !rec.archived;
}

async function loadSafe(ctx, regName) {
  if (!ctx || !ctx.registers || !ctx.registers[regName]) return [];
  try {
    return (await ctx.load(regName)).filter(live);
  } catch (err) {
    console.error("Repairs could not load", regName, err);
    return [];
  }
}

async function propertyMap(ctx) {
  return new Map((await loadSafe(ctx, "properties")).map((p) => [p.id, p]));
}

function tenancyLive(t, today) {
  if (!live(t)) return false;
  if (t.status) return LIVE_STATUS.includes(t.status);
  return !(t.endDate && t.endDate < today);
}

// Dwellings let by the estate to someone who lives there.
async function letDwellings(ctx) {
  const [properties, tenancies] = await Promise.all([loadSafe(ctx, "properties"), loadSafe(ctx, "tenancies")]);
  const let_ = new Set(tenancies.filter((t) => tenancyLive(t, ctx.today) && !NOT_LANDLORD.includes(t.tenancyType)).map((t) => t.property));
  return properties.filter((p) => p.kind === "dwelling" && let_.has(p.id));
}

// --------------------------------------------------------------------------
// Repairs register
// --------------------------------------------------------------------------

function deriveRepair(rec, ctx) {
  const today = (ctx && ctx.today) || S.today();
  const open = isOpen(rec);
  const list = deadlinesFor(rec, today);
  const missed = list.filter((d) => d.state === "missed");
  const due = list.filter((d) => d.state === "due");
  const late = list.filter((d) => d.state === "late");
  const pending = list.filter((d) => !d.done && open).sort((a, b) => a.due.localeCompare(b.due));
  const end = open ? today : rec.completed || null;
  const warnings = [];
  for (const d of missed) warnings.push(`${d.label} was due by ${d.due} and is not recorded. ${d.rule}`);
  for (const d of due) warnings.push(`${d.label} due by ${d.due}. ${d.rule}`);
  for (const d of late) warnings.push(`${d.label} done ${d.done}, after the ${d.due} deadline.`);
  if (isHazard(rec) && open && !rec.investigated) warnings.push("Hazard to health: record the investigation date and give the tenant a written summary.");
  if (rec.status === "done" && !rec.completed) warnings.push("Marked done with no completion date. Add the date the work was finished.");
  if (rec.completed && open) warnings.push("A completion date is recorded but the repair is still open. Set the status to done.");
  if (!rec.acknowledged && rec.reportedHow !== "inspection" && open) warnings.push("No acknowledgement recorded. Note the date the tenant was told the report was received.");
  let flag;
  if (open && missed.length) flag = "Overdue";
  else if (open && isHazard(rec)) flag = "Hazard";
  else if (open) flag = "Open";
  else if (rec.toConfirm) flag = "To confirm";
  return {
    deadlines: list,
    nextDeadline: pending.length ? pending[0].due : null,
    daysOpen: rec.reported && end ? Math.max(0, core.daysBetween(rec.reported, end)) : null,
    missedCount: missed.length,
    _flag: flag,
    _warnings: warnings.length ? warnings : undefined,
    _rule: "Landlord and Tenant Act 1985 s.11: keep the structure, exterior and the installations for water, gas, electricity, heating and sanitation in repair within a reasonable time of notice. s.9A: a dwelling must be fit for human habitation throughout the tenancy. Awaab's Law timings apply to hazards.",
  };
}

const repairs = {
  name: "repairs",
  label: "Repairs",
  singular: "Repair",
  prefix: "RP",
  columns: ["property", "category", "priority", "reported", "status", "nextDeadline", "daysOpen"],
  help: "Every repair a tenant reports or an inspection finds. Record each step with its date: this is the evidence if a disrepair claim is made.",
  title: (r) => r.title,
  fields: [
    { key: "property", label: "Property", type: "ref", ref: "properties", required: true },
    { key: "tenancy", label: "Tenancy", type: "ref", ref: "tenancies" },
    { key: "title", label: "What", type: "text", required: true, placeholder: "Damp in back bedroom" },
    { key: "category", label: "Category", type: "select", options: CATEGORIES },
    { key: "priority", label: "Priority", type: "select", options: PRIORITIES, default: "routine", help: "Emergency: danger to health or the building, made safe within 24 hours. Urgent: 7 days. Routine: 28 days." },
    { key: "hazard", label: "Damp and mould or another hazard to health", type: "bool", help: "Starts the Awaab's Law timings: investigate within 10 working days, written summary within 3, work started within 5." },
    { key: "status", label: "Status", type: "select", options: STATUSES, default: "open" },
    { key: "reportedBy", label: "Reported by", type: "text" },
    { key: "reportedHow", label: "Reported how", type: "select", options: HOW },
    { key: "description", label: "What was reported", type: "textarea", help: "In the tenant's words where possible." },
    { key: "reported", label: "Reported", type: "date", required: true, group: "Dates" },
    { key: "acknowledged", label: "Acknowledged", type: "date", group: "Dates" },
    { key: "investigated", label: "Investigated", type: "date", group: "Dates" },
    { key: "tenantUpdated", label: "Tenant given written update", type: "date", group: "Dates" },
    { key: "madeSafe", label: "Made safe", type: "date", group: "Dates" },
    { key: "workStarted", label: "Work started", type: "date", group: "Dates" },
    { key: "completed", label: "Completed", type: "date", group: "Dates" },
    { key: "contractor", label: "Contractor", type: "text", group: "Work" },
    { key: "cost", label: "Cost", type: "money", group: "Work" },
    { key: "recharge", label: "Recharge to tenant", type: "bool", group: "Work", help: "Damage caused by the tenant, to be charged back." },
    { key: "photos", label: "Photos", type: "list", group: "Work", help: "One link per line, with the date taken in the file name if you can." },
    { key: "remarks", label: "Notes", type: "textarea", group: "Work" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Work", help: "Loaded from an old document; someone still has to check it." },
    // The tenant case this repair belongs to (cases.js). The repair holds the
    // work and its deadlines; the case holds the conversation with the tenant.
    { key: "case", label: "Tenant case", type: "ref", ref: "cases", group: "Work" },
    { key: "nextDeadline", label: "Next deadline", type: "date", computed: true },
    { key: "daysOpen", label: "Days open", type: "number", computed: true },
  ],
  validate(rec) {
    for (const [key, label] of STEPS.slice(1)) {
      if (rec[key] && rec.reported && rec[key] < rec.reported) core.fail(`${label} is before the date it was reported.`);
    }
    if (rec.workStarted && rec.completed && rec.completed < rec.workStarted) core.fail("Completed is before work started.");
  },
  derive: deriveRepair,
};

// --------------------------------------------------------------------------
// Inspections register
// --------------------------------------------------------------------------

function inspectionNext(rec) {
  const months = Number(rec.everyMonths) || INSPECTION_MONTHS;
  if (rec.done) return core.addMonthsExact(rec.done, months);
  return rec.due || null;
}

function deriveInspection(rec, ctx) {
  const today = (ctx && ctx.today) || S.today();
  const warnings = [];
  let flag;
  if (!rec.done) {
    const u = core.urgency(rec.due, today);
    if (u === "overdue") {
      warnings.push(`Inspection was due on ${rec.due}.`);
      flag = "Overdue";
    } else if (rec.due && core.daysBetween(today, rec.due) <= INSPECTION_SOON_DAYS) flag = "Due soon";
    if (!rec.due) warnings.push("No due date. Set one so it appears in the calendar.");
  } else {
    if (rec.condition === "poor") {
      warnings.push("Found in poor condition. Raise repairs for what needs doing and consider an earlier next visit.");
      flag = "Poor";
    }
    if (!rec.findings) warnings.push("No findings written up.");
    if (!rec.photos || !rec.photos.length) warnings.push("No photos linked. Photos are the best evidence of condition.");
  }
  if (!flag && rec.toConfirm) flag = "To confirm";
  return { nextDue: inspectionNext(rec), _flag: flag, _warnings: warnings.length ? warnings : undefined };
}

const inspections = {
  name: "inspections",
  label: "Inspections",
  singular: "Inspection",
  prefix: "IN",
  columns: ["property", "kind", "due", "done", "condition", "nextDue"],
  help: INSPECTION_HELP,
  title: (r) => `${(INSPECTION_KINDS.find((k) => k[0] === r.kind) || ["", "Inspection"])[1]} inspection${r.done ? ` ${r.done}` : r.due ? ` due ${r.due}` : ""}`,
  fields: [
    { key: "property", label: "Property", type: "ref", ref: "properties", required: true },
    { key: "tenancy", label: "Tenancy", type: "ref", ref: "tenancies" },
    { key: "kind", label: "Kind", type: "select", options: INSPECTION_KINDS, default: "routine" },
    { key: "due", label: "Due", type: "date" },
    { key: "done", label: "Done", type: "date" },
    { key: "inspector", label: "Inspector", type: "text" },
    { key: "condition", label: "Condition", type: "select", options: CONDITIONS },
    { key: "everyMonths", label: "Inspect every (months)", type: "number", min: 1, max: 60, default: INSPECTION_MONTHS, help: INSPECTION_HELP },
    { key: "findings", label: "Findings", type: "textarea" },
    { key: "photos", label: "Photos", type: "list", help: "One link per line." },
    { key: "remarks", label: "Notes", type: "textarea" },
    { key: "toConfirm", label: "To confirm", type: "bool", help: "Loaded from an old document; someone still has to check it." },
    { key: "nextDue", label: "Next due", type: "date", computed: true },
  ],
  derive: deriveInspection,
};

// Marks an inspection done and books the next one. Returns { done, next }.
function completeInspection(rec, input, by, today) {
  if (rec.done) core.fail("That inspection is already marked done.");
  const when = (input && input.done) || today;
  const patch = { done: when };
  if (input && input.condition) patch.condition = input.condition;
  if (input && input.findings) patch.findings = input.findings;
  const done = core.update(inspections, rec, patch, by);
  const months = Number(rec.everyMonths) || INSPECTION_MONTHS;
  // From the date it was done, so the gap between visits stays at the cycle.
  const due = core.addMonthsExact(done.done, months);
  const next = core.create(inspections, { property: rec.property, tenancy: rec.tenancy, kind: "routine", due, inspector: rec.inspector, everyMonths: months }, { by });
  next.previous = rec.id;
  next.history[0].detail = `Next routine inspection after ${rec.id}`;
  done.next = next.id;
  done.history.push({ at: new Date().toISOString(), by, action: "next booked", detail: `Next due ${due} as ${next.id}` });
  return { done, next };
}

// --------------------------------------------------------------------------
// Calendar and overview
// --------------------------------------------------------------------------

async function calendarItems(ctx) {
  const today = ctx.today;
  const props = await propertyMap(ctx);
  const name = (id) => (props.get(id) && props.get(id).name) || id;
  const items = [];
  for (const r of await loadSafe(ctx, "repairs")) {
    if (!isOpen(r)) continue;
    for (const d of deadlinesFor(r, today)) {
      if (d.done) continue;
      items.push({
        date: d.due,
        title: `${d.label}: ${r.title}, ${name(r.property)}`,
        kind: "repair",
        ref: { reg: "repairs", id: r.id },
        note: d.rule,
      });
    }
  }
  const inspectionsAll = await loadSafe(ctx, "inspections");
  const booked = new Set();
  for (const i of inspectionsAll) {
    if (i.done) continue;
    booked.add(i.property);
    items.push({ date: i.due || null, title: `Inspection: ${name(i.property)}`, kind: "inspection", ref: { reg: "inspections", id: i.id }, owner: i.inspector || undefined, note: INSPECTION_HELP });
  }
  for (const p of await letDwellings(ctx)) {
    if (booked.has(p.id)) continue;
    items.push({ date: today, title: `No inspection booked: ${p.name || p.id}`, kind: "inspection", ref: { reg: "properties", id: p.id }, note: INSPECTION_HELP });
  }
  return items;
}

async function summary(ctx) {
  const today = ctx.today;
  const all = await loadSafe(ctx, "repairs");
  const open = all.filter(isOpen);
  let missed = 0;
  for (const r of open) missed += deadlinesFor(r, today).filter((d) => d.state === "missed").length;
  const yearAgo = core.addMonthsExact(today, -12);
  const finished = all.filter((r) => r.completed && r.reported && r.completed >= yearAgo && r.completed <= today);
  const avg = finished.length ? Math.round(finished.reduce((n, r) => n + core.daysBetween(r.reported, r.completed), 0) / finished.length) : null;
  const insp = await loadSafe(ctx, "inspections");
  const inspected = new Set(insp.filter((i) => i.done).map((i) => i.property));
  const dwellings = await letDwellings(ctx);
  const booked = new Set(insp.filter((i) => !i.done).map((i) => i.property));
  return {
    openRepairs: open.length,
    hazardsOpen: open.filter(isHazard).length,
    deadlinesMissed: missed,
    repairsOverdue: open.filter((r) => deadlinesFor(r, today).some((d) => d.state === "missed")).length,
    averageDaysToComplete: avg,
    completedLastYear: finished.length,
    inspectionsOverdue: insp.filter((i) => !i.done && i.due && i.due < today).length,
    letDwellings: dwellings.length,
    dwellingsNeverInspected: dwellings.filter((p) => !inspected.has(p.id)).length,
    dwellingsNotBooked: dwellings.filter((p) => !booked.has(p.id)).length,
  };
}

async function digest(ctx) {
  const s = await summary(ctx);
  return [
    `Repairs: ${s.openRepairs} open, ${s.hazardsOpen} hazards, ${s.deadlinesMissed} deadlines missed.`,
    `Inspections: ${s.inspectionsOverdue} overdue, ${s.dwellingsNeverInspected} let dwellings never inspected.`,
  ];
}

// --------------------------------------------------------------------------
// The disrepair timeline
// --------------------------------------------------------------------------

const CERT_LABELS = { gas: "Gas safety certificate", eicr: "Electrical report (EICR)", epc: "EPC", deposit: "Deposit protected", "smoke-co": "Smoke and CO alarms checked", legionella: "Legionella assessment", "right-to-rent": "Right to rent check", "fire-risk": "Fire risk assessment", pat: "PAT test", asbestos: "Asbestos survey", "oil-tank": "Oil tank inspection", other: "Certificate" };
const HOW_LABEL = Object.fromEntries(HOW);

function noteEvents(rec, source, ref) {
  return (rec.notes || []).map((n) => ({ date: String(n.at || "").slice(0, 10), kind: "note", title: `Note on ${source}`, detail: n.text, by: n.by, ref }));
}

// Everything dated about one property, oldest first.
async function disrepairTimeline(propertyId, ctx) {
  const props = await propertyMap(ctx);
  const property = props.get(propertyId);
  if (!property) core.fail("That property was not found.");
  const today = ctx.today;
  const events = [];
  let seq = 0;
  const push = (e) => events.push({ ...e, seq: seq++ });

  const tenancies = (await loadSafe(ctx, "tenancies")).filter((t) => t.property === propertyId);
  for (const t of tenancies) {
    const ref = { reg: "tenancies", id: t.id };
    if (t.startDate) push({ date: t.startDate, kind: "tenancy", title: `Tenancy began: ${t.tenant || t.id}`, detail: t.tenancyType ? `Type: ${t.tenancyType}` : undefined, ref });
    if (t.endDate) push({ date: t.endDate, kind: "tenancy", title: `Tenancy ${t.endDate > today ? "ends" : "ended"}: ${t.tenant || t.id}`, ref });
    for (const n of noteEvents(t, `tenancy of ${t.tenant || t.id}`, ref)) push(n);
  }

  const repairList = (await loadSafe(ctx, "repairs")).filter((r) => r.property === propertyId);
  for (const r of repairList) {
    const ref = { reg: "repairs", id: r.id };
    for (const [key, label] of STEPS) {
      if (!r[key]) continue;
      let detail;
      if (key === "reported") detail = [r.reportedBy ? `By ${r.reportedBy}` : null, r.reportedHow ? `by ${(HOW_LABEL[r.reportedHow] || r.reportedHow).toLowerCase()}` : null].filter(Boolean).join(" ") + (r.description ? `${r.reportedBy || r.reportedHow ? ". " : ""}${r.description}` : "");
      if (key === "completed") detail = [r.contractor ? `By ${r.contractor}` : null, r.cost ? `cost £${(r.cost / 100).toFixed(2)}` : null, r.recharge ? "recharged to tenant" : null].filter(Boolean).join(", ");
      push({ date: r[key], kind: "repair", step: key, title: `${label}: ${r.title}`, detail: detail || undefined, ref, hazard: isHazard(r) || undefined });
    }
    for (const n of noteEvents(r, `repair: ${r.title}`, ref)) push(n);
  }

  const insp = (await loadSafe(ctx, "inspections")).filter((i) => i.property === propertyId);
  for (const i of insp) {
    const ref = { reg: "inspections", id: i.id };
    if (i.done) {
      push({ date: i.done, kind: "inspection", title: `Inspection done${i.condition ? `, condition ${i.condition}` : ""}${i.inspector ? ` (${i.inspector})` : ""}`, detail: i.findings || undefined, ref, photos: i.photos && i.photos.length ? i.photos : undefined });
    } else if (i.due) {
      push({ date: i.due, kind: "inspection", title: `Inspection ${i.due < today ? "was due" : "due"}`, ref });
    }
    for (const n of noteEvents(i, "inspection", ref)) push(n);
  }

  if (ctx.registers && ctx.registers.certificates) {
    for (const c of (await loadSafe(ctx, "certificates")).filter((x) => x.property === propertyId)) {
      const ref = { reg: "certificates", id: c.id };
      const label = CERT_LABELS[c.certType] || "Certificate";
      if (c.issued) push({ date: c.issued, kind: "certificate", title: `${label} issued${c.reference ? `, ref ${c.reference}` : ""}`, detail: c.contractor ? `By ${c.contractor}` : undefined, ref });
      if (c.copyToTenant) push({ date: c.copyToTenant, kind: "certificate", title: `${label}: copy given to tenant`, ref });
    }
  }

  for (const n of noteEvents(property, "the property", { reg: "properties", id: property.id })) push(n);

  events.sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.seq - b.seq);
  for (const e of events) delete e.seq;

  return {
    today,
    property: { id: property.id, name: property.name, kind: property.kind, address: property.address, postcode: property.postcode },
    tenancies: tenancies.map((t) => ({ id: t.id, tenant: t.tenant, startDate: t.startDate, endDate: t.endDate, status: t.status })),
    repairs: repairList.map((r) => ({ id: r.id, title: r.title, status: r.status, reported: r.reported, hazard: isHazard(r), deadlines: deadlinesFor(r, today) })),
    events,
  };
}

// --------------------------------------------------------------------------
// The weekly repairs board
// --------------------------------------------------------------------------

const BOARD_RECENT_DAYS = 14;

async function repairsBoard(ctx) {
  const today = ctx.today;
  const props = await propertyMap(ctx);
  const all = await loadSafe(ctx, "repairs");
  const row = async (r) => {
    const d = await deriveRepair(r, ctx);
    const worst = d.deadlines.find((x) => x.state === "missed") ? "missed" : d.deadlines.find((x) => x.state === "due") ? "due" : "upcoming";
    return { id: r.id, title: r.title, property: r.property, _property: (props.get(r.property) && props.get(r.property).name) || r.property, category: r.category, priority: r.priority, status: r.status, reported: r.reported, hazard: isHazard(r), contractor: r.contractor, daysOpen: d.daysOpen, nextDeadline: d.nextDeadline, deadlineState: worst, deadlines: d.deadlines };
  };
  const rank = { missed: 0, due: 1, upcoming: 2 };
  const groups = [];
  for (const [status, label] of STATUSES.filter((s) => OPEN.includes(s[0]))) {
    const rows = [];
    for (const r of all.filter((x) => (x.status || "open") === status)) rows.push(await row(r));
    rows.sort((a, b) => rank[a.deadlineState] - rank[b.deadlineState] || Number(b.hazard) - Number(a.hazard) || String(a.nextDeadline || "9999").localeCompare(String(b.nextDeadline || "9999")));
    groups.push({ status, label, repairs: rows });
  }
  const since = addDays(today, -BOARD_RECENT_DAYS);
  const recent = [];
  for (const r of all.filter((x) => !isOpen(x) && x.completed && x.completed >= since)) recent.push(await row(r));
  recent.sort((a, b) => String(b.reported).localeCompare(String(a.reported)));
  const open = groups.reduce((n, g) => n + g.repairs.length, 0);
  return {
    today,
    groups,
    recentlyDone: recent,
    counts: {
      open,
      missed: groups.reduce((n, g) => n + g.repairs.filter((r) => r.deadlineState === "missed").length, 0),
      due: groups.reduce((n, g) => n + g.repairs.filter((r) => r.deadlineState === "due").length, 0),
      hazards: groups.reduce((n, g) => n + g.repairs.filter((r) => r.hazard).length, 0),
    },
  };
}

// --------------------------------------------------------------------------
// Routes and record pages
// --------------------------------------------------------------------------

const routes = {
  "GET disrepair": async ({ q, ctx }) => {
    if (!q.property) core.fail("Choose a property.");
    return disrepairTimeline(String(q.property), ctx);
  },

  "GET repairsboard": async ({ ctx }) => repairsBoard(ctx),

  "GET repairrules": async () => ({ awaab: AWAAB, completeDays: COMPLETE_DAYS, inspectionMonths: INSPECTION_MONTHS, bankHolidays: BANK_HOLIDAYS }),

  // body: { id, done?, condition?, findings? }
  "POST inspectiondone": async ({ user, body, ctx }) => {
    const { store } = require("../store");
    const E = require("./index");
    const rec = await store.get(E.collection("inspections"), String((body && body.id) || ""));
    if (!rec) core.fail("That inspection was not found.");
    const { done, next } = completeInspection(rec, body, user.email, ctx.today);
    await store.put(E.collection("inspections"), done);
    await store.put(E.collection("inspections"), next);
    ctx.forget("inspections");
    try {
      await store.log("activity", { at: new Date().toISOString(), by: user.email, action: "marked inspection done", ref: rec.id, detail: `Next due ${next.due}` }, 2000);
    } catch (err) {
      console.error("Activity log failed", err);
    }
    return { record: done, next };
  },
};

async function related(regName, rec, ctx) {
  const titled = (reg) => (r) => ({ ...r, _title: reg.title(r) });
  const inspFor = async (pid) => (await loadSafe(ctx, "inspections")).filter((i) => i.property === pid);
  if (regName === "repairs") {
    const others = (await loadSafe(ctx, "repairs")).filter((r) => r.id !== rec.id && r.property === rec.property);
    const others2 = [];
    for (const r of others) others2.push({ ...r, ...(await deriveRepair(r, ctx)), _title: r.title });
    others2.sort((a, b) => String(b.reported).localeCompare(String(a.reported)));
    const insp = await inspFor(rec.property);
    const lastDone = insp.filter((i) => i.done).sort((a, b) => b.done.localeCompare(a.done))[0];
    const nextBooked = insp.filter((i) => !i.done).sort((a, b) => String(a.due || "9999").localeCompare(String(b.due || "9999")))[0];
    return {
      otherRepairs: others2,
      lastInspection: lastDone ? { ...titled(inspections)(lastDone), ...deriveInspection(lastDone, ctx) } : null,
      nextInspection: nextBooked ? titled(inspections)(nextBooked) : null,
      steps: STEPS,
    };
  }
  if (regName === "inspections") {
    const insp = await inspFor(rec.property);
    const chain = insp.filter((i) => i.id !== rec.id).sort((a, b) => String(b.done || b.due || "").localeCompare(String(a.done || a.due || ""))).map((i) => ({ ...titled(inspections)(i), ...deriveInspection(i, ctx) }));
    const reps = [];
    for (const r of (await loadSafe(ctx, "repairs")).filter((x) => x.property === rec.property)) reps.push({ ...r, ...(await deriveRepair(r, ctx)), _title: r.title });
    reps.sort((a, b) => String(b.reported).localeCompare(String(a.reported)));
    return { otherInspections: chain, repairs: reps };
  }
  return undefined;
}

module.exports = {
  area: "estate",
  registers: [repairs, inspections],
  routes,
  related,
  obligations: calendarItems,
  summary,
  digest,
  // For other modules and tests.
  AWAAB,
  COMPLETE_DAYS,
  INSPECTION_MONTHS,
  BANK_HOLIDAYS,
  STEPS,
  isWorkingDay,
  addWorkingDays,
  addDays,
  isOpen,
  isHazard,
  deadlines,
  deadlinesFor,
  completeInspection,
  disrepairTimeline,
  repairsBoard,
  stepLabel,
};
