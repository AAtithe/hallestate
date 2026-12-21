// Rent reviews: what each kind of tenancy allows, who can have an increase
// now, and a register of proposed and agreed increases.
//
//   RULES        how rent changes for each tenancy type, in plain English
//   plan         every current tenancy with its earliest start date, gap to
//                market rent and a status (GET rentplan)
//   rentReviews  one record per proposed increase, from proposal to in effect
//   rentpropose  bulk proposals for chosen tenancies
//   rentreviewapply  puts an agreed or determined rent onto the tenancy
//
// The section 13 date rules live in notices.js and are reused here, so the
// plan, the proposals and the Form 4A figures always agree.
//
// This is a working tool, not legal advice. Where the answer depends on the
// lease or agreement the plan says "check the lease".

const core = require("./core");
const notices = require("./notices");
const P = require("./properties");
const { store } = require("../store");
const { InputError } = require("../records");

// The ./index module requires this file, so it is loaded lazily.
function E() {
  return require("./index");
}

// --------------------------------------------------------------------------
// Rules by tenancy type
// --------------------------------------------------------------------------

const RULES = [
  {
    key: "section13",
    types: ["ast", "periodic"],
    label: "Assured tenancies (AST and periodic)",
    how: "Section 13 notice, once a year",
    statute: "Housing Act 1988 s.13, as amended by the Renters' Rights Act 2025 (from 1 May 2026 in England)",
    interval: "Once in any 12 months: 52 weeks since the last increase, or since the tenancy began",
    notice: "Prescribed form (Form 4A), at least two months, starting at the beginning of a rent period",
    decides: "First-tier Tribunal (Property Chamber), if the tenant applies before the new rent starts",
    explain:
      "The only way to put the rent up is a section 13 notice on Form 4A. It needs at least two months' notice and the new rent must start at the beginning of a rent period. " +
      "The tenant can apply to the First-tier Tribunal before the start date. The tribunal decides the market rent and cannot set it above what the landlord proposed. " +
      "Rent review clauses in tenancy agreements no longer work.",
  },
  {
    key: "fair-rent",
    types: ["regulated"],
    label: "Regulated tenancies (Rent Act 1977)",
    how: "Re-registration of the fair rent by the Rent Officer",
    statute: "Rent Act 1977; Rent Acts (Maximum Fair Rent) Order 1999",
    interval: "Normally no sooner than 2 years after the last registration",
    notice: "Application to the Rent Officer (Valuation Office Agency), then a notice of increase once registered",
    decides: "Rent Officer, with appeal to the First-tier Tribunal",
    explain:
      "The registered fair rent is the most that can be charged. To increase it, apply to the Rent Officer to register a new fair rent, normally no sooner than two years after the last registration. " +
      "Increases are capped by the Maximum Fair Rent Order 1999, which is linked to RPI. The rent cannot be raised by notice alone.",
  },
  {
    key: "fbt",
    types: ["fbt"],
    label: "Farm business tenancies",
    how: "Statutory review to open market rent, unless the tenancy says otherwise",
    statute: "Agricultural Tenancies Act 1995 ss.9 to 14",
    interval: "No more often than every 3 years",
    notice: "Statutory review notice, served at least 12 and less than 24 months before the review date",
    decides: "Arbitrator, or a third party if the tenancy provides for one",
    explain:
      "Unless the tenancy sets its own review terms, either side can call for a review to the open market rent by a statutory review notice served at least 12 and less than 24 months before the review date, and no more often than every three years. " +
      "If the rent is not agreed it goes to arbitration or to a third party named in the tenancy. Lease clauses can override this, so check the lease.",
  },
  {
    key: "ahah",
    types: ["ahah-1986"],
    label: "Agricultural Holdings Act 1986 tenancies",
    how: "Rent referred to arbitration by notice",
    statute: "Agricultural Holdings Act 1986 s.12 and Schedule 2",
    interval: "No more often than every 3 years",
    notice: "Notice demanding arbitration at least 12 months before the review date (the next term date)",
    decides: "Arbitrator",
    explain:
      "Either side can refer the rent to arbitration by notice served at least 12 months before the next term date, and no more often than every three years. " +
      "The new rent is the rent properly payable, using the factors in Schedule 2 (productive capacity, related earning capacity and comparable rents).",
  },
  {
    key: "business",
    types: ["business-1954-out", "business-1954-protected"],
    label: "Business tenancies",
    how: "The lease's rent review clause; at lease end, the new lease",
    statute: "The lease; Landlord and Tenant Act 1954 ss.24A and 34 for protected tenancies",
    interval: "As the lease says. Check the lease",
    notice: "As the review clause says. Check the lease for trigger notices and time limits",
    decides: "As the lease says (often an expert or arbitrator); at renewal, the court under s.34",
    explain:
      "Rent changes under the lease's review clause: check the lease for the basis (open market, upward only, index) and the dates. " +
      "At lease end a protected tenant can ask for a new lease under the Landlord and Tenant Act 1954, with the rent set by the court under section 34 if not agreed, and interim rent under section 24A. " +
      "A lease contracted out of the Act ends without renewal rights.",
  },
  {
    key: "licence",
    types: ["licence"],
    label: "Licences (grazing, stalking)",
    how: "By agreement when the licence is renewed",
    statute: "None",
    interval: "At renewal",
    notice: "None set by statute. Check the licence",
    decides: "Not applicable: if not agreed, the licence is not renewed",
    explain: "A licence fee is whatever is agreed. There is no statutory process. Agree the new fee when the licence is renewed.",
  },
  {
    key: "service",
    types: ["service"],
    label: "Service and staff occupancies",
    how: "Per the employment terms and the staff housing policy",
    statute: "Employment contract",
    interval: "As the employment terms say",
    notice: "As the employment terms say",
    decides: "Not applicable",
    explain: "Rent follows the employment terms. Board policy for staff housing: full-time staff pay half the market rent and get free wood; part-time staff pay market rent pro rata to their hours, without wood.",
  },
  {
    key: "none",
    types: ["long-lease", "family-use"],
    label: "Long leases and family use",
    how: "No review in this tool",
    statute: "The lease (ground rent) or none",
    interval: "Not applicable",
    notice: "Not applicable",
    decides: "Not applicable",
    explain: "Long leases pay a ground rent under the lease, and family use pays no rent, so they are left out of rent reviews here.",
  },
  {
    key: "other",
    types: ["other"],
    label: "Other agreements",
    how: "Check the agreement",
    statute: "Check the agreement",
    interval: "Check the agreement",
    notice: "Check the agreement",
    decides: "Check the agreement",
    explain: "This tenancy type is not one the tool knows. Check the agreement for how and when the rent can change.",
  },
];

function ruleFor(type) {
  return RULES.find((r) => r.types.includes(type)) || RULES.find((r) => r.key === "other");
}

const SECTION13 = ["ast", "periodic"];
const AGRI = ["fbt", "ahah-1986"];
const BUSINESS = ["business-1954-out", "business-1954-protected"];
const NO_REVIEW = ["long-lease", "family-use"];

const STATUS_TEXT = {
  "can-increase-now": "Can increase now",
  "window-open": "Notice window open",
  "not-yet": "Not yet",
  "needs-tribunal-or-officer": "Apply to the Rent Officer",
  "check-lease": "Check the lease",
  "not-applicable": "Not applicable",
};
// A proposal can be made for a tenancy in one of these states.
const ELIGIBLE = ["can-increase-now", "window-open", "needs-tribunal-or-officer"];

const REVIEW_STATUSES = [
  ["proposed", "Proposed"],
  ["approved", "Approved"],
  ["served", "Notice served"],
  ["agreed", "Agreed"],
  ["challenged", "Challenged"],
  ["determined", "Determined"],
  ["in-effect", "In effect"],
  ["withdrawn", "Withdrawn"],
];
const CLOSED = ["in-effect", "withdrawn"];
// From proposal until it is applied: the uplift counted as "in progress".
const IN_PROGRESS = ["proposed", "approved", "served", "agreed", "challenged", "determined"];

const METHODS = [
  ["percent", "Percentage"],
  ["index", "Index (CPI or RPI)"],
  ["to-market", "To market rent"],
  ["fixed", "Fixed increase"],
  ["fair-rent", "Fair rent (Rent Officer)"],
  ["arbitration", "Arbitration"],
  ["lease-clause", "Lease review clause"],
  ["agreed", "Agreed with the tenant"],
];
// Methods where an independent figure can be lower than the current rent.
const CAN_GO_DOWN = ["fair-rent", "arbitration", "lease-clause", "agreed"];

// --------------------------------------------------------------------------
// Small helpers
// --------------------------------------------------------------------------

function gbp(pence) {
  const p = Number(pence) || 0;
  return (p < 0 ? "-£" : "£") + (Math.abs(p) / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Whole months from a to b (b later), counting a month only once its day is reached.
function monthsBetween(a, b) {
  if (!a || !b) return null;
  let m = (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + (Number(b.slice(5, 7)) - Number(a.slice(5, 7)));
  if (core.addMonthsExact(a, m) > b) m--;
  return m;
}

function pct(part, whole) {
  return whole ? Math.round((part / whole) * 1000) / 10 : null;
}

// The notice an increase needs on this tenancy, in months: the s.13 minimum
// for the rent period, and at least two months once the 2025 Act applies.
function noticeMonths(t, served) {
  const freq = notices.PERIOD_MONTHS[t.rentFrequency] ? t.rentFrequency : "monthly";
  const base = notices.minimumNoticeMonths(freq);
  return served >= notices.RRA_START ? Math.max(base, 2) : base;
}

// The staff housing policy rent: half market rent for full-time staff. We do
// not hold hours, so part-time staff are flagged for a pro rata check.
function staffCheck(t) {
  if (!t.staffHousing) return null;
  if (!t.marketRent) return { policyRent: null, state: "unknown", text: "Staff housing, but no market rent is recorded, so the policy rent cannot be checked." };
  const policyRent = Math.round(t.marketRent / 2);
  const rent = Number(t.rent) || 0;
  const diff = rent - policyRent;
  // Within 1% counts as on policy: rents are usually rounded to the pound a month.
  const state = Math.abs(diff) <= policyRent * 0.01 ? "on-policy" : diff < 0 ? "below" : "above";
  const text = state === "on-policy"
    ? `On policy: half market rent is ${gbp(policyRent)} a year.`
    : `${state === "below" ? "Below" : "Above"} policy by ${gbp(Math.abs(diff))} a year. Half market rent is ${gbp(policyRent)} for full-time staff; part-time staff pay market rent pro rata to their hours.`;
  return { policyRent, diff, state, text };
}

// What a "to market" review aims at: market rent, or the staff policy rent.
function targetRent(t) {
  if (!t.marketRent) return null;
  return t.staffHousing ? Math.round(t.marketRent / 2) : t.marketRent;
}

// FBT and 1986 Act: the next anniversary of the start date that is at least
// three years after the last increase and still leaves 12 months to serve notice.
function agriReview(t, today) {
  if (!t.startDate) return null;
  const last = t.lastIncrease || t.startDate;
  const minDate = core.addMonthsExact(last, 36);
  const noticeFloor = core.addMonthsExact(today, 12);
  let years = Math.max(1, Number(minDate.slice(0, 4)) - Number(t.startDate.slice(0, 4)) - 1);
  let d = core.addMonthsExact(t.startDate, 12 * years);
  while (d < minDate || d < noticeFloor) d = core.addMonthsExact(t.startDate, 12 * ++years);
  return { review: d, windowOpens: core.addMonthsExact(d, -24), serveBy: core.addMonthsExact(d, -12) };
}

// --------------------------------------------------------------------------
// Eligibility for one tenancy
// --------------------------------------------------------------------------

function eligibility(t, today) {
  const type = t.tenancyType || "other";
  const rule = ruleFor(type);
  const out = { rule: rule.key, earliestStart: null, windowOpens: null, serveBy: null, status: "check-lease", action: rule.how, notes: [] };

  if (SECTION13.includes(type)) {
    const s13 = notices.section13Dates(t, today);
    const start = notices.nextPeriodDate(t, s13.earliest);
    const months = noticeMonths(t, today);
    const weeks52 = s13.rules.find((r) => r.rule === "52-weeks");
    const noticeDate = core.addMonthsExact(today, months);
    out.earliestStart = start;
    out.s13Rules = s13.rules;
    if (!weeks52 || weeks52.date <= noticeDate) {
      out.status = "can-increase-now";
      out.serveBy = today;
      out.action = "Serve a section 13 notice (Form 4A)";
    } else {
      out.status = "not-yet";
      out.windowOpens = core.addMonthsExact(start, -months);
      out.serveBy = out.windowOpens;
      out.action = `Serve Form 4A on or after ${out.windowOpens}`;
      out.notes.push(weeks52.text);
    }
    return out;
  }

  if (type === "regulated") {
    const from = t.lastIncrease || t.startDate;
    out.action = "Apply to the Rent Officer";
    if (!from) {
      out.status = "needs-tribunal-or-officer";
      out.notes.push("No date of the last registration is recorded. Check the register of fair rents.");
      return out;
    }
    out.earliestStart = core.addMonthsExact(from, 24);
    out.status = out.earliestStart <= today ? "needs-tribunal-or-officer" : "not-yet";
    if (!t.registeredRent) out.notes.push("No registered fair rent is recorded.");
    return out;
  }

  if (AGRI.includes(type)) {
    const r = agriReview(t, today);
    if (!r) {
      out.notes.push("No start date is recorded, so the review date cannot be worked out. Check the lease.");
      return out;
    }
    out.earliestStart = r.review;
    out.windowOpens = r.windowOpens;
    out.serveBy = r.serveBy;
    out.status = today >= r.windowOpens ? "window-open" : "not-yet";
    out.action = type === "fbt" ? `Statutory review notice between ${r.windowOpens} and ${r.serveBy}` : `Notice demanding arbitration by ${r.serveBy}`;
    if (type === "fbt") out.notes.push("The tenancy may set its own review terms. Check the lease.");
    if (t.reviewDate && t.reviewDate !== r.review) out.notes.push(`The tenancy records a review date of ${t.reviewDate}. Check the lease.`);
    return out;
  }

  if (BUSINESS.includes(type)) {
    if (t.reviewDate) {
      out.earliestStart = t.reviewDate;
      out.status = t.reviewDate <= today ? "can-increase-now" : "not-yet";
      out.action = `Review under the lease from ${t.reviewDate}. Check the lease`;
    } else {
      out.action = "Check the lease";
      out.notes.push("No review date is recorded. Check the lease for the review clause.");
    }
    if (type === "business-1954-protected" && t.endDate) out.notes.push(`At lease end (${t.endDate}) the tenant can ask for a new lease; rent under s.34 and interim rent under s.24A.`);
    return out;
  }

  if (type === "licence") {
    out.earliestStart = t.endDate || null;
    // Within three months of renewal is the time to agree the new fee.
    out.status = !t.endDate || t.endDate <= core.addMonthsExact(today, 3) ? "can-increase-now" : "not-yet";
    out.action = t.endDate ? `Agree the new fee at renewal on ${t.endDate}` : "Agree the new fee on renewal";
    return out;
  }

  if (NO_REVIEW.includes(type)) {
    out.status = "not-applicable";
    out.action = "No review";
    return out;
  }

  // service and other
  out.action = type === "service" ? "Per the employment terms" : "Check the agreement";
  return out;
}

function isOpen(r) {
  return !r.archived && !CLOSED.includes(r.status);
}

async function loadReviews(ctx) {
  return ctx.registers.rentReviews ? (await ctx.load("rentReviews")).filter((r) => !r.archived) : [];
}

// One row per current tenancy.
function planRow(t, props, reviews, today) {
  const p = props.get(t.property) || {};
  const e = eligibility(t, today);
  const rent = Number(t.rent) || 0;
  const target = t.tenancyType === "regulated" || NO_REVIEW.includes(t.tenancyType) ? null : targetRent(t);
  const gap = t.marketRent ? t.marketRent - rent : null;
  const open = reviews.find((r) => r.tenancy === t.id && isOpen(r)) || null;
  const lastIncrease = t.lastIncrease || t.startDate || null;
  return {
    id: t.id,
    tenant: t.tenant,
    property: t.property,
    propertyName: p.name || t.property,
    tenancyType: t.tenancyType || null,
    rent,
    rentFrequency: t.rentFrequency || "monthly",
    lastIncrease,
    lastIncreaseFrom: t.lastIncrease ? "recorded" : t.startDate ? "start" : null,
    monthsSince: monthsBetween(lastIncrease, today),
    ...e,
    statusText: STATUS_TEXT[e.status],
    eligible: ELIGIBLE.includes(e.status),
    marketRent: t.marketRent || null,
    gapToMarket: gap,
    gapPercent: gap === null ? null : pct(gap, rent),
    target,
    staff: staffCheck(t),
    openReview: open ? { id: open.id, status: open.status, proposedRent: open.proposedRent, effectiveDate: open.effectiveDate || null } : null,
    toConfirm: Boolean(t.toConfirm),
  };
}

async function plan(ctx, filters = {}) {
  if (!ctx.registers.tenancies) return { today: ctx.today, rows: [], totals: { count: 0, rentRoll: 0, potentialUplift: 0, byStatus: {} }, rules: RULES };
  const [tens, propList, reviews] = await Promise.all([ctx.load("tenancies"), ctx.registers.properties ? ctx.load("properties") : [], loadReviews(ctx)]);
  const props = new Map(propList.map((p) => [p.id, p]));
  let rows = tens.filter((t) => P.isLive(t, ctx.today)).map((t) => planRow(t, props, reviews, ctx.today));
  const totals = {
    count: rows.length,
    rentRoll: rows.reduce((s, r) => s + r.rent, 0),
    // Only where a market rent is known; staff housing aims at the policy rent.
    potentialUplift: rows.reduce((s, r) => s + (r.eligible && r.target && r.target > r.rent ? r.target - r.rent : 0), 0),
    marketRentKnown: rows.filter((r) => r.marketRent).length,
    byStatus: Object.fromEntries(Object.keys(STATUS_TEXT).map((k) => [k, rows.filter((r) => r.status === k).length])),
  };
  if (filters.type) rows = rows.filter((r) => r.tenancyType === filters.type);
  if (filters.status) rows = rows.filter((r) => r.status === filters.status);
  rows.sort((a, b) => String(a.propertyName).localeCompare(String(b.propertyName), "en", { numeric: true }) || String(a.tenant).localeCompare(String(b.tenant)));
  return { today: ctx.today, rows, totals, rules: RULES, statusText: STATUS_TEXT };
}

// --------------------------------------------------------------------------
// The register
// --------------------------------------------------------------------------

async function tenancyOf(rec, ctx) {
  if (!ctx || !ctx.registers || !ctx.registers.tenancies) return null;
  return (await ctx.load("tenancies")).find((t) => t.id === rec.tenancy) || null;
}

function validateReview(rec) {
  if (!rec.status) rec.status = "proposed";
  if (rec.proposedRent !== null && rec.proposedRent <= 0) core.fail("The proposed rent must be more than nothing.");
  if (rec.noticeServed && rec.effectiveDate && rec.effectiveDate < rec.noticeServed) core.fail("The new rent cannot start before the notice is served.");
}

// Checks that need the tenancy and the other reviews.
async function validateReviewAsync(rec, ctx) {
  const t = await tenancyOf(rec, ctx);
  if (!t) core.fail("Tenancy not found.");
  // The current rent is a snapshot taken when the review is made.
  if (rec.currentRent === null || rec.currentRent === undefined) rec.currentRent = Number(t.rent) || 0;
  if (CLOSED.includes(rec.status)) return;

  const decided = rec.status === "determined" || CAN_GO_DOWN.includes(rec.method);
  if (!decided && rec.currentRent && rec.proposedRent <= rec.currentRent) {
    core.fail(`The proposed rent (${gbp(rec.proposedRent)}) is not higher than the current rent (${gbp(rec.currentRent)}). Only a fair rent, arbitration, lease clause or agreed figure can go down.`);
  }

  // Section 13: the new rent cannot start before the earliest date the
  // notice allows. Once agreed, the parties can settle on another date.
  if (SECTION13.includes(t.tenancyType) && rec.effectiveDate && ["proposed", "approved", "served", "challenged"].includes(rec.status)) {
    const served = rec.noticeServed || ctx.today;
    const s13 = notices.section13Dates(t, served);
    if (rec.effectiveDate < s13.earliest) {
      const why = s13.rules.filter((r) => rec.effectiveDate < r.date).map((r) => r.text).join(" ");
      core.fail(`Too early: with notice served on ${served} the new rent cannot start before ${s13.earliest}. ${why}`);
    }
  }

  const reviews = await loadReviews(ctx);
  const other = reviews.find((r) => r.id !== rec.id && r.tenancy === rec.tenancy && isOpen(r));
  if (other) core.fail(`There is already an open rent review for this tenancy (${other.id}, ${other.status}). Finish or withdraw it first.`);
}

async function deriveReview(rec, ctx) {
  const t = await tenancyOf(rec, ctx);
  const today = ctx.today;
  const current = Number(rec.currentRent) || 0;
  const newRent = rec.determinedRent || rec.proposedRent || 0;
  const uplift = (rec.proposedRent || 0) - current;
  const warnings = [];
  const open = !CLOSED.includes(rec.status);
  if (["proposed", "approved"].includes(rec.status) && rec.serveBy && rec.serveBy < today && !rec.noticeServed) {
    warnings.push(`The notice should have been served by ${rec.serveBy} and no service date is recorded. Serve it and move the start date, or withdraw the review.`);
  }
  if (open && rec.status !== "withdrawn" && rec.effectiveDate && rec.effectiveDate <= today) {
    warnings.push(`The new rent was due to start on ${rec.effectiveDate} but the review is not marked in effect. Apply it once agreed or determined.`);
  }
  if (rec.status === "challenged" && !rec.remarks) warnings.push("Challenged, but there are no remarks. Record who is deciding (tribunal, Rent Officer or arbitrator) and the hearing or decision dates.");
  if (open && t && t.marketRent && rec.proposedRent > t.marketRent) {
    warnings.push(`The proposed rent is above the recorded market rent of ${gbp(t.marketRent)} a year. If the tenant applies, a tribunal or arbitrator is likely to set a lower figure.`);
  }
  if (t && t.tenancyType === "regulated" && t.registeredRent && rec.proposedRent > t.registeredRent && rec.status !== "determined" && open) {
    warnings.push(`A regulated tenancy cannot pay more than the registered fair rent (${gbp(t.registeredRent)} a year) until a new rent is registered.`);
  }
  const flags = [];
  if (warnings.length) flags.push(warnings.length === 1 ? "Check" : `${warnings.length} checks`);
  if (rec.toConfirm) flags.push("To confirm");
  return {
    uplift,
    upliftPercent: pct(uplift, current),
    annualChange: newRent - current,
    tenancyType: t ? t.tenancyType : null,
    _rule: t ? ruleFor(t.tenancyType).explain : null,
    _warnings: warnings,
    _flag: flags.join(", ") || undefined,
  };
}

const rentReviews = {
  name: "rentReviews",
  label: "Rent reviews",
  singular: "Rent review",
  prefix: "RV",
  // Reached from the Rent reviews page, which lists them by stage.
  tab: false,
  help: "One record per rent increase, from proposal to the new rent taking effect. Applying a review updates the tenancy's rent and last increase date.",
  columns: ["tenancy", "method", "proposedRent", "effectiveDate", "status"],
  title: (r) => `Rent review to ${gbp(r.determinedRent || r.proposedRent)}${r.effectiveDate ? ` from ${r.effectiveDate}` : ""}`,
  fields: [
    { key: "tenancy", label: "Tenancy", type: "ref", ref: "tenancies", required: true, group: "Review" },
    { key: "method", label: "Method", type: "select", options: METHODS, group: "Review" },
    { key: "status", label: "Status", type: "select", options: REVIEW_STATUSES, default: "proposed", group: "Review" },
    { key: "currentRent", label: "Current rent a year", type: "money", group: "Rent", help: "Taken from the tenancy when the review is made." },
    { key: "proposedRent", label: "Proposed rent a year", type: "money", required: true, group: "Rent" },
    { key: "determinedRent", label: "Determined rent a year", type: "money", group: "Rent", help: "The figure set by the tribunal, Rent Officer or arbitrator, if different." },
    { key: "effectiveDate", label: "New rent from", type: "date", group: "Dates" },
    { key: "serveBy", label: "Serve notice by", type: "date", group: "Dates" },
    { key: "noticeServed", label: "Notice served on", type: "date", group: "Dates" },
    { key: "basis", label: "Basis and evidence", type: "textarea", group: "Notes", placeholder: "Comparables, CPI figure used, agent's advice" },
    { key: "remarks", label: "Remarks", type: "textarea", group: "Notes" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Notes", help: "Loaded from an old document; someone still has to check it." },
    { key: "uplift", label: "Increase a year", type: "money", computed: true, negative: true },
    { key: "annualChange", label: "Income change a year", type: "money", computed: true, negative: true },
  ],
  derive: deriveReview,
  validate: validateReview,
  validateAsync: validateReviewAsync,
};

// --------------------------------------------------------------------------
// Bulk proposals and applying a review
// --------------------------------------------------------------------------

const PROPOSE_METHODS = ["percent", "index", "to-market", "fixed"];

// Rounded so the monthly rent is whole pounds, never rounding an increase away.
function roundMonthlyPound(yearly, current) {
  let monthlyPounds = Math.round(yearly / 1200);
  if (monthlyPounds * 1200 <= current && yearly > current) monthlyPounds = Math.floor(current / 1200) + 1;
  return monthlyPounds * 1200;
}

function proposedFor(row, method, value, round) {
  let rent;
  if (method === "percent" || method === "index") rent = Math.round(row.rent * (1 + value / 100));
  else if (method === "fixed") rent = row.rent + Math.round(value);
  else rent = row.target;
  if (rent && round === "monthly-pound") rent = roundMonthlyPound(rent, row.rent);
  return rent;
}

function basisText(row, method, value) {
  if (method === "percent") return `${value}% increase.`;
  if (method === "index") return `Index increase of ${value}%. Record which index and month.`;
  if (method === "fixed") return `Fixed increase of ${gbp(value)} a year.`;
  return row.staff ? `Staff housing policy rent: half the market rent of ${gbp(row.marketRent)} a year (full time).` : `To the recorded market rent of ${gbp(row.marketRent)} a year.`;
}

async function propose(body, ctx, by) {
  const ids = Array.isArray(body.tenancyIds) ? [...new Set(body.tenancyIds.map(String))] : [];
  if (!ids.length) core.fail("Choose at least one tenancy.");
  const method = String(body.method || "");
  if (!PROPOSE_METHODS.includes(method)) core.fail("Choose a method: percentage, index, to market or fixed.");
  const value = Number(body.value);
  if (method !== "to-market" && (!Number.isFinite(value) || value <= 0)) core.fail("Enter the increase.");
  if (method === "fixed" && !Number.isInteger(value)) core.fail("The fixed increase must be a whole number of pence.");
  if ((method === "percent" || method === "index") && value > 100) core.fail("That increase is more than 100%.");
  const effective = body.effectiveDate ? String(body.effectiveDate).slice(0, 10) : null;
  if (effective && !/^\d{4}-\d{2}-\d{2}$/.test(effective)) core.fail("The start date must be a date.");
  const preview = body.preview === true;

  const { rows } = await plan(ctx);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const reg = rentReviews;
  const created = [];
  const skipped = [];
  for (const id of ids) {
    const row = byId.get(id);
    const skip = (reason) => skipped.push({ id, tenant: row ? row.tenant : null, propertyName: row ? row.propertyName : null, reason });
    if (!row) { skip("Not a current tenancy."); continue; }
    if (row.openReview) { skip(`An open review already exists (${row.openReview.id}).`); continue; }
    if (!row.eligible) { skip(`Not eligible: ${row.statusText}${row.earliestStart ? `, earliest ${row.earliestStart}` : ""}.`); continue; }
    if (method === "to-market" && !row.target) { skip("No market rent recorded."); continue; }
    const proposedRent = proposedFor(row, method, value, body.round);
    if (!proposedRent || proposedRent <= row.rent) { skip(method === "to-market" ? "Already at or above market rent." : "No increase."); continue; }
    const effectiveDate = effective || row.earliestStart || null;
    let serveBy = null;
    if (effectiveDate && SECTION13.includes(row.tenancyType)) serveBy = core.addMonthsExact(effectiveDate, -noticeMonths(row, ctx.today));
    else if (effectiveDate && AGRI.includes(row.tenancyType)) serveBy = core.addMonthsExact(effectiveDate, -12);
    if (serveBy && serveBy < ctx.today) serveBy = ctx.today;
    const input = {
      tenancy: id,
      method: row.tenancyType === "regulated" ? "fair-rent" : method,
      status: "proposed",
      currentRent: row.rent,
      proposedRent,
      effectiveDate,
      serveBy,
      basis: basisText(row, method, value) + (row.tenancyType === "regulated" ? " Regulated: apply to the Rent Officer; the registered figure is the maximum." : ""),
    };
    try {
      const rec = core.create(reg, input, { by, ctx });
      await validateReviewAsync(rec, ctx);
      if (!preview) {
        await store.put(E().collection(reg.name), rec);
        ctx.forget(reg.name);
      }
      created.push({ ...rec, tenant: row.tenant, propertyName: row.propertyName, uplift: proposedRent - row.rent });
    } catch (err) {
      if (!(err instanceof InputError)) throw err;
      skip(err.message);
    }
  }
  return { preview, created, skipped, totalUplift: created.reduce((s, r) => s + r.uplift, 0) };
}

async function apply(body, ctx, by) {
  const reg = rentReviews;
  const col = E().collection(reg.name);
  const rec = await store.get(col, String((body && body.id) || ""));
  if (!rec) core.fail("Rent review not found.");
  const tenReg = ctx.registers.tenancies;
  if (!tenReg) core.fail("The tenancies register is not available.");
  const tcol = E().collection("tenancies");
  const t = await store.get(tcol, rec.tenancy);
  if (!t) core.fail("Tenancy not found.");
  const allowed = ["agreed", "determined"].includes(rec.status) || (rec.status === "served" && SECTION13.includes(t.tenancyType));
  if (!allowed) core.fail(`A ${rec.status} review cannot be applied. It must be agreed or determined${SECTION13.includes(t.tenancyType) ? ", or served and not challenged by the start date" : ""}.`);
  if (!rec.effectiveDate) core.fail("Set the date the new rent starts first.");
  if (rec.effectiveDate > ctx.today) core.fail(`The new rent starts on ${rec.effectiveDate}. Apply it on or after that date.`);

  const rent = rec.determinedRent || rec.proposedRent;
  const patch = { rent, lastIncrease: rec.effectiveDate };
  if (t.tenancyType === "regulated" && rec.status === "determined") patch.registeredRent = rent;
  const nextT = core.update(tenReg, t, patch, by, { ctx });
  const last = nextT.history[nextT.history.length - 1];
  if (last && last.action === "updated") last.detail = `${last.detail} (rent review ${rec.id})`;
  const nextR = core.update(reg, rec, { status: "in-effect" }, by, { ctx });
  const lastR = nextR.history[nextR.history.length - 1];
  if (lastR) lastR.detail = `${lastR.detail}; tenancy rent set to ${gbp(rent)} from ${rec.effectiveDate}`;
  await store.put(tcol, nextT);
  await store.put(col, nextR);
  ctx.forget("tenancies");
  ctx.forget(reg.name);
  return { record: nextR, tenancy: nextT };
}

const routes = {
  // ?type=ast&status=can-increase-now
  "GET rentplan": async ({ q, ctx }) => plan(ctx, { type: q.type || null, status: q.status || null }),

  // { tenancyIds, method, value, effectiveDate?, round?, preview? }
  "POST rentpropose": async ({ user, body, ctx }) => propose(body || {}, ctx, (user && user.email) || "system"),

  // { id }
  "POST rentreviewapply": async ({ user, body, ctx }) => apply(body || {}, ctx, (user && user.email) || "system"),
};

// --------------------------------------------------------------------------
// Calendar, overview, record page
// --------------------------------------------------------------------------

async function names(ctx) {
  const [tens, props] = await Promise.all([ctx.registers.tenancies ? ctx.load("tenancies") : [], ctx.registers.properties ? ctx.load("properties") : []]);
  const pn = new Map(props.map((p) => [p.id, p.name]));
  return new Map(tens.map((t) => [t.id, `${t.tenant}, ${pn.get(t.property) || t.property}`]));
}

async function obligations(ctx) {
  const out = [];
  const reviews = await loadReviews(ctx);
  const who = await names(ctx);
  for (const r of reviews) {
    const ref = { reg: "rentReviews", id: r.id };
    const name = who.get(r.tenancy) || r.tenancy;
    if (["proposed", "approved"].includes(r.status) && r.serveBy) {
      out.push({ date: r.serveBy, title: `Serve rent review notice: ${name}`, kind: "lettings", ref, note: `Proposed ${gbp(r.proposedRent)} a year${r.effectiveDate ? ` from ${r.effectiveDate}` : ""}.` });
    }
    if (["served", "agreed", "determined"].includes(r.status) && r.effectiveDate) {
      out.push({ date: r.effectiveDate, title: `New rent starts: ${name}`, kind: "lettings", ref, note: "Apply the review on the rent reviews page so the tenancy shows the new rent." });
    }
    if (r.status === "challenged") {
      out.push({ date: r.effectiveDate || ctx.today, title: `Rent review outcome awaited: ${name}`, kind: "lettings", ref, note: "Waiting for the tribunal, Rent Officer or arbitrator. Record the figure as the determined rent." });
    }
  }
  const p = await plan(ctx);
  for (const row of p.rows) {
    if (AGRI.includes(row.tenancyType) && row.serveBy && !row.openReview && row.serveBy >= ctx.today) {
      out.push({
        date: row.serveBy,
        title: `Last day for ${row.tenancyType === "fbt" ? "FBT statutory review notice" : "1986 Act rent arbitration notice"}: ${row.tenant}, ${row.propertyName}`,
        kind: "lettings",
        ref: { reg: "tenancies", id: row.id },
        note: `For a review on ${row.earliestStart}. ${row.tenancyType === "fbt" ? `The window opens on ${row.windowOpens}. Check the lease.` : ""}`.trim(),
      });
    }
  }
  const stale = staleRows(p.rows);
  if (stale.length) {
    out.push({ date: ctx.today, title: `${stale.length} tenanc${stale.length === 1 ? "y has" : "ies have"} had no rent increase for over 3 years`, kind: "lettings", note: "See the rent reviews page. " + stale.slice(0, 8).map((r) => r.tenant).join(", ") + (stale.length > 8 ? ", and others." : ".") });
  }
  return out;
}

function staleRows(rows) {
  return rows.filter((r) => r.status !== "not-applicable" && r.rent && r.monthsSince !== null && r.monthsSince >= 36);
}

async function summary(ctx) {
  const reviews = await loadReviews(ctx);
  const p = await plan(ctx);
  const byStatus = {};
  for (const [k] of REVIEW_STATUSES) if (!CLOSED.includes(k)) byStatus[k] = reviews.filter((r) => r.status === k).length;
  const change = (r) => (r.determinedRent || r.proposedRent || 0) - (Number(r.currentRent) || 0);
  const year = ctx.today.slice(0, 4);
  const staff = p.rows.filter((r) => r.staff);
  return {
    open: reviews.filter(isOpen).length,
    byStatus,
    upliftInProgress: reviews.filter((r) => IN_PROGRESS.includes(r.status)).reduce((s, r) => s + change(r), 0),
    upliftInEffectThisYear: reviews.filter((r) => r.status === "in-effect" && String(r.effectiveDate || "").slice(0, 4) === year).reduce((s, r) => s + change(r), 0),
    eligibleNow: p.rows.filter((r) => r.eligible && !r.openReview).length,
    noIncrease3Years: staleRows(p.rows).length,
    staffBelowPolicy: staff.filter((r) => r.staff.state === "below").length,
    staffAbovePolicy: staff.filter((r) => r.staff.state === "above").length,
    staffUnknown: staff.filter((r) => r.staff.state === "unknown").length,
    rentRoll: p.totals.rentRoll,
    potentialUplift: p.totals.potentialUplift,
    marketRentKnown: p.totals.marketRentKnown,
    tenancies: p.totals.count,
  };
}

async function related(regName, rec, ctx) {
  if (regName !== "rentReviews") return undefined;
  const t = await tenancyOf(rec, ctx);
  if (!t) return { tenancy: null };
  const props = ctx.registers.properties ? await ctx.load("properties") : [];
  const reviews = await loadReviews(ctx);
  const row = planRow(t, new Map(props.map((p) => [p.id, p])), reviews.filter((r) => r.id !== rec.id), ctx.today);
  const rule = ruleFor(t.tenancyType);
  const others = reviews
    .filter((r) => r.tenancy === t.id && r.id !== rec.id)
    .map((r) => ({ ...r, _title: rentReviews.title(r) }))
    .sort((a, b) => String(b.effectiveDate || "").localeCompare(String(a.effectiveDate || "")));
  const out = { tenancy: { id: t.id, tenant: t.tenant, tenancyType: t.tenancyType || null, rent: Number(t.rent) || 0, lastIncrease: t.lastIncrease || null, startDate: t.startDate || null, marketRent: t.marketRent || null }, plan: row, rule, otherReviews: others, section13: SECTION13.includes(t.tenancyType) };
  if (SECTION13.includes(t.tenancyType)) {
    const s13 = notices.section13Dates(t, rec.noticeServed || ctx.today);
    out.s13 = { served: rec.noticeServed || ctx.today, earliest: s13.earliest, earliestPeriodStart: notices.nextPeriodDate(t, s13.earliest), rules: s13.rules };
  }
  return out;
}

module.exports = {
  area: "estate",
  registers: [rentReviews],
  routes,
  obligations,
  summary,
  related,
  // For tests and other modules.
  RULES,
  ruleFor,
  eligibility,
  plan,
  propose,
  apply,
  staffCheck,
  roundMonthlyPound,
  monthsBetween,
};
