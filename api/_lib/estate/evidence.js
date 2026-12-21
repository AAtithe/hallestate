// Grant evidence: proof that the work a stewardship agreement pays for was
// actually done.
//
// Countryside Stewardship and similar schemes pay for activity. At an RPA or
// Natural England inspection the estate has to show, commitment by
// commitment and year by year, that the work happened: dated records, photos,
// invoices, where on the ground. If it cannot, money is recovered, sometimes
// for every year of the agreement. So this module keeps a register of
// evidence and, for every active grant, checks each commitment has something
// on file for each agreement year.
//
// Rules:
//   - a commitment with nothing in the current agreement year once six months
//     of that year have gone is "at risk";
//   - a commitment with nothing in an agreement year that has finished is a
//     "gap".

const core = require("./core");
const { store } = require("../store");

// Months into an agreement year after which a commitment with no evidence is
// at risk: there is still time to do and record the work, but not much.
const AT_RISK_MONTHS = 6;
const ENDING_DAYS = 90;

// --------------------------------------------------------------------------
// Small helpers
// --------------------------------------------------------------------------

function live(list) {
  return (list || []).filter((r) => !r.archived);
}

function norm(s) {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function addDays(iso, n) {
  const t = new Date(`${iso}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

// The grant's commitment that matches the text, ignoring case and spacing,
// or null.
function matchCommitment(grant, text) {
  const n = norm(text);
  if (!n) return null;
  return (grant.commitments || []).find((c) => norm(c) === n) || null;
}

// Agreement years: twelve-month years from the start date, the last cut short
// at the end date. Without an end date the years run up to the one that
// contains today, as there is nothing later to check yet. Each year is
// [from, to) with "to" exclusive.
function agreementYears(g, today) {
  if (!g.starts) return [];
  const stop = g.ends ? addDays(g.ends, 1) : null;
  const out = [];
  for (let k = 0; k < 60; k++) {
    const from = core.addMonthsExact(g.starts, 12 * k);
    if (stop && from >= stop) break;
    if (!stop && from > today) break;
    const fullTo = core.addMonthsExact(g.starts, 12 * (k + 1));
    const to = stop && stop < fullTo ? stop : fullTo;
    const state = to <= today ? "finished" : from <= today ? "current" : "future";
    out.push({ year: k + 1, from, to, state, atRiskFrom: core.addMonthsExact(from, AT_RISK_MONTHS) });
  }
  return out;
}

function isActive(g) {
  return g && !g.archived && g.status === "active";
}

// --------------------------------------------------------------------------
// Coverage
// --------------------------------------------------------------------------

// One cell: how many records, the latest date, and what that means.
//   covered: at least one record
//   gap: finished year with none
//   at-risk: current year, six months in, none
//   waiting: current year, under six months in, none yet
//   future: year not started
function cellStatus(y, count, today) {
  if (count) return "covered";
  if (y.state === "finished") return "gap";
  if (y.state === "current") return today >= y.atRiskFrom ? "at-risk" : "waiting";
  return "future";
}

// The full grid for one grant. Evidence whose commitment does not match one
// of the grant's commitments is counted under "other" so it is not lost.
function grantCoverage(g, evidence, today) {
  const years = agreementYears(g, today);
  const mine = evidence.filter((e) => e.grant === g.id && e.date);
  const commitments = (g.commitments || []).map((c) => ({ commitment: c, years: [] }));
  const other = { count: 0, last: null };
  const byCommitment = new Map(commitments.map((c) => [norm(c.commitment), { list: [] }]));
  for (const e of mine) {
    const slot = byCommitment.get(norm(e.commitment));
    if (slot) slot.list.push(e);
    else {
      other.count += 1;
      if (!other.last || e.date > other.last) other.last = e.date;
    }
  }
  for (const c of commitments) {
    const list = byCommitment.get(norm(c.commitment)).list;
    for (const y of years) {
      const inYear = list.filter((e) => e.date >= y.from && e.date < y.to);
      const last = inYear.reduce((m, e) => (!m || e.date > m ? e.date : m), null);
      c.years.push({ year: y.year, count: inYear.length, last, status: cellStatus(y, inYear.length, today) });
    }
  }
  const current = years.find((y) => y.state === "current") || null;
  const missingThisYear = current
    ? commitments
        .filter((c) => !c.years.find((x) => x.year === current.year).count)
        .map((c) => ({ commitment: c.commitment, year: current.year, atRiskFrom: current.atRiskFrom, atRisk: today >= current.atRiskFrom }))
    : [];
  const gaps = [];
  for (const c of commitments) {
    for (const x of c.years) if (x.status === "gap") gaps.push({ commitment: c.commitment, year: x.year });
  }
  return {
    id: g.id,
    title: g.title || g.agreementNumber || g.id,
    scheme: g.scheme || null,
    starts: g.starts || null,
    ends: g.ends || null,
    daysToEnd: g.ends ? core.daysBetween(today, g.ends) : null,
    parcels: g.parcels || [],
    options: g.options || [],
    years,
    currentYear: current ? current.year : null,
    commitments,
    other,
    missingThisYear,
    gaps,
    atRisk: missingThisYear.filter((m) => m.atRisk).length,
  };
}

async function loadAll(ctx) {
  if (!ctx.registers || !ctx.registers.grants) return { grants: [], evidence: [] };
  const grants = live(await ctx.load("grants"));
  const evidence = live(await ctx.load("evidence"));
  return { grants, evidence };
}

async function coverage(ctx, grantId) {
  const { grants, evidence } = await loadAll(ctx);
  const chosen = grants.filter((g) => isActive(g) && (!grantId || g.id === grantId));
  return chosen.map((g) => grantCoverage(g, evidence, ctx.today)).sort((a, b) => a.title.localeCompare(b.title));
}

// --------------------------------------------------------------------------
// The register
// --------------------------------------------------------------------------

async function deriveEvidence(rec, ctx) {
  const out = {};
  const warnings = [];
  const grants = ctx.registers && ctx.registers.grants ? await ctx.load("grants") : [];
  const g = grants.find((x) => x.id === rec.grant);
  if (!g) warnings.push("The grant this belongs to can't be found.");
  else {
    if ((g.commitments || []).length && rec.commitment && !matchCommitment(g, rec.commitment)) {
      warnings.push(`"${rec.commitment}" is not one of the commitments in ${g.title}. Inspectors check evidence against the agreement wording.`);
    }
    if ((g.commitments || []).length && !rec.commitment) warnings.push("Say which commitment this is evidence for.");
    if ((g.parcels || []).length && rec.parcel && !(g.parcels || []).some((p) => norm(p) === norm(rec.parcel))) {
      warnings.push(`Parcel ${rec.parcel} is not listed on the agreement.`);
    }
    if (rec.date && g.starts && rec.date < g.starts) warnings.push("Dated before the agreement started.");
    if (rec.date && g.ends && rec.date > g.ends) warnings.push("Dated after the agreement ended.");
    const y = agreementYears(g, ctx.today).find((x) => rec.date >= x.from && rec.date < x.to);
    if (y) out.agreementYear = y.year;
  }
  if (!(rec.photos || []).length && !rec.documentUrl) warnings.push("No photos or document. A dated photo or invoice is what an inspector asks for.");
  out._warnings = warnings;
  if (rec.toConfirm) out._flag = "To confirm";
  else if (warnings.some((w) => /not one of the commitments/.test(w))) out._flag = "Check commitment";
  return out;
}

function validateEvidence(rec, ctx) {
  if (rec.date && ctx && ctx.today && rec.date > ctx.today) core.fail("Evidence can't be dated in the future.");
  if ((rec.lat == null) !== (rec.lng == null)) core.fail("Give both latitude and longitude, or neither.");
}

// Checks that need other records, run by the router and importer before saving:
// the commitment must be one of the grant's own, in the agreement's wording.
async function validateEvidenceAsync(rec, ctx) {
  if (!ctx || !ctx.registers.grants || !rec.grant) return;
  const g = (await ctx.load("grants")).find((x) => x.id === rec.grant);
  if (!g) core.fail("Grant not found.");
  if ((g.commitments || []).length && rec.commitment) {
    const m = matchCommitment(g, rec.commitment);
    if (!m) core.fail(`Choose one of the commitments in ${g.title}: ${g.commitments.join("; ")}.`);
    rec.commitment = m;
  }
}

const evidenceReg = {
  name: "evidence",
  label: "Grant evidence",
  singular: "Evidence record",
  prefix: "EV",
  tab: false, // reached from the Evidence page and grant pages
  columns: ["grant", "date", "commitment", "parcel", "quantity"],
  help: "Proof that the work a grant pays for was done: what, where, how much, who, with photos. This is what an RPA or Natural England inspector will ask to see.",
  title: (r) => `${r.date || ""} ${r.commitment || r.activity || "Evidence"}`.trim().slice(0, 120),
  fields: [
    { key: "grant", label: "Grant", type: "ref", ref: "grants", required: true },
    { key: "date", label: "Date", type: "date", required: true },
    { key: "commitment", label: "Commitment", type: "text", help: "Use the wording from the agreement." },
    { key: "parcel", label: "Land parcel", type: "text", placeholder: "e.g. SD4382 1234" },
    { key: "option", label: "Option", type: "text", placeholder: "e.g. WD2" },
    { key: "activity", label: "What was done", type: "textarea" },
    { key: "quantity", label: "How much", type: "text", placeholder: "e.g. 14 grey squirrels, 1.2 km of ride cut" },
    { key: "who", label: "Who did it", type: "text" },
    { key: "photos", label: "Photos", type: "list", group: "Proof", help: "Links to photos, one per line. Dated photos are best." },
    { key: "documentUrl", label: "Document", type: "url", group: "Proof", help: "Invoice, timesheet, contractor's report." },
    { key: "gridRef", label: "Grid reference", type: "text", group: "Where" },
    { key: "lat", label: "Latitude", type: "number", min: -90, max: 90, group: "Where" },
    { key: "lng", label: "Longitude", type: "number", min: -180, max: 180, group: "Where" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Other", help: "Loaded from an old document; someone still has to check it." },
  ],
  derive: deriveEvidence,
  validate: validateEvidence,
  validateAsync: validateEvidenceAsync,
};

// --------------------------------------------------------------------------
// Routes, calendar and overview
// --------------------------------------------------------------------------

const routes = {
  // ?grant=GR-xxx (optional): the coverage grid for active grants.
  "GET evidencecoverage": async ({ q, ctx }) => {
    const grants = await coverage(ctx, q && q.grant ? String(q.grant) : null);
    const missingThisYear = [];
    for (const g of grants) for (const m of g.missingThisYear) missingThisYear.push({ grant: g.id, grantTitle: g.title, ...m });
    return { today: ctx.today, atRiskMonths: AT_RISK_MONTHS, grants, missingThisYear };
  },

  // Adds an evidence record, checking the commitment against the grant's
  // list. The generic add form can't do that check as it needs the grant
  // loaded; this route is what the quick "Log evidence" form uses.
  "POST evidencelog": async ({ user, body, ctx }) => {
    if (!ctx.registers.grants) core.fail("The grants register is not available.");
    const grantId = String((body && body.grant) || "");
    const g = (await ctx.load("grants")).find((x) => x.id === grantId);
    if (!g) core.fail("Grant not found.");
    const input = { ...(body || {}) };
    if ((g.commitments || []).length) {
      const m = matchCommitment(g, input.commitment);
      if (!m) core.fail(`Choose one of the commitments in ${g.title}: ${g.commitments.join("; ")}.`);
      input.commitment = m; // the agreement's own wording
    }
    const rec = core.create(evidenceReg, input, { by: (user && user.email) || "system", ctx });
    await store.put(require("./index").collection("evidence"), rec);
    ctx.forget("evidence");
    return { record: rec };
  },
};

async function obligations(ctx) {
  const out = [];
  for (const g of await coverage(ctx)) {
    const ref = { reg: "grants", id: g.id };
    for (const m of g.missingThisYear) {
      out.push({ date: m.atRiskFrom, title: `No evidence yet: ${m.commitment} (${g.title}, year ${m.year})`, kind: "grant", ref, note: "Do the work and log the evidence before the year ends." });
    }
    for (const x of g.gaps) {
      out.push({ date: ctx.today, title: `Evidence gap: ${x.commitment} (${g.title}, year ${x.year})`, kind: "grant", ref, note: "Find the proof: invoices, diaries, photos. Without it the payment for that year can be recovered." });
    }
    if (g.gaps.length && g.daysToEnd !== null && g.daysToEnd >= 0 && g.daysToEnd <= ENDING_DAYS) {
      out.push({ date: g.ends, title: `${g.title} ends in ${g.daysToEnd} days with ${g.gaps.length} evidence gap${g.gaps.length > 1 ? "s" : ""}`, kind: "grant", ref, note: "An end-of-agreement inspection is likely. Close the gaps now." });
    }
  }
  return out;
}

async function summary(ctx) {
  const { evidence } = await loadAll(ctx);
  const grants = await coverage(ctx);
  const year = ctx.today.slice(0, 4);
  let total = 0;
  let covered = 0;
  let gaps = 0;
  const atRisk = [];
  for (const g of grants) {
    if (g.currentYear) {
      total += g.commitments.length;
      covered += g.commitments.length - g.missingThisYear.length;
    }
    gaps += g.gaps.length;
    for (const m of g.missingThisYear) if (m.atRisk) atRisk.push({ grant: g.id, grantTitle: g.title, commitment: m.commitment });
  }
  return {
    recordsThisYear: evidence.filter((e) => e.date && e.date.slice(0, 4) === year).length,
    commitmentsCovered: covered,
    commitmentsTotal: total,
    atRisk: atRisk.length,
    atRiskList: atRisk.slice(0, 10),
    gaps,
    grants: grants.length,
  };
}

async function related(regName, rec, ctx) {
  if (regName !== "evidence" || !ctx.registers.grants) return undefined;
  const g = (await ctx.load("grants")).find((x) => x.id === rec.grant);
  if (!g) return { grant: null };
  return { grant: { id: g.id, _title: g.title, commitments: g.commitments || [], parcels: g.parcels || [], options: g.options || [] } };
}

module.exports = {
  area: "estate",
  registers: [evidenceReg],
  routes,
  obligations,
  summary,
  related,
  helpers: { agreementYears, grantCoverage, matchCommitment, cellStatus, AT_RISK_MONTHS },
};
