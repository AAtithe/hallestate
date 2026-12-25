// Data health and the weekly scorecard.
//
// Data health is one score out of 100 and the list of checks behind it. Each
// check counts the records with a gap (a tenancy with no start date, a let
// home with no gas record, land nobody holds) out of the records it looked
// at, so the score is a weighted share of records that are complete:
//
//   score = 100 x sum(weight x (1 - count / total)) / sum(weight)
//
// Checks with nothing to look at (no parcels yet, say) are left out of both
// sums rather than counted as perfect. Every check can be given an owner, a
// target count and a target date in the healthTargets register, and a weekly
// snapshot (doc health:history) gives the board its burn-down.
//
// The scorecard is four numbers with the change on last week: rent arrears,
// compliance overdue, repairs past their deadline and the data health score.
// Each number carries the records behind it so the screen can list them.
//
// Spreadsheets: the register of old spreadsheets and the screen that replaces
// each one, so their retirement can be tracked.
//
// The figures are worked out by the modules that own them (properties for the
// rent position, compliance for gaps, repairs for deadlines, land for
// holdings); this module only reads their exported functions.

const core = require("./core");

const HISTORY_KEY = "health:history";
const HISTORY_KEEP = 104; // two years of weeks
const ITEM_CAP = 200; // records listed per check; the count is always whole

// Months in one rent period, as properties.js reads rentFrequency.
const PERIOD_MONTHS = { monthly: 1, quarterly: 3, "half-yearly": 6, yearly: 12 };
// Days after a rent period ends before a missing receipt counts as a gap.
const RECEIPT_GRACE_DAYS = 14;

// Tenancy types that need a deposit record (as compliance.js treats them).
const ASSURED = ["ast", "periodic"];
// No rent is expected under these, so a blank rent is not a gap.
const NO_RENT = ["family-use", "service"];

// Registers with a toConfirm field and the weight of their check. The core
// registers weigh more: the rent roll and compliance depend on them.
const CONFIRM = [
  ["properties", 2], ["tenancies", 2], ["certificates", 2], ["obligations", 1], ["grants", 1], ["people", 1],
  ["repairs", 1], ["inspections", 1], ["evidence", 1], ["policies", 1], ["risks", 1], ["decisions", 1],
  ["rentReviews", 1], ["parcels", 1], ["cases", 1], ["maintenancePlans", 1], ["tickets", 1],
];

// The fixed checks. why says what the gap costs; link is the list to fix it.
const BASE_CHECKS = [
  { key: "tenancy-start", group: "Tenancies", label: "Live tenancies with no start date", weight: 3, link: "#/reg/tenancies", why: "Rent periods, notice dates and deposit deadlines all run from the start date." },
  { key: "tenancy-rent", group: "Tenancies", label: "Live tenancies with no rent recorded", weight: 4, link: "#/rentroll", why: "The rent roll and arrears are only as complete as the rents entered." },
  { key: "tenancy-deposit", group: "Compliance records", label: "Assured tenancies with no deposit record", weight: 3, link: "#/gaps", why: "An unprotected deposit stops a possession notice and risks a penalty of up to three times the deposit." },
  { key: "gas", group: "Compliance records", label: "Let homes with gas and no gas safety record", weight: 4, link: "#/gaps", why: "A gas safety record is a legal duty each year, and without one a possession notice can fail." },
  { key: "eicr", group: "Compliance records", label: "Let properties with no electrical report (EICR)", weight: 4, link: "#/gaps", why: "An EICR is needed every five years for let homes; the fine is up to £30,000." },
  { key: "rent-receipts", group: "Rent", label: "Tenancies with no rent receipt recorded for over a period", weight: 3, link: "#/rentroll", why: "Arrears are worked out from receipts. A missing receipt is either unpaid rent or a gap in the record; both need looking at." },
  { key: "rent-tracking", group: "Rent", label: "Tenancies whose receipts are not yet recorded", weight: 2, link: "#/rentroll", why: "Until a tenancy has a 'Receipts recorded from' date the register cannot say whether its rent is paid." },
  { key: "land-holding", group: "Land and map", label: "Land not linked to a tenancy or marked in hand", weight: 3, link: "#/land", measure: "hectares", why: "Every hectare should be let under a tenancy or farmed in hand, so rent per hectare and grant land add up." },
  { key: "parcel-boundary", group: "Land and map", label: "Land parcels with no boundary", weight: 2, link: "#/reg/parcels", why: "Without a boundary a parcel has no measured area and does not show on the map." },
  { key: "property-location", group: "Land and map", label: "Properties with no map position", weight: 2, link: "#/map", why: "Properties with no latitude and longitude are missing from the map and from route planning." },
];

function confirmCheck(regName, weight, label) {
  return { key: `confirm-${regName}`, group: "Records to confirm", label: `${label}: records still to confirm`, weight, link: `#/reg/${regName}`, reg: regName, why: "Loaded from an old document and not yet checked by a person." };
}

const REG_LABELS = {
  properties: "Properties", tenancies: "Tenancies", certificates: "Certificates", obligations: "Obligations", grants: "Grants", people: "People",
  repairs: "Repairs", inspections: "Inspections", evidence: "Grant evidence", policies: "Insurance", risks: "Risks", decisions: "Decisions",
  rentReviews: "Rent reviews", parcels: "Land parcels", cases: "Cases", maintenancePlans: "Maintenance plans", tickets: "Tickets",
};

const CHECK_OPTIONS = BASE_CHECKS.map((c) => [c.key, c.label]).concat(CONFIRM.map(([r]) => [`confirm-${r}`, `${REG_LABELS[r]}: records still to confirm`]));

// --------------------------------------------------------------------------
// Small helpers
// --------------------------------------------------------------------------

function live(rec) {
  return rec && !rec.archived;
}

// Registers another module declares may not be there yet.
async function loadSafe(ctx, regName) {
  if (!ctx.registers || !ctx.registers[regName]) return [];
  try {
    return (await ctx.load(regName)).filter(live);
  } catch (err) {
    console.error("Health could not load", regName, err);
    return [];
  }
}

function hasModule(ctx, regName) {
  return Boolean(ctx.registers && ctx.registers[regName]);
}

function gbp(pence) {
  return (pence < 0 ? "-£" : "£") + (Math.abs(pence) / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// The Monday of the week a date falls in, so one snapshot stands for a week.
function weekOf(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  const back = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function item(reg, rec, title, detail) {
  return { reg, id: rec.id, title: title || rec.name || rec.title || rec.tenant || rec.id, detail: detail || undefined };
}

function blank(v) {
  return v === undefined || v === null || v === "";
}

// --------------------------------------------------------------------------
// The checks
// --------------------------------------------------------------------------

async function propertyNames(ctx) {
  return new Map((await loadSafe(ctx, "properties")).map((p) => [p.id, p.name || p.id]));
}

async function liveTenancies(ctx) {
  const props = require("./properties");
  return (await loadSafe(ctx, "tenancies")).filter((t) => props.isLive(t, ctx.today));
}

function tenancyTitle(t, names) {
  return `${t.tenant || t.id}, ${names.get(t.property) || t.property || "no property"}`;
}

// Tenancy start date and rent.
async function tenancyChecks(ctx, names) {
  const tens = await liveTenancies(ctx);
  const noStart = tens.filter((t) => blank(t.startDate));
  const rentable = tens.filter((t) => !NO_RENT.includes(t.tenancyType));
  const noRent = rentable.filter((t) => blank(t.rent));
  return {
    "tenancy-start": { total: tens.length, items: noStart.map((t) => item("tenancies", t, tenancyTitle(t, names))) },
    "tenancy-rent": { total: rentable.length, items: noRent.map((t) => item("tenancies", t, tenancyTitle(t, names), t.tenancyType ? null : "No tenancy type either")) },
  };
}

// Gas, EICR and deposit come from the compliance gaps check, so the rules for
// which homes need what (gas heating, assured tenancies, family use) live in
// one place. Only missing records count here; an expired one is a compliance
// problem and shows on the scorecard instead.
async function complianceChecks(ctx, names) {
  if (!hasModule(ctx, "certificates")) return {};
  const compliance = require("./compliance");
  const g = await compliance.gaps(ctx);
  const tens = await liveTenancies(ctx);
  const tenById = new Map(tens.map((t) => [t.id, t]));
  const missing = (type) => {
    const out = [];
    for (const p of g.properties) {
      for (const m of p.missing) {
        if (m.certType !== type || m.problem !== "missing") continue;
        if (m.tenancy) {
          const t = tenById.get(m.tenancy) || { id: m.tenancy, tenant: m.tenant, property: p.property };
          out.push(item("tenancies", t, tenancyTitle(t, names), "No deposit protection record"));
        } else {
          out.push({ reg: "properties", id: p.property, title: p.name, detail: `No ${m.label.toLowerCase()} on file` });
        }
      }
    }
    return out;
  };
  // The population each check looked at: let dwellings and commercial units
  // for gas and EICR (as compliance counts them), live assured tenancies of
  // dwellings for deposits.
  const props = new Map((await loadSafe(ctx, "properties")).map((p) => [p.id, p]));
  const assured = tens.filter((t) => (!t.tenancyType || ASSURED.includes(t.tenancyType)) && (props.get(t.property) || {}).kind === "dwelling");
  return {
    gas: { total: g.checked, items: missing("gas") },
    eicr: { total: g.checked, items: missing("eicr") },
    "tenancy-deposit": { total: assured.length, items: missing("deposit") },
  };
}

// Rent receipts: tracked tenancies with no receipt for longer than one rent
// period plus a fortnight, and rented tenancies not tracked at all.
async function rentChecks(ctx, names) {
  const tens = (await liveTenancies(ctx)).filter((t) => Number(t.rent) > 0);
  const receipts = await loadSafe(ctx, "rentReceipts");
  const lastBy = new Map();
  for (const r of receipts) {
    if (!r.tenancy || !r.date || r.date > ctx.today) continue;
    if (!lastBy.has(r.tenancy) || r.date > lastBy.get(r.tenancy)) lastBy.set(r.tenancy, r.date);
  }
  const tracked = tens.filter((t) => t.rentTrackedFrom && t.rentTrackedFrom <= ctx.today && !(t.startDate && t.startDate > ctx.today));
  const late = [];
  for (const t of tracked) {
    const last = lastBy.get(t.id);
    const since = last && last >= t.rentTrackedFrom ? last : t.rentTrackedFrom;
    const months = PERIOD_MONTHS[t.rentFrequency] || 1;
    const limit = core.addMonthsExact(since, months);
    const days = core.daysBetween(limit, ctx.today);
    if (days > RECEIPT_GRACE_DAYS) {
      late.push(item("tenancies", t, tenancyTitle(t, names), last && last >= t.rentTrackedFrom ? `Last receipt ${last}` : `No receipt since recording began on ${t.rentTrackedFrom}`));
    }
  }
  const untracked = tens.filter((t) => !t.rentTrackedFrom);
  return {
    "rent-receipts": { total: tracked.length, items: late },
    "rent-tracking": { total: tens.length, items: untracked.map((t) => item("tenancies", t, tenancyTitle(t, names))) },
  };
}

// Land: measured by hectares where the parcels have an area, so one big
// unlinked moss counts for more than a paddock.
async function landChecks(ctx) {
  if (!hasModule(ctx, "parcels")) return {};
  const land = require("./land");
  const parcels = await land.mapParcels(ctx);
  const loose = parcels.filter((p) => p.holding === "unknown" || p.holding === "ended");
  const totalHa = parcels.reduce((s, p) => s + (p.hectares || 0), 0);
  const looseHa = loose.reduce((s, p) => s + (p.hectares || 0), 0);
  const noBoundary = parcels.filter((p) => !p.rings || !p.rings.length);
  return {
    "land-holding": {
      total: parcels.length,
      hectares: round2(looseHa),
      totalHectares: round2(totalHa),
      // With areas recorded the share is by hectares; without, by parcels.
      ratio: totalHa > 0 ? looseHa / totalHa : null,
      items: loose.map((p) => ({ reg: "parcels", id: p.id, title: p.name, detail: `${round2(p.hectares || 0)} ha${p.holding === "ended" ? `, tenancy ended${p.tenant ? ` (${p.tenant})` : ""}` : p.planLabel ? `, plan says ${p.planLabel}` : ""}` })),
    },
    "parcel-boundary": { total: parcels.length, items: noBoundary.map((p) => ({ reg: "parcels", id: p.id, title: p.name, detail: p.parcelId || undefined })) },
  };
}

async function locationCheck(ctx) {
  const props = await loadSafe(ctx, "properties");
  const missing = props.filter((p) => typeof p.lat !== "number" || typeof p.lng !== "number");
  return { "property-location": { total: props.length, items: missing.map((p) => item("properties", p, p.name, p.postcode || p.address || undefined)) } };
}

async function confirmChecks(ctx) {
  const out = {};
  for (const [regName] of CONFIRM) {
    const reg = ctx.registers && ctx.registers[regName];
    if (!reg || !reg.fields.some((f) => f.key === "toConfirm")) continue;
    const list = await loadSafe(ctx, regName);
    const E = require("./index");
    out[`confirm-${regName}`] = { total: list.length, items: list.filter((r) => r.toConfirm).map((r) => ({ reg: regName, id: r.id, title: E.title(reg, r) })) };
  }
  return out;
}

// --------------------------------------------------------------------------
// Targets
// --------------------------------------------------------------------------

function targetState(t, count, today) {
  if (!t) return null;
  const goal = typeof t.targetCount === "number" ? t.targetCount : 0;
  if (count <= goal) return "met";
  if (!t.targetDate) return "no-date";
  if (t.targetDate < today) return "late";
  return core.daysBetween(today, t.targetDate) <= 14 ? "due" : "on-track";
}

async function targetsByCheck(ctx) {
  const people = new Map((await loadSafe(ctx, "people")).map((p) => [p.id, p.name || p.id]));
  const out = new Map();
  // The most recently changed target wins when a check has two.
  const list = (await loadSafe(ctx, "healthTargets")).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  for (const t of list) {
    if (!t.check || out.has(t.check)) continue;
    out.set(t.check, {
      id: t.id,
      owner: t.ownerPerson ? people.get(t.ownerPerson) || t.owner || t.ownerPerson : t.owner || null,
      ownerPerson: t.ownerPerson || null,
      targetDate: t.targetDate || null,
      targetCount: typeof t.targetCount === "number" ? t.targetCount : 0,
    });
  }
  return out;
}

// --------------------------------------------------------------------------
// The score
// --------------------------------------------------------------------------

function scoreOf(checks) {
  let got = 0;
  let possible = 0;
  for (const c of checks) {
    if (!c.total) continue;
    got += c.points;
    possible += c.weight;
  }
  return possible ? Math.round((100 * got) / possible) : null;
}

async function health(ctx) {
  const names = await propertyNames(ctx);
  const parts = await Promise.all([tenancyChecks(ctx, names), complianceChecks(ctx, names), rentChecks(ctx, names), landChecks(ctx), locationCheck(ctx), confirmChecks(ctx)]);
  const found = Object.assign({}, ...parts);
  const targets = await targetsByCheck(ctx);
  const defs = BASE_CHECKS.concat(CONFIRM.map(([r, w]) => confirmCheck(r, w, REG_LABELS[r] || r)));
  const checks = [];
  for (const def of defs) {
    const f = found[def.key];
    if (!f) continue;
    // A confirm check with nothing to confirm in an empty register says nothing.
    if (def.reg && !f.total) continue;
    const count = f.items.length;
    const ratio = f.total ? Math.min(1, f.ratio !== undefined && f.ratio !== null ? f.ratio : count / f.total) : 0;
    const t = targets.get(def.key) || null;
    checks.push({
      key: def.key,
      group: def.group,
      label: def.label,
      why: def.why,
      link: def.link,
      weight: def.weight,
      measure: def.measure === "hectares" && f.totalHectares > 0 ? "hectares" : "records",
      count,
      total: f.total,
      hectares: f.hectares,
      totalHectares: f.totalHectares,
      ratio: round2(ratio),
      points: f.total ? round2(def.weight * (1 - ratio)) : 0,
      lost: 0,
      items: f.items.slice(0, ITEM_CAP),
      more: Math.max(0, count - ITEM_CAP),
      target: t ? { ...t, state: targetState(t, count, ctx.today) } : null,
    });
  }
  const score = scoreOf(checks);
  const possible = checks.filter((c) => c.total).reduce((s, c) => s + c.weight, 0);
  // Points lost out of 100, so the screen can show which check costs most.
  for (const c of checks) c.lost = possible && c.total ? round2((100 * c.weight * c.ratio) / possible) : 0;
  return {
    today: ctx.today,
    score,
    weights: possible,
    formula: "100 x sum(weight x (1 - share with a gap)) / sum(weight), over the checks with records to look at",
    failing: checks.filter((c) => c.count).length,
    checks,
  };
}

// --------------------------------------------------------------------------
// The scorecard
// --------------------------------------------------------------------------

async function arrearsNumber(ctx, names) {
  if (!hasModule(ctx, "tenancies") || !hasModule(ctx, "rentReceipts")) return { value: 0, count: 0, items: [] };
  const props = require("./properties");
  const roll = await props.rentRoll(ctx);
  // Former tenants still owe what they owe, so they count too.
  const former = roll.former.map((r) => ({ ...r, tenant: `${r.tenant} (former tenant)` }));
  const rows = [...roll.rows, ...former].filter((r) => r.arrears > 0).sort((a, b) => b.arrears - a.arrears);
  return {
    value: roll.totals.allArrears,
    count: rows.length,
    items: rows.map((r) => ({ reg: "tenancies", id: r.id, title: `${r.tenant}, ${r.propertyName || names.get(r.property) || ""}`, detail: `${gbp(r.arrears)}${r.arrearsSince ? ` since ${r.arrearsSince}` : ""}`, amount: r.arrears })),
  };
}

// Overdue compliance: every gap (missing or expired record a let property
// needs), every certificate past its expiry and every open obligation past
// its due date. A certificate that is both expired and a gap counts once.
async function complianceNumber(ctx) {
  if (!hasModule(ctx, "certificates")) return { value: 0, items: [] };
  const compliance = require("./compliance");
  const all = await compliance.obligations(ctx);
  const seen = new Set();
  const items = [];
  for (const o of all) {
    const overdue = o.kind === "gap" || (o.date && core.urgency(o.date, ctx.today) === "overdue");
    if (!overdue) continue;
    const key = o.ref && o.ref.reg !== "properties" ? `${o.ref.reg}:${o.ref.id}` : `${o.kind}:${o.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ reg: o.ref ? o.ref.reg : null, id: o.ref ? o.ref.id : null, title: o.title, detail: o.kind === "gap" ? "Missing or expired" : `Due ${o.date}`, date: o.date || null });
  }
  return { value: items.length, items };
}

// Open repairs with any deadline missed: the legal ones (Awaab's Law steps)
// and the estate's own completion standard by priority.
async function repairsNumber(ctx, names) {
  if (!hasModule(ctx, "repairs")) return { value: 0, items: [] };
  const R = require("./repairs");
  const items = [];
  for (const r of await loadSafe(ctx, "repairs")) {
    if (!R.isOpen(r)) continue;
    const missed = R.deadlinesFor(r, ctx.today).filter((d) => d.state === "missed");
    if (!missed.length) continue;
    const first = missed.sort((a, b) => a.due.localeCompare(b.due))[0];
    items.push({ reg: "repairs", id: r.id, title: `${r.title}, ${names.get(r.property) || r.property}`, detail: `${first.label} was due ${first.due}${missed.length > 1 ? `, ${missed.length} steps late` : ""}`, date: first.due });
  }
  items.sort((a, b) => a.date.localeCompare(b.date));
  return { value: items.length, items };
}

async function spreadsheetCounts(ctx) {
  const list = await loadSafe(ctx, "spreadsheets");
  const by = (s) => list.filter((x) => (x.status || "in-use") === s).length;
  return { total: list.length, inUse: by("in-use"), parallel: by("parallel-run"), retired: by("retired") };
}

async function readHistory() {
  const { store } = require("../store");
  const doc = await store.getDoc(HISTORY_KEY);
  return doc && Array.isArray(doc.weeks) ? doc.weeks : [];
}

// The latest snapshot from an earlier week: the "last week" to compare with.
function previousWeek(weeks, today) {
  const now = weekOf(today);
  return weeks.filter((w) => w.week < now).sort((a, b) => b.week.localeCompare(a.week))[0] || null;
}

function change(value, prev) {
  return prev === null || prev === undefined || value === null || value === undefined ? null : Math.round((value - prev) * 100) / 100;
}

async function numbers(ctx) {
  const names = await propertyNames(ctx);
  const [arrears, comp, reps, h] = await Promise.all([arrearsNumber(ctx, names), complianceNumber(ctx), repairsNumber(ctx, names), health(ctx)]);
  return { arrears, compliance: comp, repairs: reps, health: h };
}

async function scorecard(ctx, opts = {}) {
  const n = await numbers(ctx);
  const weeks = await readHistory();
  const prev = previousWeek(weeks, ctx.today);
  const p = (prev && prev.scorecard) || {};
  const list = (items) => (opts.brief ? undefined : items);
  return {
    today: ctx.today,
    week: weekOf(ctx.today),
    comparedWith: prev ? prev.week : null,
    numbers: [
      { key: "arrears", label: "Rent arrears", money: true, better: "down", value: n.arrears.value, count: n.arrears.count, previous: p.arrears ?? null, previousCount: p.arrearsCount ?? null, change: change(n.arrears.value, p.arrears), countChange: change(n.arrears.count, p.arrearsCount), link: "#/rentroll", items: list(n.arrears.items) },
      { key: "compliance", label: "Compliance overdue", better: "down", value: n.compliance.value, previous: p.complianceOverdue ?? null, change: change(n.compliance.value, p.complianceOverdue), link: "#/gaps", items: list(n.compliance.items) },
      { key: "repairs", label: "Repairs past deadline", better: "down", value: n.repairs.value, previous: p.repairsOverdue ?? null, change: change(n.repairs.value, p.repairsOverdue), link: "#/repairsboard", items: list(n.repairs.items) },
      { key: "health", label: "Data health", suffix: "/100", better: "up", value: n.health.score, previous: prev ? prev.score ?? null : null, change: change(n.health.score, prev ? prev.score : null), link: "#/health", items: list(n.health.checks.filter((c) => c.count).sort((a, b) => b.lost - a.lost).map((c) => ({ title: c.label, detail: `${c.count} of ${c.total}, ${c.lost} points`, link: c.link }))) },
    ],
    spreadsheets: await spreadsheetCounts(ctx),
    trend: weeks.slice(-26).map((w) => ({ week: w.week, score: w.score ?? null, ...(w.scorecard || {}) })),
  };
}

// Saves this week's figures (one entry per week; a later run in the same week
// replaces it). Called by the weekly digest and by "Take snapshot".
async function snapshot(ctx, opts = {}) {
  const { store } = require("../store");
  const n = await numbers(ctx);
  const entry = {
    week: weekOf(ctx.today),
    at: (opts.now || new Date()).toISOString(),
    by: opts.by || "weekly digest",
    score: n.health.score,
    checks: Object.fromEntries(n.health.checks.map((c) => [c.key, c.count])),
    scorecard: {
      arrears: n.arrears.value,
      arrearsCount: n.arrears.count,
      complianceOverdue: n.compliance.value,
      repairsOverdue: n.repairs.value,
    },
  };
  const weeks = (await readHistory()).filter((w) => w.week !== entry.week);
  weeks.push(entry);
  weeks.sort((a, b) => a.week.localeCompare(b.week));
  await store.setDoc(HISTORY_KEY, { weeks: weeks.slice(-HISTORY_KEEP) });
  return entry;
}

// --------------------------------------------------------------------------
// Registers
// --------------------------------------------------------------------------

const healthTargets = {
  name: "healthTargets",
  tab: false, // reached from the Data health page
  label: "Data health targets",
  singular: "Data health target",
  prefix: "HT",
  help: "Who is clearing each data health check, to what count and by when.",
  columns: ["check", "owner", "ownerPerson", "targetCount", "targetDate"],
  title: (r) => {
    const o = CHECK_OPTIONS.find((x) => x[0] === r.check);
    return o ? o[1] : r.check || r.id;
  },
  fields: [
    { key: "check", label: "Check", type: "select", options: CHECK_OPTIONS, required: true },
    { key: "ownerPerson", label: "Owner", type: "ref", ref: "people", help: "The person clearing it. Or type a name below." },
    { key: "owner", label: "Owner (name)", type: "text", max: 80, placeholder: "Kate" },
    { key: "targetCount", label: "Target count", type: "number", min: 0, max: 100000, help: "How many may remain by the target date. Usually 0." },
    { key: "targetDate", label: "Target date", type: "date" },
    { key: "remarks", label: "Notes", type: "textarea" },
  ],
  validate(rec) {
    if (!rec.ownerPerson && core.isBlank(rec.owner)) core.fail("Give an owner: a person or a name.");
  },
  derive(rec, ctx) {
    const flags = [];
    if (rec.targetDate && rec.targetDate < ctx.today) flags.push("Past target date");
    return { _flag: flags.join(", ") || undefined };
  },
};

const SPREADSHEET_STATUSES = [["in-use", "In use"], ["parallel-run", "Parallel run"], ["retired", "Retired"]];

const spreadsheets = {
  name: "spreadsheets",
  label: "Spreadsheets",
  singular: "Spreadsheet",
  prefix: "SS",
  help: "Every spreadsheet the estate still keeps, what replaces it here, and when it was retired.",
  columns: ["ownerPerson", "tracks", "replacedBy", "status", "retiredOn"],
  title: (r) => r.name,
  fields: [
    { key: "name", label: "Name", type: "text", required: true, placeholder: "Rent roll 2026.xlsx" },
    { key: "ownerPerson", label: "Owner", type: "ref", ref: "people" },
    { key: "owner", label: "Owner (name)", type: "text", max: 80, help: "If the owner is not in People." },
    { key: "tracks", label: "What it tracks", type: "text", max: 200, placeholder: "Rents due and received" },
    { key: "replacedBy", label: "Replaced by", type: "text", max: 120, placeholder: "Rent roll", help: "The screen here that replaces it." },
    { key: "replacedByLink", label: "Screen link", type: "text", max: 120, placeholder: "#/rentroll" },
    { key: "location", label: "Where it is kept", type: "url" },
    { key: "status", label: "Status", type: "select", options: SPREADSHEET_STATUSES, default: "in-use" },
    { key: "parallelFrom", label: "Parallel run from", type: "date" },
    { key: "retiredOn", label: "Retired on", type: "date" },
    { key: "remarks", label: "Notes", type: "textarea" },
  ],
  validate(rec) {
    if (rec.status === "retired" && !rec.retiredOn) core.fail("Give the date it was retired.");
    if (rec.replacedByLink && !/^#\/[A-Za-z0-9/_?=.&-]*$/.test(rec.replacedByLink)) core.fail("Screen link must start with #/, like #/rentroll.");
  },
  derive(rec, ctx) {
    const warnings = [];
    if ((rec.status || "in-use") !== "retired" && !rec.replacedBy) warnings.push("No screen named to replace it yet.");
    // A parallel run longer than three months usually means it has not been trusted yet.
    if (rec.status === "parallel-run" && rec.parallelFrom && core.daysBetween(rec.parallelFrom, ctx.today) > 92) warnings.push(`In parallel run since ${rec.parallelFrom}. Decide whether it can be retired.`);
    return { _warnings: warnings.length ? warnings : undefined, _flag: rec.status === "parallel-run" ? "Parallel run" : rec.status === "retired" ? undefined : "In use" };
  },
};

// --------------------------------------------------------------------------
// Overview, digest and routes
// --------------------------------------------------------------------------

async function summary(ctx) {
  const card = await scorecard(ctx, { brief: true });
  const backupcheck = require("../backupcheck");
  const last = await backupcheck.latest().catch(() => null);
  return {
    week: card.week,
    comparedWith: card.comparedWith,
    numbers: card.numbers,
    spreadsheets: card.spreadsheets,
    trend: card.trend.map((t) => ({ week: t.week, score: t.score })),
    backup: last ? { at: last.at, ok: last.ok } : { at: null, ok: null, configured: backupcheck.isConfigured() },
  };
}

function signed(n, money) {
  if (n === null || n === undefined) return "no figure last week";
  if (!n) return "no change on last week";
  const text = money ? gbp(Math.abs(n)) : String(Math.abs(n));
  return `${n > 0 ? "up" : "down"} ${text} on last week`;
}

// Lines for the weekly email.
async function digest(ctx) {
  const card = await scorecard(ctx, { brief: true });
  const [a, c, r, h] = card.numbers;
  const s = card.spreadsheets;
  const lines = [
    "Weekly scorecard",
    `- Rent arrears: ${gbp(a.value)} across ${a.count} ${a.count === 1 ? "tenancy" : "tenancies"}, ${signed(a.change, true)}.`,
    `- Compliance overdue: ${c.value}, ${signed(c.change)}.`,
    `- Repairs past deadline: ${r.value}, ${signed(r.change)}.`,
    `- Data health: ${h.value === null ? "not worked out" : `${h.value}/100`}, ${signed(h.change)}.`,
  ];
  if (s.total) lines.push(`- Spreadsheets: ${s.inUse} in use, ${s.parallel} in parallel run, ${s.retired} retired.`);
  const backupcheck = require("../backupcheck");
  const last = await backupcheck.latest().catch(() => null);
  if (last) lines.push(`- Backup check ${last.at.slice(0, 10)}: ${last.ok ? "the latest backup opens and matches" : "PROBLEM, see the Data health page"}.`);
  lines.push("");
  return lines;
}

const routes = {
  "GET health": async ({ ctx }) => {
    const backupcheck = require("../backupcheck");
    const h = await health(ctx);
    const weeks = await readHistory();
    return {
      ...h,
      history: weeks.slice(-52).map((w) => ({ week: w.week, score: w.score ?? null, checks: w.checks || {} })),
      backup: { configured: backupcheck.isConfigured(), missing: backupcheck.missing(), last: await backupcheck.latest() },
      checkOptions: CHECK_OPTIONS,
    };
  },

  "POST healthsnapshot": async ({ user, ctx }) => ({ snapshot: await snapshot(ctx, { by: user.email }) }),

  "GET scorecard": async ({ ctx }) => scorecard(ctx),

  // Owner only (ROUTE_GROUP): opens the latest backup with BACKUP_KEY.
  "POST backupverify": async ({ user }) => {
    const backupcheck = require("../backupcheck");
    const result = await backupcheck.verify();
    try {
      const { store } = require("../store");
      await store.log("activity", { at: new Date().toISOString(), by: user.email, action: "checked the latest backup", detail: result.configured === false ? "not set up" : result.ok ? "opens and matches" : (result.problems || []).join("; ").slice(0, 300) }, 2000);
    } catch (err) {
      console.error("Activity log failed", err);
    }
    return result;
  },
};

module.exports = {
  area: "estate",
  registers: [healthTargets, spreadsheets],
  routes,
  summary,
  digest,
  // For the digest, the board pack and tests.
  health,
  scorecard,
  snapshot,
  readHistory,
  weekOf,
  scoreOf,
  targetState,
  CHECK_OPTIONS,
  BASE_CHECKS,
  HISTORY_KEY,
};
