// Grants and agri-environment agreements: Countryside Stewardship, HLS, SFI,
// RHI, FiPL, woodland grants and apprenticeship funding, with the payments
// expected and received against each.
//
// The point of this register is money and dates: what each agreement pays a
// year, what we must do to keep it, when it ends, and whether something
// follows on so the estate is not left with a year without income. A gap
// between one agreement ending and its successor starting is the thing that
// most often goes unnoticed, so it is checked everywhere.

const core = require("./core");
const { store } = require("../store");

const SCHEMES = [
  ["cs-higher-tier", "CS Higher Tier"],
  ["cs-mid-tier", "CS Mid Tier"],
  ["hls", "HLS"],
  ["sfi", "SFI"],
  ["rhi", "RHI"],
  ["fipl", "FiPL"],
  ["woodland", "Woodland grant"],
  ["apprenticeship", "Apprenticeship funding"],
  ["other", "Other"],
];
const STATUSES = ["application", "pending", "active", "ended"];

const ENDS_SOON_DAYS = 90;
const CAPITAL_WARN_DAYS = 60;
const CLAIM_WARN_DAYS = 30;
const OVERDUE_PAYMENT_DAYS = 60;
// A received payment counts against an expected one if it is within this
// share of the amount: RPA payments are often trimmed by a few per cent.
const MATCH_TOLERANCE = 0.1;

// --------------------------------------------------------------------------
// Dates
// --------------------------------------------------------------------------

function addDays(iso, n) {
  const t = new Date(`${iso}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

function poundsText(p) {
  return `£${(p / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}

// The agreement years of a grant: [start, endExclusive) pairs from starts
// until ends, the last one cut short if the agreement ends mid-year.
function agreementYears(g) {
  if (!g.starts || !g.ends || g.ends < g.starts) return [];
  const stop = addDays(g.ends, 1);
  const out = [];
  for (let k = 0; k < 60; k++) {
    const from = core.addMonthsExact(g.starts, 12 * k);
    if (from >= stop) break;
    const fullTo = core.addMonthsExact(g.starts, 12 * (k + 1));
    const to = fullTo < stop ? fullTo : stop;
    out.push({ year: k + 1, from, to, fullTo, share: core.daysBetween(from, to) / core.daysBetween(from, fullTo) });
  }
  return out;
}

// When the payment for an agreement year is expected. payoutLagDays counts
// from the last day of the agreement year (0 is that day), so it moves with
// the start. Without it, by default the
// anniversary of the start (paid in arrears, as RPA usually does). If the
// grant has a usual payment date ("MM-DD"), the first such date after the
// agreement year begins.
function paymentDate(g, y) {
  if (typeof g.payoutLagDays === "number") return addDays(y.fullTo, g.payoutLagDays - 1);
  const md = g.paymentMonthDay;
  if (!md) return y.fullTo;
  const year = Number(y.from.slice(0, 4));
  for (const yy of [year, year + 1]) {
    const d = `${yy}-${md}`;
    if (d > y.from && Number.isFinite(Date.parse(d))) return d;
  }
  return y.fullTo;
}

// --------------------------------------------------------------------------
// Joins
// --------------------------------------------------------------------------

function live(list) {
  return list.filter((r) => !r.archived);
}

function paymentsFor(payments, grantId) {
  return payments.filter((p) => p.grant === grantId && !p.archived);
}

// Grants that follow on from this one and are still in play.
function successorsOf(grants, id) {
  return grants.filter((x) => x.replaces === id && x.id !== id && !x.archived && x.status !== "ended");
}

// Days with no agreement between g ending and its successor starting.
// Zero when the successor starts the day after (or earlier).
function gapDays(g, succ) {
  if (!g.ends || !succ.starts) return 0;
  return Math.max(0, core.daysBetween(g.ends, succ.starts) - 1);
}

function money(payments, grantId, today) {
  let expectedToDate = 0;
  let receivedToDate = 0;
  for (const p of paymentsFor(payments, grantId)) {
    if (p.kind === "expected" && p.date <= today) expectedToDate += p.amount || 0;
    if (p.kind === "received") receivedToDate += p.amount || 0;
  }
  return { expectedToDate, receivedToDate, shortfall: Math.max(0, expectedToDate - receivedToDate) };
}

// Expected payments that are well past and have no received payment of a
// similar amount near them. Each received payment answers one expected one.
function overduePayments(payments, grantId, today) {
  const mine = paymentsFor(payments, grantId);
  const received = mine.filter((p) => p.kind === "received").sort((a, b) => a.date.localeCompare(b.date));
  const used = new Set();
  const out = [];
  const expected = mine.filter((p) => p.kind === "expected").sort((a, b) => a.date.localeCompare(b.date));
  for (const e of expected) {
    const match = received.find((r) => !used.has(r.id) && r.date >= addDays(e.date, -90) && Math.abs(r.amount - e.amount) <= Math.abs(e.amount) * MATCH_TOLERANCE);
    if (match) {
      used.add(match.id);
      continue;
    }
    if (core.daysBetween(e.date, today) > OVERDUE_PAYMENT_DAYS) out.push(e);
  }
  return out;
}

// --------------------------------------------------------------------------
// Derived values and warnings
// --------------------------------------------------------------------------

async function deriveGrant(g, ctx) {
  const grants = live(await ctx.load("grants"));
  const payments = await ctx.load("grantPayments");
  const today = ctx.today;
  const out = money(payments, g.id, today);
  const warnings = [];
  let flag = null;

  out.daysToEnd = g.ends ? core.daysBetween(today, g.ends) : null;
  out.yearsLeft = g.ends ? Math.max(0, Math.round((out.daysToEnd / 365.25) * 10) / 10) : null;

  const inPlay = g.status !== "ended" && !g.archived;
  if (inPlay) {
    const succ = successorsOf(grants, g.id);
    if (g.ends && out.daysToEnd >= 0 && out.daysToEnd <= ENDS_SOON_DAYS && !succ.length) {
      warnings.push(`Ends in ${out.daysToEnd} days and no follow-on agreement is recorded.`);
      flag = "Ends soon";
    }
    for (const s of succ) {
      const gap = gapDays(g, s);
      if (gap > 0) {
        warnings.push(`Payment gap: ${gap} days between this ending and ${s.title} starting.`);
        flag = "Gap";
      }
      if (s.status === "application" || s.status === "pending") {
        if (g.ends && out.daysToEnd <= ENDS_SOON_DAYS) warnings.push(`${s.title} follows on but is not confirmed yet.`);
      }
    }
    out.gapDays = succ.reduce((m, s) => Math.max(m, gapDays(g, s)), 0);
    if (g.capitalDeadline) {
      const d = core.daysBetween(today, g.capitalDeadline);
      if (d < 0) warnings.push(`The capital works deadline passed ${-d} days ago.`);
      else if (d <= CAPITAL_WARN_DAYS) warnings.push(`Capital works must be done in ${d} days.`);
    }
    if (g.nextClaimDue) {
      const d = core.daysBetween(today, g.nextClaimDue);
      if (d < 0) warnings.push(`The claim was due ${-d} days ago.`);
      else if (d <= CLAIM_WARN_DAYS) warnings.push(`Claim due in ${d} days.`);
    }
    if (g.status === "active" && !(g.commitments || []).length) {
      warnings.push("No commitments recorded. Add what the agreement requires us to do.");
    }
    const late = overduePayments(payments, g.id, today);
    if (late.length) warnings.push(`${late.length} expected payment${late.length > 1 ? "s" : ""} not received after ${OVERDUE_PAYMENT_DAYS} days.`);
  }
  if (inPlay && g.datesAssumed) {
    warnings.push("The start date is assumed. Move it on the Work programme page once it is confirmed.");
    if (!flag) flag = "Dates assumed";
  }
  if (!flag && g.toConfirm) flag = "To confirm";
  out._warnings = warnings;
  if (flag) out._flag = flag;
  return out;
}

function validateGrant(rec) {
  if (rec.starts && rec.ends && rec.ends < rec.starts) core.fail("The end date is before the start date.");
  if (rec.replaces && rec.replaces === rec.id) core.fail("An agreement can't follow on from itself.");
  if (rec.paymentMonthDay) {
    const m = /^(\d{2})-(\d{2})$/.exec(rec.paymentMonthDay);
    if (!m || Number(m[1]) < 1 || Number(m[1]) > 12 || Number(m[2]) < 1 || Number(m[2]) > 31) core.fail("Usual payment date must look like 03-31 (month-day).");
  }
}

// --------------------------------------------------------------------------
// Expected payment schedule
// --------------------------------------------------------------------------

// The payments a grant should produce, one per agreement year, the last
// pro rata if the agreement ends part way through a year.
function schedule(g) {
  if (!g.annualPayment) return [];
  return agreementYears(g).map((y) => ({
    year: y.year,
    date: paymentDate(g, y),
    amount: Math.round(g.annualPayment * y.share),
  }));
}

// Adds the scheduled payments not already present. A year counts as present
// if an expected payment for that grant has the same agreement year, or (for
// ones typed in by hand) the same date.
function missingPayments(g, payments) {
  const mine = paymentsFor(payments, g.id).filter((p) => p.kind === "expected");
  return schedule(g).filter((s) => !mine.some((p) => p.year === s.year || (!p.year && p.date === s.date)));
}

// --------------------------------------------------------------------------
// Income by year
// --------------------------------------------------------------------------

function incomeByYear(grants, fromYear, years) {
  const out = [];
  for (let y = fromYear; y < fromYear + years; y++) {
    const yStart = `${y}-01-01`;
    const yEnd = `${y}-12-31`;
    const daysInYear = core.daysBetween(yStart, `${y + 1}-01-01`);
    const row = { year: y, total: 0, active: 0, pending: 0, grants: [] };
    for (const g of grants) {
      if (g.archived || !g.annualPayment || !["active", "pending"].includes(g.status)) continue;
      // No start means it has already started; no end means it carries on.
      const from = g.starts && g.starts > yStart ? g.starts : yStart;
      const to = g.ends && g.ends < yEnd ? g.ends : yEnd;
      if (to < from) continue;
      const days = core.daysBetween(from, to) + 1;
      const amount = Math.round((g.annualPayment * days) / daysInYear);
      if (!amount) continue;
      row.total += amount;
      row[g.status] += amount;
      row.grants.push({ id: g.id, title: g.title, status: g.status, amount, toConfirm: Boolean(g.toConfirm), openEnded: !g.ends });
    }
    row.grants.sort((a, b) => b.amount - a.amount);
    out.push(row);
  }
  return out;
}

// --------------------------------------------------------------------------
// Module
// --------------------------------------------------------------------------

const grantsReg = {
  name: "grants",
  label: "Grants",
  singular: "Grant",
  prefix: "GR",
  columns: ["scheme", "status", "ends", "annualPayment"],
  help: "Stewardship agreements, RHI, apprenticeship funding and other grants. Record what each pays, what we must do, and what follows on when it ends.",
  title: (r) => r.title || r.agreementNumber,
  fields: [
    { key: "title", label: "Name", type: "text", required: true },
    { key: "scheme", label: "Scheme", type: "select", options: SCHEMES },
    { key: "agreementNumber", label: "Agreement number", type: "text" },
    { key: "body", label: "Paying body", type: "text", placeholder: "RPA, Ofgem, Forestry Commission" },
    { key: "status", label: "Status", type: "select", options: STATUSES },
    { key: "starts", label: "Starts", type: "date" },
    { key: "ends", label: "Ends", type: "date" },
    { key: "datesAssumed", label: "Dates assumed", type: "bool", help: "The start is a planning date, not one the paying body has confirmed. To move it, use the Work programme page so everything else moves too." },
    { key: "annualPayment", label: "Annual payment", type: "money", group: "Money" },
    { key: "totalValue", label: "Total value", type: "money", group: "Money" },
    { key: "paymentMonthDay", label: "Usual payment date", type: "text", group: "Money", help: "Month and day, e.g. 03-31. Blank uses the anniversary of the start date." },
    { key: "payoutLagDays", label: "Payout, days after the agreement year ends", type: "number", min: -364, max: 1000, group: "Money", help: "0 is the last day of the agreement year. Moves with the start date, and is used instead of the usual payment date." },
    { key: "nextClaimDue", label: "Next claim due", type: "date", group: "Claims" },
    { key: "claimWindow", label: "Claim window", type: "text", group: "Claims", placeholder: "e.g. annual claim on the Rural Payments service" },
    { key: "sbi", label: "SBI", type: "text", group: "Claims" },
    { key: "agent", label: "Agent", type: "text", group: "Claims" },
    { key: "parcels", label: "Land parcels", type: "list", group: "What it covers" },
    { key: "options", label: "Options", type: "list", group: "What it covers", placeholder: "e.g. WD2 Woodland improvement" },
    { key: "commitments", label: "Commitments", type: "list", group: "What it covers", help: "What we must do to keep the agreement, one per line." },
    { key: "capitalWorks", label: "Capital works", type: "textarea", group: "Capital works" },
    { key: "capitalDeadline", label: "Capital works deadline", type: "date", group: "Capital works" },
    { key: "replaces", label: "Follows on from", type: "ref", ref: "grants", group: "Other" },
    { key: "documentUrl", label: "Agreement document", type: "url", group: "Other" },
    { key: "remarks", label: "Notes", type: "textarea", group: "Other" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Other", help: "Loaded from an old document; someone still has to check it." },
  ],
  derive: deriveGrant,
  validate: validateGrant,
};

const paymentsReg = {
  name: "grantPayments",
  tab: false, // reached from its parent record, not its own tab
  label: "Grant payments",
  singular: "Grant payment",
  prefix: "GP",
  columns: ["grant", "kind", "date", "amount"],
  title: (r) => `${r.kind === "received" ? "Received" : "Expected"} ${r.date || ""} ${r.amount != null ? poundsText(r.amount) : ""}`.trim(),
  fields: [
    { key: "grant", label: "Grant", type: "ref", ref: "grants", required: true },
    { key: "kind", label: "Kind", type: "select", options: ["expected", "received"], required: true, default: "received" },
    { key: "date", label: "Date", type: "date", required: true },
    { key: "amount", label: "Amount", type: "money", required: true },
    { key: "year", label: "Agreement year", type: "number", min: 1, max: 60 },
    { key: "reference", label: "Reference", type: "text" },
    { key: "note", label: "Note", type: "text" },
  ],
};

// Saves through the same store the router uses. index.js requires this file,
// so it is loaded lazily to avoid a require loop.
function collectionName(regName) {
  return require("./index").collection(regName);
}

const routes = {
  // body { id }: adds one expected payment per agreement year not yet present.
  "POST grantschedule": async ({ user, body, ctx }) => {
    const id = String((body && body.id) || "");
    const g = (await ctx.load("grants")).find((x) => x.id === id);
    if (!g) core.fail("Grant not found.");
    if (!g.starts || !g.ends) core.fail("The grant needs start and end dates first.");
    if (!g.annualPayment) core.fail("The grant needs an annual payment first.");
    const todo = missingPayments(g, await ctx.load("grantPayments"));
    const created = [];
    for (const s of todo) {
      const rec = core.create(paymentsReg, { grant: g.id, kind: "expected", date: s.date, amount: s.amount, year: s.year, note: "From the agreement schedule" }, { by: (user && user.email) || "system", ctx });
      await store.put(collectionName("grantPayments"), rec);
      created.push(rec);
    }
    ctx.forget("grantPayments");
    return { created: created.length, payments: created };
  },

  // ?years=10&from=2027: planned income by calendar year.
  "GET grantincome": async ({ q, ctx }) => {
    const years = Math.min(20, Math.max(1, Number(q.years) || 10));
    const fromYear = Number(q.from) || Number(ctx.today.slice(0, 4));
    return { today: ctx.today, years: incomeByYear(await ctx.load("grants"), fromYear, years) };
  },
};

async function obligations(ctx) {
  const grants = live(await ctx.load("grants"));
  const payments = await ctx.load("grantPayments");
  const out = [];
  for (const g of grants) {
    if (g.status === "ended") continue;
    const ref = { reg: "grants", id: g.id };
    const owner = g.agent || undefined;
    const succ = successorsOf(grants, g.id);
    if (g.ends) {
      out.push({ date: g.ends, title: `${g.title} ends`, kind: "grant", ref, owner, note: succ.length ? `Followed by ${succ.map((s) => s.title).join(", ")}` : "No follow-on agreement recorded" });
    }
    for (const s of succ) {
      const gap = gapDays(g, s);
      if (gap > 0) out.push({ date: addDays(g.ends, 1), title: `Payment gap of ${gap} days before ${s.title}`, kind: "grant", ref, owner });
    }
    if (g.capitalDeadline) out.push({ date: g.capitalDeadline, title: `Capital works deadline: ${g.title}`, kind: "grant", ref, owner });
    if (g.nextClaimDue) out.push({ date: g.nextClaimDue, title: `Claim due: ${g.title}`, kind: "grant", ref, owner, note: g.claimWindow || undefined });
    for (const p of overduePayments(payments, g.id, ctx.today)) {
      out.push({ date: p.date, title: `Payment not received: ${g.title}, ${poundsText(p.amount)}`, kind: "grant", ref, owner, note: `Expected ${p.date}. Check with ${g.body || "the paying body"}.` });
    }
  }
  return out;
}

async function summary(ctx) {
  const grants = live(await ctx.load("grants"));
  const payments = live(await ctx.load("grantPayments"));
  const year = ctx.today.slice(0, 4);
  const yearEnd = core.addMonthsExact(ctx.today, 12);
  const active = grants.filter((g) => g.status === "active");
  let expectedThisYear = 0;
  let receivedThisYear = 0;
  for (const p of payments) {
    if (!p.date || p.date.slice(0, 4) !== year) continue;
    if (p.kind === "expected") expectedThisYear += p.amount || 0;
    else if (p.kind === "received") receivedThisYear += p.amount || 0;
  }
  const ending = active.filter((g) => g.ends && g.ends >= ctx.today && g.ends <= yearEnd);
  const gaps = [];
  for (const g of grants.filter((x) => x.status !== "ended")) {
    for (const s of successorsOf(grants, g.id)) {
      const d = gapDays(g, s);
      if (d > 0) gaps.push({ id: g.id, title: g.title, next: s.title, days: d });
    }
  }
  return {
    active: active.length,
    annualIncome: active.reduce((t, g) => t + (g.annualPayment || 0), 0),
    expectedThisYear,
    receivedThisYear,
    endingIn12Months: ending.map((g) => ({ id: g.id, title: g.title, ends: g.ends, followedOn: successorsOf(grants, g.id).length > 0 })),
    gaps,
    toConfirm: grants.filter((g) => g.toConfirm).length,
  };
}

async function related(regName, rec, ctx) {
  if (regName === "grantPayments") {
    const g = (await ctx.load("grants")).find((x) => x.id === rec.grant);
    return { grant: g ? { id: g.id, _title: grantsReg.title(g), status: g.status } : null };
  }
  if (regName !== "grants") return undefined;
  const grants = live(await ctx.load("grants"));
  const payments = paymentsFor(await ctx.load("grantPayments"), rec.id)
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((p) => ({ ...p, _title: paymentsReg.title(p) }));
  const brief = (g) => ({ id: g.id, _title: grantsReg.title(g), scheme: g.scheme, status: g.status, starts: g.starts, ends: g.ends, annualPayment: g.annualPayment });
  const pred = rec.replaces ? grants.find((g) => g.id === rec.replaces) : null;
  return {
    payments,
    successors: successorsOf(grants, rec.id).map((s) => ({ ...brief(s), gapDays: gapDays(rec, s) })),
    predecessor: pred ? { ...brief(pred), gapDays: gapDays(pred, rec) } : null,
    schedule: schedule(rec),
    overdue: overduePayments(payments, rec.id, ctx.today).map((p) => p.id),
  };
}

module.exports = {
  area: "estate",
  registers: [grantsReg, paymentsReg],
  routes,
  obligations,
  summary,
  related,
  // For tests and other modules.
  helpers: { agreementYears, schedule, missingPayments, incomeByYear, gapDays, overduePayments, money },
};
