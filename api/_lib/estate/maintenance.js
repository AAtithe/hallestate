// Planned and cyclical maintenance: the jobs that come round every year or
// every few years (boiler services, chimney sweeps, gutters, septic tanks,
// tree surveys, external decoration), alongside the reactive repairs.
//
// Two registers:
//   maintenancePlans (MP)  one line per recurring job at a property, or
//                          estate-wide (woodland, tracks). Holds the cycle and
//                          when it was last done; the next date is worked out.
//   workOrders (JB)        a job raised from a plan: booked, done, cost. When
//                          a job is marked done the plan's "last done" moves on.
// Jobs use the prefix JB, not WO: the shop already uses "WO-" for Orchards
// orders in another collection and the two would be easy to mix up.
//
// Intervals in TASKS are what is typical, not what the law requires, unless
// the task is marked statutory. Where the law sets a duty but not a fixed
// interval (septic tanks, legionella), the help says so.

const core = require("./core");
const S = require("../../../assets/js/stays");

// --------------------------------------------------------------------------
// Tasks
// --------------------------------------------------------------------------

const NESTING_NOTE =
  "Avoid March to August, the main bird nesting season. Disturbing an active nest is an offence under the Wildlife and Countryside Act 1981, so check for nests before any work.";

// months: a typical interval. season: the preferred window. statutory: the
// law requires the job (the interval may still be good practice). certType:
// the compliance certificate the job produces, if any.
const TASKS = {
  "boiler-service": { label: "Boiler service (gas or LPG)", months: 12, guidance: "Yearly, as boiler makers ask to keep the warranty. In a let home it is usually done on the same visit as the gas safety check." },
  "oil-boiler-service": { label: "Oil boiler service", months: 12, certType: "oil-tank", guidance: "Yearly, by an OFTEC registered technician, as OFTEC advises. Ask them to check the tank, bund and pipework on the same visit." },
  "biomass-service": { label: "Biomass boiler service", months: 12, season: "summer", guidance: "Typically yearly, out of the heating season, with ash and flue cleaning between services as the maker says. If the boiler earns RHI payments, the scheme rules require it to be maintained to the maker's instructions." },
  "heat-pump-service": { label: "Heat pump service", months: 12, guidance: "Typically yearly, by an MCS installer or the maker's engineer. Makers often make it a condition of the warranty." },
  "district-heating-service": { label: "District heating service (Halecat)", months: 12, season: "summer", guidance: "Typically yearly, out of the heating season: boiler plant, pumps, heat meters and the network. Heat networks are regulated (Heat Network (Metering and Billing) Regulations 2014, and Ofgem from 2026), so keep the service records." },
  "chimney-sweep": { label: "Chimney sweep", months: 12, season: "autumn", certType: null, guidance: "At least yearly for wood burners and open fires, more often in heavy use, as HETAS advises. Sweep before winter, and keep the sweep's certificate: insurers may ask for it." },
  "gutters-and-downpipes": { label: "Gutters and downpipes", months: 12, season: "autumn", guidance: "Typically yearly, after the leaves fall. Blocked gutters are a common cause of damp." },
  "roof-inspection": { label: "Roof inspection", months: 12, season: "spring", guidance: "Typically yearly after the winter storms: slipped slates, flashings, valleys and ridge." },
  "septic-tank-empty": { label: "Septic tank emptying", months: 12, statutory: true, guidance: "Typically every 12 months, but it depends on the tank size and how many people use it. The Environment Agency's general binding rules require the tank to be emptied and maintained, by a registered waste carrier, with records kept." },
  "treatment-plant-service": { label: "Sewage treatment plant service", months: 12, statutory: true, guidance: "Typically yearly, or as the maker says. The general binding rules require the plant to be maintained by someone competent and emptied by a registered waste carrier." },
  "water-tank-and-legionella": { label: "Water tanks and legionella", months: 24, certType: "legionella", statutory: true, guidance: "The duty to assess the legionella risk is law (Health and Safety at Work etc. Act 1974, HSE ACOP L8). Reviewing every 2 years, or when the system changes, is good practice. Check stored water tanks on the same visit." },
  "fire-alarm-service": { label: "Fire alarm service", months: 6, statutory: true, guidance: "Every 6 months, as BS 5839-1 recommends. Where the Fire Safety Order 2005 applies (the holiday let, commercial units, shared parts), the alarm must be kept maintained." },
  "emergency-lighting": { label: "Emergency lighting test", months: 12, statutory: true, guidance: "A full-duration test yearly (BS 5266-1), with a short monthly flick test by the estate. Required to be maintained where the Fire Safety Order 2005 applies." },
  extinguishers: { label: "Fire extinguisher service", months: 12, statutory: true, guidance: "Yearly service (BS 5306-3). Extinguishers provided under the Fire Safety Order 2005 must be maintained." },
  "smoke-co-alarm-test": { label: "Smoke and CO alarm check", months: 12, certType: "smoke-co", guidance: "The law requires a check on the first day of each tenancy (Smoke and Carbon Monoxide Alarm (England) Regulations 2015, amended 2022), and repair once told of a fault. A yearly check between tenancies is good practice." },
  "external-decoration": { label: "External decoration", months: 72, season: "summer", guidance: "Typically every 5 to 7 years, depending on exposure. Paint in dry weather. Check the lease first: on a full repairing lease it is the tenant's job." },
  "internal-decoration": { label: "Internal decoration", months: 84, guidance: "Typically every 5 to 7 years, or between tenancies." },
  "window-and-door-care": { label: "Windows and doors", months: 24, season: "summer", guidance: "Typically every 2 years: ease and adjust, check seals and putty, treat timber." },
  "drains-cctv": { label: "Drains CCTV survey", months: 60, guidance: "Typically every 5 years, or sooner after blockages." },
  "tree-safety-survey": { label: "Tree safety survey", months: 24, season: "winter", guidance: `Every 1 to 3 years depending on the risk zone: yearly beside roads, paths and buildings, less often in quiet woodland. There is no fixed legal interval, but the Occupiers' Liability Acts 1957 and 1984 set a duty of care. ${NESTING_NOTE}` },
  "hedge-and-verge": { label: "Hedges and verges", months: 12, season: "autumn", guidance: `Typically yearly. On or beside agricultural land, hedgerows must not be cut or trimmed from 1 March to 31 August (Hedgerows (England) Regulations 2024). ${NESTING_NOTE}` },
  "track-and-drive": { label: "Tracks and drives", months: 12, season: "spring", guidance: "Typically yearly after the winter: potholes, drainage grips and culverts." },
  "gates-and-fences": { label: "Gates and fences", months: 12, season: "spring", guidance: "Typically yearly. Stock-proof boundaries may be a tenancy obligation; check the agreement." },
  "play-or-public-area-check": { label: "Public area check", months: 12, guidance: "Typically a yearly inspection of play areas, car parks, paths and public routes, with routine visual checks between. No fixed legal interval, but the Occupiers' Liability Acts set a duty of care." },
  "lightning-protection": { label: "Lightning protection test", months: 12, guidance: "Typically a yearly visual inspection and test (BS EN 62305), with fuller testing every few years." },
  "pat-testing": { label: "PAT testing", months: 12, certType: "pat", guidance: "Typically yearly for appliances supplied with furnished lets and the holiday let. Not a strict legal interval: it is how the landlord shows the appliances are safe." },
  "gas-safety-annual": { label: "Gas safety check", months: 12, certType: "gas", statutory: true, guidance: "Every 12 months for let homes and holiday lets with gas or LPG appliances (Gas Safety (Installation and Use) Regulations 1998). Give the tenant a copy within 28 days." },
  "eicr-5-yearly": { label: "Electrical report (EICR)", months: 60, certType: "eicr", statutory: true, guidance: "At least every 5 years for let homes (Electrical Safety Standards in the Private Rented Sector (England) Regulations 2020). Give the tenant a copy within 28 days." },
  other: { label: "Other", months: 12, guidance: "" },
};
const TASK_OPTIONS = Object.keys(TASKS).map((k) => [k, TASKS[k].label]);

// Months in each preferred window.
const SEASONS = { spring: [3, 4, 5], summer: [6, 7, 8], autumn: [9, 10, 11], winter: [12, 1, 2] };
const SEASON_OPTIONS = [["any", "Any time"], ["spring", "Spring (March to May)"], ["summer", "Summer (June to August)"], ["autumn", "Autumn (September to November)"], ["winter", "Winter (December to February)"]];

const JOB_STATUSES = [["planned", "Planned"], ["booked", "Booked"], ["done", "Done"], ["cancelled", "Cancelled"]];
const OPEN_JOB = ["planned", "booked"];

const DUE_WINDOW_DAYS = 60;

// Certificate types from compliance, read lazily so this file still loads if
// compliance changes.
function certTypes() {
  try {
    const C = require("./compliance");
    return Object.keys(C.RULES).map((k) => [k, C.RULES[k].label]);
  } catch {
    return [["gas", "Gas"], ["eicr", "EICR"], ["other", "Other"]];
  }
}

// --------------------------------------------------------------------------
// Dates
// --------------------------------------------------------------------------

function monthOf(iso) {
  return Number(iso.slice(5, 7));
}

function lastDayOfMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

// The first day of the next window at or after iso.
function nextWindowStart(iso, months) {
  let [y, m] = iso.split("-").map(Number);
  for (let i = 0; i < 13; i++) {
    if (months.includes(m)) return `${y}-${String(m).padStart(2, "0")}-01`;
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return iso;
}

// The last day of the window before iso.
function prevWindowEnd(iso, months) {
  let [y, m] = iso.split("-").map(Number);
  for (let i = 0; i < 13; i++) {
    if (months.includes(m)) return lastDayOfMonth(y, m);
    m--;
    if (m < 1) { m = 12; y--; }
  }
  return iso;
}

// Moves a date into the preferred season. Already in the window: unchanged.
// Otherwise the nearer edge of a window, with three limits:
//   - statutory jobs are never moved later than the legal date, only earlier;
//   - a first job set from "start from" is never moved earlier (it means
//     "not before");
//   - an earlier date must still be after the last time it was done.
// Cycles shorter than a year are not moved: they come round every season.
function seasonShift(iso, plan, opts = {}) {
  const months = SEASONS[plan.season];
  if (!iso || !months || Number(plan.everyMonths) < 12) return iso;
  if (months.includes(monthOf(iso))) return iso;
  const later = nextWindowStart(iso, months);
  const earlier = prevWindowEnd(iso, months);
  const earlierOk = !opts.notBefore && (!opts.after || earlier > opts.after);
  if (plan.statutory) return earlierOk ? earlier : iso;
  if (!earlierOk) return later;
  return core.daysBetween(earlier, iso) <= core.daysBetween(iso, later) ? earlier : later;
}

// The next date after a job done on `from`.
function dueAfter(from, plan) {
  const every = Number(plan.everyMonths) || 12;
  return seasonShift(core.addMonthsExact(from, every), plan, { after: from });
}

// When the plan is next due: from the last time it was done, or from the
// start date if it has never been done.
function nextDue(plan) {
  if (plan.lastDone) return dueAfter(plan.lastDone, plan);
  if (plan.startFrom) return seasonShift(plan.startFrom, plan, { notBefore: true });
  return null;
}

// Every date the plan falls due from its next date up to `to`, plus the last
// time it was done if that is on or after `from`. Used for budgets and the
// programme.
function occurrences(plan, from, to) {
  const out = [];
  if (plan.lastDone && plan.lastDone >= from && plan.lastDone <= to) out.push({ date: plan.lastDone, done: true });
  let d = nextDue(plan);
  let guard = 0;
  while (d && d <= to && guard++ < 400) {
    if (d >= from) out.push({ date: d, done: false });
    const n = dueAfter(d, plan);
    if (n <= d) break;
    d = n;
  }
  return out;
}

function isActive(plan) {
  return plan && !plan.archived && plan.active !== "no";
}

function isOpenJob(job) {
  return job && !job.archived && OPEN_JOB.includes(job.status || "planned");
}

function addDays(iso, n) {
  const t = new Date(`${iso}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

// --------------------------------------------------------------------------
// Loading
// --------------------------------------------------------------------------

async function loadSafe(ctx, regName) {
  if (!ctx || !ctx.registers || !ctx.registers[regName]) return [];
  try {
    return (await ctx.load(regName)).filter((r) => r && !r.archived);
  } catch (err) {
    console.error("Maintenance could not load", regName, err);
    return [];
  }
}

async function propertyNames(ctx) {
  return new Map((await loadSafe(ctx, "properties")).map((p) => [p.id, p.name || p.id]));
}

// --------------------------------------------------------------------------
// Plans register
// --------------------------------------------------------------------------

function taskOf(plan) {
  return TASKS[plan.task] || TASKS.other;
}

function yearCost(plan, year) {
  if (!isActive(plan)) return { count: 0, cost: 0 };
  const occ = occurrences(plan, `${year}-01-01`, `${year}-12-31`);
  return { count: occ.length, cost: occ.length * (plan.estimatedCost || 0) };
}

function derivePlan(rec, ctx) {
  const today = (ctx && ctx.today) || S.today();
  const due = nextDue(rec);
  const active = isActive(rec);
  const days = due ? core.daysBetween(today, due) : null;
  const state = !active ? "paused" : !due ? "undated" : days < 0 ? "overdue" : days <= DUE_WINDOW_DAYS ? "due" : "upcoming";
  const warnings = [];
  if (active) {
    if (!due) warnings.push("No next date. Add when it was last done, or a date to start from.");
    if (state === "overdue") warnings.push(`${rec.statutory ? "Required by law and overdue" : "Overdue"}: was due ${due}. Raise a job and book it.`);
    if (!rec.contractor) warnings.push("No contractor recorded.");
    if (due && ["tree-safety-survey", "hedge-and-verge"].includes(rec.task) && monthOf(due) >= 3 && monthOf(due) <= 8) warnings.push(`Falls in the bird nesting season. ${NESTING_NOTE}`);
  }
  let flag;
  if (state === "overdue") flag = rec.statutory ? "Statutory overdue" : "Overdue";
  else if (state === "due") flag = "Due soon";
  else if (!active) flag = "Paused";
  else if (rec.toConfirm) flag = "To confirm";
  else if (!rec.contractor) flag = "No contractor";
  const thisYear = yearCost(rec, Number(today.slice(0, 4)));
  return {
    nextDue: due,
    dueState: state,
    daysToDue: days,
    costThisYear: thisYear.cost,
    timesThisYear: thisYear.count,
    guidance: taskOf(rec).guidance || undefined,
    _flag: flag,
    _warnings: warnings.length ? warnings : undefined,
  };
}

const maintenancePlans = {
  name: "maintenancePlans",
  label: "Maintenance plans",
  singular: "Maintenance plan",
  prefix: "MP",
  tab: false,
  columns: ["property", "task", "everyMonths", "lastDone", "nextDue", "contractor", "estimatedCost"],
  help: "Every job that comes round on a cycle: services, sweeps, gutters, septic tanks, surveys, decoration. The next date is worked out from when it was last done.",
  title: (r) => r.title,
  fields: [
    { key: "property", label: "Property", type: "ref", ref: "properties", help: "Leave empty for an estate-wide job, such as the woodland tree survey." },
    { key: "title", label: "What", type: "text", required: true, placeholder: "Oil boiler service" },
    { key: "task", label: "Task", type: "select", options: TASK_OPTIONS, default: "other" },
    { key: "everyMonths", label: "Every (months)", type: "number", required: true, min: 1, max: 240, default: 12, help: "Typical: 12 for services and sweeps, 6 for fire alarms, 24 for legionella reviews, 60 for EICRs, 72 for external decoration." },
    { key: "lastDone", label: "Last done", type: "date" },
    { key: "startFrom", label: "Start from", type: "date", help: "For a job never done: the first date it is due." },
    { key: "season", label: "Preferred season", type: "select", options: SEASON_OPTIONS, default: "any", help: "The next date moves into this window. Gutters after leaf fall, sweeps before winter, tree work outside the nesting season." },
    { key: "statutory", label: "Required by law", type: "bool", help: "The law requires this job, such as the yearly gas safety check for a let home or the fire alarm in the holiday let. A statutory date is never moved later to suit a season." },
    { key: "linkedCertType", label: "Certificate it produces", type: "select", options: certTypes(), help: "When the job is done you are reminded to add the certificate under Compliance." },
    { key: "contractor", label: "Contractor", type: "text", group: "Contractor and cost" },
    { key: "contractorPhone", label: "Contractor phone", type: "text", group: "Contractor and cost" },
    { key: "estimatedCost", label: "Estimated cost each time", type: "money", group: "Contractor and cost" },
    { key: "active", label: "Active", type: "select", options: [["yes", "Active"], ["no", "Paused"]], default: "yes", group: "Contractor and cost", help: "Paused plans are kept but not raised, budgeted or chased." },
    { key: "remarks", label: "Notes", type: "textarea", group: "Contractor and cost" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Contractor and cost", help: "Loaded from an old document; someone still has to check it." },
    { key: "nextDue", label: "Next due", type: "date", computed: true },
    { key: "costThisYear", label: "Budget this year", type: "money", computed: true },
  ],
  validate(rec) {
    if (rec.everyMonths !== null && rec.everyMonths !== undefined && !Number.isInteger(rec.everyMonths)) core.fail("Every (months) must be a whole number.");
  },
  derive: derivePlan,
};

// --------------------------------------------------------------------------
// Jobs register
// --------------------------------------------------------------------------

function deriveJob(rec, ctx) {
  const today = (ctx && ctx.today) || S.today();
  const warnings = [];
  let flag;
  const open = isOpenJob(rec);
  if (open && rec.bookedFor && rec.bookedFor < today) {
    warnings.push(`Booked for ${rec.bookedFor} and not marked done. Mark it done, or rebook it.`);
    flag = "Booked date passed";
  } else if (open && rec.due && rec.due < today) {
    warnings.push(`Was due ${rec.due}.${rec.status === "planned" ? " Book a contractor." : ""}`);
    flag = "Overdue";
  } else if (open && rec.status === "planned") flag = "To book";
  if (rec.status === "done" && !rec.done) warnings.push("Marked done with no date. Add the date it was done.");
  return { _flag: flag, _warnings: warnings.length ? warnings : undefined };
}

const workOrders = {
  name: "workOrders",
  label: "Maintenance jobs",
  singular: "Maintenance job",
  prefix: "JB",
  tab: false,
  columns: ["property", "due", "status", "bookedFor", "contractor", "cost", "done"],
  help: "Each planned job raised from a maintenance plan: booked, done and paid.",
  title: (r) => r.title,
  fields: [
    { key: "plan", label: "Plan", type: "ref", ref: "maintenancePlans" },
    { key: "property", label: "Property", type: "ref", ref: "properties" },
    { key: "title", label: "What", type: "text", required: true },
    { key: "due", label: "Due", type: "date" },
    { key: "status", label: "Status", type: "select", options: JOB_STATUSES, default: "planned" },
    { key: "bookedFor", label: "Booked for", type: "date" },
    { key: "contractor", label: "Contractor", type: "text" },
    { key: "cost", label: "Cost", type: "money", group: "Done", help: "What it actually cost, for the budget." },
    { key: "invoiceRef", label: "Invoice reference", type: "text", group: "Done" },
    { key: "done", label: "Done on", type: "date", group: "Done" },
    { key: "outcome", label: "Outcome", type: "textarea", group: "Done", help: "What was found and done. Note any defects: they may need a repair." },
    { key: "followUpRepair", label: "Follow-up repair", type: "ref", ref: "repairs", group: "Done" },
  ],
  derive: deriveJob,
};

// --------------------------------------------------------------------------
// Raising jobs and marking them done
// --------------------------------------------------------------------------

// Creates planned jobs for plans due within the window, or for the plans
// named. A plan with a job still open is skipped, so raising twice is safe.
function raiseJobs(plans, jobs, input, ctx, by) {
  const today = ctx.today;
  const ids = Array.isArray(input && input.planIds) && input.planIds.length ? input.planIds.map(String) : null;
  const asked = input && input.withinDays !== undefined && input.withinDays !== null && input.withinDays !== "" ? Number(input.withinDays) : DUE_WINDOW_DAYS;
  if (!Number.isFinite(asked)) core.fail("Within how many days must be a number.");
  const within = Math.max(0, Math.min(730, Math.round(asked)));
  const until = addDays(today, within);
  const openFor = new Map();
  for (const j of jobs) if (isOpenJob(j) && j.plan) openFor.set(j.plan, j.id);
  const created = [];
  const skipped = [];
  const chosen = ids ? plans.filter((p) => ids.includes(p.id)) : plans;
  if (ids) for (const id of ids) if (!plans.some((p) => p.id === id)) skipped.push({ plan: id, reason: "not found" });
  for (const p of chosen) {
    if (!isActive(p)) { if (ids) skipped.push({ plan: p.id, reason: "paused" }); continue; }
    const due = nextDue(p);
    if (!ids && (!due || due > until)) continue;
    if (openFor.has(p.id)) { skipped.push({ plan: p.id, reason: "a job is already open", job: openFor.get(p.id) }); continue; }
    const job = core.create(workOrders, { plan: p.id, property: p.property || null, title: p.title, due: due || today, status: "planned", contractor: p.contractor || null }, { by, ctx });
    openFor.set(p.id, job.id);
    created.push(job);
  }
  return { created, skipped, until };
}

// Words in an outcome that suggest a defect needing a repair.
const DEFECT_WORDS = /\b(defect|defective|damage|damaged|crack|cracked|leak|leaking|broken|fail|failed|rot|rotten|unsafe|corroded|corrosion|worn|missing|blocked|repair|replace|condemned|at risk|immediately dangerous|c1|c2)\b/i;

const REPAIR_CATEGORY = {
  "boiler-service": "heating", "oil-boiler-service": "heating", "biomass-service": "heating", "heat-pump-service": "heating", "district-heating-service": "heating",
  "gas-safety-annual": "heating", "chimney-sweep": "fire-safety", "fire-alarm-service": "fire-safety", "emergency-lighting": "fire-safety", extinguishers: "fire-safety",
  "smoke-co-alarm-test": "fire-safety", "gutters-and-downpipes": "roof", "roof-inspection": "roof", "septic-tank-empty": "plumbing", "treatment-plant-service": "plumbing",
  "drains-cctv": "plumbing", "water-tank-and-legionella": "plumbing", "eicr-5-yearly": "electrical", "pat-testing": "electrical", "lightning-protection": "electrical",
  "window-and-door-care": "windows-doors", "external-decoration": "structure",
};

function completeJob(job, plan, input, by, today) {
  if (!isOpenJob(job)) core.fail(job.status === "done" ? "That job is already marked done." : "That job is cancelled.");
  const when = (input && input.done) || today;
  if (!S.isIso(String(when))) core.fail("Done on must be a date.");
  if (when > today) core.fail("Done on can't be in the future.");
  const patch = { status: "done", done: when };
  if (input && input.cost !== undefined && input.cost !== null && input.cost !== "") patch.cost = input.cost;
  if (input && input.outcome) patch.outcome = input.outcome;
  if (input && input.invoiceRef) patch.invoiceRef = input.invoiceRef;
  const doneJob = core.update(workOrders, job, patch, by);
  let nextPlan = null;
  if (plan) {
    // Only move forward: a late entry for an older job must not wind the cycle back.
    if (!plan.lastDone || when > plan.lastDone) {
      nextPlan = core.update(maintenancePlans, plan, { lastDone: when }, by);
      nextPlan.history[nextPlan.history.length - 1].detail += ` (job ${job.id} done)`;
    } else nextPlan = plan;
  }
  const out = { record: doneJob, plan: nextPlan, nextDue: nextPlan ? nextDue(nextPlan) : null };
  const certType = plan && plan.linkedCertType;
  if (certType) {
    let label = certType;
    try {
      const C = require("./compliance");
      label = (C.RULES[certType] && C.RULES[certType].label) || certType;
    } catch { /* label stays the key */ }
    out.certificate = {
      certType,
      label,
      hint: `Add the new ${label.toLowerCase()} under Compliance, with its date and reference.`,
      preset: { property: job.property || undefined, certType, issued: when },
    };
  }
  if (doneJob.outcome && DEFECT_WORDS.test(doneJob.outcome)) {
    out.repair = {
      hint: "The outcome mentions a defect. Raise a repair so it is tracked to completion.",
      preset: {
        property: job.property || undefined,
        title: `Found on ${job.title.toLowerCase()}`.slice(0, 120),
        category: REPAIR_CATEGORY[plan && plan.task] || "other",
        reported: when,
        reportedHow: "inspection",
        description: doneJob.outcome.slice(0, 2000),
        contractor: doneJob.contractor || undefined,
      },
    };
  }
  return out;
}

// --------------------------------------------------------------------------
// Budget
// --------------------------------------------------------------------------

// Repairs costs for the year, read defensively: the repairs module may not
// have a cost field, or may be missing.
async function unplannedCosts(ctx, year) {
  const reg = ctx.registers && ctx.registers.repairs;
  if (!reg || !reg.fields.some((f) => f.key === "cost")) return null;
  const months = Array(12).fill(0);
  let total = 0;
  let count = 0;
  for (const r of await loadSafe(ctx, "repairs")) {
    const when = r.completed || r.reported;
    const cost = Number(r.cost);
    if (!when || !Number.isFinite(cost) || !cost || String(when).slice(0, 4) !== String(year)) continue;
    months[monthOf(when) - 1] += cost;
    total += cost;
    count++;
  }
  return { total, count, months };
}

async function budget(ctx, year) {
  const y = Number(year) || Number(ctx.today.slice(0, 4));
  if (y < 2000 || y > 2100) core.fail("Choose a year between 2000 and 2100.");
  const from = `${y}-01-01`;
  const to = `${y}-12-31`;
  const names = await propertyNames(ctx);
  const plans = (await loadSafe(ctx, "maintenancePlans")).filter(isActive);
  const jobs = await loadSafe(ctx, "workOrders");
  const planById = new Map(plans.map((p) => [p.id, p]));
  const months = Array.from({ length: 12 }, (_, i) => ({ month: `${y}-${String(i + 1).padStart(2, "0")}`, planned: 0, actual: 0, unplanned: 0 }));
  const byProperty = new Map();
  const byTask = new Map();
  const row = (map, key, base) => {
    if (!map.has(key)) map.set(key, { ...base, planned: 0, actual: 0, jobs: 0 });
    return map.get(key);
  };
  const propRow = (pid) => row(byProperty, pid || "", { property: pid || null, name: pid ? names.get(pid) || pid : "Estate-wide" });
  const taskRow = (task) => row(byTask, task || "other", { task: task || "other", label: (TASKS[task] || TASKS.other).label });
  const items = [];
  for (const p of plans) {
    for (const o of occurrences(p, from, to)) {
      const cost = p.estimatedCost || 0;
      months[monthOf(o.date) - 1].planned += cost;
      propRow(p.property).planned += cost;
      taskRow(p.task).planned += cost;
      items.push({ date: o.date, plan: p.id, title: p.title, property: p.property || null, cost, done: o.done });
    }
  }
  for (const j of jobs) {
    if (j.status !== "done" || !j.done || j.done < from || j.done > to) continue;
    const cost = Number(j.cost) || 0;
    const plan = planById.get(j.plan);
    months[monthOf(j.done) - 1].actual += cost;
    const pr = propRow(j.property || (plan && plan.property));
    pr.actual += cost;
    pr.jobs++;
    const tr = taskRow(plan ? plan.task : "other");
    tr.actual += cost;
    tr.jobs++;
  }
  const unplanned = await unplannedCosts(ctx, y);
  if (unplanned) unplanned.months.forEach((v, i) => { months[i].unplanned = v; });
  const sum = (list, k) => list.reduce((n, x) => n + x[k], 0);
  const sortRows = (a, b) => b.planned + b.actual - (a.planned + a.actual) || String(a.name || a.label).localeCompare(String(b.name || b.label));
  items.sort((a, b) => a.date.localeCompare(b.date));
  return {
    year: y,
    today: ctx.today,
    months,
    byProperty: [...byProperty.values()].sort(sortRows),
    byTask: [...byTask.values()].sort(sortRows),
    totals: { planned: sum(months, "planned"), actual: sum(months, "actual"), unplanned: unplanned ? unplanned.total : null },
    unplanned,
    items,
    forward: forwardPlan(plans, names, y),
  };
}

// Five years of cyclical costs from the year given, one row per plan, so a
// long cycle such as external decoration shows the year it falls.
function forwardPlan(plans, names, startYear) {
  const years = [0, 1, 2, 3, 4].map((i) => startYear + i);
  const rows = plans.map((p) => {
    const counts = years.map((y) => occurrences(p, `${y}-01-01`, `${y}-12-31`).length);
    return {
      plan: p.id,
      title: p.title,
      task: p.task || "other",
      property: p.property || null,
      name: p.property ? names.get(p.property) || p.property : "Estate-wide",
      everyMonths: p.everyMonths,
      estimatedCost: p.estimatedCost || 0,
      counts,
      costs: counts.map((c) => c * (p.estimatedCost || 0)),
      longCycle: Number(p.everyMonths) > 12,
    };
  }).sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }) || a.title.localeCompare(b.title));
  const totals = years.map((_, i) => rows.reduce((n, r) => n + r.costs[i], 0));
  const longTotals = years.map((_, i) => rows.filter((r) => r.longCycle).reduce((n, r) => n + r.costs[i], 0));
  return { years, rows, totals, longTotals };
}

// --------------------------------------------------------------------------
// Standard plans
// --------------------------------------------------------------------------

// Heating jobs follow the property's recorded heating where there is one.
function heatingTasks(property, fallback) {
  const heating = (property && property.heating) || fallback;
  if (heating === "oil") return [{ task: "oil-boiler-service" }];
  if (heating === "lpg") return [{ task: "boiler-service" }, { task: "gas-safety-annual" }];
  if (heating === "biomass") return [{ task: "biomass-service" }, { task: "chimney-sweep" }];
  if (heating === "heat-pump") return [{ task: "heat-pump-service" }];
  return [];
}

function hasStove(property, opts) {
  return Boolean(opts.stove) || (property && ["wood", "biomass"].includes(property.heating));
}

// Private drainage: a field on the property if one is ever added, or the
// option ticked when setting up.
function drainage(property, opts) {
  const d = property && String(property.drainage || "").toLowerCase();
  if (opts.treatmentPlant || /treatment/.test(d || "")) return [{ task: "treatment-plant-service" }];
  if (opts.privateDrainage || /septic|private|cesspit/.test(d || "")) return [{ task: "septic-tank-empty" }];
  return [];
}

const TEMPLATES = {
  "let-cottage-oil": {
    label: "Let cottage, oil heating",
    build: (p, o) => [
      ...heatingTasks(p && p.heating === "oil" ? p : null, "oil"),
      ...(hasStove(p, o) ? [{ task: "chimney-sweep" }] : []),
      { task: "gutters-and-downpipes" },
      { task: "smoke-co-alarm-test" },
      { task: "eicr-5-yearly" },
      { task: "water-tank-and-legionella" },
      { task: "external-decoration", everyMonths: 72 },
      ...drainage(p, o),
    ],
  },
  "let-cottage-electric": {
    label: "Let cottage, electric heating",
    build: (p, o) => [
      ...(p && p.heating === "heat-pump" ? [{ task: "heat-pump-service" }] : []),
      ...(hasStove(p, o) ? [{ task: "chimney-sweep" }] : []),
      { task: "gutters-and-downpipes" },
      { task: "smoke-co-alarm-test" },
      { task: "eicr-5-yearly" },
      { task: "water-tank-and-legionella" },
      { task: "external-decoration", everyMonths: 72 },
      ...drainage(p, o),
    ],
  },
  "holiday-let": {
    label: "Holiday let",
    build: (p, o) => [
      ...heatingTasks(p, null),
      ...(hasStove(p, o) && !(p && p.heating === "biomass") ? [{ task: "chimney-sweep" }] : []),
      { task: "fire-alarm-service" },
      { task: "emergency-lighting" },
      { task: "extinguishers" },
      { task: "smoke-co-alarm-test" },
      { task: "pat-testing" },
      // The 2020 electrical regulations cover tenancies, not holiday lets, so
      // the 5-yearly report is good practice here rather than law.
      { task: "eicr-5-yearly", statutory: false },
      { task: "water-tank-and-legionella" },
      { task: "gutters-and-downpipes" },
      { task: "internal-decoration", everyMonths: 60 },
      { task: "external-decoration", everyMonths: 72 },
      ...drainage(p, o),
    ],
  },
  "commercial-unit": {
    label: "Commercial unit",
    build: (p, o) => [
      { task: "fire-alarm-service" },
      { task: "emergency-lighting" },
      { task: "extinguishers" },
      { task: "eicr-5-yearly", statutory: false, title: "Electrical inspection (EICR)" },
      { task: "water-tank-and-legionella" },
      { task: "gutters-and-downpipes" },
      { task: "roof-inspection" },
      ...drainage(p, o),
    ],
  },
  "farmhouse-private-drainage": {
    label: "Farmhouse with private drainage",
    build: (p, o) => {
      const d = drainage(p, o);
      return [
        ...heatingTasks(p, "oil"),
        ...(p && p.heating === "biomass" ? [] : [{ task: "chimney-sweep" }]),
        ...(d.length ? d : [{ task: "septic-tank-empty" }]),
        { task: "gutters-and-downpipes" },
        { task: "smoke-co-alarm-test" },
        { task: "eicr-5-yearly" },
        { task: "water-tank-and-legionella" },
        { task: "external-decoration", everyMonths: 72 },
        { task: "track-and-drive" },
        { task: "gates-and-fences" },
      ];
    },
  },
  "woodland-and-estate": {
    label: "Woodland and estate",
    build: () => [
      { task: "tree-safety-survey" },
      { task: "hedge-and-verge" },
      { task: "track-and-drive" },
      { task: "gates-and-fences" },
      { task: "play-or-public-area-check" },
    ],
    estateWide: true,
  },
};

function planFromTemplate(entry, property, startFrom) {
  const t = TASKS[entry.task] || TASKS.other;
  return {
    property: property ? property.id : null,
    title: entry.title || t.label,
    task: entry.task,
    everyMonths: entry.everyMonths || t.months,
    startFrom,
    season: entry.season || t.season || "any",
    statutory: entry.statutory !== undefined ? entry.statutory : Boolean(t.statutory),
    linkedCertType: t.certType || null,
    active: "yes",
  };
}

// body: { propertyIds, template, startFrom?, preview?, stove?, privateDrainage?, treatmentPlant? }
async function applyTemplate(input, ctx, by) {
  const tpl = TEMPLATES[input && input.template];
  if (!tpl) core.fail("Choose a standard set.");
  const startFrom = (input && input.startFrom) || ctx.today;
  if (!S.isIso(String(startFrom))) core.fail("Start from must be a date.");
  const props = new Map((await loadSafe(ctx, "properties")).map((p) => [p.id, p]));
  const ids = Array.isArray(input.propertyIds) ? [...new Set(input.propertyIds.map(String).filter(Boolean))] : [];
  if (!ids.length && !tpl.estateWide) core.fail("Choose at least one property.");
  if (ids.length > 200) core.fail("Choose 200 properties or fewer at a time.");
  const targets = ids.length ? ids.map((id) => props.get(id) || id) : [null];
  const existing = await loadSafe(ctx, "maintenancePlans");
  const have = new Set(existing.map((p) => `${p.property || ""}|${p.task}`));
  const opts = { stove: Boolean(input.stove), privateDrainage: Boolean(input.privateDrainage), treatmentPlant: Boolean(input.treatmentPlant) };
  const plans = [];
  const skipped = [];
  for (const target of targets) {
    if (typeof target === "string") { skipped.push({ property: target, reason: "property not found" }); continue; }
    for (const entry of tpl.build(target, opts)) {
      const key = `${target ? target.id : ""}|${entry.task}`;
      const name = target ? target.name : "Estate-wide";
      if (have.has(key)) { skipped.push({ property: target ? target.id : null, name, task: entry.task, reason: "already planned" }); continue; }
      have.add(key);
      const rec = core.create(maintenancePlans, planFromTemplate(entry, target, startFrom), { by, ctx });
      plans.push({ ...rec, name, nextDue: nextDue(rec) });
    }
  }
  return { template: input.template, label: tpl.label, preview: Boolean(input.preview), plans, skipped };
}

// --------------------------------------------------------------------------
// Programme, calendar and overview
// --------------------------------------------------------------------------

async function withDerived(ctx) {
  const names = await propertyNames(ctx);
  const plans = (await loadSafe(ctx, "maintenancePlans")).map((p) => ({ ...p, ...derivePlan(p, ctx), _title: p.title, _property: p.property ? names.get(p.property) || p.property : "Estate-wide" }));
  const jobs = (await loadSafe(ctx, "workOrders")).map((j) => ({ ...j, ...deriveJob(j, ctx), _title: j.title, _property: j.property ? names.get(j.property) || j.property : "Estate-wide" }));
  return { names, plans, jobs };
}

// Twelve months from this month: one row per property, a marker in each
// month a plan falls due. Overdue plans sit in the first month.
function programme(plans, today) {
  const start = `${today.slice(0, 7)}-01`;
  const months = Array.from({ length: 12 }, (_, i) => core.addMonthsExact(start, i).slice(0, 7));
  const end = lastDayOfMonth(Number(months[11].slice(0, 4)), Number(months[11].slice(5, 7)));
  const rows = new Map();
  for (const p of plans.filter(isActive)) {
    const key = p.property || "";
    if (!rows.has(key)) rows.set(key, { property: p.property || null, name: p._property || p.property || "Estate-wide", cells: months.map(() => []) });
    const row = rows.get(key);
    const due = nextDue(p);
    if (due && due < start) row.cells[0].push({ plan: p.id, title: p.title, date: due, state: "overdue", statutory: Boolean(p.statutory) });
    for (const o of occurrences(p, start, end)) {
      const i = months.indexOf(o.date.slice(0, 7));
      if (i < 0) continue;
      const state = o.done ? "done" : o.date < today ? "overdue" : "due";
      row.cells[i].push({ plan: p.id, title: p.title, date: o.date, state, statutory: Boolean(p.statutory) });
    }
  }
  return {
    months,
    rows: [...rows.values()].sort((a, b) => (a.property ? 0 : 1) - (b.property ? 0 : 1) || a.name.localeCompare(b.name, "en", { numeric: true })),
  };
}

function rankDue(a, b) {
  return Number(Boolean(b.statutory)) - Number(Boolean(a.statutory)) || String(a.nextDue || "9999").localeCompare(String(b.nextDue || "9999"));
}

async function page(ctx) {
  const { plans, jobs } = await withDerived(ctx);
  const until = addDays(ctx.today, DUE_WINDOW_DAYS);
  const openJobPlans = new Set(jobs.filter(isOpenJob).map((j) => j.plan));
  const due = plans.filter((p) => isActive(p) && p.nextDue && p.nextDue <= until).map((p) => ({ ...p, openJob: openJobPlans.has(p.id) })).sort(rankDue);
  const openJobs = jobs.filter(isOpenJob).sort((a, b) => String(a.bookedFor || a.due || "9999").localeCompare(String(b.bookedFor || b.due || "9999")));
  const recent = jobs.filter((j) => j.status === "done" && j.done && j.done >= addDays(ctx.today, -90)).sort((a, b) => b.done.localeCompare(a.done)).slice(0, 20);
  return {
    today: ctx.today,
    dueWithinDays: DUE_WINDOW_DAYS,
    tasks: Object.keys(TASKS).map((k) => ({ key: k, label: TASKS[k].label, months: TASKS[k].months, season: TASKS[k].season || "any", statutory: Boolean(TASKS[k].statutory), guidance: TASKS[k].guidance })),
    templates: Object.keys(TEMPLATES).map((k) => ({ key: k, label: TEMPLATES[k].label, estateWide: Boolean(TEMPLATES[k].estateWide) })),
    counts: {
      plans: plans.filter(isActive).length,
      overdue: due.filter((p) => p.dueState === "overdue").length,
      statutoryOverdue: due.filter((p) => p.dueState === "overdue" && p.statutory).length,
      due: due.filter((p) => p.dueState === "due").length,
      openJobs: openJobs.length,
      noContractor: plans.filter((p) => isActive(p) && !p.contractor).length,
    },
    programme: programme(plans, ctx.today),
    due,
    openJobs,
    recentlyDone: recent,
  };
}

async function calendarItems(ctx) {
  const { plans, jobs } = await withDerived(ctx);
  const until = addDays(ctx.today, DUE_WINDOW_DAYS);
  const items = [];
  const soon = plans.filter((p) => isActive(p) && p.nextDue && p.nextDue <= until).sort(rankDue);
  for (const p of soon) {
    items.push({
      date: p.nextDue,
      title: `${p.statutory ? "Required by law: " : ""}${p.title}, ${p._property}`,
      kind: "maintenance",
      ref: { reg: "maintenancePlans", id: p.id },
      owner: p.contractor || undefined,
      note: p.contractor ? taskOf(p).guidance || undefined : `No contractor recorded. ${taskOf(p).guidance || ""}`.trim(),
    });
  }
  for (const j of jobs) {
    if (!isOpenJob(j) || !j.bookedFor || j.bookedFor >= ctx.today) continue;
    items.push({ date: j.bookedFor, title: `Booked job not marked done: ${j.title}, ${j._property}`, kind: "maintenance", ref: { reg: "workOrders", id: j.id }, owner: j.contractor || undefined });
  }
  // Plans further off with no contractor are one line, not one each.
  const later = plans.filter((p) => isActive(p) && !p.contractor && !(p.nextDue && p.nextDue <= until));
  if (later.length) items.push({ date: null, title: `${later.length} planned maintenance job${later.length === 1 ? " has" : "s have"} no contractor`, kind: "maintenance", note: "Add the contractor on each plan so jobs can be booked quickly." });
  return items;
}

async function summary(ctx) {
  const { plans, jobs } = await withDerived(ctx);
  const active = plans.filter(isActive);
  const within = (n) => active.filter((p) => p.nextDue && p.nextDue >= ctx.today && p.nextDue <= addDays(ctx.today, n)).length;
  const overdue = active.filter((p) => p.dueState === "overdue");
  const year = Number(ctx.today.slice(0, 4));
  const b = await budget(ctx, year);
  return {
    plans: active.length,
    dueIn30: within(30),
    dueIn60: within(60),
    overdue: overdue.length,
    statutoryOverdue: overdue.filter((p) => p.statutory).length,
    jobsOpen: jobs.filter(isOpenJob).length,
    jobsBookedPassed: jobs.filter((j) => isOpenJob(j) && j.bookedFor && j.bookedFor < ctx.today).length,
    noContractor: active.filter((p) => !p.contractor).length,
    year,
    budgetPlanned: b.totals.planned,
    budgetActual: b.totals.actual,
    unplanned: b.totals.unplanned,
  };
}

async function digest(ctx) {
  const s = await summary(ctx);
  return [`Planned maintenance: ${s.overdue} overdue (${s.statutoryOverdue} required by law), ${s.dueIn30} due in 30 days, ${s.jobsOpen} jobs open.`];
}

// --------------------------------------------------------------------------
// Routes and record pages
// --------------------------------------------------------------------------

async function saveAll(regName, records) {
  const { store } = require("../store");
  const E = require("./index");
  for (const r of records) await store.put(E.collection(regName), r);
}

async function activity(user, action, ref, detail) {
  try {
    const { store } = require("../store");
    await store.log("activity", { at: new Date().toISOString(), by: user.email, action, ref, detail }, 2000);
  } catch (err) {
    console.error("Activity log failed", err);
  }
}

const routes = {
  "GET maintenance": async ({ ctx }) => page(ctx),

  "GET maintenancebudget": async ({ q, ctx }) => budget(ctx, q.year),

  // The plans and open jobs for one property, for its record page.
  "GET maintenancefor": async ({ q, ctx }) => {
    if (!q.property) core.fail("Choose a property.");
    const { plans, jobs } = await withDerived(ctx);
    const pid = String(q.property);
    return {
      today: ctx.today,
      plans: plans.filter((p) => p.property === pid).sort((a, b) => String(a.nextDue || "9999").localeCompare(String(b.nextDue || "9999"))),
      jobs: jobs.filter((j) => j.property === pid && isOpenJob(j)),
    };
  },

  // body: { planIds?: [], withinDays?: 60 }
  "POST maintenanceraise": async ({ user, body, ctx }) => {
    const plans = await loadSafe(ctx, "maintenancePlans");
    const jobs = await loadSafe(ctx, "workOrders");
    const out = raiseJobs(plans, jobs, body || {}, ctx, user.email);
    await saveAll("workOrders", out.created);
    ctx.forget("workOrders");
    if (out.created.length) await activity(user, "raised maintenance jobs", null, `${out.created.length} jobs`);
    return out;
  },

  // body: { id, done, cost, outcome, invoiceRef? }
  "POST jobdone": async ({ user, body, ctx }) => {
    const { store } = require("../store");
    const E = require("./index");
    const job = await store.get(E.collection("workOrders"), String((body && body.id) || ""));
    if (!job) core.fail("That job was not found.");
    const plan = job.plan ? await store.get(E.collection("maintenancePlans"), job.plan) : null;
    const out = completeJob(job, plan, body || {}, user.email, ctx.today);
    await store.put(E.collection("workOrders"), out.record);
    if (out.plan && plan && out.plan !== plan) await store.put(E.collection("maintenancePlans"), out.plan);
    ctx.forget("workOrders");
    ctx.forget("maintenancePlans");
    await activity(user, "marked maintenance job done", job.id, out.nextDue ? `Next due ${out.nextDue}` : undefined);
    return out;
  },

  // body: { propertyIds, template, startFrom, preview, stove, privateDrainage, treatmentPlant }
  "POST maintenancetemplate": async ({ user, body, ctx }) => {
    const out = await applyTemplate(body || {}, ctx, user.email);
    if (!out.preview && out.plans.length) {
      await saveAll("maintenancePlans", out.plans.map(({ name, nextDue: _n, ...rec }) => rec));
      ctx.forget("maintenancePlans");
      await activity(user, "set up standard maintenance plans", null, `${out.plans.length} plans, ${out.label}`);
    }
    return out;
  },
};

async function related(regName, rec, ctx) {
  const jobs = await loadSafe(ctx, "workOrders");
  const titled = (j) => ({ ...j, ...deriveJob(j, ctx), _title: j.title });
  if (regName === "maintenancePlans") {
    const year = Number(ctx.today.slice(0, 4));
    const upcoming = isActive(rec) ? occurrences(rec, ctx.today, `${year + 4}-12-31`).filter((o) => !o.done).slice(0, 10).map((o) => o.date) : [];
    return {
      task: { key: rec.task || "other", ...taskOf(rec) },
      jobs: jobs.filter((j) => j.plan === rec.id).sort((a, b) => String(b.done || b.due || "").localeCompare(String(a.done || a.due || ""))).map(titled),
      upcoming,
      seasons: SEASON_OPTIONS,
    };
  }
  if (regName === "workOrders") {
    const plans = await loadSafe(ctx, "maintenancePlans");
    const plan = plans.find((p) => p.id === rec.plan);
    let repair = null;
    if (rec.followUpRepair && ctx.registers.repairs) {
      const r = (await loadSafe(ctx, "repairs")).find((x) => x.id === rec.followUpRepair);
      if (r) repair = { id: r.id, title: r.title, status: r.status };
    }
    return {
      plan: plan ? { ...plan, ...derivePlan(plan, ctx), _title: plan.title } : null,
      otherJobs: plan ? jobs.filter((j) => j.plan === plan.id && j.id !== rec.id).map(titled) : [],
      repair,
      categoryForRepair: (plan && REPAIR_CATEGORY[plan.task]) || "other",
    };
  }
  return undefined;
}

module.exports = {
  area: "estate",
  registers: [maintenancePlans, workOrders],
  routes,
  related,
  obligations: calendarItems,
  summary,
  digest,
  // For tests and other modules.
  TASKS,
  TEMPLATES,
  SEASONS,
  DUE_WINDOW_DAYS,
  seasonShift,
  nextDue,
  dueAfter,
  occurrences,
  raiseJobs,
  completeJob,
  budget,
  applyTemplate,
  programme,
  calendarItems,
};
