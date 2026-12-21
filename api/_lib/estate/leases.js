// The lease schedule: every commercial, agricultural and sporting letting with
// its lease events and rent review cycle, as a land agent keeps it.
//
// No registers of its own. Everything is worked out from the tenancies
// register (properties.js), using the lease terms there: term, review cycle
// and basis, first review, break dates and notice, 1954 Act notices.
//
// The rules behind the dates:
//   Rent reviews      every reviewCycleYears from the first review (or one
//                     cycle after the start), stopping before expiry.
//   FBT               statutory review every 3 years unless the lease sets a
//                     cycle; notice at least 12 and under 24 months before
//                     (Agricultural Tenancies Act 1995 s.10).
//   1986 Act          review by arbitration every 3 years; the demand must be
//                     served at least 12 months before the review date
//                     (Agricultural Holdings Act 1986 s.12 and Schedule 2).
//   1954 protected    a landlord's section 25 notice is served 6 to 12 months
//                     before the termination date; a tenant's section 26
//                     request names a date 6 to 12 months ahead.
//   Breaks            notice by breakNoticeMonths before the break date.

const core = require("./core");
const P = require("./properties");

const NON_RESIDENTIAL = ["business-1954-out", "business-1954-protected", "fbt", "ahah-1986", "licence", "long-lease", "other"];
const AGRICULTURAL = ["fbt", "ahah-1986"];
const SCOPES = ["commercial", "agricultural", "sporting", "all"];
const SCOPE_LABELS = { commercial: "Commercial", agricultural: "Agricultural", sporting: "Sporting and licences" };

// Bases where an FBT's statutory review is excluded by the lease itself
// (ATA 1995 s.9: no review, or a fixed or index formula with no judgment).
const NO_STATUTORY_REVIEW = ["none", "rpi", "cpi", "fixed-steps"];

const EVENT_ORDER = ["review-notice-window-opens", "s25-window-opens", "break-notice", "review-notice-deadline", "s25-window-closes", "review", "break", "expiry"];

const EVENT_LABELS = {
  review: "Rent review",
  break: "Break date",
  "break-notice": "Last day for break notice",
  expiry: "Lease expiry",
  "s25-window-opens": "Section 25 window opens",
  "s25-window-closes": "Section 25 window closes",
  "review-notice-window-opens": "Review notice window opens",
  "review-notice-deadline": "Review notice deadline",
};

// --------------------------------------------------------------------------
// Dates
// --------------------------------------------------------------------------

function addDays(iso, n) {
  return new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
}

function addYears(iso, years) {
  return core.addMonthsExact(iso, Math.round(Number(years) * 12));
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function isIso(v) {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
}

// --------------------------------------------------------------------------
// One lease
// --------------------------------------------------------------------------

// The contractual end of the term. A 1986 Act tenancy is for life (and may
// pass on succession), so it has none whatever the record says.
function expiryDate(t) {
  if (t.tenancyType === "ahah-1986") return null;
  return P.termEnd(t);
}

// Years between reviews. FBTs and 1986 Act tenancies fall back to the 3 year statutory cycle.
function reviewCycle(t) {
  if (Number(t.reviewCycleYears) > 0) return Number(t.reviewCycleYears);
  if (AGRICULTURAL.includes(t.tenancyType)) return 3;
  return null;
}

// Every review date from the first up to `until`, stopping before expiry
// (a review on the last day of a lease achieves nothing).
function reviewDates(t, until) {
  if (t.reviewBasis === "none" && t.tenancyType !== "ahah-1986") return [];
  const cycle = reviewCycle(t);
  const end = expiryDate(t);
  const first = t.firstReviewDate || (t.startDate && cycle ? addYears(t.startDate, cycle) : null);
  const out = [];
  if (first) {
    for (let k = 0; k < 400; k++) {
      // Counted from the first review each time so month ends do not drift.
      const d = k === 0 ? first : cycle ? addYears(first, cycle * k) : null;
      if (!d || d > until || (end && d >= end)) break;
      out.push(d);
    }
  }
  // A next review date typed on the record counts too, even off the cycle.
  if (t.reviewDate && t.reviewDate <= until && !out.includes(t.reviewDate)) out.push(t.reviewDate);
  return out.sort();
}

function breakList(t) {
  const list = (Array.isArray(t.breakDates) ? t.breakDates : []).concat(t.breakDate ? [t.breakDate] : []);
  return [...new Set(list.filter(isIso))].sort();
}

function basisText(t) {
  const b = P.REVIEW_BASES.find((o) => o[0] === t.reviewBasis);
  if (!b) return "basis not recorded";
  return b[1] + (t.upwardOnly && t.reviewBasis !== "open-market-upward-only" ? ", upward only" : "") + (t.indexBase ? `, base ${t.indexBase}` : "");
}

function partyText(t) {
  return { landlord: "landlord's break", tenant: "tenant's break", mutual: "either party may break" }[t.breakParty] || "break party not recorded";
}

function expiryNote(t) {
  switch (t.tenancyType) {
    case "business-1954-protected":
      return "Contractual expiry. The 1954 Act lets the tenant stay on until the tenancy is ended by a section 25 notice or section 26 request.";
    case "business-1954-out":
      return "Lease ends. Contracted out of the 1954 Act, so the tenant has no right to a new lease.";
    case "fbt":
      return P.termEnd(t) && t.startDate && addYears(t.startDate, 2) < P.termEnd(t)
        ? "Term date. An FBT over 2 years runs on from year to year unless notice to quit was given at least 12 months before."
        : "Term date. An FBT of 2 years or less ends on its term date.";
    case "licence":
      return "Licence ends.";
    default:
      return "Term ends.";
  }
}

// The dated events of one lease from its start to `horizonYears` after today,
// soonest first: [{ date, type, note }].
function leaseEvents(t, today, horizonYears = 10) {
  const until = addYears(today, horizonYears);
  const end = expiryDate(t);
  const out = [];
  const add = (date, type, note) => {
    if (date && date <= until) out.push({ date, type, note });
  };

  const fbtStatutory = t.tenancyType === "fbt" && !NO_STATUTORY_REVIEW.includes(t.reviewBasis);
  for (const d of reviewDates(t, until)) {
    if (t.tenancyType === "ahah-1986") {
      add(d, "review", "Rent review by arbitration under the 1986 Act, at most every 3 years.");
      add(core.addMonthsExact(d, -12), "review-notice-deadline", `Last day to serve the demand for arbitration for the ${d} review: at least 12 months before (AHA 1986 s.12).`);
    } else if (fbtStatutory) {
      add(d, "review", `FBT statutory rent review (ATA 1995), ${basisText(t)}.`);
      add(addDays(core.addMonthsExact(d, -24), 1), "review-notice-window-opens", `A statutory review notice for ${d} can be given from this date: under 24 months before the review date.`);
      add(core.addMonthsExact(d, -12), "review-notice-deadline", `Last day to give the statutory review notice for ${d}: at least 12 months before (ATA 1995 s.10).`);
    } else {
      add(d, "review", `Rent review, ${basisText(t)}.`);
    }
  }

  for (const b of breakList(t)) {
    if (end && b > end) continue;
    const months = Number(t.breakNoticeMonths) || 0;
    add(b, "break", `Break date, ${partyText(t)}.` + (months ? "" : " Notice period not recorded, check the lease."));
    if (months) add(core.addMonthsExact(b, -months), "break-notice", `Last day to serve notice for the ${b} break: ${months} months before, ${partyText(t)}.`);
  }

  if (end) add(end, "expiry", expiryNote(t));

  if (t.tenancyType === "business-1954-protected" && end) {
    const served = t.s25Served ? ` Section 25 notice served ${t.s25Served}.` : t.s26Received ? ` Section 26 request received ${t.s26Received}.` : "";
    add(core.addMonthsExact(end, -12), "s25-window-opens", `The landlord can serve a section 25 notice from this date to end the tenancy on ${end} (no more than 12 months before). The tenant can make a section 26 request from now too.${served}`);
    add(core.addMonthsExact(end, -6), "s25-window-closes", `Last day to serve a section 25 notice ending the tenancy on ${end} (at least 6 months before). After this the termination date has to be later.${served}`);
  }

  return out.sort((a, b) => a.date.localeCompare(b.date) || EVENT_ORDER.indexOf(a.type) - EVENT_ORDER.indexOf(b.type));
}

// The next review on or after today, or null.
function nextReview(t, today) {
  return reviewDates(t, addYears(today, 50)).find((d) => d >= today) || null;
}

// The latest review before today, or null.
function lastReview(t, today) {
  const past = reviewDates(t, addDays(today, -1));
  return past.length ? past[past.length - 1] : null;
}

// The next break on or after today, before expiry, with its notice date.
function nextBreak(t, today) {
  const end = expiryDate(t);
  const b = breakList(t).find((d) => d >= today && (!end || d <= end));
  if (!b) return null;
  const months = Number(t.breakNoticeMonths) || 0;
  return { date: b, noticeBy: months ? core.addMonthsExact(b, -months) : null, party: t.breakParty || null };
}

// Years left to expiry, or to the next break when toBreak is set and a break
// comes first. Null when the tenancy has no end (periodic, 1986 Act, licences
// with no term). A lease past its end counts as 0.
function unexpiredYears(t, today, toBreak = false) {
  const end = expiryDate(t);
  if (!end) return null;
  let to = end;
  if (toBreak) {
    const b = nextBreak(t, today);
    if (b && b.date < to) to = b.date;
  }
  return round2(Math.max(0, core.daysBetween(today, to)) / 365.25);
}

// --------------------------------------------------------------------------
// Portfolio figures
// --------------------------------------------------------------------------

// Weighted average unexpired lease term, weighted by passing rent: each
// lease's years left counts in proportion to its rent a year. Leases with no
// end date cannot be measured and are counted apart, as are those with no rent.
function wault(tenancies, today, opts = {}) {
  let weighted = 0;
  let rentCounted = 0;
  let counted = 0;
  const noEnd = { count: 0, rent: 0 };
  const noRent = { count: 0 };
  for (const t of tenancies) {
    const rent = Number(t.rent) || 0;
    const years = unexpiredYears(t, today, Boolean(opts.toBreak));
    if (years === null) {
      noEnd.count++;
      noEnd.rent += rent;
      continue;
    }
    if (!rent) {
      noRent.count++;
      continue;
    }
    weighted += years * rent;
    rentCounted += rent;
    counted++;
  }
  return {
    years: rentCounted ? round2(weighted / rentCounted) : null,
    toBreak: Boolean(opts.toBreak),
    weighting: "passing rent",
    counted,
    rentCounted,
    noEnd,
    noRent,
  };
}

function daysInYear(y) {
  return core.daysBetween(`${y}-01-01`, `${y + 1}-01-01`);
}

// Passing rent per calendar year, pro rata by days, until each lease's
// expiry. Rents stay at today's figure: reviews and index changes are not
// guessed. Fixed-step leases are marked because their steps are known but
// not modelled ("review dates only"). Leases with no end run to the horizon.
// ending: the leases whose term ends that year (the vacant possession dates,
// though a 1954 Act protected tenant can stay on).
function incomeByYear(tenancies, fromYear, years) {
  const from = Number(fromYear);
  const out = [];
  for (let y = from; y < from + years; y++) out.push({ year: y, rent: 0, leases: 0, ending: [] });
  const fixedSteps = [];
  for (const t of tenancies) {
    const rent = Number(t.rent) || 0;
    const end = expiryDate(t);
    if (t.reviewBasis === "fixed-steps") fixedSteps.push({ id: t.id, tenant: t.tenant, note: "Fixed steps not modelled, review dates only" });
    for (const row of out) {
      const y = row.year;
      const a = t.startDate && t.startDate > `${y}-01-01` ? t.startDate : `${y}-01-01`;
      const b = end && end < `${y}-12-31` ? end : `${y}-12-31`;
      if (end && end >= `${y}-01-01` && end <= `${y}-12-31`) {
        row.ending.push({ id: t.id, tenant: t.tenant, date: end, protected: t.tenancyType === "business-1954-protected" });
      }
      if (b < a || !rent) continue;
      const days = core.daysBetween(a, b) + 1;
      row.rent += Math.round((rent * days) / daysInYear(y));
      row.leases++;
    }
  }
  return { years: out, fixedSteps, note: "Passing rent pro rata by days to expiry. Reviews and index changes are not forecast." };
}

// --------------------------------------------------------------------------
// The schedule
// --------------------------------------------------------------------------

function scopeOf(t, property) {
  const kind = property ? property.kind : null;
  if (AGRICULTURAL.includes(t.tenancyType)) return "agricultural";
  if (kind === "sporting") return "sporting";
  if (t.tenancyType === "licence") return kind === "commercial" ? "commercial" : "sporting";
  return "commercial";
}

// A current letting that belongs on the lease schedule: a non-residential type
// on a property that is not a dwelling.
function onSchedule(t, property, today) {
  if (!P.isLive(t, today)) return false;
  if (!NON_RESIDENTIAL.includes(t.tenancyType)) return false;
  return !(property && property.kind === "dwelling");
}

function status1954(t) {
  if (t.tenancyType === "business-1954-protected") {
    if (t.s25Served) return `Protected, s.25 served ${t.s25Served}`;
    if (t.s26Received) return `Protected, s.26 received ${t.s26Received}`;
    return "Protected";
  }
  if (t.tenancyType === "business-1954-out") return t.contractedOutConfirmed ? "Contracted out" : "Contracted out, evidence not confirmed";
  return null;
}

// Lease documents filed in the documents register, if that module is present.
async function leaseDocs(ctx) {
  const ids = new Set();
  if (!ctx.registers || !ctx.registers.docs) return ids;
  try {
    for (const d of await ctx.load("docs")) {
      if (d.archived || !["lease", "licence", "tenancy-agreement"].includes(d.docType)) continue;
      for (const l of d.links || []) if (String(l).startsWith("tenancies:")) ids.add(String(l).slice(10));
    }
  } catch {
    // The documents register is optional; the leaseUrl field still counts.
  }
  return ids;
}

function flagsFor(t, row, today, hasDoc) {
  const flags = [];
  const end = row.end;
  if (end && end < today) flags.push({ key: "holding-over", label: "Expired, holding over" });
  const overdue = (t.reviewDate && t.reviewDate < today) || (t.lastIncrease && row.lastReview && t.lastIncrease < row.lastReview);
  if (overdue) flags.push({ key: "review-overdue", label: "Review overdue" });
  if (t.tenancyType === "business-1954-protected" && end && today >= core.addMonthsExact(end, -12) && !t.s25Served && !t.s26Received && !t.noticeGiven) {
    flags.push({ key: "s25-open", label: "s.25 window open" });
  }
  if (row.nextBreak && row.nextBreak.noticeBy && row.nextBreak.noticeBy >= today && row.nextBreak.noticeBy <= core.addMonthsExact(today, 6)) {
    flags.push({ key: "break-notice-soon", label: "Break notice due" });
  }
  if (!t.leaseUrl && !hasDoc) flags.push({ key: "no-lease", label: "No lease on file" });
  if (t.tenancyType === "business-1954-out" && !t.contractedOutConfirmed) flags.push({ key: "contracted-out", label: "Contracting out not confirmed" });
  if (t.toConfirm) flags.push({ key: "to-confirm", label: "To confirm" });
  return flags;
}

function rowFor(t, property, today, hasDoc) {
  const rent = Number(t.rent) || 0;
  const end = expiryDate(t);
  const acres = property && Number(property.acres) > 0 ? Number(property.acres) : null;
  const row = {
    id: t.id,
    property: t.property,
    propertyName: property ? property.name : `${t.property} (missing)`,
    kind: property ? property.kind : null,
    scope: scopeOf(t, property),
    tenant: t.tenant,
    tenancyType: t.tenancyType,
    typeLabel: P.typeLabel(t.tenancyType),
    status: t.status || null,
    start: t.startDate || null,
    end,
    endFromTerm: Boolean(end && !t.endDate),
    unexpired: unexpiredYears(t, today),
    unexpiredToBreak: unexpiredYears(t, today, true),
    rent,
    acres,
    rentPerAcre: acres && rent ? Math.round(rent / acres) : null,
    reviewCycleYears: reviewCycle(t),
    reviewBasis: t.reviewBasis || null,
    upwardOnly: Boolean(t.upwardOnly || t.reviewBasis === "open-market-upward-only"),
    lastReview: lastReview(t, today),
    nextReview: nextReview(t, today),
    nextBreak: nextBreak(t, today),
    repairing: t.repairing || null,
    serviceCharge: t.serviceCharge || 0,
    insuranceRent: t.insuranceRent || 0,
    rentDeposit: t.rentDeposit || 0,
    guarantor: t.guarantor || null,
    permittedUse: t.permittedUse || null,
    status1954: status1954(t),
    leaseUrl: t.leaseUrl || null,
  };
  row.flags = flagsFor(t, row, today, hasDoc);
  return row;
}

function groupBy(rows, key, label) {
  const m = new Map();
  for (const r of rows) {
    const k = r[key] || "none";
    if (!m.has(k)) m.set(k, { key: k, label: label(r), count: 0, rent: 0 });
    const g = m.get(k);
    g.count++;
    g.rent += r.rent;
  }
  return [...m.values()].sort((a, b) => b.rent - a.rent);
}

// The tenancies on the schedule with their properties, for one scope.
async function scheduled(ctx, scope, today) {
  const [props, tens] = await Promise.all([ctx.load("properties"), ctx.load("tenancies")]);
  const byId = new Map(props.map((p) => [p.id, p]));
  const out = [];
  for (const t of tens) {
    const p = byId.get(t.property) || null;
    if (!onSchedule(t, p, today)) continue;
    if (scope !== "all" && scopeOf(t, p) !== scope) continue;
    out.push({ t, p });
  }
  return out;
}

function asAt(q, ctx) {
  return q && isIso(String(q.from || "")) ? String(q.from) : ctx.today;
}

function scopeParam(q) {
  const s = String((q && q.scope) || "all");
  if (!SCOPES.includes(s)) core.fail("Choose a scope: commercial, agricultural, sporting or all.");
  return s;
}

async function schedule(ctx, q = {}) {
  const scope = scopeParam(q);
  const today = asAt(q, ctx);
  const list = await scheduled(ctx, scope, today);
  const docs = await leaseDocs(ctx);
  const rows = list.map(({ t, p }) => rowFor(t, p, today, docs.has(t.id)));
  rows.sort((a, b) => a.propertyName.localeCompare(b.propertyName, "en", { numeric: true }) || String(a.tenant).localeCompare(String(b.tenant)));
  const tens = list.map((x) => x.t);
  const horizon = core.addMonthsExact(today, 12);
  const within = (d) => d && d >= today && d <= horizon;
  const totals = {
    count: rows.length,
    rent: rows.reduce((s, r) => s + r.rent, 0),
    serviceCharge: rows.reduce((s, r) => s + r.serviceCharge, 0),
    rentDeposits: rows.reduce((s, r) => s + r.rentDeposit, 0),
    wault: wault(tens, today),
    waultToBreak: wault(tens, today, { toBreak: true }),
    reviewsIn12: rows.filter((r) => within(r.nextReview)).length,
    expiriesIn12: rows.filter((r) => within(r.end)).length,
    holdingOver: rows.filter((r) => r.flags.some((f) => f.key === "holding-over")).length,
    flagged: rows.filter((r) => r.flags.length).length,
  };
  return {
    today,
    scope,
    scopeLabel: SCOPE_LABELS[scope] || "All",
    rows,
    totals,
    byType: groupBy(rows, "tenancyType", (r) => r.typeLabel),
    byKind: groupBy(rows, "kind", (r) => r.kind || "Not set"),
    byScope: groupBy(rows, "scope", (r) => SCOPE_LABELS[r.scope]),
    income: incomeByYear(tens, Number(today.slice(0, 4)), 10),
  };
}

async function timeline(ctx, q = {}) {
  const scope = scopeParam(q);
  const today = asAt(q, ctx);
  const years = Math.max(1, Math.min(30, Number(q.years) || 10));
  const from = `${today.slice(0, 4)}-01-01`;
  const to = addYears(from, years);
  const list = await scheduled(ctx, scope, today);
  const rows = list.map(({ t, p }) => {
    const end = expiryDate(t);
    const events = leaseEvents(t, today, years + 1).filter((e) => e.date >= from && e.date <= to);
    const opens = events.find((e) => e.type === "s25-window-opens");
    const closes = events.find((e) => e.type === "s25-window-closes");
    return {
      id: t.id,
      tenant: t.tenant,
      propertyName: p ? p.name : t.property,
      tenancyType: t.tenancyType,
      typeLabel: P.typeLabel(t.tenancyType),
      scope: scopeOf(t, p),
      rent: Number(t.rent) || 0,
      start: t.startDate || null,
      end,
      s25Window: opens && closes ? { from: opens.date, to: closes.date } : null,
      events,
    };
  });
  rows.sort((a, b) => String(a.end || "9999").localeCompare(String(b.end || "9999")) || a.propertyName.localeCompare(b.propertyName, "en", { numeric: true }));
  return { today, from, to, years, scope, rows };
}

function scheduleCsv(s) {
  const pounds = (p) => (p ? (p / 100).toFixed(2) : "");
  const header = ["tenancy", "property", "kind", "scope", "tenant", "type", "start", "end", "unexpired_years", "unexpired_to_break", "rent_a_year", "rent_per_acre",
    "review_every_years", "review_basis", "upward_only", "last_review", "next_review", "next_break", "break_notice_by", "repairing", "service_charge", "insurance_rent",
    "rent_deposit", "guarantor", "permitted_use", "status_1954", "flags"];
  const rows = s.rows.map((r) => [
    r.id, r.propertyName, r.kind, r.scope, r.tenant, r.typeLabel, r.start, r.end, r.unexpired, r.unexpiredToBreak, pounds(r.rent), pounds(r.rentPerAcre),
    r.reviewCycleYears, r.reviewBasis, r.upwardOnly ? "yes" : "no", r.lastReview, r.nextReview, r.nextBreak ? r.nextBreak.date : "", r.nextBreak ? r.nextBreak.noticeBy : "",
    r.repairing, pounds(r.serviceCharge), pounds(r.insuranceRent), pounds(r.rentDeposit), r.guarantor, r.permittedUse, r.status1954, r.flags.map((f) => f.label).join("; "),
  ]);
  rows.push(["", "Total", "", "", "", "", "", "", s.totals.wault.years, s.totals.waultToBreak.years, pounds(s.totals.rent)]);
  return [header, ...rows].map((row) => row.map(core.csvCell).join(",")).join("\r\n") + "\r\n";
}

const routes = {
  // /api/estate?r=leaseschedule&scope=commercial
  "GET leaseschedule": async ({ q, ctx }) => schedule(ctx, q),

  // /api/estate?r=leasetimeline&years=10
  "GET leasetimeline": async ({ q, ctx }) => timeline(ctx, q),

  "GET leasecsv": async ({ res, q, ctx }) => {
    const s = await schedule(ctx, q);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="estate-lease-schedule-${s.scope}-${s.today}.csv"`);
    res.status(200).end("\ufeff" + scheduleCsv(s));
    return undefined;
  },

  // The next lease events of one tenancy, for its record page.
  "GET leaseevents": async ({ q, ctx }) => {
    const t = (await ctx.load("tenancies")).find((x) => x.id === String(q.tenancy || ""));
    if (!t) core.fail("Tenancy not found.");
    const events = leaseEvents(t, ctx.today, 25).filter((e) => e.date >= ctx.today).slice(0, 10);
    return { today: ctx.today, tenancy: t.id, events: events.map((e) => ({ ...e, label: EVENT_LABELS[e.type] })), nextReview: nextReview(t, ctx.today), unexpired: unexpiredYears(t, ctx.today) };
  },
};

// --------------------------------------------------------------------------
// Calendar and overview
// --------------------------------------------------------------------------

// Lease events in the next three years. Dates the properties module already
// puts in the calendar (the recorded review, end and break dates, and its own
// section 25 reminder) are left out here so nothing shows twice.
async function obligations(ctx) {
  const list = await scheduled(ctx, "all", ctx.today);
  const until = addYears(ctx.today, 3);
  const out = [];
  for (const { t, p } of list) {
    const ref = { reg: "tenancies", id: t.id };
    const who = `${t.tenant}, ${p ? p.name : t.property}`;
    const end = expiryDate(t);
    const s25Done = t.s25Served || t.s26Received;
    for (const e of leaseEvents(t, ctx.today, 3)) {
      if (e.date < ctx.today || e.date > until) continue;
      if (e.type === "review" && e.date === t.reviewDate) continue;
      if (e.type === "expiry" && e.date === t.endDate) continue;
      if (e.type === "break" && e.date === t.breakDate) continue;
      if ((e.type === "s25-window-opens" || e.type === "s25-window-closes") && s25Done) continue;
      if (e.type === "s25-window-opens" && t.endDate && end === t.endDate && !t.noticeGiven) continue;
      out.push({ date: e.date, title: `${EVENT_LABELS[e.type]}: ${who}`, kind: "lettings", ref, note: e.note });
    }
  }
  return out;
}

async function summary(ctx) {
  const s = await schedule(ctx, { scope: "all" });
  return {
    lets: s.totals.count,
    commercial: s.rows.filter((r) => r.scope === "commercial").length,
    passingRent: s.totals.rent,
    wault: s.totals.wault.years,
    waultToBreak: s.totals.waultToBreak.years,
    reviewsIn12: s.totals.reviewsIn12,
    expiriesIn12: s.totals.expiriesIn12,
    holdingOver: s.totals.holdingOver,
  };
}

module.exports = {
  area: "estate",
  registers: [],
  routes,
  obligations,
  summary,
  // For tests and the rent review module.
  leaseEvents,
  nextReview,
  lastReview,
  nextBreak,
  unexpiredYears,
  expiryDate,
  wault,
  incomeByYear,
  schedule,
  timeline,
  scopeOf,
  NON_RESIDENTIAL,
  EVENT_LABELS,
};
