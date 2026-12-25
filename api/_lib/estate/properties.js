// Property, tenancies and rent received.
//
// Three registers:
//   properties    every lettable or in-hand asset on the estate
//   tenancies     who occupies it, on what terms, at what rent (rent is per year)
//   rentReceipts  rent actually received, one line per payment
//
// From these we work out each tenancy's rent position (brought forward, due so
// far this rent year, received, arrears, next rent due), the rent roll, and the dated
// lettings events for the compliance calendar.

const core = require("./core");
const notices = require("./notices");
const S = require("../../../assets/js/stays");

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

// Lease terms for commercial, agricultural and sporting lettings, read by the
// lease schedule (leases.js) and the rent review module.
const REVIEW_BASES = [
  ["open-market-upward-only", "Open market, upward only"],
  ["open-market", "Open market, up or down"],
  ["rpi", "RPI"],
  ["cpi", "CPI"],
  ["fixed-steps", "Fixed steps"],
  ["turnover", "Turnover"],
  ["statutory", "Statutory (FBT or 1986 Act)"],
  ["none", "No review"],
];

const REPAIRING = [
  ["fri", "Full repairing and insuring"],
  ["iri", "Internal repairing and insuring"],
  ["internal", "Internal repairs only"],
  ["landlord", "Landlord repairs"],
  ["other", "Other"],
];

const BREAK_PARTIES = [
  ["landlord", "Landlord"],
  ["tenant", "Tenant"],
  ["mutual", "Either party"],
];

// Months in one rent period. A tenancy with no frequency is treated as monthly,
// the commonest for cottages and the smallest amount to call arrears on.
const PERIOD_MONTHS = { monthly: 1, quarterly: 3, "half-yearly": 6, yearly: 12 };

// The Renters' Rights Act 2025 abolished fixed-term ASTs and section 21 in England from this date.
const RRA_START = notices.RRA_START;

// VAT standard rate, used for rent on property opted to tax.
const VAT_RATE = 0.2;

const OPTION_HELP =
  "Commercial property rent is exempt from VAT unless the landlord has opted to tax (VAT Act 1994 Schedule 10). " +
  "An option covers the whole building or piece of land and lasts 20 years. HMRC must be notified within 30 days on form VAT1614A. " +
  "Dwellings cannot be opted.";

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
// (or from 1 January when there is no start date). The account runs without a
// break from the date receipts are recorded here ("Receipts recorded from"),
// so a debt or credit carries over from one rent year to the next. Figures are
// shown for the current rent year, which begins on the latest anniversary of
// the start date, with everything before it as one balance brought forward.
//
//   broughtForward  owed (or, if negative, in credit) when this rent year began
//   rentDueToDate   rent for every period that has begun this rent year
//   receivedToDate  receipts dated in this rent year up to today
//   arrears         broughtForward + due - received, if positive
//   credit          the same, if negative
//   arrearsSince    the oldest period date not fully paid, in any year
//   nextRentDue     the next period date after today
//
// Each period is charged at the rent in force on its own date (rentOn), so an
// increase never reprices rent that fell due before it.
//
// A year's rent is split so the periods add up to the yearly rent exactly:
// £1,000 a year quarterly is £250, £250, £250, £250; £100 monthly rounds
// pennies so the twelve add up to £100.
function rentPosition(t, receipts, today) {
  return rentDetail(t, receipts, today).position;
}

// The date rent stops: nothing falls due on or after it. "Rent stopped on" if
// entered; otherwise the end date, unless the tenant is holding over, when rent
// runs on until they go. Null means it is still running.
function rentEnds(t) {
  if (t.rentStops) return t.rentStops;
  return t.status === "holding-over" ? null : t.endDate || null;
}

// When a tenancy is marked ended, record when the rent stopped if the end date
// can't say: the tenant was holding over past it, left before it, or there is
// none. Without this, ending a holding over would wipe the rent charged since
// the end date. A tenancy put back to running has its rent running again.
function keepRentStop(prev, next, today) {
  const was = prev.status === "ended";
  const is = next.status === "ended";
  if (was === is || (prev.rentStops || null) !== (next.rentStops || null)) return;
  if (was) {
    next.rentStops = null;
    return;
  }
  if (next.rentStops || (prev.endDate || null) !== (next.endDate || null)) return;
  const heldOver = prev.status === "holding-over" && (!next.endDate || next.endDate < today);
  if (heldOver || (next.rentTrackedFrom && (!next.endDate || next.endDate > today))) next.rentStops = today;
}

// "2026-04-01, 9600.00": the rent was £9,600 a year for periods before 1 April 2026.
const PAST_RENT = /^(\d{4}-\d{2}-\d{2})\s*[,:\s]\s*£?\s*(\d[\d,]*(?:\.\d{1,2})?)$/;

function pastRents(t) {
  return (t.pastRents || [])
    .map((line) => PAST_RENT.exec(String(line)))
    .filter(Boolean)
    .map((m) => ({ until: m[1], rent: Math.round(Number(m[2].replace(/,/g, "")) * 100) }))
    .sort((a, b) => a.until.localeCompare(b.until));
}

const pastRentLine = (r) => `${r.until}, ${(r.rent / 100).toFixed(2)}`;

// The yearly rent in force on a date.
function rentOn(t, date) {
  const past = pastRents(t).find((r) => date < r.until);
  return past ? past.rent : Number(t.rent) || 0;
}

// Keep the old rent when the rent changes, so periods already charged stay as
// they were. The change takes effect on the "Last rent increase" date if that
// was entered at the same time, otherwise today. Nothing is kept for periods
// before receipts were recorded, or when the past rents were edited by hand.
function keepPastRent(prev, next, today) {
  if ((Number(prev.rent) || 0) === (Number(next.rent) || 0) || !Number(prev.rent)) return;
  if (JSON.stringify(prev.pastRents || []) !== JSON.stringify(next.pastRents || [])) return;
  const from = next.lastIncrease && next.lastIncrease !== prev.lastIncrease ? next.lastIncrease : today;
  if (!next.rentTrackedFrom || from <= next.rentTrackedFrom) return;
  const list = pastRents(prev);
  const before = list.find((r) => r.until >= from);
  const kept = list.filter((r) => r.until < from);
  kept.push({ until: from, rent: before ? before.rent : Number(prev.rent) });
  next.pastRents = kept.map(pastRentLine);
}

// The rent position with the periods due and receipts counted this rent year,
// for statements, and every period since recording began (allDues, with
// allReceived) for working out which are unpaid.
function rentDetail(t, receipts, today) {
  const months = PERIOD_MONTHS[t.rentFrequency] || 1;
  const perYear = 12 / months;
  const empty = { rentYearStart: null, broughtForward: 0, periodsDue: 0, rentDueToDate: 0, receivedToDate: 0, arrears: 0, credit: 0, arrearsSince: null, nextRentDue: null };
  const none = (position) => ({ position, dues: [], receipts: [], allDues: [], allReceived: 0 });
  if (!Number(t.rent) && !pastRents(t).length) return none(empty);
  // Arrears only count from the date receipts are recorded here. Before that
  // the register has no evidence either way, so it says nothing.
  const trackedFrom = t.rentTrackedFrom || null;
  if (!trackedFrom) return none({ ...empty, tracked: false });
  const anchor = t.startDate || `${(trackedFrom < today ? trackedFrom : today).slice(0, 4)}-01-01`;
  const stops = rentEnds(t);
  const ended = (d) => stops && d >= stops;
  if (anchor > today) return none({ ...empty, nextRentDue: ended(anchor) ? null : anchor });

  // Latest anniversary of the anchor on or before today.
  let years = Number(today.slice(0, 4)) - Number(anchor.slice(0, 4));
  while (core.addMonthsExact(anchor, 12 * years) > today) years--;
  const yearStart = core.addMonthsExact(anchor, 12 * years);

  const periodRent = (rent, k) => Math.floor((rent * (k + 1)) / perYear) - Math.floor((rent * k) / perYear);

  const allDues = [];
  let nextRentDue = null;
  const firstYear = Math.max(0, Number(trackedFrom.slice(0, 4)) - Number(anchor.slice(0, 4)) - 1);
  for (let n = Math.min(firstYear, years) * perYear; ; n++) {
    const k = n % perYear;
    const d = core.addMonthsExact(core.addMonthsExact(anchor, 12 * Math.floor(n / perYear)), k * months);
    if (ended(d)) break;
    if (d > today) {
      nextRentDue = d;
      break;
    }
    const amount = periodRent(rentOn(t, d), k);
    if (d >= trackedFrom && amount) allDues.push({ date: d, amount });
  }

  const counted = receipts
    .filter((r) => !r.archived && r.tenancy === t.id && r.date >= trackedFrom && r.date <= today)
    .sort((a, b) => a.date.localeCompare(b.date));
  const sum = (list) => list.reduce((s, x) => s + (Number(x.amount) || 0), 0);
  const thisYear = (list) => list.filter((x) => x.date >= yearStart);
  const dues = thisYear(allDues);
  const received = thisYear(counted);
  const rentDueToDate = sum(dues);
  const receivedToDate = sum(received);
  const allReceived = sum(counted);
  const balance = sum(allDues) - allReceived;

  // Apply what was received to the oldest periods first.
  let left = allReceived;
  let arrearsSince = null;
  for (const d of allDues) {
    if (left >= d.amount) left -= d.amount;
    else {
      arrearsSince = d.date;
      break;
    }
  }

  return {
    position: {
      tracked: true,
      rentYearStart: yearStart,
      broughtForward: balance - rentDueToDate + receivedToDate,
      periodsDue: dues.length,
      rentDueToDate,
      receivedToDate,
      arrears: Math.max(0, balance),
      credit: Math.max(0, -balance),
      arrearsSince,
      nextRentDue,
    },
    dues,
    receipts: received,
    allDues,
    allReceived,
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
  const property = (await ctx.load("properties")).find((p) => p.id === t.property);
  const vatWarning = tenancyVatWarning(t, property);
  if (vatWarning) warnings.push(vatWarning);

  if (live && t.tenancyType !== "family-use" && !t.rent) warnings.push("No rent recorded for a current tenancy. Add the yearly rent, or mark it family use if no rent is paid.");
  if (live && t.reviewDate && t.reviewDate < today) warnings.push(`The rent review date (${t.reviewDate}) has passed. Review the rent or set the next review date.`);
  if (t.status === "current" && t.endDate && t.endDate < today) warnings.push(`The end date (${t.endDate}) has passed but the tenancy is marked current, so no rent is charged after it. Mark it ended, or holding over if the tenant is still there.`);
  if (t.status === "in-dispute" && t.endDate && t.endDate < today && !t.rentStops) warnings.push(`The end date (${t.endDate}) has passed, so no rent is charged after it. If the tenant is still there and owes rent, mark it holding over and keep the dispute note.`);
  if (t.status === "holding-over" && t.endDate && t.endDate < today && !t.rentStops) warnings.push(`Holding over since ${t.endDate}. Rent is still being charged. Asking for or taking rent can affect the right to end the tenancy, so take advice if you want the property back.`);
  if (live && t.rentStops && t.rentStops <= today) warnings.push(`Rent stopped on ${t.rentStops} but the tenancy is not marked ended.`);
  if (live && t.marketRent && t.rent && !t.staffHousing && t.rent < t.marketRent / 2) {
    warnings.push(`Rent is under half the market rent (${gbp(t.rent)} against ${gbp(t.marketRent)} a year) and this is not staff housing. Check whether a review is due.`);
  }
  if (!live && rentStillRunning(t, today)) warnings.push(t.endDate ? `Marked ended, but the end date (${t.endDate}) is still to come, so rent is still being charged. Enter the date rent stopped.` : "Marked ended with no end date, so rent is still being charged. Enter the date rent stopped.");
  if (!live && pos.credit) warnings.push(`Former tenant in credit by ${gbp(pos.credit)}. Check whether a refund is due.`);
  if (pos.arrears) warnings.push(`${live ? "Arrears" : "Former tenant, arrears"} of ${gbp(pos.arrears)}${pos.arrearsSince ? ` since ${pos.arrearsSince}` : ""}.`);

  if (live && t.rent && t.rentTrackedFrom && t.lastIncrease && t.lastIncrease > t.rentTrackedFrom && t.lastIncrease <= today && !pastRents(t).some((r) => r.until >= t.lastIncrease)) {
    warnings.push(`The rent last went up on ${t.lastIncrease}, after receipts began to be recorded, but the rent before that is not entered. Earlier periods are charged at today's rent, so arrears may be wrong. Add it under Earlier rents.`);
  }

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
  if (pos.arrears) flags.push(`Arrears ${gbp(pos.arrears)}`);
  if (t.toConfirm) flags.push("To confirm");

  return { ...pos, live, _warnings: warnings, _flag: flags.join(", ") || undefined };
}

// VAT on rent should follow the property's option to tax. A dwelling can never
// be opted, so VAT on a dwelling's rent is always a mistake worth checking.
function tenancyVatWarning(t, property) {
  if (!property) return null;
  if (property.kind === "dwelling" && t.vatOnRent) {
    return "VAT is marked on the rent, but rent on a dwelling is exempt and a dwelling cannot be opted to tax. Check with the tax adviser.";
  }
  if (property.kind === "dwelling") return null;
  if (Boolean(t.vatOnRent) !== Boolean(property.optionToTax)) {
    return property.optionToTax
      ? "The property is opted to tax, but VAT is not marked on this rent. Rent on opted property normally carries VAT. Check with the tax adviser."
      : "VAT is marked on this rent, but the property is not recorded as opted to tax. Without an option the rent is normally exempt. Check with the tax adviser.";
  }
  return null;
}

// The last day of a fixed term: the end date, or the start plus the term in
// years less a day (a 10 year lease from 1 January runs to 31 December).
function termEnd(t) {
  if (t.endDate) return t.endDate;
  if (!t.startDate || !(Number(t.termYears) > 0)) return null;
  const d = new Date(Date.parse(core.addMonthsExact(t.startDate, Math.round(Number(t.termYears) * 12))) - 86400000);
  return d.toISOString().slice(0, 10);
}

// Rules on the tenancy record that core.create and core.update apply. Lease
// dates are checked against each other so the lease schedule can trust them.
function validateTenancy(t) {
  if (t.rentStops && t.startDate && t.rentStops < t.startDate) core.fail("The date rent stopped is before the start date.");
  if (Array.isArray(t.pastRents) && t.pastRents.length) {
    t.pastRents.forEach((line, i) => {
      const m = PAST_RENT.exec(String(line));
      if (!m) core.fail(`Earlier rents line ${i + 1} should be a date and a yearly rent, for example 2026-04-01, 9600.00`);
      core.cleanValue({ key: "pastRents", label: `Earlier rents line ${i + 1}`, type: "date" }, m[1]);
    });
    const list = pastRents(t);
    if (new Set(list.map((r) => r.until)).size !== list.length) core.fail("Earlier rents has the same date twice.");
    t.pastRents = list.map(pastRentLine);
  }
  if (t.firstReviewDate && t.startDate && t.firstReviewDate <= t.startDate) core.fail("The first review date must be after the start date.");
  if (Array.isArray(t.breakDates) && t.breakDates.length) {
    const end = termEnd(t);
    const dates = t.breakDates.map((d) => core.cleanValue({ key: "breakDates", label: `Break date "${String(d).slice(0, 20)}"`, type: "date" }, d));
    for (const d of dates) {
      if (t.startDate && d <= t.startDate) core.fail(`Break date ${d} is not after the start date.`);
      if (end && d > end) core.fail(`Break date ${d} is after the end of the term (${end}).`);
    }
    t.breakDates = [...new Set(dates)].sort();
  }
}

// Rules on the property record that core.create and core.update apply.
function validateProperty(p) {
  const hasLat = p.lat !== null && p.lat !== undefined;
  const hasLng = p.lng !== null && p.lng !== undefined;
  if (hasLat !== hasLng) core.fail("Enter both latitude and longitude, or neither.");
  if (Array.isArray(p.boundary) && p.boundary.length) {
    p.boundary = p.boundary.map((line, i) => {
      const m = String(line).match(/^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/);
      if (!m || Math.abs(Number(m[1])) > 90 || Math.abs(Number(m[2])) > 180) core.fail(`Boundary line ${i + 1} is not a "lat,lng" point.`);
      return `${Number(m[1])},${Number(m[2])}`;
    });
    if (p.boundary.length < 3) core.fail("A boundary needs at least three points.");
  }
  if (p.optionToTax && p.kind === "dwelling") core.fail("A dwelling cannot be opted to tax. Rent on a dwelling is exempt from VAT.");
  if (p.optionToTax && !p.optedOn) core.fail("Enter the date the option to tax was made.");
}

function propertyVatWarnings(p, today) {
  const out = [];
  if (!p.optionToTax) return out;
  if (p.optedOn && p.optedOn <= today && today < core.addMonthsExact(p.optedOn, 3)) {
    out.push(`The option to tax was made on ${p.optedOn}, less than three months ago. An option can be revoked in its first six months only in limited cases. Check with the tax adviser before relying on it or changing it.`);
  }
  if (!p.hmrcNotified) {
    out.push("No date is recorded for telling HMRC about the option to tax. HMRC must be notified within 30 days on form VAT1614A. Check with the tax adviser and record the date.");
  }
  return out;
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
  const warnings = propertyVatWarnings(p, ctx.today);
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
    { key: "lat", label: "Latitude", type: "number", min: -90, max: 90, group: "Location", placeholder: "54.2546" },
    { key: "lng", label: "Longitude", type: "number", min: -180, max: 180, group: "Location", placeholder: "-2.8722" },
    { key: "locationApprox", label: "Location is approximate", type: "bool", group: "Location", help: "The pin is near the property, not on it." },
    { key: "boundary", label: "Boundary", type: "list", max: 40, group: "Location", hideOnRecord: true, help: "One lat,lng point per line, for fields and woodland" },
    { key: "optionToTax", label: "Opted to tax", type: "bool", group: "VAT", help: OPTION_HELP },
    { key: "optedOn", label: "Option made on", type: "date", group: "VAT" },
    { key: "hmrcNotified", label: "HMRC notified on", type: "date", group: "VAT", help: "The date form VAT1614A was sent. It must be within 30 days of the option." },
    { key: "insuranceRef", label: "Insurance reference", type: "text", group: "Records" },
    { key: "documentsFolder", label: "Documents folder", type: "url", group: "Records", help: "The SharePoint folder for this property's leases, certificates and photos. One folder per property." },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Records", help: "Loaded from an old document; someone still has to check it." },
    { key: "remarks", label: "Notes", type: "textarea", group: "Records" },
    { key: "occupancy", label: "Occupancy", type: "text", computed: true },
    { key: "currentTenant", label: "Tenant", type: "text", computed: true },
    { key: "annualRent", label: "Rent a year", type: "money", computed: true },
  ],
  derive: deriveProperty,
  validate: validateProperty,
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
    { key: "rentTrackedFrom", label: "Receipts recorded from", type: "date", group: "Rent", help: "The first date the estate records rent received here. Arrears are only worked out from this date, so the register never reports rent as unpaid just because older receipts were never entered. Unpaid rent and credit carry forward from year to year. Leave blank until receipts are being recorded." },
    { key: "pastRents", label: "Earlier rents", type: "list", max: 60, group: "Rent", help: "Filled in when the rent changes, so rent already due keeps its old price. One per line: the date the rent changed, then the yearly rent before it, for example 2026-04-01, 9600.00. If you changed the rent only to correct a mistake, delete the line that was added." },
    { key: "marketRent", label: "Market rent a year", type: "money", group: "Rent" },
    { key: "vatOnRent", label: "VAT on rent", type: "bool", group: "Rent", help: "Charge VAT on this rent. Follows the property's option to tax; dwellings never carry VAT." },
    { key: "lastIncrease", label: "Last rent increase", type: "date", group: "Rent", help: "The date the last increase took effect. A section 13 increase cannot start within 52 weeks of it." },
    { key: "registeredRent", label: "Registered fair rent a year", type: "money", group: "Rent", help: "Regulated tenancies only: the fair rent registered by the Rent Officer." },
    { key: "depositAmount", label: "Deposit", type: "money", group: "Rent" },
    { key: "depositScheme", label: "Deposit scheme", type: "text", group: "Rent", help: "Scheme and reference. Must be protected within 30 days." },
    { key: "startDate", label: "Start", type: "date", group: "Dates" },
    { key: "endDate", label: "End", type: "date", group: "Dates" },
    { key: "rentStops", label: "Rent stopped on", type: "date", group: "Dates", help: "The first day no rent is owed for. Only needed when it isn't the end date: the tenant held over and has now gone, or left early. Filled in with today's date when such a tenancy is marked ended; change it to the day they left." },
    { key: "reviewDate", label: "Next rent review", type: "date", group: "Dates" },
    { key: "breakDate", label: "Break date", type: "date", group: "Dates" },
    { key: "noticeGiven", label: "Notice given", type: "date", group: "Dates" },
    { key: "termYears", label: "Term in years", type: "number", min: 0, max: 999, group: "Lease terms", help: "Used for the end of the term when no end date is entered." },
    { key: "reviewCycleYears", label: "Review every (years)", type: "number", min: 0, max: 50, group: "Lease terms", help: "Commercial leases usually 3 or 5. FBTs have a statutory review every 3 years, 1986 Act tenancies every 3 years by arbitration, unless set here." },
    { key: "reviewBasis", label: "Review basis", type: "select", options: REVIEW_BASES, group: "Lease terms" },
    { key: "upwardOnly", label: "Upward only", type: "bool", group: "Lease terms" },
    { key: "firstReviewDate", label: "First review", type: "date", group: "Lease terms", help: "Leave blank when the first review is one cycle after the start." },
    { key: "indexBase", label: "Index base", type: "text", max: 60, group: "Lease terms", placeholder: "CPI Jan 2024", help: "For RPI or CPI reviews: the index and month the rent was last set from." },
    { key: "turnoverPercent", label: "Turnover rent %", type: "number", min: 0, max: 100, group: "Lease terms" },
    { key: "breakDates", label: "Break dates", type: "list", max: 10, group: "Lease terms", help: "One date per line, YYYY-MM-DD, within the term." },
    { key: "breakNoticeMonths", label: "Break notice (months)", type: "number", min: 0, max: 60, group: "Lease terms" },
    { key: "breakParty", label: "Break for", type: "select", options: BREAK_PARTIES, group: "Lease terms" },
    { key: "repairing", label: "Repairing", type: "select", options: REPAIRING, group: "Lease terms" },
    { key: "serviceCharge", label: "Service charge a year", type: "money", group: "Lease terms" },
    { key: "insuranceRent", label: "Insurance rent a year", type: "money", group: "Lease terms" },
    { key: "rentDeposit", label: "Rent deposit", type: "money", group: "Lease terms" },
    { key: "guarantor", label: "Guarantor", type: "text", group: "Lease terms" },
    { key: "permittedUse", label: "Permitted use", type: "text", group: "Lease terms" },
    { key: "s25Served", label: "Section 25 notice served", type: "date", group: "Lease terms", help: "1954 Act protected leases: the date the landlord's notice was served." },
    { key: "s26Received", label: "Section 26 request received", type: "date", group: "Lease terms", help: "1954 Act protected leases: the date the tenant's request for a new lease arrived." },
    { key: "contractedOutConfirmed", label: "Contracted out, evidence held", type: "bool", group: "Lease terms", help: "A contracted-out lease needs the warning notice and the tenant's declaration before the lease was signed. Keep the evidence." },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Records", help: "Loaded from an old document; someone still has to check it." },
    { key: "source", label: "Source", type: "text", group: "Records", placeholder: "Lease, email, rent roll" },
    { key: "leaseUrl", label: "Lease document", type: "url", group: "Records", help: "Link to the signed lease or tenancy agreement." },
    { key: "disputeNote", label: "Dispute", type: "textarea", group: "Records" },
    // How to reach the tenant. Cases (cases.js) send email to tenantEmail and
    // warn when the tenant has said they would rather be phoned or written to.
    { key: "tenantEmail", label: "Tenant email", type: "email", group: "Contact" },
    { key: "tenantPhone", label: "Tenant phone", type: "text", max: 40, group: "Contact" },
    { key: "preferredContact", label: "Prefers contact by", type: "select", options: [["email", "Email"], ["phone", "Phone"], ["text", "Text message"], ["letter", "Letter"]], group: "Contact" },
    { key: "contactNotes", label: "Contact notes", type: "textarea", group: "Contact", help: "Best times to call, access arrangements, anyone else to copy in, any support needs." },
    { key: "arrears", label: "Arrears", type: "money", computed: true },
    { key: "nextRentDue", label: "Next rent due", type: "date", computed: true },
  ],
  derive: deriveTenancy,
  validate: validateTenancy,
  beforeUpdate: (prev, next, ctx) => {
    const today = (ctx && ctx.today) || S.today();
    keepPastRent(prev, next, today);
    keepRentStop(prev, next, today);
  },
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
    { key: "method", label: "How", type: "select", options: [["bank", "Bank transfer"], ["standing-order", "Standing order"], ["cash", "Cash"], ["cheque", "Cheque"], ["direct-debit", "Direct Debit"], ["other", "Other"]] },
    { key: "reference", label: "Reference", type: "text" },
  ],
};

// --------------------------------------------------------------------------
// Rent roll
// --------------------------------------------------------------------------

// A tenancy marked ended whose rent has no past stopping date, so the figure
// may be too high.
function rentStillRunning(t, today) {
  const stops = rentEnds(t);
  return Boolean(t.rentTrackedFrom && Number(t.rent) && (!stops || stops > today));
}

// Tenancies that have ended with money still owed either way. They earn no
// rent, so they are kept off the rent roll itself, but the debt is still due.
function formerBalances(tens, receipts, today) {
  return tens
    .filter((t) => !t.archived && !isLive(t, today))
    .map((t) => ({ tenancy: t, pos: rentPosition(t, receipts, today) }))
    .filter(({ pos }) => pos.arrears || pos.credit);
}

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
    const rent = Number(t.rent) || 0;
    const vat = t.vatOnRent ? Math.round(rent * VAT_RATE) : 0;
    rows.push({
      id: t.id,
      tenant: t.tenant,
      property: t.property,
      propertyName: p.name || `${t.property} (missing)`,
      kind: p.kind || null,
      tenancyType: t.tenancyType || null,
      typeLabel: typeLabel(t.tenancyType),
      status: t.status || null,
      rent,
      vatOnRent: Boolean(t.vatOnRent),
      vat,
      gross: rent + vat,
      rentFrequency: t.rentFrequency || null,
      staffHousing: Boolean(t.staffHousing),
      reviewDate: t.reviewDate || null,
      endDate: t.endDate || null,
      toConfirm: Boolean(t.toConfirm),
      broughtForward: pos.broughtForward,
      rentDueToDate: pos.rentDueToDate,
      receivedToDate: pos.receivedToDate,
      credit: pos.credit,
      arrears: pos.arrears,
      arrearsSince: pos.arrearsSince,
      nextRentDue: pos.nextRentDue,
    });
  }
  rows.sort((a, b) => a.propertyName.localeCompare(b.propertyName, "en", { numeric: true }) || String(a.tenant).localeCompare(String(b.tenant)));

  const sum = (list, k) => list.reduce((s, r) => s + r[k], 0);
  const totals = {
    count: rows.length,
    rent: sum(rows, "rent"),
    net: sum(rows, "rent"),
    vat: sum(rows, "vat"),
    gross: sum(rows, "gross"),
    broughtForward: sum(rows, "broughtForward"),
    due: sum(rows, "rentDueToDate"),
    credit: sum(rows, "credit"),
    received: sum(rows, "receivedToDate"),
    arrears: sum(rows, "arrears"),
  };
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

  const former = formerBalances(tens, receipts, ctx.today)
    .map(({ tenancy: t, pos }) => {
      const p = propsById.get(t.property) || {};
      return {
        id: t.id, tenant: t.tenant, property: t.property, propertyName: p.name || `${t.property} (missing)`, kind: p.kind || null,
        tenancyType: t.tenancyType || null, typeLabel: typeLabel(t.tenancyType), rentStopped: rentEnds(t),
        arrears: pos.arrears, credit: pos.credit, arrearsSince: pos.arrearsSince, check: rentStillRunning(t, ctx.today),
      };
    })
    .filter((r) => (!filters.kind || r.kind === filters.kind) && (!filters.type || r.tenancyType === filters.type))
    .sort((a, b) => b.arrears - a.arrears || b.credit - a.credit);
  totals.formerArrears = sum(former, "arrears");
  totals.formerCredit = sum(former, "credit");
  totals.allArrears = totals.arrears + totals.formerArrears;
  totals.allCredit = totals.credit + totals.formerCredit;
  return { today: ctx.today, vatRate: VAT_RATE, rows, totals, byType, former };
}

function rollCsv(roll) {
  const header = ["tenancy", "property", "kind", "tenant", "type", "status", "rent_a_year", "frequency", "due_to_date", "received_to_date", "arrears", "arrears_since", "next_rent_due", "review_date", "end_date", "staff_housing", "to_confirm", "vat_a_year", "gross_a_year", "brought_forward", "credit"];
  const pounds = (p) => (p / 100).toFixed(2);
  const rows = roll.rows.map((r) => [
    r.id, r.propertyName, r.kind, r.tenant, r.typeLabel, r.status, pounds(r.rent), r.rentFrequency, pounds(r.rentDueToDate), pounds(r.receivedToDate),
    pounds(r.arrears), r.arrearsSince, r.nextRentDue, r.reviewDate, r.endDate, r.staffHousing ? "yes" : "no", r.toConfirm ? "yes" : "no",
    pounds(r.vat), pounds(r.gross), pounds(r.broughtForward), pounds(r.credit),
  ]);
  rows.push(["", "Total", "", "", "", "", pounds(roll.totals.rent), "", pounds(roll.totals.due), pounds(roll.totals.received), pounds(roll.totals.arrears), "", "", "", "", "", "", pounds(roll.totals.vat), pounds(roll.totals.gross), pounds(roll.totals.broughtForward), pounds(roll.totals.credit)]);
  // Former tenants come after the total: they owe, but are not on the rent roll.
  const extra = (label, arrears, credit, r = {}) => [r.id || "", r.propertyName || label, r.kind || "", r.tenant || "", r.typeLabel || "", r.id ? "former tenant" : "", "", "", "", "", pounds(arrears), r.arrearsSince || "", "", "", r.rentStopped || "", "", "", "", "", "", pounds(credit)];
  if (roll.former.length) {
    for (const r of roll.former) rows.push(extra("", r.arrears, r.credit, r));
    rows.push(extra("Former tenants total", roll.totals.formerArrears, roll.totals.formerCredit));
    rows.push(extra("All arrears and credit", roll.totals.allArrears, roll.totals.allCredit));
  }
  return [header, ...rows].map((row) => row.map(core.csvCell).join(",")).join("\r\n") + "\r\n";
}

// --------------------------------------------------------------------------
// Notices and letters
// --------------------------------------------------------------------------

const NOTICE_TYPES = ["section13", "statement", "arrears"];

// /api/estate?r=notice&tenancy=TN-..&type=section13&newRent=960000&startDate=..&served=..
async function notice(q, ctx) {
  const type = String(q.type || "");
  if (!NOTICE_TYPES.includes(type)) core.fail("Choose a notice: section13, statement or arrears.");
  const [tens, props, receipts] = await Promise.all([ctx.load("tenancies"), ctx.load("properties"), ctx.load("rentReceipts")]);
  const t = tens.find((x) => x.id === String(q.tenancy || ""));
  if (!t) core.fail("Tenancy not found.");
  const property = props.find((p) => p.id === t.property) || null;
  const base = { tenancy: t, property, today: ctx.today };
  if (type === "section13") {
    return notices.section13({ ...base, newRent: q.newRent, startDate: q.startDate || null, served: q.served || null });
  }
  const detail = rentDetail(t, receipts, ctx.today);
  return type === "statement" ? notices.statement({ ...base, detail }) : notices.arrears({ ...base, detail });
}

// --------------------------------------------------------------------------
// Documents
// --------------------------------------------------------------------------

// Records with no document linked: properties without a SharePoint folder,
// certificates without a copy, current tenancies without the lease.
// ?property=PR-.. narrows it to one property.
async function documentCheck(ctx, propertyId) {
  const [props, tens] = await Promise.all([ctx.load("properties"), ctx.load("tenancies")]);
  const names = new Map(props.map((p) => [p.id, p.name]));
  const mine = (id) => !propertyId || id === propertyId;
  const properties = props
    .filter((p) => !p.archived && !p.documentsFolder && mine(p.id))
    .map((p) => ({ id: p.id, name: p.name, kind: p.kind || null }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name), "en", { numeric: true }));
  const tenancies = tens
    .filter((t) => isLive(t, ctx.today) && !t.leaseUrl && mine(t.property))
    .map((t) => ({ id: t.id, tenant: t.tenant, property: t.property, propertyName: names.get(t.property) || t.property, tenancyType: t.tenancyType || null }))
    .sort((a, b) => String(a.propertyName).localeCompare(String(b.propertyName), "en", { numeric: true }));
  let certificates = null;
  const certReg = ctx.registers && ctx.registers.certificates;
  if (certReg) {
    certificates = (await ctx.load("certificates"))
      .filter((c) => !c.archived && !c.documentUrl && mine(c.property))
      .map((c) => ({ id: c.id, title: titled(certReg, c), certType: c.certType || null, property: c.property, propertyName: names.get(c.property) || c.property, expires: c.expires || null }))
      .sort((a, b) => String(a.propertyName).localeCompare(String(b.propertyName), "en", { numeric: true }));
  }
  return {
    property: propertyId || null,
    properties,
    certificates,
    tenancies,
    counts: { properties: properties.length, certificates: certificates ? certificates.length : 0, tenancies: tenancies.length },
  };
}

const routes = {
  "GET notice": async ({ q, ctx }) => notice(q, ctx),

  "GET documentcheck": async ({ q, ctx }) => documentCheck(ctx, q.property ? String(q.property) : null),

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
  for (const { tenancy: t, pos } of formerBalances(tens, receipts, ctx.today)) {
    if (!pos.arrears || core.daysBetween(pos.arrearsSince, ctx.today) <= 30) continue;
    out.push({ date: pos.arrearsSince, title: `Former tenant owes ${gbp(pos.arrears)}: ${t.tenant}, ${names.get(t.property) || t.property}`, kind: "lettings", ref: { reg: "tenancies", id: t.id }, note: "Unpaid for more than 30 days. The tenancy has ended." });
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
  const former = formerBalances(tens, receipts, ctx.today).filter(({ pos }) => pos.arrears);
  const formerArrears = former.reduce((s, { pos }) => s + pos.arrears, 0);
  const horizon = core.addMonthsExact(ctx.today, 3);
  return {
    properties: liveProps.length,
    byKind,
    dwellings,
    tenancies: live.length,
    rentRoll: live.reduce((s, t) => s + (Number(t.rent) || 0), 0),
    arrears: arrears + formerArrears,
    inArrears: inArrears + former.length,
    formerArrears,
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
  rentDetail,
  rentOn,
  rentEnds,
  rentRoll,
  formerBalances,
  isLive,
  documentCheck,
  notice,
  VAT_RATE,
  TENANCY_TYPES,
  REVIEW_BASES,
  REPAIRING,
  BREAK_PARTIES,
  termEnd,
  typeLabel,
};
