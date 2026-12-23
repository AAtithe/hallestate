// Natural capital: the estate's land as income lines.
//
// Four kinds of income come from the land itself rather than from lettings:
// woodland and peatland carbon, biodiversity net gain (BNG) units sold to
// developers, agri-environment scheme options paid per hectare, metre or
// item, and timber. Each has its own register here, and one page (#/natcap)
// puts them side by side by year for ten years.
//
// Every forecast figure rests on a rate (a unit price, a sequestration rate, a
// timber price per m3). None of them is a market price: they are planning
// estimates that a person sets, with where the figure came from and when. The
// rates live in one settings document and every screen says how many are
// confirmed. A rate nobody has set (the prices start blank) counts as nothing,
// and the page says which ones are missing, rather than guessing a price.
//
// Registers:
//   carbonProjects   Woodland Carbon Code and Peatland Code projects
//   carbonUnits      units by vintage on a project: issued, sold, price, buyer
//   bngSites         habitat bank sites: baseline, proposal, uplift, agreement
//   bngAllocations   units allocated or sold to a developer
//   schemeOptions    the options inside a grant agreement, by parcel
//   timberInventory  compartments with volume, yield class and felling plan
//
// Routes:
//   GET  natcap        the ten-year income table, cliff edges, replacement
//                      planning, parcels per scheme, rates
//   GET  natcapfor     what natural capital sits on one parcel or grant
//   GET  natcaprates   the rates with source and date
//   POST natcaprates   change one rate, or the sequestration table

const core = require("./core");
const { store } = require("../store");

const RATES_DOC = "estate:natcap-rates";
const FORECAST_YEARS = 10;
// Months ahead that the cliff edge and replacement planning views look by default.
const HORIZON_MONTHS = 24;
// A felling or thinning planned within this many years needs its licence in hand.
const LICENCE_WARN_YEARS = 2;
// The longest a carbon project runs under either code.
const MAX_PROJECT_YEARS = 100;

// --------------------------------------------------------------------------
// Choices
// --------------------------------------------------------------------------

const CARBON_SCHEMES = [
  ["wcc", "Woodland Carbon Code"],
  ["peatland", "Peatland Code"],
];
const CARBON_STATUSES = [
  ["feasibility", "Feasibility"],
  ["registered", "Registered"],
  ["validated", "Validated"],
  ["verified", "Verified"],
];
const SPECIES_GROUPS = [
  ["broadleaf", "Broadleaf"],
  ["conifer", "Conifer"],
  ["mixed", "Mixed"],
  ["peatland", "Peatland restoration"],
];
const UNIT_TYPES = [
  ["piu", "Pending Issuance Unit"],
  ["wcu", "Woodland Carbon Unit"],
  ["pcu", "Peatland Carbon Unit"],
];
const CONDITIONS = [
  ["poor", "Poor"],
  ["fairly-poor", "Fairly poor"],
  ["moderate", "Moderate"],
  ["fairly-good", "Fairly good"],
  ["good", "Good"],
];
const LEGAL_TYPES = [
  ["none", "Not chosen"],
  ["s106", "Section 106 agreement"],
  ["conservation-covenant", "Conservation covenant"],
];
const LEGAL_STATUSES = [
  ["not-started", "Not started"],
  ["drafting", "Drafting"],
  ["signed", "Signed"],
];
const BNG_TYPES = [
  ["area", "Area habitat"],
  ["hedgerow", "Hedgerow"],
  ["watercourse", "Watercourse"],
];
const ALLOCATION_STATUSES = [
  ["reserved", "Reserved"],
  ["allocated", "Allocated"],
  ["paid", "Paid"],
  ["cancelled", "Cancelled"],
];
const OPTION_UNITS = [
  ["ha", "Hectares"],
  ["m", "Metres"],
  ["item", "Items"],
];
// Grant schemes that pay for what the land does. Others (RHI,
// apprenticeships) are not natural capital, unless options are recorded.
const LAND_SCHEMES = ["cs-higher-tier", "cs-mid-tier", "hls", "sfi", "fipl", "woodland"];

// Age bands of the sequestration table, in years since planting.
const AGE_BANDS = [
  [0, 10, "0 to 10"],
  [11, 20, "11 to 20"],
  [21, 40, "21 to 40"],
  [41, 80, "41 to 80"],
  [81, Infinity, "81 and over"],
];

// --------------------------------------------------------------------------
// Rates: every one editable, with its source and date
// --------------------------------------------------------------------------

const PLACEHOLDER = "Placeholder. Not a market price. Replace with a quote, sale or adviser's figure and the date.";

const RATE_DEFS = [
  { key: "carbonPiuPrice", group: "carbon", label: "Pending Issuance Unit price", unit: "per unit", type: "money", default: null },
  { key: "carbonWcuPrice", group: "carbon", label: "Woodland or Peatland Carbon Unit price", unit: "per unit", type: "money", default: null },
  { key: "carbonBufferPct", group: "carbon", label: "Buffer and deductions", unit: "% of sequestration", type: "number", min: 0, max: 100, default: 20, defaultSource: "Woodland Carbon Code buffer of 20%. Check the project's own risk assessment and baseline deductions." },
  { key: "carbonFirstVerification", group: "carbon", label: "First verification", unit: "years after the project starts", type: "number", min: 1, max: 30, default: 5, defaultSource: "Woodland Carbon Code: first verification at year 5. Check the project's own plan." },
  { key: "carbonVerificationEvery", group: "carbon", label: "Later verifications", unit: "every so many years", type: "number", min: 1, max: 30, default: 10, defaultSource: "Woodland Carbon Code: then at least every 10 years. Check the project's own plan." },
  { key: "bngAreaPrice", group: "bng", label: "Area habitat unit price", unit: "per unit", type: "money", default: null },
  { key: "bngHedgerowPrice", group: "bng", label: "Hedgerow unit price", unit: "per unit", type: "money", default: null },
  { key: "bngWatercoursePrice", group: "bng", label: "Watercourse unit price", unit: "per unit", type: "money", default: null },
  { key: "bngMonitoringYears", group: "bng", label: "Monitoring reports due", unit: "years after management starts", type: "text", default: "1,2,5,10,15,20,25,30", defaultSource: "A common monitoring pattern. Use the years in each site's management and monitoring plan." },
  { key: "timberSawlogPrice", group: "timber", label: "Sawlog, standing", unit: "per m3", type: "money", default: null },
  { key: "timberRoundwoodPrice", group: "timber", label: "Small roundwood, standing", unit: "per m3", type: "money", default: null },
  { key: "timberFirewoodPrice", group: "timber", label: "Firewood, standing", unit: "per m3", type: "money", default: null },
  { key: "timberSawlogPct", group: "timber", label: "Sawlog share when not set on the compartment", unit: "% of volume", type: "number", min: 0, max: 100, default: 40, defaultSource: PLACEHOLDER },
  { key: "timberFirewoodPct", group: "timber", label: "Firewood share when not set on the compartment", unit: "% of volume", type: "number", min: 0, max: 100, default: 30, defaultSource: PLACEHOLDER },
  { key: "timberThinningPct", group: "timber", label: "Volume taken at a thinning", unit: "% of standing volume", type: "number", min: 0, max: 100, default: 25, defaultSource: PLACEHOLDER },
  { key: "schemeTolerancePct", group: "schemes", label: "Options against the agreement total", unit: "% difference allowed", type: "number", min: 0, max: 50, default: 1, defaultSource: "Estate setting, allows for rounding on the agreement schedule." },
];
const RATE_GROUPS = [
  ["carbon", "Carbon"],
  ["bng", "Biodiversity net gain"],
  ["timber", "Timber"],
  ["schemes", "Scheme options"],
];

// Tonnes of CO2e a hectare takes up a year, by species group and age band.
// These are placeholders so the forecast has a shape, not figures from the
// Code's lookup tables, and they show as unconfirmed until replaced.
const DEFAULT_SEQUESTRATION = {
  broadleaf: [1, 6, 9, 7, 4],
  conifer: [2, 12, 15, 10, 5],
  mixed: [1.5, 9, 12, 8, 4.5],
  peatland: [2, 2, 2, 2, 2],
};
const SEQ_SOURCE = "Placeholder planning figures, not the Code's lookup tables. Replace with the Woodland Carbon Code carbon lookup table for the species, spacing and yield class, or the Peatland Code emissions calculator.";

function rateDef(key) {
  return RATE_DEFS.find((d) => d.key === key) || null;
}

// The rates as stored, merged over the defaults. `values` is what the
// calculations use; `list` is what the screen shows.
function resolveRates(doc) {
  const saved = (doc && doc.rates) || {};
  const values = {};
  const list = RATE_DEFS.map((d) => {
    const s = saved[d.key];
    const set = s && s.value !== undefined;
    const value = set ? s.value : d.default;
    values[d.key] = value;
    return {
      key: d.key,
      group: d.group,
      label: d.label,
      unit: d.unit,
      type: d.type,
      value,
      source: set ? s.source || null : d.defaultSource || null,
      asOf: set ? s.asOf || null : null,
      by: set ? s.by || null : null,
      isDefault: !set,
      // Confirmed only once a person has given a value, a source and a date.
      confirmed: Boolean(set && value !== null && s.source && s.asOf),
    };
  });
  const sq = doc && doc.sequestration;
  const rows = {};
  for (const [g] of SPECIES_GROUPS) {
    const given = sq && sq.rows && Array.isArray(sq.rows[g]) ? sq.rows[g] : null;
    rows[g] = AGE_BANDS.map((_, i) => (given && Number.isFinite(given[i]) ? given[i] : DEFAULT_SEQUESTRATION[g][i]));
  }
  const sequestration = {
    rows,
    bands: AGE_BANDS.map((b) => b[2]),
    source: sq && sq.source ? sq.source : SEQ_SOURCE,
    asOf: (sq && sq.asOf) || null,
    by: (sq && sq.by) || null,
    isDefault: !sq,
    confirmed: Boolean(sq && sq.source && sq.asOf),
  };
  const confirmed = list.filter((r) => r.confirmed).length + (sequestration.confirmed ? 1 : 0);
  return { values, list, sequestration, confirmed, total: list.length + 1 };
}

async function loadRates(ctx) {
  // Tests and callers that already hold the rates pass them on the context.
  if (ctx.natcapRates) return ctx.natcapRates;
  if (!ctx._natcapRates) ctx._natcapRates = store.getDoc(RATES_DOC).then(resolveRates);
  return ctx._natcapRates;
}

// One change to the rates document. Returns the new document; throws an
// InputError a person can read.
function applyRateChange(doc, body, by, today) {
  const next = JSON.parse(JSON.stringify(doc || {}));
  next.rates = next.rates || {};
  const source = String((body && body.source) || "").trim().slice(0, 300);
  const asOf = String((body && body.asOf) || today).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || !Number.isFinite(Date.parse(asOf))) core.fail("The date must be a date.");
  if (asOf > today) core.fail("The date can't be in the future.");
  if (body && body.reset) {
    if (body.key === "sequestration") delete next.sequestration;
    else if (rateDef(body.key)) delete next.rates[body.key];
    else core.fail("There is no rate with that name.");
    return next;
  }
  if (!source) core.fail("Say where the figure comes from: a quote, a sale, an adviser or a published table.");
  if (body.key === "sequestration") {
    const rows = {};
    for (const [g, label] of SPECIES_GROUPS) {
      const given = body.rows && body.rows[g];
      if (!Array.isArray(given) || given.length !== AGE_BANDS.length) core.fail(`${label}: give a rate for each of the ${AGE_BANDS.length} age bands.`);
      rows[g] = given.map((v) => {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > 100) core.fail(`${label}: each rate must be between 0 and 100 tonnes a hectare a year.`);
        return n;
      });
    }
    next.sequestration = { rows, source, asOf, by, at: new Date().toISOString() };
    return next;
  }
  const d = rateDef(body && body.key);
  if (!d) core.fail("There is no rate with that name.");
  let value = body.value;
  if (value === null || value === undefined || value === "") {
    if (d.type !== "money") core.fail(`${d.label} needs a value.`);
    value = null;
  } else if (d.type === "money") {
    value = Number(value);
    if (!Number.isInteger(value) || value < 0 || value > 1e9) core.fail(`${d.label} must be a whole number of pence.`);
  } else if (d.type === "number") {
    value = Number(value);
    if (!Number.isFinite(value) || value < d.min || value > d.max) core.fail(`${d.label} must be between ${d.min} and ${d.max}.`);
  } else {
    value = String(value).trim().slice(0, 200);
    if (d.key === "bngMonitoringYears" && !parseYears(value).length) core.fail("List the years as numbers, e.g. 1,2,5,10.");
  }
  next.rates[d.key] = { value, source, asOf, by, at: new Date().toISOString() };
  return next;
}

// "1, 2, 5,10" -> [1, 2, 5, 10], whole years from 1 to 60, sorted, no repeats.
function parseYears(text) {
  const out = String(text || "")
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 60);
  return [...new Set(out)].sort((a, b) => a - b);
}

// --------------------------------------------------------------------------
// Small helpers
// --------------------------------------------------------------------------

const live = (list) => (list || []).filter((r) => !r.archived);
const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => Math.round(v * 100) / 100;
const yearOf = (iso) => (iso ? Number(String(iso).slice(0, 4)) : null);
const labelOf = (list, v) => (list.find((o) => o[0] === v) || [v, v || "Not set"])[1];

async function loadSafe(ctx, name) {
  if (ctx.registers && !ctx.registers[name]) return [];
  return (await ctx.load(name)) || [];
}

function poundsText(p) {
  return `£${(p / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}

// A parcel's working hectares, as land.js counts them.
function parcelHa(p) {
  if (typeof p.areaHa === "number" && Number.isFinite(p.areaHa)) return p.areaHa;
  if (typeof p.hectaresStated === "number" && Number.isFinite(p.hectaresStated)) return p.hectaresStated;
  return 0;
}

const squash = (v) => String(v || "").toUpperCase().replace(/\s+/g, "");

// Parcel references as people write them: the register id (LP-...) or the
// RPA parcel id ("SD4382 1234"). Returns the parcels found and what was not.
function parcelIndex(parcels) {
  const byKey = new Map();
  for (const p of live(parcels)) {
    byKey.set(squash(p.id), p);
    if (p.parcelId) byKey.set(squash(p.parcelId), p);
  }
  return byKey;
}

function matchParcels(refs, index) {
  const found = [];
  const unmatched = [];
  const seen = new Set();
  for (const ref of refs || []) {
    const p = index.get(squash(ref));
    if (!p) unmatched.push(ref);
    else if (!seen.has(p.id)) {
      seen.add(p.id);
      found.push(p);
    }
  }
  return { found, unmatched };
}

const brief = (p) => ({ id: p.id, name: p.name, parcelId: p.parcelId || null, landUse: p.landUse || null, hectares: round2(parcelHa(p)) });

// The share of an annual amount that falls in one calendar year, counted by
// days, as grants.js does. from/to are inclusive; blank means open.
function amountInYear(annual, from, to, year) {
  const yStart = `${year}-01-01`;
  const yEnd = `${year}-12-31`;
  const a = from && from > yStart ? from : yStart;
  const b = to && to < yEnd ? to : yEnd;
  if (b < a) return 0;
  const days = core.daysBetween(a, b) + 1;
  const inYear = core.daysBetween(yStart, `${year + 1}-01-01`);
  return Math.round((annual * days) / inYear);
}

function addDays(iso, n) {
  const t = new Date(`${iso}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

// --------------------------------------------------------------------------
// Carbon
// --------------------------------------------------------------------------

// Tonnes CO2e a hectare a year for a species group at an age. Nothing before
// planting.
function seqRate(rows, group, age) {
  if (!Number.isFinite(age) || age < 0) return 0;
  const row = rows[group] || rows.broadleaf;
  const i = AGE_BANDS.findIndex((b) => age >= b[0] && age <= b[1]);
  return i < 0 ? 0 : row[i];
}

function projectStartYear(p) {
  return yearOf(p.startDate) || p.plantingYear || null;
}

function projectHectares(p, index) {
  if (typeof p.hectares === "number" && p.hectares > 0) return p.hectares;
  return round2(matchParcels(p.parcels, index).found.reduce((s, x) => s + parcelHa(x), 0));
}

// The project's verification cycles: each covers the sequestration from the
// previous verification (or the start) to the year before the next, and is
// verified in `verificationYear`, when the units become Woodland (or
// Peatland) Carbon Units. Units are whole tonnes after the buffer, rounded
// down, as the registry issues them.
function issuanceCycles(p, ha, values, seqRows) {
  const start = projectStartYear(p);
  if (!start || !(ha > 0)) return [];
  const planted = p.plantingYear || start;
  const duration = Math.min(MAX_PROJECT_YEARS, Math.max(1, Number(p.durationYears) || MAX_PROJECT_YEARS));
  const endYear = start + duration - 1;
  const first = Math.max(1, Number(values.carbonFirstVerification) || 5);
  const every = Math.max(1, Number(values.carbonVerificationEvery) || 10);
  const keep = 1 - Math.min(100, Math.max(0, Number(values.carbonBufferPct) || 0)) / 100;
  const group = p.scheme === "peatland" ? "peatland" : p.speciesGroup || "broadleaf";
  const cycles = [];
  let from = start;
  let ver = start + first;
  while (from <= endYear && cycles.length < 40) {
    const to = Math.min(ver - 1, endYear);
    let gross = 0;
    for (let y = from; y <= to; y++) gross += ha * seqRate(seqRows, group, y - planted);
    // A cycle cut short by the project's end is verified the year after it.
    cycles.push({ from, to, verificationYear: to + 1, grossTonnes: round1(gross), units: Math.floor(gross * keep) });
    from = to + 1;
    ver += every;
  }
  return cycles;
}

// Money from one project by calendar year.
//   recorded: unit sales on the register, in the year of the sale;
//   estimate: units from verifications still to come, at the planning unit
//             price, less the units already sold forward as PIUs, which
//             convert for their buyer and earn nothing more.
function carbonIncome(p, units, cycles, values, today) {
  const nowYear = yearOf(today);
  const lastVer = yearOf(p.lastVerificationDate);
  const recorded = {};
  let soldPiu = 0;
  for (const u of units) {
    const sold = Number(u.sold) || 0;
    if (u.unitType === "piu") soldPiu += sold;
    if (sold > 0 && Number.isInteger(u.pricePerUnit) && u.saleDate) {
      const y = yearOf(u.saleDate);
      recorded[y] = (recorded[y] || 0) + Math.round(sold * u.pricePerUnit);
    }
  }
  const estimate = {};
  const estimateUnits = {};
  const price = Number.isInteger(values.carbonWcuPrice) ? values.carbonWcuPrice : 0;
  let forward = soldPiu;
  for (const c of cycles) {
    if (c.verificationYear < nowYear || (lastVer && c.verificationYear <= lastVer)) continue;
    const used = Math.min(forward, c.units);
    forward -= used;
    const toSell = c.units - used;
    c.forwardSold = used;
    c.toSell = toSell;
    if (!toSell) continue;
    estimateUnits[c.verificationYear] = (estimateUnits[c.verificationYear] || 0) + toSell;
    estimate[c.verificationYear] = (estimate[c.verificationYear] || 0) + toSell * price;
  }
  return { recorded, estimate, estimateUnits, soldPiu, priced: price > 0 };
}

function unitTotals(units) {
  const out = { issued: 0, sold: 0, held: 0, piu: 0, verified: 0, soldValue: 0 };
  for (const u of units) {
    const q = Number(u.quantity) || 0;
    const s = Number(u.sold) || 0;
    out.issued += q;
    out.sold += s;
    out.held += Math.max(0, q - s);
    if (u.unitType === "piu") out.piu += q;
    else out.verified += q;
    if (Number.isInteger(u.pricePerUnit)) out.soldValue += Math.round(s * u.pricePerUnit);
  }
  return out;
}

// --------------------------------------------------------------------------
// Biodiversity net gain
// --------------------------------------------------------------------------

function bngUplift(site) {
  const out = {};
  for (const [t] of BNG_TYPES) {
    const cap = t[0].toUpperCase() + t.slice(1);
    const base = Number(site[`baseline${cap}Units`]) || 0;
    const prop = Number(site[`proposed${cap}Units`]) || 0;
    out[t] = round2(prop - base);
  }
  return out;
}

// Units allocated by type, leaving out cancelled ones, and what is left.
function bngPosition(site, allocations) {
  const uplift = bngUplift(site);
  const allocated = { area: 0, hedgerow: 0, watercourse: 0 };
  for (const a of allocations) {
    if (a.status === "cancelled" || !allocated.hasOwnProperty(a.unitType)) continue;
    allocated[a.unitType] = round2(allocated[a.unitType] + (Number(a.units) || 0));
  }
  const available = {};
  for (const [t] of BNG_TYPES) available[t] = round2(uplift[t] - allocated[t]);
  return { uplift, allocated, available };
}

// The monitoring reports a site owes: management start plus each year in
// the schedule. Reports due on or before the last report sent are done.
function monitoringSchedule(site, values) {
  if (!site.managementStart) return [];
  const years = parseYears(site.monitoringYears || values.bngMonitoringYears);
  return years.map((n) => {
    const date = core.addMonthsExact(site.managementStart, 12 * n);
    return { year: n, date, done: Boolean(site.lastMonitoringReport && date <= site.lastMonitoringReport) };
  });
}

const PRICE_KEY = { area: "bngAreaPrice", hedgerow: "bngHedgerowPrice", watercourse: "bngWatercoursePrice" };

// Money from one site by year.
//   recorded: allocations allocated or paid, in the year of their date;
//   estimate: reserved allocations in their year, and units not yet
//             allocated in the site's expected sale year at planning prices.
function bngIncome(site, allocations, values) {
  const recorded = {};
  const estimate = {};
  for (const a of allocations) {
    if (a.status === "cancelled" || !a.date || !Number.isInteger(a.pricePerUnit)) continue;
    const y = yearOf(a.date);
    const amount = Math.round((Number(a.units) || 0) * a.pricePerUnit);
    const bucket = a.status === "reserved" ? estimate : recorded;
    bucket[y] = (bucket[y] || 0) + amount;
  }
  const pos = bngPosition(site, allocations);
  const missing = [];
  if (site.expectedSaleYear) {
    for (const [t] of BNG_TYPES) {
      const left = pos.available[t];
      if (!(left > 0)) continue;
      const price = values[PRICE_KEY[t]];
      if (!Number.isInteger(price)) {
        missing.push(PRICE_KEY[t]);
        continue;
      }
      estimate[site.expectedSaleYear] = (estimate[site.expectedSaleYear] || 0) + Math.round(left * price);
    }
  }
  return { recorded, estimate, missing, position: pos };
}

// --------------------------------------------------------------------------
// Scheme options
// --------------------------------------------------------------------------

function optionAnnual(o) {
  const q = Number(o.quantity) || 0;
  return Number.isInteger(o.annualRate) ? Math.round(q * o.annualRate) : 0;
}

function optionDates(o, g) {
  return { starts: o.starts || (g && g.starts) || null, ends: o.ends || (g && g.ends) || null };
}

// Options against the agreement's annual payment. Only options running
// today count, so an option that has ended (or not begun) does not make the
// totals disagree. With no options running there is nothing to compare.
function reconcile(g, options, values, today) {
  const running = options.filter((o) => {
    const d = optionDates(o, g);
    return (!d.starts || d.starts <= today) && (!d.ends || d.ends >= today);
  });
  const optionsTotal = running.reduce((s, o) => s + optionAnnual(o), 0);
  const agreed = Number.isInteger(g.annualPayment) ? g.annualPayment : null;
  const out = { grant: g.id, title: g.title || g.agreementNumber || g.id, agreementNumber: g.agreementNumber || null, options: options.length, running: running.length, optionsTotal, annualPayment: agreed, variance: null, ok: true, warning: null };
  if (!running.length || agreed === null) return out;
  out.variance = optionsTotal - agreed;
  const pct = Number(values.schemeTolerancePct) || 0;
  // At least a pound either way for rounding.
  const allowed = Math.max(100, Math.round((Math.abs(agreed) * pct) / 100));
  if (Math.abs(out.variance) > allowed) {
    out.ok = false;
    out.warning = `The options add up to ${poundsText(optionsTotal)} a year but the agreement pays ${poundsText(agreed)}, ${out.variance > 0 ? "over" : "under"} by ${poundsText(Math.abs(out.variance))}. Check the rates and quantities against the agreement schedule.`;
  }
  return out;
}

function inPlayGrant(g) {
  return g && !g.archived && ["active", "pending"].includes(g.status);
}

// Scheme money by year for each agreement: its options, or the agreement's
// annual payment where no options are recorded.
function schemeIncome(grants, options, year) {
  const byGrant = new Map();
  for (const o of options) {
    if (!byGrant.has(o.grant)) byGrant.set(o.grant, []);
    byGrant.get(o.grant).push(o);
  }
  const rows = [];
  for (const g of grants) {
    if (!inPlayGrant(g)) continue;
    const mine = byGrant.get(g.id) || [];
    if (!mine.length && !LAND_SCHEMES.includes(g.scheme)) continue;
    let amount = 0;
    if (mine.length) {
      for (const o of mine) {
        const d = optionDates(o, g);
        amount += amountInYear(optionAnnual(o), d.starts, d.ends, year);
      }
    } else if (Number.isInteger(g.annualPayment)) {
      amount = amountInYear(g.annualPayment, g.starts, g.ends, year);
    }
    if (amount) rows.push({ id: g.id, title: g.title || g.id, status: g.status, basis: mine.length ? "options" : "agreement", amount });
  }
  return rows;
}

// Options and agreements coming to an end within the horizon, grouped by
// agreement and end date: the cliff edges in the scheme income.
function cliffEdges(grants, options, parcels, today, months) {
  const until = core.addMonthsExact(today, months);
  const index = parcelIndex(parcels);
  const gById = new Map(grants.map((g) => [g.id, g]));
  const groups = new Map();
  for (const o of options) {
    const g = gById.get(o.grant);
    if (!inPlayGrant(g)) continue;
    const { ends } = optionDates(o, g);
    if (!ends || ends < today || ends > until) continue;
    const key = `${g.id}|${ends}`;
    if (!groups.has(key)) groups.set(key, { date: ends, grant: g.id, title: g.title || g.id, agreementNumber: g.agreementNumber || null, wholeAgreement: ends === g.ends, options: [], annual: 0, parcels: new Map() });
    const e = groups.get(key);
    e.options.push(o.optionCode || o.id);
    e.annual += optionAnnual(o);
    for (const p of matchParcels(o.parcels, index).found) e.parcels.set(p.id, p);
  }
  // Agreements with no options recorded still have an end.
  for (const g of grants) {
    if (!inPlayGrant(g) || !g.ends || g.ends < today || g.ends > until) continue;
    if (options.some((o) => o.grant === g.id)) continue;
    if (!LAND_SCHEMES.includes(g.scheme)) continue;
    const e = { date: g.ends, grant: g.id, title: g.title || g.id, agreementNumber: g.agreementNumber || null, wholeAgreement: true, options: [], annual: g.annualPayment || 0, parcels: new Map() };
    for (const p of matchParcels(g.parcels, index).found) e.parcels.set(p.id, p);
    groups.set(`${g.id}|${g.ends}`, e);
  }
  const followed = (id) => grants.some((x) => x.replaces === id && !x.archived && x.status !== "ended");
  return [...groups.values()]
    .map((e) => {
      const ps = [...e.parcels.values()];
      return { date: e.date, grant: e.grant, title: e.title, agreementNumber: e.agreementNumber, wholeAgreement: e.wholeAgreement, followedOn: e.wholeAgreement && followed(e.grant), options: e.options.sort(), annual: e.annual, parcels: ps.length, hectares: round2(ps.reduce((s, p) => s + parcelHa(p), 0)) };
    })
    .sort((a, b) => a.date.localeCompare(b.date) || b.annual - a.annual);
}

// Parcels coming out of agreement within the horizon: every option on them
// ends, and nothing else (another option, or a follow-on agreement's
// options) carries on past the horizon. These need a replacement plan.
function replacementPlanning(grants, options, parcels, today, months) {
  const until = core.addMonthsExact(today, months);
  const index = parcelIndex(parcels);
  const gById = new Map(grants.map((g) => [g.id, g]));
  const ending = new Map();
  const continuing = new Set();
  const unmatched = new Set();
  for (const o of options) {
    const g = gById.get(o.grant);
    if (!inPlayGrant(g)) continue;
    const { ends } = optionDates(o, g);
    const m = matchParcels(o.parcels, index);
    m.unmatched.forEach((r) => unmatched.add(r));
    for (const p of m.found) {
      if (ends && ends >= today && ends <= until) {
        const cur = ending.get(p.id) || { parcel: p, ends: ends, options: [], grants: new Set() };
        if (ends > cur.ends) cur.ends = ends;
        cur.options.push(o.optionCode || o.id);
        cur.grants.add(g.title || g.id);
        ending.set(p.id, cur);
      } else if (!ends || ends > until) continuing.add(p.id);
    }
  }
  const rows = [...ending.values()]
    .filter((e) => !continuing.has(e.parcel.id))
    .map((e) => ({ ...brief(e.parcel), ends: e.ends, options: [...new Set(e.options)].sort(), grants: [...e.grants].sort() }))
    .sort((a, b) => a.ends.localeCompare(b.ends) || String(a.name).localeCompare(String(b.name)));
  return { until, parcels: rows, hectares: round2(rows.reduce((s, r) => s + r.hectares, 0)), unmatched: [...unmatched].sort() };
}

// --------------------------------------------------------------------------
// Timber
// --------------------------------------------------------------------------

function timberArea(t, index) {
  if (typeof t.area === "number" && t.area > 0) return t.area;
  return round2(matchParcels(t.parcels, index).found.reduce((s, x) => s + parcelHa(x), 0));
}

// Standing value of one m3 of this compartment's timber at the planning
// prices: the sawlog and firewood shares at their prices, the rest as small
// roundwood. Returns pence per m3 and which prices are missing.
function blendedPrice(t, values) {
  const saw = Math.min(100, Math.max(0, Number.isFinite(t.sawlogPct) ? t.sawlogPct : Number(values.timberSawlogPct) || 0));
  const fw = Math.min(100 - saw, Math.max(0, Number.isFinite(t.firewoodPct) ? t.firewoodPct : Number(values.timberFirewoodPct) || 0));
  const rest = 100 - saw - fw;
  const parts = [
    [saw, "timberSawlogPrice"],
    [fw, "timberFirewoodPrice"],
    [rest, "timberRoundwoodPrice"],
  ];
  let price = 0;
  const missing = [];
  for (const [share, key] of parts) {
    if (!share) continue;
    if (!Number.isInteger(values[key])) missing.push(key);
    else price += (share / 100) * values[key];
  }
  return { perM3: price, sawlogPct: saw, firewoodPct: fw, roundwoodPct: rest, missing };
}

// Thinning and felling year by year from the survey. Volume grows by the
// yield class (m3 a hectare a year) times the area each year after the
// survey; a thinning takes its share of what is standing, a felling takes
// the rest. Events after the horizon are left out.
function timberForecast(t, area, values, today, untilYear) {
  const nowYear = yearOf(today);
  const surveyYear = yearOf(t.surveyDate) || nowYear;
  const growth = (Number(t.yieldClass) || 0) * area;
  const thinPct = Number.isFinite(t.thinningPct) ? t.thinningPct : Number(values.timberThinningPct) || 0;
  const price = blendedPrice(t, values);
  const events = [];
  let v = Number(t.standingVolume) || 0;
  let standingNow = surveyYear > nowYear ? v : null;
  let felled = false;
  for (let y = surveyYear; y <= Math.max(untilYear, nowYear) && !felled; y++) {
    if (y > surveyYear) v += growth;
    let take = 0;
    let kind = null;
    if (t.fellingYear === y) {
      take = v;
      kind = "felling";
      felled = true;
    } else if (t.thinningYear === y || (t.thinningEvery > 0 && t.thinningYear && y > t.thinningYear && (y - t.thinningYear) % t.thinningEvery === 0)) {
      take = (v * thinPct) / 100;
      kind = "thinning";
    }
    v -= take;
    if (y === nowYear) standingNow = v;
    if (kind && y <= untilYear) events.push({ year: y, kind, volume: round1(take), value: Math.round(round1(take) * price.perM3) });
  }
  return { events, price, standingNow: round1(standingNow === null ? v : standingNow) };
}

// --------------------------------------------------------------------------
// Everything together
// --------------------------------------------------------------------------

async function loadAll(ctx) {
  const [projects, units, sites, allocations, options, timber, grants, parcels, rates] = await Promise.all([
    loadSafe(ctx, "carbonProjects"),
    loadSafe(ctx, "carbonUnits"),
    loadSafe(ctx, "bngSites"),
    loadSafe(ctx, "bngAllocations"),
    loadSafe(ctx, "schemeOptions"),
    loadSafe(ctx, "timberInventory"),
    loadSafe(ctx, "grants"),
    loadSafe(ctx, "parcels"),
    loadRates(ctx),
  ]);
  return {
    projects: live(projects),
    units: live(units),
    sites: live(sites),
    allocations: live(allocations),
    options: live(options),
    timber: live(timber),
    grants: live(grants),
    parcels: live(parcels),
    rates,
    index: parcelIndex(parcels),
  };
}

const rateLabel = (key) => (rateDef(key) || { label: key }).label;

// The ten-year income table: one row a year with carbon, BNG, schemes and
// timber, each split into recorded (sales and agreements on the registers)
// and estimate (forecasts at the planning rates), with the items behind it.
function incomeTable(d, today, fromYear, years) {
  const v = d.rates.values;
  const rows = [];
  for (let y = fromYear; y < fromYear + years; y++) rows.push({ year: y, carbon: 0, bng: 0, schemes: 0, timber: 0, total: 0, estimate: 0, recorded: 0, items: [] });
  const at = (y) => rows[y - fromYear];
  const add = (y, line, amount, item) => {
    const r = at(y);
    if (!r || !amount) return;
    r[line] += amount;
    r.total += amount;
    r[item.estimate ? "estimate" : "recorded"] += amount;
    r.items.push({ line, amount, ...item });
  };
  const missing = new Set();
  const notCounted = [];

  for (const p of d.projects) {
    const ha = projectHectares(p, d.index);
    const cycles = issuanceCycles(p, ha, v, d.rates.sequestration.rows);
    const inc = carbonIncome(p, d.units.filter((u) => u.project === p.id), cycles, v, today);
    if (p.status === "feasibility") {
      const units = Object.values(inc.estimateUnits).reduce((s, n) => s + n, 0);
      notCounted.push({ line: "carbon", reg: "carbonProjects", id: p.id, title: p.name, note: `Feasibility only. ${units} units forecast over the project, not counted.` });
      continue;
    }
    if (Object.keys(inc.estimateUnits).length && !inc.priced) missing.add("carbonWcuPrice");
    for (const [y, amt] of Object.entries(inc.recorded)) add(Number(y), "carbon", amt, { reg: "carbonProjects", id: p.id, title: p.name, note: "Units sold" });
    for (const [y, amt] of Object.entries(inc.estimate)) add(Number(y), "carbon", amt, { reg: "carbonProjects", id: p.id, title: p.name, estimate: true, note: `${inc.estimateUnits[y]} units at verification` });
  }

  for (const s of d.sites) {
    const inc = bngIncome(s, d.allocations.filter((a) => a.site === s.id), v);
    inc.missing.forEach((k) => missing.add(k));
    for (const [y, amt] of Object.entries(inc.recorded)) add(Number(y), "bng", amt, { reg: "bngSites", id: s.id, title: s.name, note: "Units allocated" });
    for (const [y, amt] of Object.entries(inc.estimate)) add(Number(y), "bng", amt, { reg: "bngSites", id: s.id, title: s.name, estimate: true, note: "Reserved or unsold units" });
  }

  for (const r of rows) {
    for (const g of schemeIncome(d.grants, d.options, r.year)) {
      add(r.year, "schemes", g.amount, { reg: "grants", id: g.id, title: g.title, estimate: g.status === "pending", note: g.basis === "options" ? `From options${g.status === "pending" ? ", pending" : ""}` : `From the agreement total${g.status === "pending" ? ", pending" : ""}` });
    }
  }

  const untilYear = fromYear + years - 1;
  for (const t of d.timber) {
    const f = timberForecast(t, timberArea(t, d.index), v, today, untilYear);
    if (f.events.length) f.price.missing.forEach((k) => missing.add(k));
    for (const e of f.events) {
      if (e.year < fromYear) continue;
      add(e.year, "timber", e.value, { reg: "timberInventory", id: t.id, title: timberTitle(t), estimate: true, note: `${cap(e.kind)}, ${e.volume} m3` });
    }
  }
  for (const r of rows) r.items.sort((a, b) => b.amount - a.amount);
  return { rows, missing: [...missing].map((k) => ({ key: k, label: rateLabel(k) })), notCounted };
}

function cap(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

// Parcels under each scheme, for the map hand-off.
function parcelsByScheme(d) {
  const out = [];
  const push = (kind, reg, rec, title, refs) => {
    const m = matchParcels(refs, d.index);
    if (!m.found.length && !m.unmatched.length) return;
    out.push({ kind, reg, id: rec.id, title, parcels: m.found.map(brief), hectares: round2(m.found.reduce((s, p) => s + parcelHa(p), 0)), unmatched: m.unmatched });
  };
  for (const p of d.projects) push("carbon", "carbonProjects", p, p.name, p.parcels);
  for (const s of d.sites) push("bng", "bngSites", s, s.name, s.parcels);
  const byGrant = new Map();
  for (const o of d.options) {
    if (!byGrant.has(o.grant)) byGrant.set(o.grant, []);
    byGrant.get(o.grant).push(...(o.parcels || []));
  }
  for (const g of d.grants) {
    if (!byGrant.has(g.id)) continue;
    push("schemes", "grants", g, g.title || g.id, byGrant.get(g.id));
  }
  for (const t of d.timber) push("timber", "timberInventory", t, timberTitle(t), t.parcels);
  return out;
}

async function natcapPage(q, ctx) {
  const d = await loadAll(ctx);
  const fromYear = Number(q.from) || yearOf(ctx.today);
  const months = Math.min(120, Math.max(1, Number(q.months) || HORIZON_MONTHS));
  const table = incomeTable(d, ctx.today, fromYear, FORECAST_YEARS);
  const byGrant = new Map();
  for (const o of d.options) {
    if (!byGrant.has(o.grant)) byGrant.set(o.grant, []);
    byGrant.get(o.grant).push(o);
  }
  const reconciliation = d.grants
    .filter((g) => byGrant.has(g.id))
    .map((g) => reconcile(g, byGrant.get(g.id), d.rates.values, ctx.today));
  return {
    today: ctx.today,
    fromYear,
    years: table.rows,
    missingRates: table.missing,
    notCounted: table.notCounted,
    rates: { confirmed: d.rates.confirmed, total: d.rates.total },
    reconciliation,
    cliffEdges: cliffEdges(d.grants, d.options, d.parcels, ctx.today, months),
    replacement: replacementPlanning(d.grants, d.options, d.parcels, ctx.today, months),
    months,
    parcelsByScheme: parcelsByScheme(d),
  };
}

// What sits on one parcel (or what one grant's options are), for the
// parcel and grant record pages.
async function natcapFor(q, ctx) {
  const d = await loadAll(ctx);
  const reg = String(q.reg || "");
  const id = String(q.id || "");
  if (reg === "grants") {
    const g = d.grants.find((x) => x.id === id);
    if (!g) core.fail("Grant not found.");
    const mine = d.options.filter((o) => o.grant === id);
    return {
      grant: id,
      options: mine.map((o) => ({ id: o.id, optionCode: o.optionCode, description: o.description, quantity: o.quantity, unit: o.unit, annualRate: o.annualRate, annual: optionAnnual(o), ...optionDates(o, g), parcels: matchParcels(o.parcels, d.index).found.map(brief) })),
      reconciliation: mine.length ? reconcile(g, mine, d.rates.values, ctx.today) : null,
    };
  }
  if (reg !== "parcels") core.fail("Ask for a parcel or a grant.");
  const p = d.parcels.find((x) => x.id === id);
  if (!p) core.fail("Parcel not found.");
  const on = (refs) => matchParcels(refs, d.index).found.some((x) => x.id === id);
  const gById = new Map(d.grants.map((g) => [g.id, g]));
  return {
    parcel: id,
    carbon: d.projects.filter((x) => on(x.parcels)).map((x) => ({ id: x.id, title: x.name, scheme: x.scheme, status: x.status })),
    bng: d.sites.filter((x) => on(x.parcels)).map((x) => ({ id: x.id, title: x.name, legalStatus: x.legalStatus || null })),
    options: d.options.filter((o) => on(o.parcels)).map((o) => {
      const g = gById.get(o.grant);
      return { id: o.id, optionCode: o.optionCode, description: o.description, grant: o.grant, grantTitle: g ? g.title : o.grant, annual: optionAnnual(o), ...optionDates(o, g) };
    }),
    timber: d.timber.filter((x) => on(x.parcels)).map((x) => ({ id: x.id, title: timberTitle(x), fellingYear: x.fellingYear || null, thinningYear: x.thinningYear || null })),
  };
}

// --------------------------------------------------------------------------
// Registers
// --------------------------------------------------------------------------

function timberTitle(t) {
  const c = t.compartment ? `Cpt ${t.compartment}` : "";
  return [c, t.species].filter(Boolean).join(", ") || t.id;
}

async function deriveProject(p, ctx) {
  const d = await loadAll(ctx);
  const warnings = [];
  const flags = [];
  const ha = projectHectares(p, d.index);
  const units = d.units.filter((u) => u.project === p.id);
  const totals = unitTotals(units);
  const cycles = issuanceCycles(p, ha, d.rates.values, d.rates.sequestration.rows);
  const nowYear = yearOf(ctx.today);
  const lastVer = yearOf(p.lastVerificationDate);
  const next = cycles.find((c) => c.verificationYear >= nowYear && !(lastVer && c.verificationYear <= lastVer));
  const m = matchParcels(p.parcels, d.index);
  if (m.unmatched.length) warnings.push(`Not on the parcel register: ${m.unmatched.join(", ")}.`);
  if (!(ha > 0)) warnings.push("No area. Give the hectares or link parcels with an area.");
  if (!projectStartYear(p)) warnings.push("No start date or planting year, so no units can be forecast.");
  if (["validated", "verified"].includes(p.status) && !p.validationDate) warnings.push("Marked validated but no validation date recorded.");
  if (p.status === "verified" && !p.lastVerificationDate) warnings.push("Marked verified but no verification date recorded.");
  if (p.status !== "feasibility" && !p.registryId) warnings.push("No registry id. Add the UK Land Carbon Registry project id.");
  if (next && next.verificationYear === nowYear) flags.push("Verification due");
  if (totals.sold > totals.issued) warnings.push("More units sold than issued.");
  if (p.toConfirm) flags.push("To confirm");
  return {
    areaUsed: ha,
    unitsIssued: totals.issued,
    unitsSold: totals.sold,
    unitsHeld: totals.held,
    nextVerification: next ? `${next.verificationYear}` : null,
    _warnings: warnings,
    _flag: flags.join(", ") || undefined,
  };
}

async function deriveSite(s, ctx) {
  const d = await loadAll(ctx);
  const warnings = [];
  const flags = [];
  const allocs = d.allocations.filter((a) => a.site === s.id);
  const pos = bngPosition(s, allocs);
  for (const [t, label] of BNG_TYPES) {
    if (pos.uplift[t] < 0) warnings.push(`${label}: the proposal has fewer units than the baseline (${pos.uplift[t]}).`);
    if (pos.available[t] < 0) {
      warnings.push(`${label}: ${pos.allocated[t]} units allocated but the uplift is ${pos.uplift[t]}. Over-allocated by ${-pos.available[t]}.`);
      flags.push("Over-allocated");
    }
  }
  const active = allocs.filter((a) => a.status === "allocated" || a.status === "paid");
  if (active.length && s.legalStatus !== "signed") warnings.push("Units are allocated but the legal agreement is not signed.");
  if (s.legalStatus === "signed" && !s.registerRef) warnings.push("The agreement is signed but the site has no biodiversity gain site register reference.");
  if (s.legalStatus === "signed" && !s.managementStart) warnings.push("No management start date, so the 30-year obligation and monitoring dates can't be worked out.");
  const sched = monitoringSchedule(s, (await loadRates(ctx)).values);
  const nextReport = sched.find((r) => !r.done) || null;
  if (nextReport && nextReport.date < ctx.today) {
    warnings.push(`The year ${nextReport.year} monitoring report was due on ${nextReport.date}. Record the date it was sent in "Last monitoring report".`);
    flags.push("Report overdue");
  }
  const m = matchParcels(s.parcels, d.index);
  if (m.unmatched.length) warnings.push(`Not on the parcel register: ${m.unmatched.join(", ")}.`);
  if (s.toConfirm) flags.push("To confirm");
  return {
    upliftArea: pos.uplift.area,
    upliftHedgerow: pos.uplift.hedgerow,
    upliftWatercourse: pos.uplift.watercourse,
    availableArea: pos.available.area,
    managementEnds: s.managementStart ? core.addMonthsExact(s.managementStart, 360) : null,
    nextMonitoring: nextReport ? nextReport.date : null,
    _warnings: warnings,
    _flag: flags.join(", ") || undefined,
  };
}

async function deriveOption(o, ctx) {
  const d = await loadAll(ctx);
  const g = d.grants.find((x) => x.id === o.grant);
  const warnings = [];
  const flags = [];
  if (!g) warnings.push("The grant agreement is missing or archived.");
  const dates = optionDates(o, g);
  if (g && o.starts && g.starts && o.starts < g.starts) warnings.push("Starts before the agreement does.");
  if (g && o.ends && g.ends && o.ends > g.ends) warnings.push("Ends after the agreement does.");
  if (g) {
    const r = reconcile(g, d.options.filter((x) => x.grant === g.id), d.rates.values, ctx.today);
    if (!r.ok) {
      warnings.push(r.warning);
      flags.push("Totals differ");
    }
  }
  const m = matchParcels(o.parcels, d.index);
  if (m.unmatched.length) warnings.push(`Not on the parcel register: ${m.unmatched.join(", ")}.`);
  if (o.unit === "ha" && m.found.length && Number(o.quantity) > 0) {
    const ha = m.found.reduce((s, p) => s + parcelHa(p), 0);
    if (o.quantity > ha * 1.05 + 0.01) warnings.push(`${o.quantity} ha claimed on parcels measuring ${round2(ha)} ha.`);
  }
  if (dates.ends && dates.ends < ctx.today) flags.push("Ended");
  if (o.toConfirm) flags.push("To confirm");
  return { annualAmount: optionAnnual(o), effectiveEnds: dates.ends, _warnings: warnings, _flag: flags.join(", ") || undefined };
}

async function deriveTimber(t, ctx) {
  const d = await loadAll(ctx);
  const warnings = [];
  const flags = [];
  const nowYear = yearOf(ctx.today);
  const area = timberArea(t, d.index);
  const f = timberForecast(t, area, d.rates.values, ctx.today, nowYear + FORECAST_YEARS - 1);
  const next = f.events.find((e) => e.year >= nowYear) || null;
  for (const yr of [t.thinningYear, t.fellingYear]) {
    if (!yr || yr < nowYear || yr > nowYear + LICENCE_WARN_YEARS) continue;
    if (!t.licenceRef) {
      warnings.push(`Work planned for ${yr} and no felling licence recorded. Check whether one is needed and apply in good time.`);
      flags.push("Licence needed");
      break;
    }
    if (t.licenceExpires && t.licenceExpires < `${yr}-12-31`) warnings.push(`The felling licence expires on ${t.licenceExpires}, before the work planned for ${yr} may be done.`);
  }
  if (t.fellingYear && t.thinningYear && t.thinningYear > t.fellingYear) warnings.push("The thinning is planned after the felling.");
  if (!(area > 0)) warnings.push("No area. Give the hectares or link parcels with an area.");
  const m = matchParcels(t.parcels, d.index);
  if (m.unmatched.length) warnings.push(`Not on the parcel register: ${m.unmatched.join(", ")}.`);
  if (t.toConfirm) flags.push("To confirm");
  return {
    age: t.plantingYear ? nowYear - t.plantingYear : null,
    areaUsed: area,
    volumeNow: f.standingNow,
    nextOperation: next ? `${cap(next.kind)} ${next.year}, ${next.volume} m3` : null,
    _warnings: warnings,
    _flag: flags.join(", ") || undefined,
  };
}

const parcelsHelp = "Parcel register ids (LP-...) or RPA parcel ids, one per line.";

const carbonProjects = {
  name: "carbonProjects",
  label: "Carbon projects",
  singular: "Carbon project",
  prefix: "NCC",
  help: "Woodland Carbon Code and Peatland Code projects: where, how far through validation and verification, and the units they produce. Units by vintage are kept on the project page.",
  columns: ["scheme", "status", "areaUsed", "nextVerification", "unitsHeld"],
  title: (r) => r.name,
  fields: [
    { key: "name", label: "Name", type: "text", required: true, placeholder: "Low Moss restoration" },
    { key: "scheme", label: "Code", type: "select", options: CARBON_SCHEMES, required: true },
    { key: "status", label: "Status", type: "select", options: CARBON_STATUSES, required: true },
    { key: "registryId", label: "Registry id", type: "text", help: "The UK Land Carbon Registry project id." },
    { key: "parcels", label: "Parcels", type: "list", help: parcelsHelp },
    { key: "hectares", label: "Hectares", type: "number", min: 0, max: 100000, help: "Net project area. Blank uses the linked parcels." },
    { key: "areaUsed", label: "Hectares used", type: "number", computed: true },
    { key: "speciesGroup", label: "Species group", type: "select", options: SPECIES_GROUPS.filter((g) => g[0] !== "peatland"), help: "Picks the row of the sequestration table. Peatland projects use the peatland row." },
    { key: "plantingYear", label: "Planting year", type: "number", min: 1800, max: 2200 },
    { key: "startDate", label: "Project start", type: "date" },
    { key: "durationYears", label: "Duration in years", type: "number", min: 1, max: MAX_PROJECT_YEARS },
    { key: "validationDate", label: "Validated", type: "date", group: "Verification" },
    { key: "lastVerificationDate", label: "Last verified", type: "date", group: "Verification" },
    { key: "nextVerification", label: "Next verification year", type: "text", computed: true },
    { key: "validator", label: "Validation body", type: "text", group: "Verification" },
    { key: "unitsIssued", label: "Units issued", type: "number", computed: true },
    { key: "unitsSold", label: "Units sold", type: "number", computed: true },
    { key: "unitsHeld", label: "Units held", type: "number", computed: true },
    { key: "remarks", label: "Notes", type: "textarea", group: "Records" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Records", help: "Loaded from an old document; someone still has to check it." },
  ],
  derive: deriveProject,
  validate(rec) {
    if (rec.scheme === "peatland") rec.speciesGroup = null;
  },
};

const carbonUnits = {
  name: "carbonUnits",
  tab: false,
  label: "Carbon units",
  singular: "Carbon units",
  prefix: "NCU",
  help: "Units on a project by vintage: how many were issued, how many sold, at what price and to whom.",
  columns: ["project", "vintage", "unitType", "quantity", "sold"],
  title: (r) => `${r.vintage || ""} ${labelOf(UNIT_TYPES, r.unitType)}`.trim(),
  fields: [
    { key: "project", label: "Project", type: "ref", ref: "carbonProjects", required: true },
    { key: "vintage", label: "Vintage", type: "text", required: true, placeholder: "2026-2030", help: "The monitoring period the units belong to." },
    { key: "unitType", label: "Unit type", type: "select", options: UNIT_TYPES, required: true },
    { key: "quantity", label: "Units issued", type: "number", min: 0, max: 10000000, required: true },
    { key: "sold", label: "Units sold", type: "number", min: 0, max: 10000000 },
    { key: "pricePerUnit", label: "Price per unit", type: "money" },
    { key: "buyer", label: "Buyer", type: "text" },
    { key: "saleDate", label: "Sale date", type: "date" },
    { key: "reference", label: "Registry or contract reference", type: "text" },
  ],
  validate(rec) {
    if ((Number(rec.sold) || 0) > (Number(rec.quantity) || 0)) core.fail("More units sold than issued.");
  },
};

const bngSites = {
  name: "bngSites",
  label: "Biodiversity net gain sites",
  singular: "BNG site",
  prefix: "NCB",
  help: "Habitat bank sites: the baseline, what is proposed, the units of uplift, the legal agreement, the register entry and the 30-year management obligation. Allocations to developers are kept on the site page.",
  columns: ["legalStatus", "upliftArea", "availableArea", "nextMonitoring"],
  title: (r) => r.name,
  fields: [
    { key: "name", label: "Name", type: "text", required: true, placeholder: "Moss Edge habitat bank" },
    { key: "parcels", label: "Parcels", type: "list", help: parcelsHelp },
    { key: "baselineHabitat", label: "Baseline habitat", type: "text", group: "Baseline", placeholder: "Modified grassland" },
    { key: "baselineCondition", label: "Baseline condition", type: "select", options: CONDITIONS, group: "Baseline" },
    { key: "baselineAreaUnits", label: "Baseline area units", type: "number", min: 0, max: 100000, group: "Baseline" },
    { key: "baselineHedgerowUnits", label: "Baseline hedgerow units", type: "number", min: 0, max: 100000, group: "Baseline" },
    { key: "baselineWatercourseUnits", label: "Baseline watercourse units", type: "number", min: 0, max: 100000, group: "Baseline" },
    { key: "proposedHabitat", label: "Proposed habitat", type: "text", group: "Proposal", placeholder: "Lowland meadow" },
    { key: "proposedCondition", label: "Target condition", type: "select", options: CONDITIONS, group: "Proposal" },
    { key: "proposedAreaUnits", label: "Proposed area units", type: "number", min: 0, max: 100000, group: "Proposal" },
    { key: "proposedHedgerowUnits", label: "Proposed hedgerow units", type: "number", min: 0, max: 100000, group: "Proposal" },
    { key: "proposedWatercourseUnits", label: "Proposed watercourse units", type: "number", min: 0, max: 100000, group: "Proposal" },
    { key: "upliftArea", label: "Area units of uplift", type: "number", computed: true },
    { key: "upliftHedgerow", label: "Hedgerow units of uplift", type: "number", computed: true },
    { key: "upliftWatercourse", label: "Watercourse units of uplift", type: "number", computed: true },
    { key: "availableArea", label: "Area units not allocated", type: "number", computed: true },
    { key: "legalType", label: "Legal agreement", type: "select", options: LEGAL_TYPES, group: "Agreement" },
    { key: "legalStatus", label: "Agreement status", type: "select", options: LEGAL_STATUSES, group: "Agreement" },
    { key: "legalDate", label: "Agreement signed", type: "date", group: "Agreement" },
    { key: "responsibleBody", label: "Local planning authority or responsible body", type: "text", group: "Agreement" },
    { key: "registerRef", label: "Gain site register reference", type: "text", group: "Agreement" },
    { key: "managementStart", label: "Management starts", type: "date", group: "Management", help: "The 30-year obligation and the monitoring dates run from here." },
    { key: "managementEnds", label: "Management obligation ends", type: "date", computed: true },
    { key: "monitoringYears", label: "Monitoring years", type: "text", group: "Management", placeholder: "1,2,5,10,15,20,25,30", help: "Years after the start when a report is due. Blank uses the estate setting." },
    { key: "lastMonitoringReport", label: "Last monitoring report sent", type: "date", group: "Management" },
    { key: "nextMonitoring", label: "Next report due", type: "date", computed: true },
    { key: "expectedSaleYear", label: "Expected sale year", type: "number", min: 2000, max: 2200, group: "Management", help: "When the units not yet allocated are expected to sell. Used for the estimate." },
    { key: "remarks", label: "Notes", type: "textarea", group: "Records" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Records", help: "Loaded from an old document; someone still has to check it." },
  ],
  derive: deriveSite,
  validate(rec) {
    if (rec.monitoringYears && !parseYears(rec.monitoringYears).length) core.fail("Monitoring years: list the years as numbers, e.g. 1,2,5,10.");
  },
};

const bngAllocations = {
  name: "bngAllocations",
  tab: false,
  label: "BNG allocations",
  singular: "BNG allocation",
  prefix: "NCA",
  help: "Units from a site reserved, allocated or sold to a development.",
  columns: ["site", "developer", "unitType", "units", "status"],
  title: (r) => `${r.developer || "Developer"}, ${r.units || 0} ${labelOf(BNG_TYPES, r.unitType).toLowerCase()} units`,
  fields: [
    { key: "site", label: "Site", type: "ref", ref: "bngSites", required: true },
    { key: "unitType", label: "Unit type", type: "select", options: BNG_TYPES, required: true },
    { key: "units", label: "Units", type: "number", min: 0, max: 100000, required: true },
    { key: "pricePerUnit", label: "Price per unit", type: "money" },
    { key: "developer", label: "Developer", type: "text", required: true },
    { key: "planningRef", label: "Planning application", type: "text" },
    { key: "status", label: "Status", type: "select", options: ALLOCATION_STATUSES, required: true },
    { key: "date", label: "Date", type: "date", help: "When the money is due or was received." },
  ],
};

const schemeOptions = {
  name: "schemeOptions",
  label: "Scheme options",
  singular: "Scheme option",
  prefix: "NCO",
  help: "Each option in a stewardship or SFI agreement: the code, the parcels, how much and the annual rate. The options for an agreement should add up to what it pays.",
  columns: ["grant", "optionCode", "quantity", "annualAmount", "effectiveEnds"],
  title: (r) => [r.optionCode, r.description].filter(Boolean).join(" ") || r.id,
  fields: [
    { key: "grant", label: "Agreement", type: "ref", ref: "grants", required: true },
    { key: "optionCode", label: "Option code", type: "text", required: true, placeholder: "GS6" },
    { key: "description", label: "Description", type: "text", placeholder: "Management of species-rich grassland" },
    { key: "parcels", label: "Parcels", type: "list", help: parcelsHelp },
    { key: "quantity", label: "Quantity", type: "number", min: 0, max: 10000000, required: true },
    { key: "unit", label: "Unit", type: "select", options: OPTION_UNITS, required: true },
    { key: "annualRate", label: "Annual rate per unit", type: "money", required: true },
    { key: "annualAmount", label: "A year", type: "money", computed: true },
    { key: "starts", label: "Starts", type: "date", help: "Blank uses the agreement's start." },
    { key: "ends", label: "Ends", type: "date", help: "Blank uses the agreement's end." },
    { key: "effectiveEnds", label: "Ends (or the agreement's end)", type: "date", computed: true },
    { key: "remarks", label: "Notes", type: "textarea" },
    { key: "toConfirm", label: "To confirm", type: "bool", help: "Loaded from an old document; someone still has to check it." },
  ],
  derive: deriveOption,
  validate(rec) {
    if (rec.starts && rec.ends && rec.ends < rec.starts) core.fail("The end date is before the start date.");
  },
};

const timberInventory = {
  name: "timberInventory",
  label: "Timber inventory",
  singular: "Timber compartment",
  prefix: "NCT",
  help: "Standing timber by compartment: species, age, yield class, volume and the thinning and felling plan, with the licence.",
  columns: ["compartment", "species", "areaUsed", "volumeNow", "nextOperation"],
  title: timberTitle,
  fields: [
    { key: "compartment", label: "Compartment", type: "text", required: true, placeholder: "18a" },
    { key: "parcels", label: "Parcels", type: "list", help: parcelsHelp },
    { key: "species", label: "Species", type: "text", placeholder: "Sitka spruce" },
    { key: "speciesGroup", label: "Species group", type: "select", options: SPECIES_GROUPS.filter((g) => g[0] !== "peatland") },
    { key: "area", label: "Hectares", type: "number", min: 0, max: 100000, help: "Blank uses the linked parcels." },
    { key: "areaUsed", label: "Hectares used", type: "number", computed: true },
    { key: "plantingYear", label: "Planting year", type: "number", min: 1700, max: 2200 },
    { key: "age", label: "Age", type: "number", computed: true },
    { key: "yieldClass", label: "Yield class", type: "number", min: 0, max: 40, help: "Cubic metres a hectare a year at its best. Used to grow the volume forward." },
    { key: "standingVolume", label: "Standing volume, m3", type: "number", min: 0, max: 10000000, group: "Volume" },
    { key: "surveyDate", label: "Volume measured", type: "date", group: "Volume" },
    { key: "volumeNow", label: "Volume now (estimate), m3", type: "number", computed: true },
    { key: "sawlogPct", label: "Sawlog share, %", type: "number", min: 0, max: 100, group: "Volume", help: "Blank uses the estate setting." },
    { key: "firewoodPct", label: "Firewood share, %", type: "number", min: 0, max: 100, group: "Volume", help: "The rest is small roundwood." },
    { key: "thinningYear", label: "Next thinning", type: "number", min: 1900, max: 2200, group: "Plan" },
    { key: "thinningEvery", label: "Then thin every (years)", type: "number", min: 0, max: 50, group: "Plan" },
    { key: "thinningPct", label: "Thinning takes, %", type: "number", min: 0, max: 100, group: "Plan", help: "Blank uses the estate setting." },
    { key: "fellingYear", label: "Felling year", type: "number", min: 1900, max: 2200, group: "Plan" },
    { key: "nextOperation", label: "Next operation", type: "text", computed: true },
    { key: "licenceRef", label: "Felling licence", type: "text", group: "Plan" },
    { key: "licenceExpires", label: "Licence expires", type: "date", group: "Plan" },
    { key: "remarks", label: "Notes", type: "textarea", group: "Records" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Records", help: "Loaded from an old document; someone still has to check it." },
  ],
  derive: deriveTimber,
  validate(rec) {
    if ((Number(rec.sawlogPct) || 0) + (Number(rec.firewoodPct) || 0) > 100) core.fail("Sawlog and firewood shares add up to more than 100%.");
  },
};

// --------------------------------------------------------------------------
// Calendar, overview, record pages
// --------------------------------------------------------------------------

// Monitoring reports and the end of each BNG site's obligation, carbon
// verifications, felling licences to apply for, and scheme options running
// out.
async function obligations(ctx) {
  const d = await loadAll(ctx);
  const out = [];
  const nowYear = yearOf(ctx.today);
  for (const s of d.sites) {
    const ref = { reg: "bngSites", id: s.id };
    for (const r of monitoringSchedule(s, d.rates.values)) {
      if (r.done) continue;
      out.push({ date: r.date, title: `BNG monitoring report, year ${r.year}: ${s.name}`, kind: "natcap", ref, note: s.responsibleBody ? `To ${s.responsibleBody}` : undefined });
    }
    if (s.managementStart) out.push({ date: core.addMonthsExact(s.managementStart, 360), title: `BNG 30-year management obligation ends: ${s.name}`, kind: "natcap", ref });
  }
  for (const p of d.projects) {
    if (p.status === "feasibility") continue;
    const ha = projectHectares(p, d.index);
    const lastVer = yearOf(p.lastVerificationDate);
    const next = issuanceCycles(p, ha, d.rates.values, d.rates.sequestration.rows).find((c) => c.verificationYear >= nowYear && !(lastVer && c.verificationYear <= lastVer));
    if (next) out.push({ date: `${next.verificationYear}-06-30`, title: `Carbon verification due: ${p.name}`, kind: "natcap", ref: { reg: "carbonProjects", id: p.id }, note: `About ${next.units} units for ${next.from} to ${next.to}. Book the verifier early.` });
  }
  for (const t of d.timber) {
    const ref = { reg: "timberInventory", id: t.id };
    for (const yr of [t.thinningYear, t.fellingYear]) {
      if (!yr || yr < nowYear || t.licenceRef) continue;
      out.push({ date: `${yr - 1}-07-01`, title: `Felling licence needed for ${timberTitle(t)}`, kind: "natcap", ref, note: `Work planned for ${yr}. Check whether a licence is needed and apply in good time.` });
      break;
    }
    if (t.licenceExpires) out.push({ date: t.licenceExpires, title: `Felling licence ${t.licenceRef || ""} expires: ${timberTitle(t)}`.replace(/\s+/g, " "), kind: "natcap", ref });
  }
  // Options that end before their agreement: the agreement's own end is in
  // the grants calendar already.
  const gById = new Map(d.grants.map((g) => [g.id, g]));
  for (const o of d.options) {
    const g = gById.get(o.grant);
    if (!inPlayGrant(g) || !o.ends || (g.ends && o.ends >= g.ends)) continue;
    out.push({ date: o.ends, title: `Scheme option ${o.optionCode} ends: ${g.title}`, kind: "grant", ref: { reg: "schemeOptions", id: o.id }, note: `${poundsText(optionAnnual(o))} a year` });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

async function summary(ctx) {
  const page = await natcapPage({}, ctx);
  const d = await loadAll(ctx);
  const first = page.years[0];
  const sum = (key) => page.years.reduce((s, y) => s + y[key], 0);
  return {
    year: first.year,
    thisYear: first.total,
    thisYearEstimate: first.estimate,
    byLine: { carbon: first.carbon, bng: first.bng, schemes: first.schemes, timber: first.timber },
    tenYears: sum("total"),
    tenYearsEstimate: sum("estimate"),
    carbonProjects: d.projects.length,
    bngSites: d.sites.length,
    timberCompartments: d.timber.length,
    reconciliationProblems: page.reconciliation.filter((r) => !r.ok).length,
    cliffEdges: page.cliffEdges.slice(0, 5),
    comingOutHa: page.replacement.hectares,
    comingOutParcels: page.replacement.parcels.length,
    ratesConfirmed: page.rates.confirmed,
    ratesTotal: page.rates.total,
    missingRates: page.missingRates.map((m) => m.label),
  };
}

async function digest(ctx) {
  const s = await summary(ctx);
  const lines = [];
  if (s.reconciliationProblems) lines.push(`Natural capital: ${s.reconciliationProblems} agreement${s.reconciliationProblems === 1 ? "" : "s"} where the options do not add up to the payment.`);
  if (s.comingOutParcels) lines.push(`Natural capital: ${s.comingOutParcels} parcels (${s.comingOutHa} ha) come out of agreement in the next ${HORIZON_MONTHS} months with nothing to replace them.`);
  return lines;
}

async function related(regName, rec, ctx) {
  const mine = ["carbonProjects", "carbonUnits", "bngSites", "bngAllocations", "schemeOptions", "timberInventory"];
  if (!mine.includes(regName)) return undefined;
  const d = await loadAll(ctx);
  const parcels = (refs) => {
    const m = matchParcels(refs, d.index);
    return { parcels: m.found.map(brief), unmatched: m.unmatched };
  };
  const v = d.rates.values;
  if (regName === "carbonProjects") {
    const ha = projectHectares(rec, d.index);
    const units = d.units.filter((u) => u.project === rec.id);
    const cycles = issuanceCycles(rec, ha, v, d.rates.sequestration.rows);
    const income = carbonIncome(rec, units, cycles, v, ctx.today);
    return { ...parcels(rec.parcels), units: units.map((u) => ({ ...u, _title: carbonUnits.title(u) })), totals: unitTotals(units), cycles, income, hectares: ha, rates: rateSnapshot(d.rates, "carbon") };
  }
  if (regName === "carbonUnits") {
    const p = d.projects.find((x) => x.id === rec.project);
    return { project: p ? { id: p.id, _title: p.name } : null };
  }
  if (regName === "bngSites") {
    const allocs = d.allocations.filter((a) => a.site === rec.id);
    const inc = bngIncome(rec, allocs, v);
    return { ...parcels(rec.parcels), allocations: allocs.map((a) => ({ ...a, _title: bngAllocations.title(a) })), position: inc.position, income: { recorded: inc.recorded, estimate: inc.estimate }, monitoring: monitoringSchedule(rec, v), rates: rateSnapshot(d.rates, "bng") };
  }
  if (regName === "bngAllocations") {
    const s = d.sites.find((x) => x.id === rec.site);
    return { site: s ? { id: s.id, _title: s.name } : null };
  }
  if (regName === "schemeOptions") {
    const g = d.grants.find((x) => x.id === rec.grant);
    return { ...parcels(rec.parcels), reconciliation: g ? reconcile(g, d.options.filter((o) => o.grant === g.id), v, ctx.today) : null };
  }
  const nowYear = yearOf(ctx.today);
  const area = timberArea(rec, d.index);
  return { ...parcels(rec.parcels), forecast: timberForecast(rec, area, v, ctx.today, nowYear + FORECAST_YEARS - 1), rates: rateSnapshot(d.rates, "timber") };
}

// The rates behind a record's figures, for its page.
function rateSnapshot(rates, group) {
  return rates.list.filter((r) => r.group === group).concat(group === "carbon" ? [{ key: "sequestration", label: "Sequestration table", value: null, source: rates.sequestration.source, asOf: rates.sequestration.asOf, confirmed: rates.sequestration.confirmed }] : []);
}

const routes = {
  "GET natcap": ({ q, ctx }) => natcapPage(q, ctx),
  "GET natcapfor": ({ q, ctx }) => natcapFor(q, ctx),
  "GET natcaprates": async ({ ctx }) => {
    const r = await loadRates(ctx);
    return { today: ctx.today, groups: RATE_GROUPS, rates: r.list, sequestration: { ...r.sequestration, groups: SPECIES_GROUPS }, confirmed: r.confirmed, total: r.total };
  },
  // body { key, value, source, asOf } or { key: "sequestration", rows, source, asOf } or { key, reset: true }.
  "POST natcaprates": async ({ user, body, ctx }) => {
    const doc = await store.getDoc(RATES_DOC);
    const next = applyRateChange(doc, body || {}, (user && user.email) || "system", ctx.today);
    await store.setDoc(RATES_DOC, next);
    ctx._natcapRates = null;
    ctx.natcapRates = null;
    const r = resolveRates(next);
    return { rates: r.list, sequestration: { ...r.sequestration, groups: SPECIES_GROUPS }, confirmed: r.confirmed, total: r.total };
  },
};

module.exports = {
  area: "estate",
  registers: [carbonProjects, carbonUnits, bngSites, bngAllocations, schemeOptions, timberInventory],
  routes,
  obligations,
  summary,
  digest,
  related,
  // For tests and the screens.
  RATES_DOC,
  RATE_DEFS,
  AGE_BANDS,
  LAND_SCHEMES,
  helpers: {
    resolveRates,
    applyRateChange,
    parseYears,
    seqRate,
    issuanceCycles,
    carbonIncome,
    unitTotals,
    bngUplift,
    bngPosition,
    bngIncome,
    monitoringSchedule,
    optionAnnual,
    reconcile,
    schemeIncome,
    cliffEdges,
    replacementPlanning,
    blendedPrice,
    timberForecast,
    amountInYear,
    matchParcels,
    parcelIndex,
    incomeTable,
    natcapPage,
  },
};
