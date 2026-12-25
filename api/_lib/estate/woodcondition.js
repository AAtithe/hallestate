// Woodland condition assessments: which woods, by when, by whom, what was
// found in each plot and what the wood scores.
//
// The rules (questions, thresholds, how many plots) are in
// assets/js/wca-rules.js, shared with the field app and the estate office.
//
//   woodlandSurveys  one assessment of one wood: the plan, the desk answers,
//                    the woodland walk and the result
//   woodlandPlots    the 10 metre plots, usually sent from the field app
//
// Routes:
//   GET  woodlandboard     every assessment with its progress and score
//   POST woodlandschedule  plans one assessment per woodland parcel under a
//                          grant. Dry run first, then commit
//   POST woodlandmagic     fills in SSSI unit condition, SAC, ancient woodland
//                          and land cover from the data behind MAGIC
//   GET  woodlandpack      results to send on: summary CSV, plot answers CSV
//                          for keying into Sylva, or GeoJSON for a GIS
//
// MAGIC cannot be written to. What it shows comes from Natural England, the
// Forestry Commission and the RPA, so the pack goes to them.

const core = require("./core");
const W = require("../../../assets/js/wca-rules");
const { WHERE_FIELDS, validateWhere } = require("./field");
const { store } = require("../store");
const S = require("./season");
const grantDates = require("./grants").helpers;

const YES_NO = W.YES_NO;
const MAX_PLOTS_PER_DAY = 30;
// A planning assumption for the schedule form, not part of the method.
const PLOTS_PER_DAY = 8;
// Below this, five plots of 10 metres overlap or nearly fill the wood.
const SMALL_HA = 0.5;
// Days after finishing before a survey not yet on Sylva is chased.
const SYLVA_DAYS = 14;

const live = (list) => (list || []).filter((r) => !r.archived);
const normId = (v) => String(v || "").replace(/\s+/g, "").toUpperCase();
const pct = (key, label, group, help) => ({ key, label, type: "number", min: 0, max: 100, group, help });
const yn = (key, label, group, help) => ({ key, label, type: "select", options: YES_NO, group, help });
const tick = (key, label, group) => ({ key, label, type: "bool", group });

const { addDays, nextWorkday } = S;

async function plotsOf(surveyId, ctx) {
  return live(await ctx.load("woodlandPlots")).filter((p) => p.survey === surveyId);
}

function stageOf(rec, sc) {
  if (rec.completedOn) return "complete";
  if (sc.complete) return "ready";
  return sc.done || rec.walkDate ? "in-progress" : "planned";
}

function resultText(sc) {
  return sc.results.map((r) => `${r.label}: ${r.total}, ${r.band}`).join("; ") || null;
}

// --------------------------------------------------------------------------
// Registers
// --------------------------------------------------------------------------

const surveys = {
  name: "woodlandSurveys",
  label: "Woodland assessments",
  singular: "Woodland assessment",
  prefix: "WCA",
  columns: ["parcel", "plannedFor", "surveyor", "completedOn", "result"],
  help: "Woodland Condition Assessments, one for each wood. Plan them from the Woodland condition page, record plots in the field app, then finish the desk and walk answers here.",
  title: (r) => r.name,
  fields: [
    { key: "name", label: "Wood", type: "text", required: true, max: 120, group: "Plan" },
    { key: "grant", label: "Grant", type: "ref", ref: "grants", group: "Plan" },
    { key: "parcel", label: "Parcel", type: "ref", ref: "parcels", group: "Plan" },
    { key: "compartments", label: "Compartments", type: "text", max: 300, group: "Plan" },
    { key: "plannedFor", label: "Planned for", type: "date", group: "Plan", help: "Best with the leaves on, 10 May to 30 September. April to October at the outside." },
    { key: "surveyor", label: "Surveyor", type: "text", max: 120, group: "Plan" },
    { key: "plotsNeeded", label: "Plots needed", type: "number", min: 5, max: 100, group: "Plan", help: "Five, or ten for a wood of 30 hectares or more or one that varies. Left blank, worked out from the area." },
    { key: "completedOn", label: "Finished on", type: "date", group: "Plan", help: "Only accepted once every answer is in." },
    { key: "areaHa", label: "Total area (ha)", type: "number", min: 0, max: 10000, group: "Desk" },
    { key: "broadleafHa", label: "Broadleaved, mixed and yew (ha)", type: "number", min: 0, max: 10000, group: "Desk" },
    { key: "coniferHa", label: "Conifer (ha)", type: "number", min: 0, max: 10000, group: "Desk", help: "80% or more conifer. Enter 0 if there is none." },
    pct("openSpacePct", "Open space (%)", "Desk", "Glades, rides and felled areas at least 10 m wide where trees could grow back. Check it on the walk."),
    pct("landCoverPct", "Favourable land cover within 5.6 km (%)", "Desk", "Filled in by Check against MAGIC data, or from MAGIC's Site Check."),
    { key: "landCoverSource", label: "Where that figure came from", type: "text", max: 200, group: "Desk" },
    { key: "walkDate", label: "Date walked", type: "date", group: "Woodland walk", help: "Set this once the answers below have been checked on foot." },
    tick("ageYoung", "Young trees present", "Woodland walk"),
    tick("ageIntermediate", "Intermediate trees present", "Woodland walk"),
    tick("ageOld", "Old trees present", "Woodland walk"),
    tick("walkLaurelRhododendron", "Rhododendron or cherry laurel seen", "Woodland walk"),
    tick("walkOtherInvasives", "Other listed invasive plants seen", "Woodland walk"),
    { key: "veterans", label: "Veteran trees counted", type: "number", min: 0, max: 100000, group: "Woodland walk" },
    tick("enrichment", "Significant nutrient enrichment", "Woodland walk"),
    tick("enrichmentOver1ha", "Enrichment over 1 hectare in all", "Woodland walk"),
    tick("soilDamage", "Damaged ground", "Woodland walk"),
    tick("soilDamageOver20pct", "Damaged ground over 20% of the wood", "Woodland walk"),
    { key: "sylvaEnteredOn", label: "Entered on Sylva", type: "date", group: "Sending on" },
    { key: "sylvaReport", label: "Sylva report", type: "url", group: "Sending on", help: "Link to the saved report. It confirms that the assessment was done." },
    { key: "remarks", label: "Notes", type: "textarea", group: "Sending on" },
    { key: "result", label: "Result", type: "text", computed: true },
  ],
  async derive(rec, ctx) {
    const plots = await plotsOf(rec.id, ctx);
    const sc = W.score(rec, plots);
    const stage = stageOf(rec, sc);
    const warnings = [];
    if (rec.plannedFor && !rec.completedOn && !W.inSeason(rec.plannedFor)) warnings.push("Planned outside April to October. Ground flora can't be judged properly then.");
    else if (rec.plannedFor && !rec.completedOn && !W.leavesOn(rec.plannedFor)) warnings.push("Planned when the leaves are not fully out. Canopy, dieback and species are easier to judge from 10 May to 30 September.");
    const winter = plots.filter((p) => !W.inSeason(p.date)).length;
    if (winter) warnings.push(`${winter} plot${winter === 1 ? " was" : "s were"} recorded outside April to October, so the ground flora answers may not stand.`);
    if (rec.completedOn && !sc.complete) warnings.push(`Marked finished, but answers have since gone missing: ${sc.missing.join("; ")}.`);
    if (rec.completedOn && !rec.sylvaEnteredOn) warnings.push("Not yet entered on the Sylva site.");
    let flag;
    if (!rec.completedOn && rec.plannedFor && rec.plannedFor < ctx.today) flag = "Overdue";
    else if (stage === "ready") flag = "Ready to finish";
    return { stage, score: sc, result: resultText(sc), _warnings: warnings, _flag: flag };
  },
  validate(rec, ctx) {
    if (rec.broadleafHa != null && rec.coniferHa != null && rec.areaHa != null && rec.broadleafHa + rec.coniferHa > rec.areaHa + 0.05) core.fail("Broadleaf and conifer come to more than the total area.");
    for (const [k, label] of [["completedOn", "Finished on"], ["walkDate", "Date walked"], ["sylvaEnteredOn", "Entered on Sylva"]]) {
      if (rec[k] && ctx && ctx.today && rec[k] > ctx.today) core.fail(`${label} can't be in the future.`);
    }
  },
  async validateAsync(rec, ctx) {
    if (!rec.completedOn) return;
    const sc = W.score(rec, await plotsOf(rec.id, ctx));
    if (!sc.complete) core.fail(`Not finished yet. Still needed: ${sc.missing.join("; ")}.`);
  },
};

const plots = {
  name: "woodlandPlots",
  label: "Woodland plots",
  singular: "Woodland plot",
  prefix: "WCP",
  tab: false, // reached from the assessment
  columns: ["survey", "date", "woodType", "gridRef", "recordedBy"],
  help: "Plots of 10 metres radius for the woodland assessments. Use the field app where you can: it adds the place, time and photos and works with no signal.",
  title: (r) => `Plot${r.plot ? ` ${r.plot}` : ""}${r.date ? ` (${r.date})` : ""}`,
  fields: [
    { key: "survey", label: "Assessment", type: "ref", ref: "woodlandSurveys", required: true, group: "Plot" },
    { key: "plot", label: "Plot number", type: "text", max: 20, group: "Plot" },
    { key: "woodType", label: "Woodland type", type: "select", options: W.WOOD_TYPES, group: "Plot" },
    yn("browsing", "Browsing on over 20% of the plants", "Damage", "Browse line, stripped bark, bitten shoots."),
    yn("invasivesSeen", "Invasive plants present", "Invasive plants"),
    tick("laurelRhododendron", "Rhododendron or cherry laurel", "Invasive plants"),
    { key: "invasives", label: "Others seen", type: "list", max: 80, group: "Invasive plants" },
    pct("otherInvasivePct", "Cover of the others, added together (%)", "Invasive plants"),
    { key: "nativeSpecies", label: "Native trees and shrubs", type: "list", max: 80, group: "Trees", help: "One per line. The number of species is what scores." },
    { key: "otherSpecies", label: "Non-native trees", type: "text", max: 300, group: "Trees" },
    pct("nativeCanopyPct", "Native share of the canopy over 5 m (%)", "Trees"),
    yn("understorey", "Understorey under 5 m", "Trees"),
    pct("nativeUnderstoreyPct", "Native share of the understorey (%)", "Trees"),
    tick("regenYoung", "Young trees, 4 to 7 cm", "Regeneration"),
    tick("regenSaplings", "Saplings", "Regeneration"),
    tick("regenSeedlings", "Seedlings or coppice regrowth", "Regeneration"),
    pct("deadTreesPct", "Dead trees (%)", "Tree health"),
    pct("diebackPct", "Trees with crown dieback (%)", "Tree health"),
    { key: "pests", label: "Pests and diseases", type: "select", options: W.PESTS, group: "Tree health", help: "Ash dieback counts as high risk." },
    yn("ancientFlora", "Ground layer strongly of ancient woodland plants", "Ground flora"),
    yn("nvcCommunity", "Recognisable woodland plant community", "Ground flora"),
    tick("storeyUpper", "Upper storey, 35 cm or more", "Structure"),
    tick("storeyMiddle", "Middle storey, 7 cm or more", "Structure"),
    tick("storeyLower", "Lower storey, under 7 cm", "Structure"),
    tick("storeyShrub", "Shrub layer, under 1.3 m", "Structure"),
    tick("storeyComplex", "Complex, many heights", "Structure"),
    yn("deadwood", "Standing or fallen deadwood", "Deadwood"),
    yn("deadBranches", "Large dead branches, stumps or many cavities", "Deadwood"),
    yn("squirrelDamage", "Squirrel damage", "Also noted", "Not scored. Kept for the squirrel impact assessment."),
    yn("deerSigns", "Signs of deer", "Also noted", "Not scored. Kept for the deer impact assessment."),
    { key: "remarks", label: "Notes", type: "textarea", max: 4000, group: "Also noted" },
    ...WHERE_FIELDS,
  ],
  derive(rec) {
    const missing = W.plotMissing(rec);
    return { _warnings: missing.length ? [`Not counted yet. Still needed: ${missing.join("; ")}.`] : [], _flag: missing.length ? "Answers missing" : undefined };
  },
  validate: validateWhere,
  async validateAsync(rec, ctx) {
    const s = live(await ctx.load("woodlandSurveys")).find((x) => x.id === rec.survey);
    if (!s) core.fail("Choose the woodland assessment this plot belongs to.");
  },
};

// --------------------------------------------------------------------------
// The board
// --------------------------------------------------------------------------

async function rows(ctx, grantId) {
  const parcels = new Map((await ctx.load("parcels")).map((p) => [p.id, p]));
  const grants = new Map((await ctx.load("grants")).map((g) => [g.id, g]));
  const out = [];
  for (const s of live(await ctx.load("woodlandSurveys"))) {
    if (grantId && s.grant !== grantId) continue;
    const d = await surveys.derive(s, ctx);
    const p = parcels.get(s.parcel);
    const g = grants.get(s.grant);
    out.push({
      id: s.id, name: s.name, compartments: s.compartments, grant: s.grant, grantTitle: g ? g.title || g.agreementNumber || g.id : null,
      parcel: s.parcel, parcelId: p ? p.parcelId : null, areaHa: s.areaHa, plannedFor: s.plannedFor, surveyor: s.surveyor, completedOn: s.completedOn,
      sylvaEnteredOn: s.sylvaEnteredOn, stage: d.stage, flag: d._flag || null, plotsDone: d.score.done, plotsNeeded: d.score.needed, missing: d.score.missing,
      results: d.score.results, magic: s.magic || null,
    });
  }
  return out.sort((a, b) => String(a.plannedFor || "9999").localeCompare(String(b.plannedFor || "9999")) || a.name.localeCompare(b.name, "en", { numeric: true }));
}

function totals(list) {
  const n = (fn) => list.filter(fn).length;
  return {
    woods: list.length,
    hectares: Math.round(list.reduce((s, r) => s + (r.areaHa || 0), 0) * 10) / 10,
    complete: n((r) => r.stage === "complete"),
    ready: n((r) => r.stage === "ready"),
    overdue: n((r) => r.flag === "Overdue"),
    toSylva: n((r) => r.stage === "complete" && !r.sylvaEnteredOn),
    plotsDone: list.reduce((s, r) => s + Math.min(r.plotsDone, r.plotsNeeded), 0),
    plotsNeeded: list.reduce((s, r) => s + r.plotsNeeded, 0),
    poor: n((r) => r.results.some((x) => x.band === "poor")),
  };
}

async function board({ q, ctx }) {
  const list = await rows(ctx, q && q.grant ? String(q.grant) : null);
  const grants = live(await ctx.load("grants")).filter((g) => g.status !== "ended").map((g) => ({ id: g.id, title: g.title || g.agreementNumber || g.id, datesAssumed: Boolean(g.datesAssumed), window: surveyWindow(g, ctx.today) }));
  return { today: ctx.today, surveys: list, totals: totals(list), grants, plotsPerDay: PLOTS_PER_DAY };
}

// --------------------------------------------------------------------------
// The schedule
// --------------------------------------------------------------------------

// Walks forward from `iso` by half days worked, Monday to Friday.
function advance(slot, halves) {
  let { date, half } = slot;
  for (let i = 0; i < halves; i++) {
    half++;
    if (half === 2) {
      half = 0;
      date = nextWorkday(addDays(date, 1));
    }
  }
  return { date, half };
}

// Shares woods out in the order given: each goes to its own surveyor if it has
// one, else to whoever is free first.
function share(items, people, from, perDay) {
  const free = people.map((who) => ({ who, date: nextWorkday(from), half: 0 }));
  for (const it of items) {
    const next = free.find((f) => it.surveyor && f.who === it.surveyor) || free.reduce((m, f) => (f.date < m.date || (f.date === m.date && f.half < m.half) ? f : m));
    const halves = Math.max(1, Math.ceil((it.plotsNeeded / perDay) * 2));
    const last = advance(next, halves - 1);
    Object.assign(it, { plannedFor: next.date, until: last.date, days: halves / 2, surveyor: next.who });
    Object.assign(next, advance(next, halves));
  }
  return items;
}

// The best dates for an agreement's assessments: leaves on, inside its first
// year, not in the past. Null without dates or once the year has gone.
function surveyWindow(g, today, days = 1) {
  const y = grantDates.agreementYears(g)[0];
  if (!y) return null;
  const from = y.from > today ? y.from : today;
  const w = from < y.to ? S.leafOn(from, addDays(y.to, -1), days) : null;
  return w ? { from: w.from, to: w.to } : null;
}

// Where unfinished assessments go if the agreement has these dates. Ones that
// already sit in the leaves-on window, or have plots recorded, are left be.
async function replan(g, ctx) {
  const started = new Set(live(await ctx.load("woodlandPlots")).map((p) => p.survey));
  const open = live(await ctx.load("woodlandSurveys")).filter((s) => s.grant === g.id && !s.completedOn && s.plannedFor && !started.has(s.id));
  if (!open.length) return { moves: [], late: 0, window: null };
  open.sort((a, b) => a.plannedFor.localeCompare(b.plannedFor) || (b.areaHa || 0) - (a.areaHa || 0));
  const people = [...new Set(open.map((s) => s.surveyor || null))];
  const items = open.map((s) => ({ id: s.id, name: s.name, was: s.plannedFor, surveyor: s.surveyor || null, plotsNeeded: s.plotsNeeded || W.plotsNeeded(s.areaHa) }));
  const need = Math.max(...people.map((p) => items.filter((i) => i.surveyor === p).reduce((n, i) => n + Math.max(0.5, Math.ceil((i.plotsNeeded / PLOTS_PER_DAY) * 2) / 2), 0)));
  const w = surveyWindow(g, ctx.today, Math.ceil(need));
  if (!w || items.every((i) => i.was >= w.from && i.was <= w.to)) return { moves: [], late: 0, window: w };
  share(items, people, w.from, PLOTS_PER_DAY);
  return { moves: items.filter((i) => i.plannedFor !== i.was).map((i) => ({ id: i.id, name: i.name, from: i.was, to: i.plannedFor })), late: items.filter((i) => i.until > w.to).length, window: w };
}

async function saveReplan(plan, user, ctx) {
  const col = require("./index").collection("woodlandSurveys");
  for (const m of plan.moves) {
    const rec = await store.get(col, m.id);
    if (rec && !rec.completedOn) await store.put(col, core.update(surveys, rec, { plannedFor: m.to }, user.email, { ctx }));
  }
}

async function schedule({ user, body, ctx }) {
  const b = body || {};
  const g = live(await ctx.load("grants")).find((x) => x.id === String(b.grant || ""));
  if (!g) core.fail("Choose the grant the assessments are for.");
  const from = core.cleanValue({ label: "Start", type: "date", required: true }, b.from);
  const to = core.cleanValue({ label: "Finish by", type: "date", required: true }, b.to);
  if (to < from) core.fail("The finish date is before the start.");
  if (!W.inSeason(from) || !W.inSeason(to) || from.slice(0, 4) !== to.slice(0, 4)) core.fail("Plan the work between April and October of one year. Ground flora can't be judged outside those months.");
  if (g.starts && from < g.starts) core.fail(`The agreement ${g.datesAssumed ? "is assumed to start" : "starts"} on ${g.starts}. Plan the assessments after that.`);
  const perDay = core.cleanValue({ label: "Plots a day", type: "number", min: 1, max: MAX_PLOTS_PER_DAY, required: true }, b.plotsPerDay || PLOTS_PER_DAY);
  const people = core.cleanValue({ label: "Surveyors", type: "list", max: 120 }, b.surveyors);
  if (people.length > 10) core.fail("At most ten surveyors.");
  if (!people.length) people.push(null);

  const listed = new Set((g.parcels || []).map(normId).filter(Boolean));
  const land = require("./land");
  const woods = live(await ctx.load("parcels")).filter((p) => p.landUse === "woodland" && ((p.grants || []).includes(g.id) || (p.parcelId && listed.has(normId(p.parcelId)))));
  if (!woods.length) core.fail("No woodland parcels are linked to that grant. List its parcels on the grant, or link them from the Land page, first.");
  const planned = new Set(live(await ctx.load("woodlandSurveys")).filter((s) => s.grant === g.id).map((s) => s.parcel));

  const leaveOut = new Set(Array.isArray(b.leaveOut) ? b.leaveOut.map(String) : []);
  const noArea = [];
  let left = 0;
  const items = [];
  for (const p of woods) {
    if (planned.has(p.id)) continue;
    if (leaveOut.has(p.id)) {
      left++;
      continue;
    }
    const areaHa = p.geometry ? land.hectares(land.parseGeometry(p.geometry)) : p.hectaresStated;
    if (!(areaHa > 0)) noArea.push(p.name);
    else items.push({ parcel: p.id, name: p.name, parcelId: p.parcelId || null, compartments: p.compartment || null, areaHa, plotsNeeded: W.plotsNeeded(areaHa), small: areaHa < SMALL_HA });
  }
  // The biggest woods first, while there is still slack for bad weather.
  items.sort((x, y) => y.areaHa - x.areaHa || x.name.localeCompare(y.name));
  share(items, people, from, perDay);
  const late = items.filter((i) => i.until > to);
  const result = {
    grant: { id: g.id, title: g.title || g.id }, items, alreadyPlanned: woods.length - items.length - noArea.length - left, leftOut: left, leavesOff: items.filter((i) => !W.leavesOn(i.plannedFor) || !W.leavesOn(i.until)).length, noArea, late: late.length,
    plots: items.reduce((s, i) => s + i.plotsNeeded, 0), days: items.reduce((s, i) => s + i.days, 0), hectares: Math.round(items.reduce((s, i) => s + i.areaHa, 0) * 10) / 10,
    finishes: items.reduce((m, i) => (i.until > m ? i.until : m), ""), committed: false,
  };
  if (b.commit !== true) return result;
  if (late.length) core.fail(`${late.length} of the woods would not be done by ${to}. Add a surveyor, start sooner or finish later.`);
  const E = require("./index");
  for (const it of items) {
    const rec = core.create(surveys, { ...it, grant: g.id }, { by: user.email, ctx });
    await store.put(E.collection("woodlandSurveys"), rec);
    it.id = rec.id;
  }
  ctx.forget("woodlandSurveys");
  return { ...result, committed: true };
}

// --------------------------------------------------------------------------
// MAGIC data
// --------------------------------------------------------------------------

async function magicCheck({ user, body, ctx }) {
  const E = require("./index");
  const col = E.collection("woodlandSurveys");
  const id = String((body && body.survey) || "");
  const rec = await store.get(col, id);
  if (!rec) core.fail("Assessment not found.");
  const p = (await ctx.load("parcels")).find((x) => x.id === rec.parcel);
  if (!p || !p.geometry) core.fail("Link the assessment to a parcel with a boundary first. The boundary is what is checked.");
  const land = require("./land");
  const magic = require("./magic");
  const geo = land.parseGeometry(p.geometry);
  const [des, cover] = await Promise.all([magic.designations(geo, land.hectares(geo)), magic.landCover(geo)]);
  // Read again: the checks take a few seconds and someone may have saved.
  const now = (await store.get(col, id)) || rec;
  const patch = {};
  if (now.landCoverPct == null) Object.assign(patch, { landCoverPct: cover.pct, landCoverSource: `Natural England priority habitat data, ${ctx.today}` });
  const next = core.update(surveys, now, patch, user.email, { ctx });
  next.magic = { checkedOn: ctx.today, ...des, landCoverPct: cover.pct };
  next.updatedAt = new Date().toISOString();
  next.history.push({ at: next.updatedAt, by: user.email, action: "checked against MAGIC data" });
  await store.put(col, next);
  return { magic: next.magic };
}

// --------------------------------------------------------------------------
// The pack
// --------------------------------------------------------------------------

const csv = (table) => "\ufeff" + table.map((r) => r.map(core.csvCell).join(",")).join("\r\n") + "\r\n";
const sssiText = (m) => (m ? m.sssi.map((u) => `${u.site} unit ${u.unit}: ${u.condition || "condition not given"}${u.assessed ? ` (${u.assessed})` : ""}, ${u.pct}%`).join("; ") : "");

function summaryCsv(list) {
  const head = ["Wood", "Parcel", "Compartments", "Area ha", "Stage", "Finished on", "Plots", "Woodland type", "Type ha", "Score", "Condition", ...W.INDICATORS.map((i) => `${i.n} ${i.label}`), "SSSI units (Natural England's condition)", "SAC", "Ancient woodland", "MAGIC data checked"];
  const out = [head];
  for (const r of list) {
    const m = r.magic;
    const start = [r.name, r.parcelId, r.compartments, r.areaHa, r.stage, r.completedOn, `${r.plotsDone} of ${r.plotsNeeded}`];
    const end = [sssiText(m), m ? m.sac.map((x) => `${x.name}, ${x.pct}%`).join("; ") : "", m ? m.ancient.map((x) => `${x.status}, ${x.pct}%`).join("; ") : "", m ? m.checkedOn : ""];
    for (const x of r.results.length ? r.results : [null]) {
      out.push([...start, ...(x ? [x.label, x.hectares, x.total, x.band, ...W.INDICATORS.map((i) => x.scores[i.key])] : Array(4 + W.INDICATORS.length).fill("")), ...end]);
    }
  }
  return csv(out);
}

const PLOT_SKIP = ["survey", "recordedBy", "fieldKey", "photos", "parcel", "heading", "accuracy", "compartment"];

function answerText(f, v) {
  if (f.type === "bool") return v ? "Yes" : "No";
  if (f.type === "select") return (f.options.find((o) => o[0] === v) || ["", ""])[1];
  if (f.type === "list") return (v || []).join("; ");
  return v;
}

function answersCsv(list, byPlot) {
  const fields = plots.fields.filter((f) => !PLOT_SKIP.includes(f.key));
  const out = [["Wood", "Plot record", ...fields.map((f) => f.label), "Still missing"]];
  for (const r of list) for (const p of byPlot.get(r.id) || []) out.push([r.name, p.id, ...fields.map((f) => answerText(f, p[f.key])), W.plotMissing(p).join("; ")]);
  return csv(out);
}

async function pack({ res, q, ctx }) {
  const list = await rows(ctx, q.grant ? String(q.grant) : null);
  const byPlot = new Map();
  for (const p of live(await ctx.load("woodlandPlots"))) byPlot.set(p.survey, [...(byPlot.get(p.survey) || []), p]);
  for (const v of byPlot.values()) v.sort((a, b) => `${a.date}${a.time || ""}`.localeCompare(`${b.date}${b.time || ""}`));
  const kind = q.format || "summary";
  const send = (type, name, text) => {
    res.setHeader("Content-Type", `${type}; charset=utf-8`);
    res.setHeader("Content-Disposition", `attachment; filename="woodland-condition-${name}"`);
    res.status(200).end(text);
  };
  if (kind === "summary") return send("text/csv", `summary-${ctx.today}.csv`, summaryCsv(list));
  if (kind === "answers") return send("text/csv", `plots-${ctx.today}.csv`, answersCsv(list, byPlot));
  if (kind !== "geojson") core.fail("Unknown format.");
  const land = require("./land");
  const parcels = new Map((await ctx.load("parcels")).map((p) => [p.id, p]));
  const features = [];
  for (const r of list) {
    const p = parcels.get(r.parcel);
    const props = { wood: r.name, parcel: r.parcelId, compartments: r.compartments, areaHa: r.areaHa, stage: r.stage, finished: r.completedOn, result: resultText({ results: r.results }), sssi: sssiText(r.magic) };
    if (p && p.geometry) features.push({ type: "Feature", properties: { kind: "wood", ...props }, geometry: land.parseGeometry(p.geometry) });
    for (const x of byPlot.get(r.id) || []) {
      if (x.lat != null) features.push({ type: "Feature", properties: { kind: "plot", wood: r.name, plot: x.plot || x.id, date: x.date, gridRef: x.gridRef, woodland: answerText({ type: "select", options: W.WOOD_TYPES }, x.woodType) }, geometry: { type: "Point", coordinates: [x.lng, x.lat] } });
    }
  }
  return send("application/geo+json", `${ctx.today}.geojson`, JSON.stringify({ type: "FeatureCollection", features }));
}

// --------------------------------------------------------------------------
// Calendar, overview, record pages, field app
// --------------------------------------------------------------------------

async function obligations(ctx) {
  const out = [];
  for (const r of await rows(ctx)) {
    const ref = { reg: "woodlandSurveys", id: r.id };
    if (r.stage !== "complete" && r.plannedFor) out.push({ date: r.plannedFor, title: `Woodland assessment: ${r.name}`, kind: "woodland", ref, note: `${r.plotsDone} of ${r.plotsNeeded} plots done.` });
    if (r.stage === "complete" && !r.sylvaEnteredOn) out.push({ date: addDays(r.completedOn, SYLVA_DAYS), title: `Enter on Sylva: ${r.name}`, kind: "woodland", ref });
  }
  return out;
}

async function related(regName, rec, ctx) {
  if (regName === "woodlandSurveys") return { woodlandPlots: (await plotsOf(rec.id, ctx)).map((p) => ({ ...p, _title: plots.title(p), _flag: plots.derive(p)._flag })) };
  return undefined;
}

// What the field app needs to file a plot against the right wood.
async function fieldSurveys(ctx) {
  const byId = new Map((await ctx.load("parcels")).map((p) => [p.id, p]));
  return (await rows(ctx)).filter((r) => r.stage !== "complete").map((r) => ({ id: r.id, name: r.name, parcel: byId.has(r.parcel) ? r.parcel : null, plotsDone: r.plotsDone, plotsNeeded: r.plotsNeeded, plannedFor: r.plannedFor }));
}

module.exports = {
  area: "estate",
  registers: [surveys, plots],
  routes: {
    "GET woodlandboard": board,
    "POST woodlandschedule": schedule,
    "POST woodlandmagic": magicCheck,
    "GET woodlandpack": pack,
  },
  obligations,
  summary: async (ctx) => totals(await rows(ctx)),
  async digest(ctx) {
    const t = totals(await rows(ctx));
    if (!t.woods || (t.complete === t.woods && !t.toSylva)) return [];
    return [`Woodland assessments: ${t.complete} of ${t.woods} finished, ${t.plotsDone} of ${t.plotsNeeded} plots done, ${t.overdue} overdue, ${t.toSylva} to enter on Sylva.`];
  },
  related,
  fieldSurveys,
  replan,
  saveReplan,
  surveyWindow,
};
