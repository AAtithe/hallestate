// Property, tenancies and rent received.
//
// Three registers:
//   properties    every lettable or in-hand asset on the estate
//   tenancies     who occupies it, on what terms, at what rent (rent is per year)
//   rentReceipts  rent actually received, one line per payment
//
// From these we work out each tenancy's rent position (due so far this rent
// year, received, arrears, next rent due), the rent roll, and the dated
// lettings events for the compliance calendar.

const core = require("./core");

// --------------------------------------------------------------------------
// Options
// --------------------------------------------------------------------------

const KINDS = ["dwelling", "farm", "land", "commercial", "sporting", "other"];

const TENANCY_TYPES = [
  ["ast", "Assured shorthold (AST)"],
  ["periodic", "Periodic assured"],
  ["regulated", "Regulated (Rent Act 1977)"],
  ["service", "Service occupancy"],
  ["business-1954-out", "Business, outside the 1954 Act"],
  ["business-1954-protected", "Business, 1954 Act protected"],
  ["fbt", "Farm business tenancy (FBT)"],
  ["ahah-1986", "Agricultural Holdings Act 1986"],
  ["licence", "Licence"],
  ["long-lease", "Long lease"],
  ["family-use", "Family use"],
  ["other", "Other"],
];

const TYPE_HELP =
  "AST: from 1 May 2026 ASTs in England became periodic assured tenancies and section 21 went. " +
  "Regulated: Rent Act, fair rent registered by the Rent Officer, cannot simply be increased. " +
  "Business 1954 protected: the tenant can stay on at the end and ask for a new lease. " +
  "AHA 1986: lifetime tenancy, sometimes with succession. " +
  "FBT: terms over 2 years need at least 12 months' notice to end.";

const STATUSES = ["current", "ended", "holding-over", "in-dispute"];

const FREQUENCIES = [
  ["monthly", "Monthly"],
  ["quarterly", "Quarterly"],
  ["half-yearly", "Half-yearly"],
  ["yearly", "Yearly"],
];

// Months in one rent period. A tenancy with no frequency is treated as monthly,
// the commonest for cottages and the smallest amount to call arrears on.
const PERIOD_MONTHS = { monthly: 1, quarterly: 3, "half-yearly": 6, yearly: 12 };

// The Renters' Rights Act 2025 abolished fixed-term ASTs and section 21 in England from this date.
const RRA_START = "2026-05-01";

// --------------------------------------------------------------------------
// Small helpers
// --------------------------------------------------------------------------

function gbp(pence) {
  const p = Number(pence) || 0;
  return (p < 0 ? "-£" : "£") + (Math.abs(p) / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function typeLabel(v) {
  const o = TENANCY_TYPES.find((t) => t[0] === v);
  return o ? o[1] : v || "Not set";
}

// A tenancy still running: not archived and not ended. With no status we go
// by the end date, as imported records often lack one.
function isLive(t, today) {
  if (t.archived) return false;
  if (t.status) return t.status !== "ended";
  return !(t.endDate && t.endDate < today);
}

function byId(list) {
  return new Map(list.map((r) => [r.id, r]));
}

// --------------------------------------------------------------------------
// Rent position
// --------------------------------------------------------------------------

// Rent is payable in advance on each period date, counted from the start date
// (or from 1 January this year when there is no start date). We only look at
// the current rent year, which begins on the latest anniversary of that date,
// because old tenancies have no receipts history before the register began.
//
//   rentDueToDate   rent for every period that has begun this rent year
//   receivedToDate  receipts dated in this rent year up to today
//   arrears         the difference, if positive (a credit shows as credit)
//   arrearsSince    the first period date not fully paid
//   nextRentDue     the next period date after today
//
// A year's rent is split so the periods add up to the yearly rent exactly:
// £1,000 a year quarterly is £250, £250, £250, £250; £100 monthly rounds
// pennies so the twelve add up to £100.
function rentPosition(t, receipts, today) {
  const rent = Number(t.rent) || 0;
  const months = PERIOD_MONTHS[t.rentFrequency] || 1;
  const perYear = 12 / months;
  const anchor = t.startDate || `${today.slice(0, 4)}-01-01`;
  const empty = { rentYearStart: null, periodsDue: 0, rentDueToDate: 0, receivedToDate: 0, arrears: 0, credit: 0, arrearsSince: null, nextRentDue: null };
  if (!rent) return empty;
  // Arrears only count from the date receipts are recorded here. Before that
  // the register has no evidence either way, so it says nothing.
  const trackedFrom = t.rentTrackedFrom || null;
  if (!trackedFrom) return { ...empty, tracked: false };
  if (anchor > today) return { ...empty, nextRentDue: t.endDate && anchor >= t.endDate ? null : anchor };

  // Latest anniversary of the anchor on or before today.
  let years = Number(today.slice(0, 4)) - Number(anchor.slice(0, 4));
  let yearStart = core.addMonthsExact(anchor, 12 * years);
  while (yearStart > today) yearStart = core.addMonthsExact(anchor, 12 * --years);

  const ended = (d) => t.endDate && d >= t.endDate;
  const periodRent = (k) => Math.floor((rent * (k + 1)) / perYear) - Math.floor((rent * k) / perYear);

  const dues = [];
  let nextRentDue = null;
  for (let k = 0; k <= perYear; k++) {
    const d = core.addMonthsExact(yearStart, k * months);
    if (ended(d)) break;
    if (d > today) {
      nextRentDue = d;
      break;
    }
    if (k < perYear && d >= trackedFrom) dues.push({ date: d, amount: periodRent(k) });
  }

  const receivedToDate = receipts
    .filter((r) => !r.archived && r.tenancy === t.id && r.date >= yearStart && r.date >= trackedFrom && r.date <= today)
    .reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  const rentDueToDate = dues.reduce((sum, d) => sum + d.amount, 0);

  // Apply what was received to the oldest periods first.
  let left = receivedToDate;
  let arrearsSince = null;
  for (const d of dues) {
    if (left >= d.amount) left -= d.amount;
    else {
      arrearsSince = d.date;
      break;
    }
  }

  return {
    tracked: true,
    rentYearStart: yearStart,
    periodsDue: dues.length,
    rentDueToDate,
    receivedToDate,
    arrears: Math.max(0, rentDueToDate - receivedToDate),
    credit: Math.max(0, receivedToDate - rentDueToDate),
    arrearsSince,
    nextRentDue,
  };
}

// FBTs for more than two years run on from year to year unless notice is
// given at least 12 months (and under 24 months) before the term date.
function fbtNeedsNotice(t) {
  if (t.tenancyType !== "fbt" || !t.endDate) return false;
  if (!t.startDate) return true;
  return core.addMonthsExact(t.startDate, 24) < t.endDate;
}

// --------------------------------------------------------------------------
// Derived values
// --------------------------------------------------------------------------

async function deriveTenancy(t, ctx) {
  const today = ctx.today;
  const pos = rentPosition(t, await ctx.load("rentReceipts"), today);
  const live = isLive(t, today);
  const warnings = [];

  if (live && t.tenancyType !== "family-use" && !t.rent) warnings.push("No rent recorded for a current tenancy. Add the yearly rent, or mark it family use if no rent is paid.");
  if (live && t.reviewDate && t.reviewDate < today) warnings.push(`The rent review date (${t.reviewDate}) has passed. Review the rent or set the next review date.`);
  if (t.status === "current" && t.endDate && t.endDate < today) warnings.push(`The end date (${t.endDate}) has passed but the tenancy is marked current. Mark it ended or holding over.`);
  if (live && t.marketRent && t.rent && !t.staffHousing && t.rent < t.marketRent / 2) {
    warnings.push(`Rent is under half the market rent (${gbp(t.rent)} against ${gbp(t.marketRent)} a year) and this is not staff housing. Check whether a review is due.`);
  }
  if (live && pos.arrears) warnings.push(`Arrears of ${gbp(pos.arrears)}${pos.arrearsSince ? ` since ${pos.arrearsSince}` : ""}.`);

  switch (t.tenancyType) {
    case "regulated":
      if (!t.registeredRent) warnings.push("Regulated tenancy under the Rent Act 1977, but no registered fair rent is recorded. The rent is the fair rent registered by the Rent Officer and cannot simply be increased.");
      break;
    case "business-1954-protected":
      warnings.push("Protected by the Landlord and Tenant Act 1954: the tenant has security of tenure and can ask for a new lease. Taking the property back needs a section 25 notice on a statutory ground. Take advice before planning any change.");
      break;
    case "ahah-1986":
      if (t.endDate) warnings.push("Agricultural Holdings Act 1986 tenancy: lifetime security, and succession may apply. An end date here does not end it.");
      break;
    case "ast":
      if (live && today >= RRA_START) {
        warnings.push("The Renters' Rights Act 2025 ended fixed-term ASTs in England from 1 May 2026. This is now a periodic assured tenancy, section 21 is not available, and rent can only go up once a year by a section 13 notice.");
      }
      break;
    case "fbt":
      if (live && fbtNeedsNotice(t) && !t.noticeGiven) {
        const deadline = core.addMonthsExact(t.endDate, -12);
        if (deadline < today && t.endDate >= today) warnings.push(`The 12 months' notice deadline (${deadline}) has passed with no notice recorded. Unless notice was given, the FBT runs on from year to year after ${t.endDate}.`);
      }
      break;
    default:
  }

  const flags = [];
  if (t.status === "in-dispute") flags.push("In dispute");
  if (live && pos.arrears) flags.push(`Arrears ${gbp(pos.arrears)}`);
  if (t.toConfirm) flags.push("To confirm");

  return { ...pos, live, _warnings: warnings, _flag: flags.join(", ") || undefined };
}

// The live tenancies of one property, newest first.
function liveTenancies(propertyId, tenancies, today) {
  return tenancies
    .filter((t) => t.property === propertyId && isLive(t, today))
    .sort((a, b) => String(b.startDate || "").localeCompare(String(a.startDate || "")));
}

function occupancy(p, live) {
  if (live.length) return live.every((t) => t.tenancyType === "family-use") ? "Family use" : "Let";
  return p.kind === "dwelling" ? "Vacant" : "In hand";
}

async function deriveProperty(p, ctx) {
  const tenancies = await ctx.load("tenancies");
  const live = liveTenancies(p.id, tenancies, ctx.today);
  const occ = occupancy(p, live);
  const annualRent = live.reduce((s, t) => s + (Number(t.rent) || 0), 0);
  const warnings = [];
  if (occ === "Vacant") {
    const last = tenancies.filter((t) => t.property === p.id && t.rent).sort((a, b) => String(b.endDate || "").localeCompare(String(a.endDate || "")))[0];
    const worth = p.marketRent || (last && last.rent);
    warnings.push(`Vacant dwelling: no rent coming in${worth ? `, about ${gbp(worth)} a year lost` : ""}. Let it, or record why it is empty.`);
  }
  const flags = [];
  if (occ === "Vacant") flags.push("Vacant");
  if (p.toConfirm) flags.push("To confirm");
  return {
    currentTenant: live.map((t) => t.tenant).join(", ") || null,
    occupancy: occ,
    annualRent,
    _warnings: warnings,
    _flag: flags.join(", ") || undefined,
  };
}

// --------------------------------------------------------------------------
// Registers
// --------------------------------------------------------------------------

const properties = {
  name: "properties",
  label: "Properties",
  singular: "Property",
  prefix: "PR",
  help: "Every cottage, farm, field, commercial unit and sporting right on the estate. Rent and occupancy come from the tenancies.",
  columns: ["kind", "postcode", "occupancy", "currentTenant", "annualRent"],
  title: (r) => r.name,
  fields: [
    { key: "name", label: "Name", type: "text", required: true, group: "Property" },
    { key: "kind", label: "Kind", type: "select", options: KINDS, required: true, group: "Property" },
    { key: "address", label: "Address", type: "text", group: "Property" },
    { key: "postcode", label: "Postcode", type: "text", max: 10, group: "Property" },
    { key: "acres", label: "Acres", type: "number", min: 0, group: "Property" },
    { key: "bedrooms", label: "Bedrooms", type: "number", min: 0, max: 50, group: "Property" },
    { key: "listedBuilding", label: "Listed", type: "select", options: [["no", "Not listed"], ["grade-i", "Grade I"], ["grade-ii-star", "Grade II*"], ["grade-ii", "Grade II"]], group: "Property" },
    { key: "heating", label: "Heating", type: "select", options: [["oil", "Oil"], ["lpg", "LPG"], ["electric", "Electric"], ["heat-pump", "Heat pump"], ["biomass", "Biomass"], ["wood", "Wood stove"], ["none", "None"], ["other", "Other"]], group: "Property" },
    { key: "titleNumber", label: "Land Registry title", type: "text", group: "Value and title" },
    { key: "capitalValue", label: "Capital value", type: "money", group: "Value and title" },
    { key: "valuationSource", label: "Valued by", type: "text", group: "Value and title" },
    { key: "valuationDate", label: "Valuation date", type: "date", group: "Value and title" },
    { key: "marketRent", label: "Market rent a year", type: "money", group: "Value and title", help: "Used to show rent lost while a dwelling stands empty." },
    { key: "conditionallyExempt", label: "Conditionally exempt (heritage)", type: "bool", group: "Value and title", help: "Under a heritage undertaking for inheritance tax." },
    { key: "insuranceRef", label: "Insurance reference", type: "text", group: "Records" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Records", help: "Loaded from an old document; someone still has to check it." },
    { key: "remarks", label: "Notes", type: "textarea", group: "Records" },
    { key: "occupancy", label: "Occupancy", type: "text", computed: true },
    { key: "currentTenant", label: "Tenant", type: "text", computed: true },
    { key: "annualRent", label: "Rent a year", type: "money", computed: true },
  ],
  derive: deriveProperty,
};

const tenancies = {
  name: "tenancies",
  label: "Tenancies",
  singular: "Tenancy",
  prefix: "TN",
  help: "Who occupies each property and on what terms. Rent is always the yearly figure; the frequency says how it is paid.",
  columns: ["property", "tenancyType", "rent", "arrears", "status"],
  title: (r) => r.tenant,
  fields: [
    { key: "property", label: "Property", type: "ref", ref: "properties", required: true, group: "Tenancy" },
    { key: "tenant", label: "Tenant", type: "text", required: true, group: "Tenancy" },
    { key: "tenancyType", label: "Type", type: "select", options: TENANCY_TYPES, group: "Tenancy", help: TYPE_HELP },
    { key: "status", label: "Status", type: "select", options: STATUSES, default: "current", group: "Tenancy" },
    { key: "staffHousing", label: "Staff housing", type: "bool", group: "Tenancy", help: "Staff benefit: full time half market rent and free wood, part time pro rata" },
    { key: "rent", label: "Rent a year", type: "money", group: "Rent", help: "The yearly rent, whatever the payment frequency." },
    { key: "rentFrequency", label: "Paid", type: "select", options: FREQUENCIES, default: "monthly", group: "Rent", help: "Rent is due in advance on each period date from the start date." },
    { key: "rentTrackedFrom", label: "Receipts recorded from", type: "date", group: "Rent", help: "The first date the estate records rent received here. Arrears are only worked out from this date, so the register never reports rent as unpaid just because older receipts were never entered. Leave blank until receipts are being recorded." },
    { key: "marketRent", label: "Market rent a year", type: "money", group: "Rent" },
    { key: "registeredRent", label: "Registered fair rent a year", type: "money", group: "Rent", help: "Regulated tenancies only: the fair rent registered by the Rent Officer." },
    { key: "depositAmount", label: "Deposit", type: "money", group: "Rent" },
    { key: "depositScheme", label: "Deposit scheme", type: "text", group: "Rent", help: "Scheme and reference. Must be protected within 30 days." },
    { key: "startDate", label: "Start", type: "date", group: "Dates" },
    { key: "endDate", label: "End", type: "date", group: "Dates" },
    { key: "reviewDate", label: "Next rent review", type: "date", group: "Dates" },
    { key: "breakDate", label: "Break date", type: "date", group: "Dates" },
    { key: "noticeGiven", label: "Notice given", type: "date", group: "Dates" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Records", help: "Loaded from an old document; someone still has to check it." },
    { key: "source", label: "Source", type: "text", group: "Records", placeholder: "Lease, email, rent roll" },
    { key: "disputeNote", label: "Dispute", type: "textarea", group: "Records" },
    { key: "arrears", label: "Arrears", type: "money", computed: true },
    { key: "nextRentDue", label: "Next rent due", type: "date", computed: true },
  ],
  derive: deriveTenancy,
};

const rentReceipts = {
  name: "rentReceipts",
  tab: false, // reached from its parent record, not its own tab
  label: "Rent received",
  singular: "Rent receipt",
  prefix: "RR",
  help: "One line per payment received. Arrears on each tenancy are worked out from these.",
  columns: ["tenancy", "date", "amount", "method"],
  title: (r) => `${gbp(r.amount)} on ${r.date}`,
  fields: [
    { key: "tenancy", label: "Tenancy", type: "ref", ref: "tenancies", required: true },
    { key: "date", label: "Received", type: "date", required: true },
    { key: "amount", label: "Amount", type: "money", required: true },
    { key: "method", label: "How", type: "select", options: [["bank", "Bank transfer"], ["standing-order", "Standing order"], ["cash", "Cash"], ["cheque", "Cheque"], ["other", "Other"]] },
    { key: "reference", label: "Reference", type: "text" },
  ],
};

// --------------------------------------------------------------------------
// Rent roll
// --------------------------------------------------------------------------

async function rentRoll(ctx, filters = {}) {
  const [props, tens, receipts] = await Promise.all([ctx.load("properties"), ctx.load("tenancies"), ctx.load("rentReceipts")]);
  const propsById = byId(props);
  const rows = [];
  for (const t of tens) {
    if (!isLive(t, ctx.today)) continue;
    const p = propsById.get(t.property) || {};
    if (filters.kind && p.kind !== filters.kind) continue;
    if (filters.type && t.tenancyType !== filters.type) continue;
    const pos = rentPosition(t, receipts, ctx.today);
    rows.push({
      id: t.id,
      tenant: t.tenant,
      property: t.property,
      propertyName: p.name || `${t.property} (missing)`,
      kind: p.kind || null,
      tenancyType: t.tenancyType || null,
      typeLabel: typeLabel(t.tenancyType),
      status: t.status || null,
      rent: Number(t.rent) || 0,
      rentFrequency: t.rentFrequency || null,
      staffHousing: Boolean(t.staffHousing),
      reviewDate: t.reviewDate || null,
      endDate: t.endDate || null,
      toConfirm: Boolean(t.toConfirm),
      rentDueToDate: pos.rentDueToDate,
      receivedToDate: pos.receivedToDate,
      arrears: pos.arrears,
      arrearsSince: pos.arrearsSince,
      nextRentDue: pos.nextRentDue,
    });
  }
  rows.sort((a, b) => a.propertyName.localeCompare(b.propertyName, "en", { numeric: true }) || String(a.tenant).localeCompare(String(b.tenant)));

  const sum = (list, k) => list.reduce((s, r) => s + r[k], 0);
  const totals = { count: rows.length, rent: sum(rows, "rent"), due: sum(rows, "rentDueToDate"), received: sum(rows, "receivedToDate"), arrears: sum(rows, "arrears") };
  const types = new Map();
  for (const r of rows) {
    const key = r.tenancyType || "none";
    if (!types.has(key)) types.set(key, { type: r.tenancyType, label: r.typeLabel, count: 0, rent: 0, arrears: 0 });
    const g = types.get(key);
    g.count++;
    g.rent += r.rent;
    g.arrears += r.arrears;
  }
  const byType = [...types.values()].sort((a, b) => b.rent - a.rent);
  return { today: ctx.today, rows, totals, byType };
}

function rollCsv(roll) {
  const header = ["tenancy", "property", "kind", "tenant", "type", "status", "rent_a_year", "frequency", "due_to_date", "received_to_date", "arrears", "arrears_since", "next_rent_due", "review_date", "end_date", "staff_housing", "to_confirm"];
  const pounds = (p) => (p / 100).toFixed(2);
  const rows = roll.rows.map((r) => [
    r.id, r.propertyName, r.kind, r.tenant, r.typeLabel, r.status, pounds(r.rent), r.rentFrequency, pounds(r.rentDueToDate), pounds(r.receivedToDate),
    pounds(r.arrears), r.arrearsSince, r.nextRentDue, r.reviewDate, r.endDate, r.staffHousing ? "yes" : "no", r.toConfirm ? "yes" : "no",
  ]);
  rows.push(["", "Total", "", "", "", "", pounds(roll.totals.rent), "", pounds(roll.totals.due), pounds(roll.totals.received), pounds(roll.totals.arrears)]);
  return [header, ...rows].map((row) => row.map(core.csvCell).join(",")).join("\r\n") + "\r\n";
}

const routes = {
  // /api/estate?r=rentroll&kind=dwelling&type=ast
  "GET rentroll": async ({ q, ctx }) => rentRoll(ctx, { kind: q.kind, type: q.type }),

  "GET rentrollcsv": async ({ res, q, ctx }) => {
    const roll = await rentRoll(ctx, { kind: q.kind, type: q.type });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="estate-rent-roll-${ctx.today}.csv"`);
    res.status(200).end("\ufeff" + rollCsv(roll));
    return undefined;
  },
};

// --------------------------------------------------------------------------
// Calendar, overview, record pages
// --------------------------------------------------------------------------

async function obligations(ctx) {
  const [props, tens, receipts] = await Promise.all([ctx.load("properties"), ctx.load("tenancies"), ctx.load("rentReceipts")]);
  const names = new Map(props.map((p) => [p.id, p.name]));
  const out = [];
  for (const t of tens) {
    if (!isLive(t, ctx.today)) continue;
    const ref = { reg: "tenancies", id: t.id };
    const who = `${t.tenant}, ${names.get(t.property) || t.property}`;
    const add = (date, title, note) => out.push({ date, title: `${title}: ${who}`, kind: "lettings", ref, note });

    if (t.reviewDate) add(t.reviewDate, "Rent review", t.tenancyType === "ast" || t.tenancyType === "periodic" ? "Increase by section 13 notice, at most once a year." : undefined);
    if (t.endDate) add(t.endDate, t.tenancyType === "ahah-1986" ? "Recorded end date (AHA 1986, check)" : "Tenancy ends");
    if (t.breakDate && t.breakDate >= ctx.today) add(t.breakDate, "Break date");
    if (fbtNeedsNotice(t) && !t.noticeGiven && t.endDate >= ctx.today) {
      add(core.addMonthsExact(t.endDate, -12), "Last day for FBT notice", "At least 12 months before the term date, or the tenancy runs on from year to year.");
    }
    if (t.tenancyType === "business-1954-protected" && t.endDate && t.endDate >= ctx.today && !t.noticeGiven) {
      add(core.addMonthsExact(t.endDate, -12), "Section 25 notice window opens", "A section 25 notice must be given 6 to 12 months before the end date.");
    }
    const pos = rentPosition(t, receipts, ctx.today);
    if (pos.arrears && pos.arrearsSince && core.daysBetween(pos.arrearsSince, ctx.today) > 30) {
      add(pos.arrearsSince, `Rent arrears ${gbp(pos.arrears)}`, "Unpaid for more than 30 days.");
    }
  }
  return out;
}

async function summary(ctx) {
  const [props, tens, receipts] = await Promise.all([ctx.load("properties"), ctx.load("tenancies"), ctx.load("rentReceipts")]);
  const liveProps = props.filter((p) => !p.archived);
  const byKind = {};
  for (const k of KINDS) byKind[k] = 0;
  const dwellings = { occupied: 0, vacant: 0 };
  for (const p of liveProps) {
    byKind[p.kind] = (byKind[p.kind] || 0) + 1;
    if (p.kind !== "dwelling") continue;
    if (occupancy(p, liveTenancies(p.id, tens, ctx.today)) === "Vacant") dwellings.vacant++;
    else dwellings.occupied++;
  }
  const live = tens.filter((t) => isLive(t, ctx.today));
  let arrears = 0;
  let inArrears = 0;
  for (const t of live) {
    const a = rentPosition(t, receipts, ctx.today).arrears;
    arrears += a;
    if (a) inArrears++;
  }
  const horizon = core.addMonthsExact(ctx.today, 3);
  return {
    properties: liveProps.length,
    byKind,
    dwellings,
    tenancies: live.length,
    rentRoll: live.reduce((s, t) => s + (Number(t.rent) || 0), 0),
    arrears,
    inArrears,
    reviewsDue: live.filter((t) => t.reviewDate && t.reviewDate <= horizon).length,
    inDispute: live.filter((t) => t.status === "in-dispute").length,
    toConfirm: liveProps.filter((p) => p.toConfirm).length + tens.filter((t) => !t.archived && t.toConfirm).length,
  };
}

function titled(reg, rec) {
  try {
    return reg.title(rec);
  } catch {
    return rec.id;
  }
}

async function related(regName, rec, ctx) {
  if (regName === "properties") {
    const tens = (await ctx.load("tenancies")).filter((t) => t.property === rec.id);
    const out = { tenancies: [] };
    for (const t of tens) out.tenancies.push({ ...t, ...(await deriveTenancy(t, ctx)), _title: t.tenant });
    out.tenancies.sort((a, b) => Number(b.live) - Number(a.live) || String(b.startDate || "").localeCompare(String(a.startDate || "")));
    const certReg = ctx.registers && ctx.registers.certificates;
    if (certReg) {
      out.certificates = (await ctx.load("certificates"))
        .filter((c) => c.property === rec.id && !c.archived)
        .map((c) => ({ ...c, _title: titled(certReg, c) }))
        .sort((a, b) => String(a.expires || "9999").localeCompare(String(b.expires || "9999")));
    }
    return out;
  }
  if (regName === "tenancies") {
    const all = await ctx.load("rentReceipts");
    const receipts = all
      .filter((r) => r.tenancy === rec.id && !r.archived)
      .map((r) => ({ ...r, _title: rentReceipts.title(r) }))
      .sort((a, b) => b.date.localeCompare(a.date));
    return { receipts, rent: rentPosition(rec, all, ctx.today), frequency: rec.rentFrequency || "monthly" };
  }
  return undefined;
}

module.exports = {
  area: "estate",
  registers: [properties, tenancies, rentReceipts],
  routes,
  obligations,
  summary,
  related,
  // For tests and other modules.
  rentPosition,
  isLive,
  rentRoll,
  TENANCY_TYPES,
};
