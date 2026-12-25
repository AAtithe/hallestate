// Finance: running the estate on the numbers.
//
// Four views, each worked out from the registers already kept, with the
// workings shown so a figure can be checked line by line:
//
//   netyield      each property's rent due and received over a period, its
//                 direct costs (repairs, planned maintenance jobs, Xero spend
//                 coded to it, its share of insurance), net income, and gross
//                 and net yield on the capital value. Worst first.
//   reversion     the agreed rental value (ERV) of each letting against the
//                 passing rent, ranked by pounds, with the earliest date the
//                 rent can move. This is the rent review programme by value.
//   budgetactual  budget lines by business line and month against actuals
//                 from rent receipts, grant payments, Xero, repairs and jobs,
//                 with variance and a full-year forecast.
//   cashforecast  13 weeks of expected receipts and payments from rent due
//                 dates, grant payments, open repairs, planned maintenance,
//                 insurance renewals and hand-entered lines, with the
//                 closing balance each week and the lowest point.
//
// Three registers of its own: valuations (ERV), budgets and cashLines.
// Money is integer pence throughout. Anything that is a guess (an estimate on
// a repair, last year's premium, a grant payment from the schedule) carries
// estimate: true so the screen can say so.

const core = require("./core");

// --------------------------------------------------------------------------
// Choices
// --------------------------------------------------------------------------

const BUSINESS_LINES = [
  ["lettings", "Lettings"],
  ["woodlands", "Woodlands"],
  ["orchards", "Orchards"],
  ["halecat", "Halecat"],
  ["grants", "Grants"],
  ["sporting", "Sporting"],
  ["overheads", "Estate overheads"],
];
const LINE_KEYS = BUSINESS_LINES.map((b) => b[0]);

const ERV_BASES = [
  ["comparables", "Comparables"],
  ["agent-opinion", "Agent's opinion"],
  ["indexation", "Indexation"],
];

const ACTUAL_SOURCES = [
  ["rent", "Rent received"],
  ["grants", "Grant payments received"],
  ["xero", "Xero bank lines"],
  ["repairs", "Repairs (completed, with cost)"],
  ["maintenance", "Planned maintenance jobs (done, with cost)"],
  ["none", "No actuals here"],
];

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const START_MONTHS = MONTH_NAMES.map((m, i) => [String(i + 1), m]);

const RECURS = [
  ["none", "Once"],
  ["weekly", "Weekly"],
  ["monthly", "Monthly"],
  ["quarterly", "Quarterly"],
];

const PERIOD_MONTHS = { monthly: 1, quarterly: 3, "half-yearly": 6, yearly: 12 };
const VAT_RATE = 0.2;
const REPAIR_DAYS = { emergency: 7, urgent: 7, routine: 28 };
const WEEKS = 13;
// An ERV this old is flagged: the market will have moved.
const ERV_STALE_MONTHS = 24;

// --------------------------------------------------------------------------
// Small helpers
// --------------------------------------------------------------------------

function addDays(iso, n) {
  return new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
}
function minDate(a, b) {
  if (!a) return b;
  if (!b) return a;
  return a < b ? a : b;
}
function maxDate(a, b) {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}
// Days from a to b counting both ends; 0 when they do not overlap.
function spanDays(a, b) {
  if (!a || !b || b < a) return 0;
  return core.daysBetween(a, b) + 1;
}
function pct(part, whole) {
  if (!whole) return null;
  return Math.round((part / whole) * 10000) / 100;
}
function gbp(pence) {
  const p = Number(pence) || 0;
  return (p < 0 ? "-£" : "£") + (Math.abs(p) / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function norm(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function label(list, v) {
  const o = list.find((x) => x[0] === v);
  return o ? o[1] : v || "Not set";
}
function live(list) {
  return list.filter((r) => !r.archived);
}
const money = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

// A register this deployment may not have (a module switched off) reads as empty.
async function loadSafe(ctx, name) {
  if (!ctx.registers || !ctx.registers[name]) return [];
  return ctx.load(name);
}

// Another module's helpers, if it is there.
function optional(name) {
  try {
    return require(`./${name}`);
  } catch {
    return null;
  }
}

// A tenancy still running (the same test as properties.js).
function isLiveTenancy(t, today) {
  if (t.archived) return false;
  if (t.status) return t.status !== "ended";
  return !(t.endDate && t.endDate < today);
}

// Which business line a property's income and costs belong to. A property
// can carry its own businessLine; otherwise sporting rights are sporting and
// everything else let is lettings.
function propertyLine(p) {
  if (!p) return "overheads";
  if (p.businessLine && LINE_KEYS.includes(p.businessLine)) return p.businessLine;
  return p.kind === "sporting" ? "sporting" : "lettings";
}

// Woodland grants pay the woodlands; the rest are grants income.
function grantLine(g) {
  if (!g) return "grants";
  if (g.businessLine && LINE_KEYS.includes(g.businessLine)) return g.businessLine;
  return g.scheme === "woodland" ? "woodlands" : "grants";
}

// --------------------------------------------------------------------------
// Periods
// --------------------------------------------------------------------------

// The period a report covers. basis:
//   12m    the 12 months to today (default)
//   apr5   the year to 5 April (the tax year); year = the year it ends in
//   mar31  the year to 31 March; year = the year it ends in
//   custom from and to
// A year not yet over runs to today, and yields are annualised.
function periodFor(q, today) {
  const basis = q.basis || "12m";
  const iso = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
  let from;
  let to;
  let yearEnd;
  if (basis === "12m") {
    to = today;
    from = addDays(core.addMonthsExact(today, -12), 1);
    yearEnd = to;
  } else if (basis === "apr5" || basis === "mar31") {
    const md = basis === "apr5" ? "04-05" : "03-31";
    const thisYear = Number(today.slice(0, 4));
    const year = Number(q.year) || (today.slice(5) <= md ? thisYear : thisYear + 1);
    if (year < 2000 || year > 2100) core.fail("Choose a year between 2000 and 2100.");
    yearEnd = `${year}-${md}`;
    from = addDays(core.addMonthsExact(yearEnd, -12), 1);
    to = minDate(yearEnd, today);
  } else if (basis === "custom") {
    if (!iso(q.from) || !iso(q.to)) core.fail("Enter a start and end date.");
    from = q.from;
    to = q.to;
    yearEnd = null;
  } else {
    core.fail("Choose the last 12 months, the year to 5 April or the year to 31 March.");
  }
  if (from > to) core.fail("The period starts after it ends.");
  const days = spanDays(from, to);
  // Days in a whole year for this period, so a full year's rent accrues to
  // exactly the yearly rent, leap years included.
  const yearDays = yearEnd ? spanDays(addDays(core.addMonthsExact(yearEnd, -12), 1), yearEnd) : 365;
  const fullYear = days === yearDays;
  return { basis, from, to, days, yearDays, partYear: !fullYear, annualise: yearDays / days };
}

// --------------------------------------------------------------------------
// Rent over a period
// --------------------------------------------------------------------------

// Rent earned by a tenancy between from and to: the yearly rent spread by
// day over the days it ran in the period (start and end dates count). This
// is accrual, so a tenancy that started or ended part way through counts
// only its share. Rent changes during the period are not on record, so the
// current rent is used for the whole period; that is said on screen.
function rentAccrued(t, from, to, yearDays) {
  const rent = money(t.rent);
  if (!rent) return { amount: 0, days: 0 };
  const start = maxDate(from, t.startDate || null);
  let end = to;
  const stops = require("./properties").rentEnds(t);
  if (stops) end = minDate(to, stops);
  else if (t.status === "ended") return { amount: 0, days: 0, unknownEnd: true };
  const days = spanDays(start, end);
  return { amount: Math.round((rent * days) / (yearDays || 365)), days };
}

// The amount of rent period k of a year (0-based), split so a year's periods
// add up to the yearly rent exactly (the same split as properties.js).
function periodAmount(rent, perYear, k) {
  const j = ((k % perYear) + perYear) % perYear;
  return Math.floor((rent * (j + 1)) / perYear) - Math.floor((rent * j) / perYear);
}

// Rent due dates (in advance) between from and to, with amounts. Counted
// from the start date, or 1 January of the year when there is none; none on
// or after the end date.
function rentDueDates(t, from, to) {
  if (!money(t.rent)) return [];
  const { rentOn, rentEnds } = require("./properties");
  const stops = rentEnds(t);
  const months = PERIOD_MONTHS[t.rentFrequency] || 1;
  const perYear = 12 / months;
  const anchor = t.startDate || `${from.slice(0, 4)}-01-01`;
  const monthsFrom = (Number(from.slice(0, 4)) - Number(anchor.slice(0, 4))) * 12 + (Number(from.slice(5, 7)) - Number(anchor.slice(5, 7)));
  let k = Math.max(0, Math.floor(monthsFrom / months) - 1);
  const out = [];
  for (let guard = 0; guard < 400; guard++, k++) {
    const d = core.addMonthsExact(anchor, k * months);
    if (d > to) break;
    if (stops && d >= stops) break;
    if (d < from) continue;
    out.push({ date: d, amount: periodAmount(rentOn(t, d), perYear, k) });
  }
  return out;
}

// --------------------------------------------------------------------------
// Insurance apportionment
// --------------------------------------------------------------------------

// A pounds figure on a line of the "sums insured" box: "£1,250,000", "450k",
// "1.2m". The largest figure on the line is the sum insured.
function sumOnLine(line) {
  let best = 0;
  const re = /£?\s*(\d[\d,]*(?:\.\d+)?)\s*(k|m)?\b/gi;
  let m;
  while ((m = re.exec(line))) {
    let v = Number(m[1].replace(/,/g, ""));
    if (!Number.isFinite(v)) continue;
    const unit = (m[2] || "").toLowerCase();
    if (unit === "k") v *= 1000;
    if (unit === "m") v *= 1000000;
    if (v > best) best = v;
  }
  return Math.round(best * 100);
}

// The properties a policy covers and each one's share of the premium. By sum
// insured when the policy's "sums insured" box gives a figure for every
// property it covers (one line per property, naming it); otherwise equally.
function policyShares(policy, props) {
  const covered = props.filter((p) => {
    const keys = [norm(p.id), norm(p.name)].filter(Boolean);
    return (policy.covers || []).some((c) => keys.includes(norm(c)));
  });
  if (!covered.length) return { method: "none", shares: new Map(), sums: new Map() };
  const lines = String(policy.sumsInsured || "").split(/\r?\n/).map((l) => ({ text: ` ${norm(l)} `, raw: l }));
  const sums = new Map();
  for (const p of covered) {
    const name = norm(p.name);
    const line = name ? lines.find((l) => l.text.includes(` ${name} `)) : null;
    const v = line ? sumOnLine(line.raw.replace(p.name, "")) : 0;
    if (v > 0) sums.set(p.id, v);
  }
  const shares = new Map();
  if (sums.size === covered.length) {
    const total = [...sums.values()].reduce((s, v) => s + v, 0);
    for (const p of covered) shares.set(p.id, sums.get(p.id) / total);
    return { method: "sum insured", shares, sums };
  }
  for (const p of covered) shares.set(p.id, 1 / covered.length);
  return { method: "equally", shares, sums };
}

// The premium falling in the period: the annual premium spread by day from
// the policy start (if after the period start) to the period end, or to the
// renewal date if the policy has lapsed. A current policy is taken to have
// run at this premium for the whole period before it, since the register
// keeps only the latest renewal.
function premiumInPeriod(policy, period, today) {
  const premium = money(policy.premium);
  if (!premium) return 0;
  const start = maxDate(period.from, policy.starts || null);
  const lapsed = policy.renewal && policy.renewal < today;
  const end = lapsed ? minDate(period.to, addDays(policy.renewal, -1)) : period.to;
  return Math.round((premium * spanDays(start, end)) / period.yearDays);
}

// --------------------------------------------------------------------------
// Net yield
// --------------------------------------------------------------------------

function parcelHa(p) {
  if (typeof p.areaHa === "number" && Number.isFinite(p.areaHa)) return p.areaHa;
  if (typeof p.hectaresStated === "number" && Number.isFinite(p.hectaresStated)) return p.hectaresStated;
  return 0;
}

const inPeriod = (d, period) => Boolean(d) && d >= period.from && d <= period.to;

// A Xero line's property, where it has been coded to one.
function xeroProperty(l, tenancyProp) {
  if (l.property) return l.property;
  if (l.matchReg === "properties" && l.matchId) return l.matchId;
  if (l.matchReg === "tenancies" && l.matchId) return tenancyProp.get(l.matchId) || null;
  return null;
}
// Money out of the bank, not ignored.
const isSpend = (l) => !l.archived && money(l.amount) < 0 && l.status !== "ignored";

async function loadAll(ctx) {
  const names = ["properties", "tenancies", "rentReceipts", "repairs", "workOrders", "maintenancePlans", "xeroLines", "policies", "parcels", "grants", "grantPayments", "obligations", "valuations", "budgets", "cashLines"];
  const lists = await Promise.all(names.map((n) => loadSafe(ctx, n)));
  return Object.fromEntries(names.map((n, i) => [n, lists[i]]));
}

function yieldRow(p, data, period, today, insuranceByProp) {
  const tens = data.tenancies.filter((t) => !t.archived && t.property === p.id);
  const tenIds = new Set(tens.map((t) => t.id));
  const workings = [];
  const warnings = [];

  let rentDue = 0;
  for (const t of tens) {
    const a = rentAccrued(t, period.from, period.to, period.yearDays);
    if (a.unknownEnd) warnings.push(`${t.tenant}: ended with no end date, so its rent is not counted.`);
    if (!a.amount) continue;
    rentDue += a.amount;
    const part = a.days < period.days ? `, ${a.days} of ${period.days} days` : "";
    workings.push({ kind: "rent", text: `Rent ${t.tenant}: ${gbp(t.rent)} a year${part}`, amount: a.amount });
  }
  const rentReceived = data.rentReceipts
    .filter((r) => !r.archived && tenIds.has(r.tenancy) && inPeriod(r.date, period))
    .reduce((s, r) => s + money(r.amount), 0);

  const costs = { repairs: 0, maintenance: 0, xero: 0, insurance: 0 };
  for (const r of data.repairs) {
    if (r.archived || r.property !== p.id || !(money(r.cost) > 0) || r.recharge) continue;
    const done = r.completed || (r.status === "done" ? r.reported : null);
    if (!inPeriod(done, period)) continue;
    costs.repairs += money(r.cost);
    workings.push({ kind: "repair", text: `Repair ${done}: ${r.title || r.id}`, amount: -money(r.cost) });
  }
  for (const j of data.workOrders) {
    if (j.archived || j.property !== p.id || j.status !== "done" || !(money(j.cost) > 0) || !inPeriod(j.done, period)) continue;
    costs.maintenance += money(j.cost);
    workings.push({ kind: "maintenance", text: `Job ${j.done}: ${j.title || j.id}`, amount: -money(j.cost) });
  }
  for (const l of data.xeroLines) {
    if (!isSpend(l) || !inPeriod(l.date, period) || l._property !== p.id) continue;
    costs.xero += -money(l.amount);
    workings.push({ kind: "xero", text: `Xero ${l.date}: ${l.contact || ""} ${l.reference || ""}`.trim(), amount: money(l.amount) });
  }
  for (const ins of insuranceByProp.get(p.id) || []) {
    costs.insurance += ins.amount;
    workings.push({ kind: "insurance", text: `Insurance ${ins.title}: ${Math.round(ins.share * 1000) / 10}% of ${gbp(ins.premiumInPeriod)}, ${ins.method}`, amount: -ins.amount, estimate: true });
  }
  const totalCosts = costs.repairs + costs.maintenance + costs.xero + costs.insurance;
  const netIncome = rentDue - totalCosts;
  const capitalValue = money(p.capitalValue) || null;
  const annualGross = Math.round(rentDue * period.annualise);
  const annualNet = Math.round(netIncome * period.annualise);
  if (!capitalValue) warnings.push("No capital value, so no yield. Add the value on the property.");

  // Rent per hectare: the passing rent of current tenancies over the land
  // linked to the property or its tenancies. A guide: a farm let with its
  // house reads high.
  const hectares = Math.round(data.parcels.filter((x) => !x.archived && (x.property === p.id || tenIds.has(x.tenancy))).reduce((s, x) => s + parcelHa(x), 0) * 100) / 100;
  const passing = tens.filter((t) => isLiveTenancy(t, today)).reduce((s, t) => s + money(t.rent), 0);

  return {
    property: p.id,
    name: p.name,
    kind: p.kind || null,
    businessLine: propertyLine(p),
    capitalValue,
    valuationDate: p.valuationDate || null,
    rentDue,
    rentReceived,
    collected: pct(rentReceived, rentDue),
    costs: { ...costs, total: totalCosts },
    netIncome,
    annualGross,
    annualNet,
    grossYield: capitalValue ? pct(annualGross, capitalValue) : null,
    netYield: capitalValue ? pct(annualNet, capitalValue) : null,
    hectares: hectares || null,
    passingRent: passing,
    rentPerHa: hectares > 0 && passing ? Math.round(passing / hectares) : null,
    toConfirm: Boolean(p.toConfirm),
    hasEstimate: costs.insurance > 0,
    workings,
    warnings,
  };
}

function rollUp(rows, keyOf, labelOf) {
  const map = new Map();
  for (const r of rows) {
    const k = keyOf(r) || "none";
    if (!map.has(k)) map.set(k, { key: k, label: labelOf(k), count: 0, rentDue: 0, rentReceived: 0, costs: 0, netIncome: 0, valued: 0, capitalValue: 0, valuedGross: 0, valuedNet: 0 });
    const g = map.get(k);
    g.count++;
    g.rentDue += r.rentDue;
    g.rentReceived += r.rentReceived;
    g.costs += r.costs.total;
    g.netIncome += r.netIncome;
    if (r.capitalValue) {
      g.valued++;
      g.capitalValue += r.capitalValue;
      g.valuedGross += r.annualGross;
      g.valuedNet += r.annualNet;
    }
  }
  // Yields only over the properties with a value, so a missing value does
  // not drag the figure down.
  return [...map.values()].map((g) => ({ ...g, grossYield: pct(g.valuedGross, g.capitalValue), netYield: pct(g.valuedNet, g.capitalValue) })).sort((a, b) => b.rentDue - a.rentDue);
}

async function netYield(ctx, q = {}) {
  const period = periodFor(q, ctx.today);
  const data = await loadAll(ctx);
  const props = live(data.properties);
  const tenancyProp = new Map(data.tenancies.map((t) => [t.id, t.property]));
  data.xeroLines = data.xeroLines.map((l) => ({ ...l, _property: xeroProperty(l, tenancyProp) }));

  // Insurance shares by property, and premium tied to no property.
  const insuranceByProp = new Map();
  const unallocated = [];
  for (const pol of live(data.policies)) {
    const inP = premiumInPeriod(pol, period, ctx.today);
    if (!inP) continue;
    const { method, shares } = policyShares(pol, props);
    if (method === "none") {
      unallocated.push({ id: pol.id, title: pol.title, amount: inP });
      continue;
    }
    // Shares are rounded per property; the last takes the remainder so the
    // parts add up to the premium.
    const entries = [...shares];
    let left = inP;
    entries.forEach(([pid, share], i) => {
      const amount = i === entries.length - 1 ? left : Math.round(inP * share);
      left -= amount;
      if (!insuranceByProp.has(pid)) insuranceByProp.set(pid, []);
      insuranceByProp.get(pid).push({ id: pol.id, title: pol.title, share, method, premiumInPeriod: inP, amount });
    });
  }

  const rows = props.map((p) => yieldRow(p, data, period, ctx.today, insuranceByProp));
  // Worst first: lowest net yield; those with no value after, lowest net income first.
  rows.sort((a, b) => {
    if (a.netYield !== null && b.netYield !== null) return a.netYield - b.netYield;
    if (a.netYield !== null) return -1;
    if (b.netYield !== null) return 1;
    return a.netIncome - b.netIncome;
  });
  rows.forEach((r, i) => (r.rank = i + 1));

  const uncodedLines = data.xeroLines.filter((l) => isSpend(l) && inPeriod(l.date, period) && !l._property);
  const uncoded = {
    count: uncodedLines.length,
    amount: uncodedLines.reduce((s, l) => s - money(l.amount), 0),
    lines: uncodedLines.sort((a, b) => money(a.amount) - money(b.amount)).slice(0, 25).map((l) => ({ id: l.id, date: l.date, contact: l.contact || "", reference: l.reference || "", amount: money(l.amount) })),
  };
  const sum = (k) => rows.reduce((s, r) => s + (typeof k === "function" ? k(r) : r[k]), 0);
  const valued = rows.filter((r) => r.capitalValue);
  const capital = valued.reduce((s, r) => s + r.capitalValue, 0);
  const totals = {
    properties: rows.length,
    valued: valued.length,
    rentDue: sum("rentDue"),
    rentReceived: sum("rentReceived"),
    costs: sum((r) => r.costs.total),
    netIncome: sum("netIncome"),
    capitalValue: capital,
    grossYield: pct(valued.reduce((s, r) => s + r.annualGross, 0), capital),
    netYield: pct(valued.reduce((s, r) => s + r.annualNet, 0), capital),
    insuranceUnallocated: unallocated.reduce((s, u) => s + u.amount, 0),
  };
  return {
    today: ctx.today,
    period,
    rows,
    totals,
    byBusinessLine: rollUp(rows, (r) => r.businessLine, (k) => label(BUSINESS_LINES, k)),
    byKind: rollUp(rows, (r) => r.kind, (k) => (k === "none" ? "Not set" : k.charAt(0).toUpperCase() + k.slice(1))),
    uncoded,
    insuranceUnallocated: unallocated,
    notes: [
      "Rent due is the yearly rent at today's figure spread by day over the days each tenancy ran in the period.",
      "Insurance is the annual premium spread by day and shared between the properties a policy names: by sum insured where the policy gives one for every property, otherwise equally. It is an estimate.",
      "Repairs count when completed, planned jobs when done, and recharged repairs not at all. Xero spend counts where the line is coded to a property.",
      period.partYear ? "Part of a year: yields are annualised from the days in the period." : null,
    ].filter(Boolean),
  };
}

function yieldCsv(report) {
  const pounds = (p) => (p === null || p === undefined ? "" : (p / 100).toFixed(2));
  const header = ["rank", "property", "kind", "business_line", "capital_value", "rent_due", "rent_received", "repairs", "maintenance", "xero_costs", "insurance_estimate", "total_costs", "net_income", "gross_yield_pct", "net_yield_pct", "hectares", "rent_per_ha"];
  const rows = report.rows.map((r) => [
    r.rank, r.name, r.kind, r.businessLine, pounds(r.capitalValue), pounds(r.rentDue), pounds(r.rentReceived), pounds(r.costs.repairs), pounds(r.costs.maintenance),
    pounds(r.costs.xero), pounds(r.costs.insurance), pounds(r.costs.total), pounds(r.netIncome), r.grossYield, r.netYield, r.hectares, pounds(r.rentPerHa),
  ]);
  return [header, ...rows].map((row) => row.map(core.csvCell).join(",")).join("\r\n") + "\r\n";
}

// --------------------------------------------------------------------------
// Reversion
// --------------------------------------------------------------------------

// The latest valuation of each tenancy.
function latestValuations(vals) {
  const out = new Map();
  for (const v of live(vals)) {
    const cur = out.get(v.tenancy);
    if (!cur || String(v.date || "") > String(cur.date || "")) out.set(v.tenancy, v);
  }
  return out;
}

// The earliest date the rent can move: the rent review rules for the
// tenancy type where they give one, then the lease's next review, then the
// review date recorded, then the end of the term.
function moveDate(t, today) {
  const RR = optional("rentreview");
  if (RR && RR.eligibility) {
    try {
      const e = RR.eligibility(t, today);
      if (e && e.earliestStart) return { date: e.earliestStart, from: "rent review rules" };
    } catch {
      // fall through to the dates on the tenancy
    }
  }
  const L = optional("leases");
  if (L && L.nextReview) {
    try {
      const d = L.nextReview(t, today);
      if (d) return { date: d, from: "lease review" };
    } catch {
      // fall through
    }
  }
  if (t.reviewDate) return { date: t.reviewDate, from: "review date" };
  if (t.endDate) return { date: t.endDate, from: "lease end" };
  return { date: null, from: null };
}

function monthsSince(date, today) {
  if (!date) return null;
  return (Number(today.slice(0, 4)) - Number(date.slice(0, 4))) * 12 + (Number(today.slice(5, 7)) - Number(date.slice(5, 7)));
}

async function reversion(ctx) {
  const [tens, props, vals] = await Promise.all([loadSafe(ctx, "tenancies"), loadSafe(ctx, "properties"), loadSafe(ctx, "valuations")]);
  const names = new Map(props.map((p) => [p.id, p.name]));
  const latest = latestValuations(vals);
  const rows = [];
  const missing = [];
  for (const t of tens) {
    if (!isLiveTenancy(t, ctx.today) || t.tenancyType === "family-use") continue;
    const v = latest.get(t.id);
    if (!v) {
      if (money(t.rent) > 0) missing.push({ id: t.id, tenant: t.tenant, property: t.property, propertyName: names.get(t.property) || t.property, rent: money(t.rent) });
      continue;
    }
    const rent = money(t.rent);
    const erv = money(v.erv);
    const mv = moveDate(t, ctx.today);
    const age = monthsSince(v.date, ctx.today);
    rows.push({
      id: t.id,
      valuation: v.id,
      tenant: t.tenant,
      property: t.property,
      propertyName: names.get(t.property) || t.property,
      tenancyType: t.tenancyType || null,
      rent,
      erv,
      reversion: erv - rent,
      reversionPct: pct(erv - rent, rent),
      basis: v.basis || null,
      basisLabel: label(ERV_BASES, v.basis),
      valuer: v.valuer || null,
      date: v.date || null,
      stale: age !== null && age > ERV_STALE_MONTHS,
      moveDate: mv.date,
      moveFrom: mv.from,
      toConfirm: Boolean(v.toConfirm || t.toConfirm),
    });
  }
  rows.sort((a, b) => b.reversion - a.reversion || String(a.moveDate || "9999").localeCompare(String(b.moveDate || "9999")));
  const horizon = core.addMonthsExact(ctx.today, 12);
  const up = rows.filter((r) => r.reversion > 0);
  return {
    today: ctx.today,
    rows,
    missing: missing.sort((a, b) => b.rent - a.rent),
    totals: {
      count: rows.length,
      rent: rows.reduce((s, r) => s + r.rent, 0),
      erv: rows.reduce((s, r) => s + r.erv, 0),
      reversion: up.reduce((s, r) => s + r.reversion, 0),
      overRented: rows.filter((r) => r.reversion < 0).reduce((s, r) => s + r.reversion, 0),
      within12Months: up.filter((r) => r.moveDate && r.moveDate <= horizon).reduce((s, r) => s + r.reversion, 0),
      noErv: missing.length,
      stale: rows.filter((r) => r.stale).length,
    },
  };
}

// --------------------------------------------------------------------------
// Budgets
// --------------------------------------------------------------------------

const MONTH_KEYS = Array.from({ length: 12 }, (_, i) => `m${i + 1}`);

// The twelve calendar months ("YYYY-MM") of a budget line.
function budgetMonths(year, startMonth) {
  const sm = Number(startMonth) || 4;
  return Array.from({ length: 12 }, (_, i) => {
    const t = (sm - 1 + i);
    return `${Number(year) + Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
  });
}
function monthLabel(ym) {
  return `${MONTH_NAMES[Number(ym.slice(5, 7)) - 1]} ${ym.slice(2, 4)}`;
}

// Words to look for in a Xero line, from a budget line's "Xero match" box.
function matchTerms(s) {
  return String(s || "").split(/[,;\n]/).map(norm).filter(Boolean);
}

// Monthly actuals for one budget line. Income lines take money in, cost
// lines money out; each source only counts what belongs to the line's
// business line.
function actualsFor(b, months, data) {
  const idx = new Map(months.map((m, i) => [m, i]));
  const out = Array(12).fill(0);
  const add = (date, amount) => {
    if (!date) return;
    const i = idx.get(date.slice(0, 7));
    if (i !== undefined) out[i] += amount;
  };
  const propLine = (id) => propertyLine(data.propById.get(id));
  const income = b.kind === "income";
  switch (b.actualFrom) {
    case "rent":
      if (!income) break;
      for (const r of data.rentReceipts) {
        if (r.archived) continue;
        const t = data.tenById.get(r.tenancy);
        if (t && propLine(t.property) === b.businessLine) add(r.date, money(r.amount));
      }
      break;
    case "grants":
      if (!income) break;
      for (const p of data.grantPayments) {
        if (p.archived || p.kind !== "received") continue;
        if (grantLine(data.grantById.get(p.grant)) === b.businessLine) add(p.date, money(p.amount));
      }
      break;
    case "xero": {
      const terms = matchTerms(b.xeroMatch);
      for (const l of data.xeroLines) {
        if (l.archived || l.status === "ignored") continue;
        const amt = money(l.amount);
        if (income ? amt <= 0 : amt >= 0) continue;
        // Receipts already turned into rent or grant payments are counted there.
        if (income && l.status === "matched" && ["tenancies", "grants"].includes(l.matchReg)) continue;
        if (l.businessLine && l.businessLine !== b.businessLine) continue;
        const text = ` ${norm(`${l.account || ""} ${l.contact || ""} ${l.reference || ""} ${l.category || ""}`)} `;
        const hit = terms.length ? terms.some((w) => text.includes(` ${w} `)) : Boolean(l.businessLine);
        if (hit) add(l.date, Math.abs(amt));
      }
      break;
    }
    case "repairs":
      if (income) break;
      for (const r of data.repairs) {
        if (r.archived || r.recharge || !(money(r.cost) > 0) || !r.completed) continue;
        if (propLine(r.property) === b.businessLine) add(r.completed, money(r.cost));
      }
      break;
    case "maintenance":
      if (income) break;
      for (const j of data.workOrders) {
        if (j.archived || j.status !== "done" || !(money(j.cost) > 0)) continue;
        const line = j.property ? propLine(j.property) : "overheads";
        if (line === b.businessLine) add(j.done, money(j.cost));
      }
      break;
    default:
  }
  return out;
}

// The budget years on record, and the one that holds today.
function budgetYears(budgets, today) {
  const ym = today.slice(0, 7);
  const years = [...new Set(budgets.map((b) => Number(b.year)).filter(Boolean))].sort((a, b) => a - b);
  const current = budgets.find((b) => {
    const m = budgetMonths(b.year, b.startMonth);
    return m[0] <= ym && ym <= m[11];
  });
  return { years, current: current ? Number(current.year) : null };
}

async function budgetActual(ctx, q = {}) {
  const data = await loadAll(ctx);
  const budgets = live(data.budgets);
  const { years, current } = budgetYears(budgets, ctx.today);
  const year = Number(q.year) || current || (years.length ? years[years.length - 1] : Number(ctx.today.slice(0, 4)));
  const lines = budgets.filter((b) => Number(b.year) === year);
  data.propById = new Map(data.properties.map((p) => [p.id, p]));
  data.tenById = new Map(data.tenancies.map((t) => [t.id, t]));
  data.grantById = new Map(data.grants.map((g) => [g.id, g]));
  const thisMonth = ctx.today.slice(0, 7);
  const warnings = [];

  // Two lines in the same business line taking actuals from the same place
  // would count the same money twice.
  const seen = new Map();
  for (const b of lines) {
    if (b.actualFrom === "none" || !b.actualFrom) continue;
    const key = `${b.businessLine}|${b.kind}|${b.actualFrom}|${matchTerms(b.xeroMatch).join(",")}`;
    if (seen.has(key)) warnings.push(`"${b.category}" and "${seen.get(key)}" both take ${label(ACTUAL_SOURCES, b.actualFrom).toLowerCase()} for ${label(BUSINESS_LINES, b.businessLine)}, so actuals are counted twice. Give each a different Xero match, or set one to no actuals.`);
    else seen.set(key, b.category);
  }

  const rows = lines.map((b) => {
    const months = budgetMonths(b.year, b.startMonth);
    const budget = MONTH_KEYS.map((k) => money(b[k]));
    const actualAll = b.actualFrom && b.actualFrom !== "none" ? actualsFor(b, months, data) : Array(12).fill(0);
    // A month is closed once it has ended; this month and later are budget.
    const closed = months.map((m) => m < thisMonth);
    const actual = actualAll.map((v, i) => (closed[i] ? v : null));
    const ytdBudget = budget.reduce((s, v, i) => s + (closed[i] ? v : 0), 0);
    const ytdActual = actualAll.reduce((s, v, i) => s + (closed[i] ? v : 0), 0);
    const variance = ytdActual - ytdBudget;
    const forecast = budget.reduce((s, v, i) => s + (closed[i] ? actualAll[i] : v), 0);
    const fullYear = budget.reduce((s, v) => s + v, 0);
    return {
      id: b.id,
      category: b.category,
      businessLine: b.businessLine,
      kind: b.kind,
      actualFrom: b.actualFrom || "none",
      actualLabel: label(ACTUAL_SOURCES, b.actualFrom || "none"),
      months,
      budget,
      actual,
      thisMonthActual: actualAll[months.indexOf(thisMonth)] ?? null,
      monthVariance: budget.map((v, i) => (closed[i] ? actualAll[i] - v : null)),
      ytdBudget,
      ytdActual,
      variance,
      favourable: b.kind === "income" ? variance >= 0 : variance <= 0,
      fullYear,
      forecast,
      forecastVariance: forecast - fullYear,
      toConfirm: Boolean(b.toConfirm),
    };
  });

  // Totals by business line: income less costs, per month and in total.
  const groups = BUSINESS_LINES.map(([key, lbl]) => {
    const mine = rows.filter((r) => r.businessLine === key);
    if (!mine.length) return null;
    const sign = (r) => (r.kind === "income" ? 1 : -1);
    const monthSum = (pick) => Array.from({ length: 12 }, (_, i) => mine.reduce((s, r) => s + sign(r) * (pick(r, i) || 0), 0));
    const total = (k) => mine.reduce((s, r) => s + sign(r) * r[k], 0);
    return {
      key,
      label: lbl,
      lines: mine.length,
      budget: monthSum((r, i) => r.budget[i]),
      actual: monthSum((r, i) => r.actual[i]),
      ytdBudget: total("ytdBudget"),
      ytdActual: total("ytdActual"),
      variance: total("ytdActual") - total("ytdBudget"),
      fullYear: total("fullYear"),
      forecast: total("forecast"),
    };
  }).filter(Boolean);

  const net = (k) => groups.reduce((s, g) => s + g[k], 0);
  return {
    today: ctx.today,
    year,
    years,
    months: rows.length ? rows[0].months : budgetMonths(year, 4),
    monthLabels: (rows.length ? rows[0].months : budgetMonths(year, 4)).map(monthLabel),
    rows,
    groups,
    totals: { ytdBudget: net("ytdBudget"), ytdActual: net("ytdActual"), variance: net("variance"), fullYear: net("fullYear"), forecast: net("forecast") },
    warnings,
    notes: ["Closed months show actuals; this month and later show budget. Forecast is actuals to date plus budget for the months left.", "Totals are net: income less costs."],
  };
}

// --------------------------------------------------------------------------
// 13-week cash forecast
// --------------------------------------------------------------------------

// The dates a hand-entered line falls on between from and to.
function lineDates(l, from, to) {
  if (!l.date) return [];
  const until = minDate(to, l.until || null);
  const step = l.recurs || "none";
  if (step === "none") return l.date >= from && l.date <= to ? [l.date] : [];
  const out = [];
  for (let k = 0; k < 600; k++) {
    const d = step === "weekly" ? addDays(l.date, 7 * k) : core.addMonthsExact(l.date, (step === "quarterly" ? 3 : 1) * k);
    if (d > until) break;
    if (d >= from) out.push(d);
  }
  return out;
}

// Every expected movement of cash between from and to.
function cashItems(data, from, to, today) {
  const items = [];
  const props = new Map(data.properties.map((p) => [p.id, p.name]));
  const push = (date, amount, kind, text, extra = {}) => items.push({ date, amount, kind, text, ...extra });

  // Rent on its due dates, with VAT where charged. Arrears are not assumed to
  // come in.
  for (const t of data.tenancies) {
    if (!isLiveTenancy(t, today) || t.tenancyType === "family-use" || !(money(t.rent) > 0)) continue;
    for (const d of rentDueDates(t, from, to)) {
      const vat = t.vatOnRent ? Math.round(d.amount * VAT_RATE) : 0;
      push(d.date, d.amount + vat, "rent", `Rent ${t.tenant}, ${props.get(t.property) || t.property}${vat ? " (with VAT)" : ""}`, { ref: { reg: "tenancies", id: t.id } });
    }
  }

  // Grant payments expected and not yet in. Grants with nothing expected on
  // record use their payment schedule, as an estimate.
  const G = optional("grants");
  const payments = live(data.grantPayments);
  for (const g of live(data.grants)) {
    if (!["active", "pending"].includes(g.status)) continue;
    const mine = payments.filter((p) => p.grant === g.id);
    const received = mine.filter((p) => p.kind === "received");
    const expected = mine.filter((p) => p.kind === "expected");
    const paid = (p) => received.some((r) => (p.year && r.year === p.year) || Math.abs(core.daysBetween(r.date, p.date)) <= 45);
    if (expected.length) {
      for (const p of expected) if (p.date >= from && p.date <= to && !paid(p)) push(p.date, money(p.amount), "grant", `Grant ${g.title}`, { ref: { reg: "grants", id: g.id } });
    } else if (G && G.helpers && G.helpers.schedule) {
      for (const s of G.helpers.schedule(g)) {
        if (s.date >= from && s.date <= to && !paid(s)) push(s.date, s.amount, "grant", `Grant ${g.title}, from the schedule`, { ref: { reg: "grants", id: g.id }, estimate: true });
      }
    }
    if (g.nextClaimDue && g.nextClaimDue >= from && g.nextClaimDue <= to) push(g.nextClaimDue, 0, "claim", `Claim due: ${g.title}`, { ref: { reg: "grants", id: g.id } });
  }

  // Open repairs with a cost on them, paid when they should be finished.
  for (const r of data.repairs) {
    if (r.archived || !["open", "in-progress"].includes(r.status || "open") || !(money(r.cost) > 0)) continue;
    const due = r.reported ? addDays(r.reported, REPAIR_DAYS[r.priority] || 28) : from;
    const date = maxDate(due, from);
    if (date <= to) push(date, -money(r.cost), "repair", `Repair: ${r.title || r.id}, ${props.get(r.property) || ""}`.replace(/, $/, ""), { ref: { reg: "repairs", id: r.id }, estimate: true });
  }

  // Planned maintenance at its estimated cost on each due date; one-off jobs
  // with a cost on their booked or due date.
  const M = optional("maintenance");
  for (const p of data.maintenancePlans) {
    if (p.archived || p.active === "no" || !(money(p.estimatedCost) > 0) || !M) continue;
    for (const o of M.occurrences(p, from, to)) {
      if (!o.done) push(o.date, -money(p.estimatedCost), "maintenance", `${p.title}${p.property ? `, ${props.get(p.property) || ""}` : ""}`, { ref: { reg: "maintenancePlans", id: p.id }, estimate: true });
    }
  }
  for (const j of data.workOrders) {
    if (j.archived || j.plan || !["planned", "booked"].includes(j.status || "planned") || !(money(j.cost) > 0)) continue;
    const date = maxDate(j.bookedFor || j.due || from, from);
    if (date <= to) push(date, -money(j.cost), "maintenance", `Job: ${j.title}`, { ref: { reg: "workOrders", id: j.id }, estimate: true });
  }

  // Insurance renewals at last year's premium.
  for (const pol of live(data.policies)) {
    if (!(money(pol.premium) > 0) || !pol.renewal || pol.renewal < from || pol.renewal > to) continue;
    push(pol.renewal, -money(pol.premium), "insurance", `Insurance renewal: ${pol.title}, at last year's premium`, { ref: { reg: "policies", id: pol.id }, estimate: true });
  }

  // Obligations with an amount, where the register has one.
  for (const o of data.obligations) {
    if (o.archived || o.status === "done" || !(money(o.amount) > 0) || !o.due || o.due < from || o.due > to) continue;
    push(o.due, -money(o.amount), "obligation", o.title, { ref: { reg: "obligations", id: o.id } });
  }

  // Lines typed in by hand.
  for (const l of data.cashLines) {
    if (l.archived || l.isBalance) continue;
    for (const d of lineDates(l, from, to)) push(d, money(l.amount), "manual", l.description || "Cash line", { ref: { reg: "cashLines", id: l.id }, estimate: Boolean(l.estimate) });
  }
  return items.sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
}

// The opening balance: the latest bank balance entered on or before the first day.
function openingBalance(cashLines, from) {
  const balances = live(cashLines).filter((l) => l.isBalance && l.date && l.date <= from).sort((a, b) => b.date.localeCompare(a.date) || String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  return balances.length ? { amount: money(balances[0].amount), date: balances[0].date, id: balances[0].id } : null;
}

async function cashForecast(ctx, q = {}) {
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(q.from || "")) ? q.from : ctx.today;
  const to = addDays(from, WEEKS * 7 - 1);
  const data = await loadAll(ctx);
  const opening = openingBalance(data.cashLines, from);
  const items = cashItems(data, from, to, ctx.today);
  const weeks = [];
  let balance = opening ? opening.amount : 0;
  for (let w = 0; w < WEEKS; w++) {
    const start = addDays(from, 7 * w);
    const end = addDays(start, 6);
    const mine = items.filter((i) => i.date >= start && i.date <= end);
    const receipts = mine.filter((i) => i.amount > 0).reduce((s, i) => s + i.amount, 0);
    const payments = mine.filter((i) => i.amount < 0).reduce((s, i) => s + i.amount, 0);
    const byKind = {};
    for (const i of mine) byKind[i.kind] = (byKind[i.kind] || 0) + i.amount;
    const openingW = balance;
    balance += receipts + payments;
    weeks.push({ week: w + 1, start, end, opening: openingW, receipts, payments, net: receipts + payments, closing: balance, byKind, estimate: mine.some((i) => i.estimate && i.amount), items: mine });
  }
  let lowest = 0;
  weeks.forEach((w, i) => {
    if (w.closing < weeks[lowest].closing) lowest = i;
  });
  weeks[lowest].lowest = true;
  const warnings = [];
  if (!opening) warnings.push("No bank balance entered, so the forecast starts from nil. Add a cash line marked as the bank balance.");
  else if (core.daysBetween(opening.date, from) > 14) warnings.push(`The bank balance was entered on ${opening.date}, more than two weeks ago. Enter this week's balance.`);
  if (weeks[lowest].closing < 0) warnings.push(`Cash goes below nil in the week of ${weeks[lowest].start}: ${gbp(weeks[lowest].closing)}.`);
  return {
    today: ctx.today,
    from,
    to,
    opening,
    weeks,
    lowest: { week: weeks[lowest].week, start: weeks[lowest].start, closing: weeks[lowest].closing },
    totals: {
      receipts: weeks.reduce((s, w) => s + w.receipts, 0),
      payments: weeks.reduce((s, w) => s + w.payments, 0),
      closing: weeks[weeks.length - 1].closing,
      estimated: items.filter((i) => i.estimate).reduce((s, i) => s + i.amount, 0),
    },
    warnings,
    notes: [
      "Rent is counted on its due date at the current rent, with VAT where charged. Arrears are not assumed to come in.",
      "Estimates: repairs at the cost entered, planned maintenance at its estimated cost, insurance at last year's premium, grant payments from the schedule where none are expected on record.",
      "VAT returns, wages and loan payments are not in the registers: add them as cash lines.",
    ],
  };
}

// --------------------------------------------------------------------------
// Registers
// --------------------------------------------------------------------------

async function deriveValuation(v, ctx) {
  const t = (await loadSafe(ctx, "tenancies")).find((x) => x.id === v.tenancy);
  const rent = t ? money(t.rent) : null;
  const flags = [];
  const warnings = [];
  if (v.toConfirm) flags.push("To confirm");
  const age = monthsSince(v.date, ctx.today);
  if (age !== null && age > ERV_STALE_MONTHS) {
    flags.push("Over 2 years old");
    warnings.push(`This ERV is from ${v.date}. Ask the agent for a fresh opinion before the next review.`);
  }
  if (!t) warnings.push("The tenancy for this valuation was not found.");
  return { passingRent: rent, reversion: rent === null ? null : money(v.erv) - rent, _warnings: warnings, _flag: flags.join(", ") || undefined };
}

const valuations = {
  name: "valuations",
  label: "Rental values",
  singular: "Rental value",
  prefix: "VA",
  tab: false,
  help: "The estimated rental value (ERV) of a letting, from comparables, an agent's opinion or indexation. Reversion is the ERV less the rent passing.",
  columns: ["tenancy", "erv", "reversion", "basis", "date"],
  title: (r) => `ERV ${gbp(r.erv)}${r.date ? ` on ${r.date}` : ""}`,
  fields: [
    { key: "tenancy", label: "Tenancy or lease", type: "ref", ref: "tenancies", required: true },
    { key: "erv", label: "ERV a year", type: "money", required: true, help: "The rent the letting would fetch now on the open market, a year." },
    { key: "basis", label: "Basis", type: "select", options: ERV_BASES, required: true },
    { key: "valuer", label: "Valuer", type: "text", placeholder: "Agent or surveyor" },
    { key: "date", label: "Date", type: "date", required: true },
    { key: "evidence", label: "Evidence", type: "textarea", help: "Comparables, the index used, or the agent's letter." },
    { key: "documentUrl", label: "Document", type: "url" },
    { key: "toConfirm", label: "To confirm", type: "bool", help: "Loaded from an old document; someone still has to check it." },
    { key: "passingRent", label: "Rent passing", type: "money", computed: true },
    { key: "reversion", label: "Reversion", type: "money", computed: true },
  ],
  derive: deriveValuation,
  validate: (v) => {
    if (v.erv !== null && v.erv <= 0) core.fail("The ERV must be more than nothing.");
  },
};

const budgets = {
  name: "budgets",
  label: "Budgets",
  singular: "Budget line",
  prefix: "BU",
  tab: false,
  help: "One line per business line and category, with the budget for each month. Month 1 is the month the budget year starts.",
  columns: ["year", "businessLine", "kind", "category", "total"],
  title: (r) => `${r.year} ${label(BUSINESS_LINES, r.businessLine)}: ${r.category}`,
  fields: [
    { key: "year", label: "Budget year", type: "number", required: true, min: 2000, max: 2100, help: "The year the budget year starts in." },
    { key: "startMonth", label: "Year starts in", type: "select", options: START_MONTHS, default: "4", help: "April for a year to 5 April or 31 March." },
    { key: "businessLine", label: "Business line", type: "select", options: BUSINESS_LINES, required: true },
    { key: "kind", label: "Income or cost", type: "select", options: [["income", "Income"], ["cost", "Cost"]], required: true },
    { key: "category", label: "Category", type: "text", required: true, placeholder: "Rent, repairs, insurance, timber sales" },
    { key: "actualFrom", label: "Actuals from", type: "select", options: ACTUAL_SOURCES, default: "none" },
    { key: "xeroMatch", label: "Xero match", type: "text", help: "For actuals from Xero: words to find in the Xero account, contact or reference, separated by commas." },
    ...MONTH_KEYS.map((k, i) => ({ key: k, label: `Month ${i + 1}`, type: "money", group: "Months" })),
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Other" },
    { key: "remarks", label: "Notes", type: "textarea", group: "Other" },
    { key: "total", label: "Year", type: "money", computed: true },
  ],
  derive: (b) => ({ total: MONTH_KEYS.reduce((s, k) => s + money(b[k]), 0), _flag: b.toConfirm ? "To confirm" : undefined }),
  validate: (b) => {
    if (b.actualFrom === "rent" && b.kind === "cost") core.fail("Rent received can only be the actuals of an income line.");
    if (b.actualFrom === "grants" && b.kind === "cost") core.fail("Grant payments can only be the actuals of an income line.");
    if ((b.actualFrom === "repairs" || b.actualFrom === "maintenance") && b.kind === "income") core.fail("Repairs and maintenance can only be the actuals of a cost line.");
  },
};

const cashLines = {
  name: "cashLines",
  label: "Cash lines",
  singular: "Cash line",
  prefix: "CF",
  tab: false,
  help: "Money in or out the registers do not know about (wages, VAT, loan payments, a timber sale), and the bank balance each week. Money out is negative.",
  columns: ["date", "description", "amount", "recurs"],
  title: (r) => `${r.isBalance ? "Bank balance" : r.description || "Cash line"} ${gbp(r.amount)} on ${r.date}`,
  fields: [
    { key: "date", label: "Date", type: "date", required: true, help: "For a repeating line, the first date." },
    { key: "amount", label: "Amount", type: "money", negative: true, required: true, help: "Money in is positive, money out negative, e.g. -4500.00." },
    { key: "description", label: "What", type: "text", placeholder: "Wages, VAT quarter, loan" },
    { key: "isBalance", label: "This is the bank balance", type: "bool", help: "The balance in the bank on this date. The latest one on or before the first day starts the forecast." },
    { key: "recurs", label: "Repeats", type: "select", options: RECURS, default: "none" },
    { key: "until", label: "Repeats until", type: "date" },
    { key: "businessLine", label: "Business line", type: "select", options: BUSINESS_LINES },
    { key: "estimate", label: "Estimate", type: "bool" },
  ],
  validate: (l) => {
    if (l.isBalance && l.recurs && l.recurs !== "none") core.fail("A bank balance does not repeat.");
    if (l.until && l.date && l.until < l.date) core.fail("The line stops before it starts.");
  },
};

// --------------------------------------------------------------------------
// Routes, overview, calendar, digest
// --------------------------------------------------------------------------

const routes = {
  // /api/estate?r=netyield&basis=12m|apr5|mar31|custom&year=2026&from=&to=
  "GET netyield": async ({ q, ctx }) => netYield(ctx, q),

  "GET netyieldcsv": async ({ res, q, ctx }) => {
    const report = await netYield(ctx, q);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="estate-net-yield-${report.period.from}-to-${report.period.to}.csv"`);
    res.status(200).end("\ufeff" + yieldCsv(report));
    return undefined;
  },

  "GET reversion": async ({ ctx }) => reversion(ctx),

  // /api/estate?r=budgetactual&year=2026
  "GET budgetactual": async ({ q, ctx }) => budgetActual(ctx, q),

  // /api/estate?r=cashforecast&from=YYYY-MM-DD
  "GET cashforecast": async ({ q, ctx }) => cashForecast(ctx, q),
};

async function safely(fn) {
  try {
    return await fn();
  } catch (err) {
    console.error("Finance figure failed", err);
    return null;
  }
}

async function summary(ctx) {
  const [y, r, c, b] = await Promise.all([
    safely(() => netYield(ctx, {})),
    safely(() => reversion(ctx)),
    safely(() => cashForecast(ctx, {})),
    safely(() => budgetActual(ctx, {})),
  ]);
  return {
    grossYield: y ? y.totals.grossYield : null,
    netYield: y ? y.totals.netYield : null,
    netIncome: y ? y.totals.netIncome : null,
    valued: y ? y.totals.valued : 0,
    properties: y ? y.totals.properties : 0,
    uncodedSpend: y ? y.uncoded.amount : 0,
    uncodedLines: y ? y.uncoded.count : 0,
    worst: y ? y.rows.filter((x) => x.netYield !== null).slice(0, 3).map((x) => ({ name: x.name, netYield: x.netYield })) : [],
    reversion: r ? r.totals.reversion : 0,
    reversionWithin12Months: r ? r.totals.within12Months : 0,
    noErv: r ? r.totals.noErv : 0,
    cashLowest: c ? c.lowest.closing : null,
    cashLowestWeek: c ? c.lowest.start : null,
    cashClosing: c ? c.totals.closing : null,
    cashOpeningDate: c && c.opening ? c.opening.date : null,
    budgetYear: b ? b.year : null,
    budgetVariance: b && b.rows.length ? b.totals.variance : null,
    budgetForecast: b && b.rows.length ? b.totals.forecast : null,
    budgetFullYear: b && b.rows.length ? b.totals.fullYear : null,
  };
}

async function obligations(ctx) {
  const c = await safely(() => cashForecast(ctx, {}));
  const out = [];
  if (c && c.lowest.closing < 0) {
    out.push({ date: c.lowest.start, title: `Cash forecast below nil: ${gbp(c.lowest.closing)}`, kind: "finance", note: "Open Finance, Cash to see what drives it." });
  }
  if (c && c.opening && core.daysBetween(c.opening.date, ctx.today) > 14) {
    out.push({ date: addDays(c.opening.date, 14), title: "Enter this week's bank balance for the cash forecast", kind: "finance" });
  }
  return out;
}

async function digest(ctx) {
  const s = await summary(ctx);
  const lines = [];
  if (s.cashLowest !== null) lines.push(`Cash: lowest point in 13 weeks ${gbp(s.cashLowest)} in the week of ${s.cashLowestWeek}.`);
  if (s.budgetVariance !== null) lines.push(`Budget ${s.budgetYear}: ${s.budgetVariance >= 0 ? "ahead" : "behind"} by ${gbp(Math.abs(s.budgetVariance))} to date, forecast ${gbp(s.budgetForecast)} against ${gbp(s.budgetFullYear)}.`);
  if (s.reversion) lines.push(`Reversion: ${gbp(s.reversion)} a year above passing rents, ${gbp(s.reversionWithin12Months)} of it can move within 12 months.`);
  if (s.uncodedLines) lines.push(`${s.uncodedLines} Xero payment${s.uncodedLines === 1 ? "" : "s"} (${gbp(s.uncodedSpend)}) not coded to a property.`);
  return lines;
}

module.exports = {
  area: "estate",
  registers: [valuations, budgets, cashLines],
  routes,
  summary,
  obligations,
  digest,
  // For tests.
  BUSINESS_LINES,
  ERV_BASES,
  ACTUAL_SOURCES,
  periodFor,
  rentAccrued,
  rentDueDates,
  sumOnLine,
  policyShares,
  premiumInPeriod,
  propertyLine,
  grantLine,
  netYield,
  reversion,
  moveDate,
  budgetMonths,
  actualsFor,
  budgetActual,
  lineDates,
  cashItems,
  openingBalance,
  cashForecast,
  yieldCsv,
};
