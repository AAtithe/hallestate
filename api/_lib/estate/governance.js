// Governance: the family board's risk register and its decisions and actions,
// a 5 by 5 risk matrix, and the board pack.
//
// The board (the owner, three adult children and an independent facilitator)
// meets quarterly and works from a rolling actions list. This module keeps
// that list as the decisions register so actions get owners and due dates and
// appear on the estate calendar, and gives the board one printable pack drawn
// from every other module's overview figures.
//
// A risk can be tied to a live indicator, such as rent arrears or compliance
// gaps. Its current value is read from the relevant module's summary(ctx), so
// the board sees the number behind the risk without anyone re-typing it.

const core = require("./core");

const CATEGORIES = [
  ["financial", "Financial"],
  ["legal", "Legal"],
  ["compliance", "Compliance"],
  ["property", "Property"],
  ["people", "People"],
  ["environmental", "Environmental"],
  ["reputational", "Reputational"],
  ["operational", "Operational"],
  ["governance", "Governance"],
  ["succession", "Succession"],
];

const RISK_STATUSES = [["open", "Open"], ["treated", "Treated"], ["accepted", "Accepted"], ["closed", "Closed"]];

const DECISION_STATUSES = [["agreed", "Agreed"], ["in-progress", "In progress"], ["done", "Done"], ["dropped", "Dropped"]];
const DECISION_FINISHED = ["done", "dropped"];

// Each indicator names the module whose summary holds it and how to read a
// single number from that summary. Modules built in parallel may name their
// figures differently, so several keys are tried and the first number wins.
const INDICATORS = {
  none: { label: "None" },
  arrears: { label: "Tenancies in arrears", module: "properties", keys: ["inArrears"] },
  "compliance-gaps": { label: "Compliance gaps", module: "compliance", keys: ["gaps"] },
  "repairs-overdue": { label: "Repairs overdue", module: "repairs", keys: ["repairsOverdue"] },
  "grant-gaps": { label: "Grant payment gaps", module: "grants", keys: ["gaps"] },
  "insurance-gaps": { label: "Insurance gaps", module: "insurance", sum: ["uncoveredProperties", "businessIssues", "expired"] },
  "people-gaps": { label: "Staff without a contract or right-to-work check", module: "people", sum: ["missingContracts", "missingRtw"] },
  "evidence-gaps": { label: "Grant evidence gaps", module: "evidence", sum: ["gaps", "atRisk"] },
  "obligations-overdue": { label: "Obligations overdue", module: "compliance", keys: ["obligationsOverdue"] },
};

const RATINGS = [
  ["low", "Low", 1, 4],
  ["medium", "Medium", 5, 9],
  ["high", "High", 10, 15],
  ["critical", "Critical", 16, 25],
];
const RATING_ORDER = ["critical", "high", "medium", "low", "unscored"];

// --------------------------------------------------------------------------
// Scoring
// --------------------------------------------------------------------------

function score(rec) {
  const l = Number(rec.likelihood);
  const i = Number(rec.impact);
  if (!rec.likelihood || !rec.impact || !Number.isFinite(l) || !Number.isFinite(i)) return null;
  return l * i;
}

function rating(s) {
  if (s === null || s === undefined) return "unscored";
  const r = RATINGS.find(([, , lo, hi]) => s >= lo && s <= hi);
  return r ? r[0] : "unscored";
}

function ratingLabel(key) {
  const r = RATINGS.find(([k]) => k === key);
  return r ? r[1] : "Not scored";
}

// The 1 to 5 scales are whole numbers; 2.5 would fall between matrix cells.
function validateRisk(rec) {
  for (const key of ["likelihood", "impact"]) {
    const v = rec[key];
    if (v !== null && v !== undefined && !Number.isInteger(v)) core.fail(`${key === "likelihood" ? "Likelihood" : "Impact"} must be a whole number from 1 to 5.`);
  }
}

function live(list) {
  return (list || []).filter((r) => r && !r.archived);
}

async function loadSafe(ctx, regName) {
  if (!ctx.registers || !ctx.registers[regName]) return [];
  try {
    return live(await ctx.load(regName));
  } catch (err) {
    console.error("Governance could not load", regName, err);
    return [];
  }
}

// --------------------------------------------------------------------------
// Live indicators
// --------------------------------------------------------------------------

// Summaries are worked out once per request, however many risks ask for them.
const summaryCache = new WeakMap();

// A module's figures only for people who may view its permission group.
function canSeeModule(ctx, name) {
  if (!ctx.user) return true; // no user: an internal call, such as the digest
  return require("../permissions").canModule(ctx.user, name, "view");
}

function moduleSummary(ctx, name) {
  if (!summaryCache.has(ctx)) summaryCache.set(ctx, new Map());
  const cache = summaryCache.get(ctx);
  if (!cache.has(name)) {
    cache.set(name, (async () => {
      // Lazy: index.js requires this file, so it can't be required at the top.
      const E = require("./index");
      const mod = E.MODULES.find((m) => m.name === name);
      if (!mod || typeof mod.summary !== "function" || !canSeeModule(ctx, mod.name)) return null;
      try {
        return await mod.summary(ctx);
      } catch (err) {
        console.error("Governance could not read summary", name, err);
        return null;
      }
    })());
  }
  return cache.get(name);
}

function countOf(v) {
  if (Array.isArray(v)) return v.length;
  const n = Number(v);
  return v !== null && v !== undefined && v !== "" && Number.isFinite(n) ? n : null;
}

// The indicator's current number, or null when it can't be read.
async function indicatorValue(key, ctx) {
  const ind = INDICATORS[key];
  if (!ind || !ind.module) return null;
  const s = await moduleSummary(ctx, ind.module);
  if (!s || typeof s !== "object" || s.error) return null;
  if (ind.sum) {
    const parts = ind.sum.map((k) => countOf(s[k])).filter((n) => n !== null);
    return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
  }
  for (const k of ind.keys) {
    const n = countOf(s[k]);
    if (n !== null) return n;
  }
  return null;
}

// --------------------------------------------------------------------------
// Derived values
// --------------------------------------------------------------------------

async function deriveRisk(rec, ctx) {
  const s = score(rec);
  const r = rating(s);
  const out = { score: s, rating: r };
  const ind = rec.indicator && rec.indicator !== "none" ? INDICATORS[rec.indicator] : null;
  if (ind) {
    out.indicatorLabel = ind.label;
    out.indicatorValue = await indicatorValue(rec.indicator, ctx);
  }
  const warnings = [];
  const closed = rec.status === "closed";
  if (!closed && rec.reviewDate && rec.reviewDate < ctx.today) warnings.push(`Review was due ${rec.reviewDate}.`);
  if (!closed && r === "critical" && core.isBlank(rec.actions)) warnings.push("Critical risk with no actions recorded.");
  if (warnings.length) out._warnings = warnings;
  const flags = [];
  if (!closed && r !== "unscored") flags.push(ratingLabel(r));
  if (rec.toConfirm) flags.push(flags.length ? "to confirm" : "To confirm");
  if (flags.length) out._flag = flags.join(", ");
  return out;
}

function deriveDecision(rec, ctx) {
  const out = {};
  const open = !DECISION_FINISHED.includes(rec.status);
  if (open && rec.due) out.urgency = core.urgency(rec.due, ctx.today);
  if (out.urgency === "overdue") out._warnings = [`Was due ${rec.due}.`];
  const flags = [];
  if (out.urgency === "overdue") flags.push("Overdue");
  if (rec.toConfirm) flags.push(flags.length ? "to confirm" : "To confirm");
  if (flags.length) out._flag = flags.join(", ");
  return out;
}

// --------------------------------------------------------------------------
// Registers
// --------------------------------------------------------------------------

const registers = [
  {
    name: "risks",
    label: "Risks",
    singular: "Risk",
    prefix: "RK",
    help: "The board's risk register. Score is likelihood times impact: 1 to 4 low, 5 to 9 medium, 10 to 15 high, 16 to 25 critical.",
    columns: ["title", "category", "owner", "score", "rating", "status", "reviewDate"],
    fields: [
      { key: "title", label: "Risk", type: "text", required: true },
      { key: "category", label: "Category", type: "select", options: CATEGORIES },
      { key: "description", label: "Description", type: "textarea" },
      { key: "owner", label: "Owner", type: "text" },
      { key: "likelihood", label: "Likelihood (1 to 5)", type: "number", min: 1, max: 5, group: "Scoring", help: "1 rare, 5 almost certain." },
      { key: "impact", label: "Impact (1 to 5)", type: "number", min: 1, max: 5, group: "Scoring", help: "1 minor, 5 severe." },
      { key: "controls", label: "Controls in place", type: "textarea", group: "Treatment" },
      { key: "actions", label: "Actions", type: "textarea", group: "Treatment" },
      { key: "reviewDate", label: "Review by", type: "date", group: "Treatment" },
      { key: "status", label: "Status", type: "select", options: RISK_STATUSES, default: "open" },
      { key: "indicator", label: "Live indicator", type: "select", options: Object.keys(INDICATORS).map((k) => [k, INDICATORS[k].label]), help: "A figure from another register that shows how this risk is moving." },
      { key: "toConfirm", label: "To confirm", type: "bool" },
      { key: "score", label: "Score", type: "number", computed: true },
      { key: "rating", label: "Rating", type: "select", options: RATINGS.map(([k, l]) => [k, l]).concat([["unscored", "Not scored"]]), computed: true },
    ],
    title: (r) => r.title,
    derive: deriveRisk,
    validate: validateRisk,
  },
  {
    name: "decisions",
    label: "Decisions",
    singular: "Decision",
    prefix: "DC",
    help: "Board decisions and the rolling actions list.",
    columns: ["title", "meeting", "owner", "due", "status"],
    fields: [
      { key: "title", label: "Decision or action", type: "text", required: true },
      { key: "meeting", label: "Meeting", type: "date" },
      { key: "decision", label: "What was decided", type: "textarea" },
      { key: "owner", label: "Owner", type: "text" },
      { key: "due", label: "Due", type: "date" },
      { key: "status", label: "Status", type: "select", options: DECISION_STATUSES, default: "agreed" },
      { key: "related", label: "Related to", type: "text", help: "A property, grant or risk this concerns." },
      { key: "toConfirm", label: "To confirm", type: "bool" },
    ],
    title: (r) => r.title,
    derive: deriveDecision,
  },
];

// --------------------------------------------------------------------------
// Calendar, overview
// --------------------------------------------------------------------------

async function obligations(ctx) {
  const out = [];
  for (const d of await loadSafe(ctx, "decisions")) {
    if (DECISION_FINISHED.includes(d.status) || !d.due) continue;
    out.push({ date: d.due, title: `Board action: ${d.title}`, kind: "governance", ref: { reg: "decisions", id: d.id }, owner: d.owner || undefined });
  }
  for (const r of await loadSafe(ctx, "risks")) {
    if (r.status === "closed" || !r.reviewDate) continue;
    out.push({ date: r.reviewDate, title: `Risk review: ${r.title}`, kind: "governance", ref: { reg: "risks", id: r.id }, owner: r.owner || undefined });
  }
  return out;
}

function openRisks(risks) {
  return risks.filter((r) => r.status !== "closed");
}

function scored(r) {
  const s = score(r);
  return { id: r.id, title: r.title, category: r.category || null, owner: r.owner || null, status: r.status || null, likelihood: r.likelihood ?? null, impact: r.impact ?? null, score: s, rating: rating(s), reviewDate: r.reviewDate || null, indicator: r.indicator || null };
}

function byScore(a, b) {
  return (b.score ?? -1) - (a.score ?? -1) || String(a.title).localeCompare(String(b.title));
}

function countByRating(list) {
  const out = {};
  for (const k of RATING_ORDER) out[k] = 0;
  for (const r of list) out[r.rating] = (out[r.rating] || 0) + 1;
  return out;
}

function openDecisions(decisions, today) {
  return decisions
    .filter((d) => !DECISION_FINISHED.includes(d.status))
    .map((d) => ({ id: d.id, title: d.title, owner: d.owner || null, due: d.due || null, status: d.status || null, meeting: d.meeting || null, urgency: core.urgency(d.due, today) }))
    .sort((a, b) => String(a.due || "9999").localeCompare(String(b.due || "9999")));
}

async function summary(ctx) {
  const risks = openRisks(await loadSafe(ctx, "risks")).map(scored).sort(byScore);
  const decisions = openDecisions(await loadSafe(ctx, "decisions"), ctx.today);
  return {
    risksOpen: risks.length,
    byRating: countByRating(risks),
    reviewsOverdue: risks.filter((r) => r.reviewDate && r.reviewDate < ctx.today).length,
    topRisks: risks.slice(0, 5),
    decisionsOpen: decisions.length,
    decisionsOverdue: decisions.filter((d) => d.urgency === "overdue").length,
    decisionsDue: decisions.filter((d) => d.urgency === "due").length,
  };
}

// --------------------------------------------------------------------------
// Routes
// --------------------------------------------------------------------------

// matrix[likelihood - 1][impact - 1] counts the risks not closed.
function matrix(risks) {
  const m = Array.from({ length: 5 }, () => Array(5).fill(0));
  for (const r of risks) {
    const l = Number(r.likelihood);
    const i = Number(r.impact);
    if (l >= 1 && l <= 5 && i >= 1 && i <= 5) m[l - 1][i - 1]++;
  }
  return m;
}

async function riskMatrix({ ctx }) {
  const all = (await loadSafe(ctx, "risks")).map(scored).sort(byScore);
  const open = openRisks(all);
  return { today: ctx.today, matrix: matrix(open), byRating: countByRating(open), risks: all };
}

// One object for the quarterly board: every module's overview figures the
// person may see, the calendar position, the risks and the actions due.
async function boardPack({ user, ctx }) {
  const E = require("./index");
  const P = require("../permissions");
  // Sections only for the groups this person may view.
  const visible = E.MODULES.filter((m) => P.canModule(user, m.name, "view"));
  const modules = {};
  const items = [];
  for (const mod of visible) {
    if (mod.summary) {
      try {
        modules[mod.name] = await mod.summary(ctx);
      } catch (err) {
        console.error("Board pack summary failed", mod.name, err);
        modules[mod.name] = { error: "Could not be worked out." };
      }
    }
    if (mod.obligations) {
      try {
        for (const o of await mod.obligations(ctx)) items.push({ ...o, module: mod.name, urgency: core.urgency(o.date, ctx.today) });
      } catch (err) {
        console.error("Board pack obligations failed", mod.name, err);
        items.push({ date: ctx.today, title: `The ${mod.name} register could not be checked`, kind: "error", module: mod.name, urgency: "due" });
      }
    }
  }
  items.sort((a, b) => String(a.date || "9999").localeCompare(String(b.date || "9999")));
  const overdue = items.filter((o) => o.urgency === "overdue");
  const risks = openRisks(await loadSafe(ctx, "risks")).map(scored).sort(byScore);
  const decisions = openDecisions(await loadSafe(ctx, "decisions"), ctx.today);
  return {
    date: ctx.today,
    modules,
    calendar: { overdue: overdue.length, due: items.filter((o) => o.urgency === "due").length, overdueItems: overdue.slice(0, 40) },
    risks: { open: risks.length, byRating: countByRating(risks), top: risks.slice(0, 10) },
    decisionsDue: decisions.filter((d) => d.urgency === "overdue" || d.urgency === "due" || d.urgency === "undated"),
    decisionsOpen: decisions.length,
  };
}

const routes = {
  "GET riskmatrix": riskMatrix,
  "GET boardpack": boardPack,
};

async function related(regName, rec, ctx) {
  if (regName !== "risks") return undefined;
  // Board actions that name this risk in their "related to" line.
  const needle = String(rec.title || "").toLowerCase();
  const decisions = (await loadSafe(ctx, "decisions")).filter((d) => d.related && (d.related === rec.id || (needle && String(d.related).toLowerCase().includes(needle))));
  return { decisions: decisions.map((d) => ({ ...d, _title: d.title })) };
}

module.exports = {
  area: "estate",
  registers,
  routes,
  obligations,
  summary,
  related,
  // For tests and the board pack screen.
  score,
  rating,
  matrix,
  INDICATORS,
};
