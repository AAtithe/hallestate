// The work programme: what each agreement needs done, in which of its years
// and in which season, with the payout at the end of each year.
//
// Nothing here stores a due date. Each piece of work says "year 1, leaves on"
// and the dates are worked out from the agreement's start every time they are
// shown. Governments move start dates; when one moves, change it once
// (POST grantshift) and the work, payouts, evidence years and woodland
// assessments all follow.
//
// Routes:
//   GET  programme       one agreement's years, work, payouts and assessments
//   POST programmestart  loads the starter list of woodland work
//   POST programmedone   marks work done, or not done, for one year
//   POST grantshift      sets or moves the start and first payout. Dry run
//                        first, then commit

const core = require("./core");
const { store } = require("../store");
const S = require("./season");
const grants = require("./grants");

const DEFAULT_YEARS = 10;
const live = (list) => (list || []).filter((r) => !r.archived);
const col = (reg) => require("./index").collection(reg);

// --------------------------------------------------------------------------
// The register
// --------------------------------------------------------------------------

const workItems = {
  name: "workItems",
  label: "Agreement work",
  singular: "Piece of work",
  prefix: "WK",
  tab: false, // reached from the Work programme page
  columns: ["grant", "firstYear", "repeats", "season", "who"],
  help: "Work an agreement needs, by agreement year and season. Dates come from the agreement's start, so they move with it.",
  title: (r) => r.title,
  fields: [
    { key: "title", label: "Work", type: "text", required: true, max: 160 },
    { key: "grant", label: "Grant", type: "ref", ref: "grants", required: true },
    { key: "repeats", label: "How often", type: "select", options: [["once", "Once"], ["yearly", "Every year"]], required: true, group: "When" },
    { key: "firstYear", label: "First agreement year", type: "number", min: 1, max: 60, required: true, group: "When" },
    { key: "lastYear", label: "Last agreement year", type: "number", min: 1, max: 60, group: "When", help: "Once: finished by the end of this year. Every year: the last year it is done. Left blank, the first year for one-off work, or the end of the agreement." },
    { key: "season", label: "Season", type: "select", options: S.SEASON_OPTIONS, required: true, group: "When" },
    { key: "who", label: "Who", type: "text", max: 120, group: "Details" },
    { key: "quantity", label: "How much", type: "text", max: 120, group: "Details" },
    { key: "commitment", label: "Commitment", type: "text", group: "Details", help: "The agreement's own wording, so evidence can be matched." },
    { key: "remarks", label: "Notes", type: "textarea", group: "Details" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Details", help: "Not yet checked against the signed agreement." },
  ],
  validate(rec) {
    for (const k of ["firstYear", "lastYear"]) if (rec[k] != null && !Number.isInteger(rec[k])) core.fail("Agreement years are whole numbers.");
    if (rec.lastYear != null && rec.lastYear < rec.firstYear) core.fail("The last year is before the first.");
  },
};

// Woodland Higher Tier work in the order it falls. Seasons are good practice,
// not the agreement's wording, so everything starts as "to confirm".
const STARTER = [
  ["Buy squirrel traps, high seats and exclosure fencing", "once", 1, null, "year-start"],
  ["Set up squirrel control and start monitoring", "once", 1, null, "year-start"],
  ["Set up deer control, high seats and exclosure plots", "once", 1, null, "year-start"],
  ["Woodland condition assessments, every parcel", "once", 1, null, "leaf-on"],
  ["Find, tag and map veteran trees and recruits", "once", 1, null, "leaf-on"],
  ["Squirrel impact assessment", "once", 1, null, "leaf-on"],
  ["Deer impact assessment", "once", 1, null, "leaf-on"],
  ["Ride widening and open space work", "yearly", 1, null, "winter"],
  ["Mow the central rides", "yearly", 1, null, "late-summer"],
  ["Squirrel control and records", "yearly", 1, null, "any"],
  ["Deer control and records", "yearly", 1, null, "any"],
  ["Fencing and walling finished", "once", 1, 3, "any"],
  ["Scrub management", "yearly", 2, null, "winter"],
  ["Coppicing", "yearly", 2, null, "winter"],
  ["Thinning, veteran tree work and non-native removal", "yearly", 2, null, "winter"],
  ["Educational visits", "yearly", 2, null, "leaf-on"],
  ["Check the evidence file before the payout", "yearly", 1, null, "year-end"],
];

// --------------------------------------------------------------------------
// Placing work in time
// --------------------------------------------------------------------------

const lastDay = (y) => S.addDays(y.to, -1);

// Every time a piece of work falls due: its agreement year, the stretches it
// can be done in, and how it stands.
function occurrences(item, years, today) {
  const byYear = new Map(years.map((y) => [y.year, y]));
  const final = years.length ? years[years.length - 1].year : 0;
  const spans = [];
  if (item.repeats === "once") spans.push([item.firstYear, Math.min(item.lastYear || item.firstYear, final)]);
  else for (let y = item.firstYear; y <= Math.min(item.lastYear || final, final); y++) spans.push([y, y]);
  const out = [];
  for (const [a, b] of spans) {
    if (!byYear.has(a) || !byYear.has(b)) continue;
    const wins = S.windows(item.season, byYear.get(a).from, lastDay(byYear.get(b)));
    if (!wins.length) continue;
    const done = (item.done || []).find((d) => d.year === a) || null;
    const due = wins[wins.length - 1].to;
    const status = done ? "done" : due < today ? "overdue" : wins.some((w) => w.from <= today && today <= w.to) ? "open" : "coming";
    out.push({ id: item.id, title: item.title, who: item.who || null, quantity: item.quantity || null, commitment: item.commitment || null, season: item.season, toConfirm: Boolean(item.toConfirm), year: b, key: a, windows: wins, due, status, doneOn: done ? done.on : null });
  }
  return out;
}

async function build(g, ctx) {
  const years = grants.helpers.agreementYears(g);
  const items = live(await ctx.load("workItems")).filter((w) => w.grant === g.id);
  const work = items.flatMap((i) => occurrences(i, years, ctx.today)).sort((a, b) => a.due.localeCompare(b.due) || a.windows[0].from.localeCompare(b.windows[0].from) || a.title.localeCompare(b.title));
  const payouts = new Map(grants.helpers.schedule({ ...g, annualPayment: g.annualPayment || 1 }).map((p) => [p.year, p]));
  return {
    items: items.length,
    work,
    years: years.map((y) => ({ year: y.year, from: y.from, to: lastDay(y), payout: payouts.get(y.year).date, amount: g.annualPayment ? payouts.get(y.year).amount : null, state: lastDay(y) < ctx.today ? "finished" : y.from <= ctx.today ? "current" : "future" })),
  };
}

const inPlay = (g) => !g.archived && g.status !== "ended";

async function programme({ q, ctx }) {
  const list = live(await ctx.load("grants")).filter(inPlay);
  const brief = list.map((g) => ({ id: g.id, title: g.title || g.id, starts: g.starts || null })).sort((a, b) => a.title.localeCompare(b.title));
  if (!q.grant) return { today: ctx.today, grants: brief };
  const g = list.find((x) => x.id === String(q.grant));
  if (!g) core.fail("Grant not found.");
  const surveys = live(await ctx.load("woodlandSurveys")).filter((s) => s.grant === g.id);
  const dates = surveys.filter((s) => !s.completedOn && s.plannedFor).map((s) => s.plannedFor).sort();
  return {
    today: ctx.today,
    grants: brief,
    grant: { id: g.id, title: g.title || g.id, status: g.status || null, starts: g.starts || null, ends: g.ends || null, datesAssumed: Boolean(g.datesAssumed) },
    ...(await build(g, ctx)),
    assessments: { woods: surveys.length, done: surveys.filter((s) => s.completedOn).length, first: dates[0] || null, last: dates[dates.length - 1] || null },
  };
}

async function start({ user, body, ctx }) {
  const g = live(await ctx.load("grants")).find((x) => x.id === String((body && body.grant) || ""));
  if (!g) core.fail("Grant not found.");
  if (live(await ctx.load("workItems")).some((w) => w.grant === g.id)) core.fail("This agreement already has work on it. Add to it instead.");
  for (const [title, repeats, firstYear, lastYear, season] of STARTER) {
    await store.put(col("workItems"), core.create(workItems, { title, grant: g.id, repeats, firstYear, lastYear, season, toConfirm: true }, { by: user.email, ctx }));
  }
  ctx.forget("workItems");
  return { added: STARTER.length };
}

async function markDone({ user, body, ctx }) {
  const b = body || {};
  const rec = await store.get(col("workItems"), String(b.id || ""));
  if (!rec) core.fail("Piece of work not found.");
  const year = Number(b.year);
  if (!Number.isInteger(year) || year < 1) core.fail("Say which agreement year.");
  const on = b.on ? core.cleanValue({ label: "Date done", type: "date" }, b.on) : null;
  if (on && on > ctx.today) core.fail("The date done can't be in the future.");
  rec.done = (rec.done || []).filter((d) => d.year !== year);
  if (on) rec.done.push({ year, on, by: user.email });
  rec.updatedAt = new Date().toISOString();
  rec.history.push({ at: rec.updatedAt, by: user.email, action: on ? "marked done" : "marked not done", detail: `Year ${year}${on ? `, ${on}` : ""}` });
  await store.put(col("workItems"), rec);
  return { ok: true };
}

// --------------------------------------------------------------------------
// Moving the dates
// --------------------------------------------------------------------------

// Whole months between two starts on the same day of the month, else null.
function monthsApart(a, b) {
  if (a.slice(8) !== b.slice(8)) return null;
  return (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));
}

// Moves a date as far as the start moved. Works on the day after, so the end
// of one month lands on the end of another.
function moved(date, from, to) {
  const m = monthsApart(from, to);
  if (m === null) return S.addDays(date, core.daysBetween(from, to));
  return S.addDays(core.addMonthsExact(S.addDays(date, 1), m), -1);
}

async function shift({ user, body, ctx }) {
  const b = body || {};
  const g = await store.get(col("grants"), String(b.id || ""));
  if (!g || !inPlay(g)) core.fail("Grant not found, or it has ended.");
  const starts = core.cleanValue({ label: "Start date", type: "date", required: true }, b.starts);
  const payments = live(await ctx.load("grantPayments")).filter((p) => p.grant === g.id);
  if (starts !== g.starts && payments.some((p) => p.kind === "received")) core.fail("Payments have already been received on this agreement, so its start is settled. Correct it on the grant itself if it is wrong.");

  const patch = { starts, datesAssumed: b.assumed === true };
  patch.ends = g.starts && g.ends ? moved(g.ends, g.starts, starts) : g.ends && g.ends > starts ? g.ends : S.addDays(core.addMonthsExact(starts, 12 * DEFAULT_YEARS), -1);
  if (g.starts) for (const k of ["capitalDeadline", "nextClaimDue"]) if (g[k]) patch[k] = moved(g[k], g.starts, starts);
  const yearEnd = S.addDays(core.addMonthsExact(starts, 12), -1);
  if (b.firstPayout) {
    const payout = core.cleanValue({ label: "First payout", type: "date" }, b.firstPayout);
    if (payout <= starts) core.fail("The first payout has to be after the start.");
    patch.payoutLagDays = core.daysBetween(yearEnd, payout);
  }
  const reg = require("./index").REGISTERS.grants;
  const next = core.update(reg, g, patch, user.email, { ctx });

  // Work: only what is still to do is worth showing.
  const before = (await build(g, ctx)).work;
  const after = (await build(next, ctx)).work;
  const was = new Map(before.map((w) => [`${w.id}|${w.key}`, w]));
  const work = after.filter((w) => w.status !== "done").map((w) => {
    const old = was.get(`${w.id}|${w.key}`);
    return { title: w.title, year: w.year, windows: w.windows, was: old ? old.windows : null };
  }).filter((w) => JSON.stringify(w.windows) !== JSON.stringify(w.was));

  // Expected payments made from the schedule move; ones typed by hand stay.
  const dates = new Map(grants.helpers.schedule({ ...next, annualPayment: next.annualPayment || 1 }).map((p) => [p.year, p.date]));
  const moves = payments.filter((p) => p.kind === "expected" && p.year && dates.has(p.year) && dates.get(p.year) !== p.date).map((p) => ({ rec: p, date: dates.get(p.year) }));

  const wc = require("./woodcondition");
  const assessments = await wc.replan(next, ctx);

  const doneEarly = live(await ctx.load("workItems")).filter((w) => w.grant === g.id && (w.done || []).some((d) => d.on < starts)).map((w) => w.title);
  const result = {
    before: { starts: g.starts || null, ends: g.ends || null, firstPayout: g.starts && g.ends ? grants.helpers.schedule({ ...g, annualPayment: 1000 })[0].date : null },
    after: { starts: next.starts, ends: next.ends, firstPayout: dates.get(1), assumed: next.datesAssumed },
    work, payments: moves.length, assessments, doneEarly, committed: false,
  };
  if (b.commit !== true) return result;
  // The grant last: if anything fails part way, the old start still stands
  // and running it again finishes the job.
  for (const m of moves) await store.put(col("grantPayments"), core.update(ctx.registers.grantPayments, m.rec, { date: m.date }, user.email, { ctx }));
  await wc.saveReplan(assessments, user, ctx);
  if (next.updatedAt !== g.updatedAt) await store.put(col("grants"), next);
  for (const r of ["grants", "grantPayments", "woodlandSurveys"]) ctx.forget(r);
  return { ...result, committed: true };
}

// --------------------------------------------------------------------------
// Calendar and overview
// --------------------------------------------------------------------------

async function all(ctx) {
  const out = [];
  for (const g of live(await ctx.load("grants")).filter(inPlay)) out.push({ g, ...(await build(g, ctx)) });
  return out;
}

async function obligations(ctx) {
  const out = [];
  const horizon = core.addMonthsExact(ctx.today, 18);
  for (const { g, work, years, items } of await all(ctx)) {
    const ref = { reg: "grants", id: g.id };
    const note = g.datesAssumed ? "Based on an assumed start date." : undefined;
    if (g.datesAssumed && g.starts) out.push({ date: g.starts, title: `Confirm the start date: ${g.title}`, kind: "grant", ref, owner: g.agent || undefined, note: "The dates are assumed. Move them on the Work programme page once they are known." });
    if (!items) continue;
    for (const w of work) if (w.status !== "done" && w.due <= horizon) out.push({ date: w.due, title: `${w.title} (${g.title}, year ${w.year})`, kind: "work", ref: { reg: "workItems", id: w.id }, owner: w.who || undefined, note });
    for (const y of years) if (y.payout >= ctx.today && y.payout <= horizon) out.push({ date: y.payout, title: `Payout due: ${g.title}, year ${y.year}`, kind: "grant", ref, note });
  }
  return out;
}

async function summary(ctx) {
  const list = (await all(ctx)).filter((x) => x.items);
  const work = list.flatMap((x) => x.work);
  return { agreements: list.length, overdue: work.filter((w) => w.status === "overdue").length, open: work.filter((w) => w.status === "open").length, assumed: list.filter((x) => x.g.datesAssumed).map((x) => ({ id: x.g.id, title: x.g.title, starts: x.g.starts })) };
}

// The weekly email: what can be done now, and which dates are still assumed.
async function digest(ctx) {
  const out = [];
  for (const { g, work, items } of await all(ctx)) {
    if (g.datesAssumed && g.starts) out.push(`${g.title}: the start on ${g.starts} is assumed. Confirm it, or move it on the Work programme page.`);
    if (!items) continue;
    const open = work.filter((w) => w.status === "open");
    const nobody = work.filter((w) => w.status !== "done" && !w.who && w.windows[0].from <= S.addDays(ctx.today, 90)).length;
    if (open.length) out.push(`${g.title}, work that can be done now:`, ...open.slice(0, 12).map((w) => `- ${w.title}, by ${w.due}${w.who ? ` [${w.who}]` : ""}`));
    if (open.length > 12) out.push(`- and ${open.length - 12} more`);
    if (nobody) out.push(`${nobody} piece${nobody === 1 ? "" : "s"} of work due to start by ${S.addDays(ctx.today, 90)} ha${nobody === 1 ? "s" : "ve"} nobody named.`);
  }
  return out;
}

module.exports = {
  area: "estate",
  digest,
  registers: [workItems],
  routes: { "GET programme": programme, "POST programmestart": start, "POST programmedone": markDone, "POST grantshift": shift },
  obligations,
  summary,
  helpers: { occurrences, moved },
};
