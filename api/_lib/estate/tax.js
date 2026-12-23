// Tax: an owner-only planning model for the estate's inheritance tax reliefs,
// heritage undertakings, Making Tax Digital property figures and VAT options
// to tax.
//
// Everything here is a PLANNING MODEL, not advice and not a tax return. Every
// rate and threshold is a setting the owner can change, stored with its source
// and the date it was last checked ("tax:settings" in the store). The screens
// say so beside every figure.
//
// Registers:
//   ihtAssets             optional overrides per property or land parcel: value,
//                         agricultural value, relief, ownership shares, the
//                         facts the rules cannot read from the other registers
//   heritageUndertakings  conditional exemption undertakings and their reports
//   optionsToTax          VAT options to tax, HMRC acknowledgement and document
//   taxEntries            property income and expenses not held elsewhere
//                         (premiums, finance costs, professional fees...)
//
// Nothing is sent to HMRC. MTD quarterly updates need HMRC developer
// registration and either bridging software or our own client later.

const core = require("./core");
const { store } = require("../store");

const SETTINGS_DOC = "tax:settings";
const DEFAULTS_CHECKED = "2026-12-23"; // the day the defaults below were written

// --------------------------------------------------------------------------
// Settings: every number the model uses, with where it comes from
// --------------------------------------------------------------------------

const SETTING_DEFS = [
  // Inheritance tax
  { key: "regimeFrom", group: "iht", label: "Capped APR and BPR from", type: "date", value: "2026-04-06",
    source: "Autumn Budget 2024 reform of APR and BPR, legislated in Finance Act 2026. Deaths before this date: 100% relief without a cap." },
  { key: "allowance", group: "iht", label: "100% relief allowance per individual", type: "money", value: 100000000,
    source: "Combined APR and BPR allowance, as first announced (£1,000,000). The government announced on 23 December 2025 that it would be £2,500,000. Check the figure in force and set it here." },
  { key: "allowanceTransferable", group: "iht", label: "Unused allowance transferable between spouses", type: "bool", value: true,
    source: "Announced at Autumn Budget 2025 for spouses and civil partners, including where the first death was before 6 April 2026. Check the legislation before relying on it." },
  { key: "reliefAbove", group: "iht", label: "Relief above the allowance", type: "percent", value: 50,
    source: "APR and BPR at 50% on qualifying value above the allowance." },
  { key: "letPre1995Rate", group: "iht", label: "APR on land let before 1 September 1995", type: "percent", value: 50,
    source: "IHTA 1984 s.116(2) and (6): 50% where the tenancy began before 1 September 1995 and no vacant possession within 24 months, unless 1981 transitional relief applies. Does not use the allowance." },
  { key: "ihtRate", group: "iht", label: "Inheritance tax rate", type: "percent", value: 40,
    source: "IHTA 1984 Sch 1. The 36% charity rate is not modelled." },
  { key: "nilRateBand", group: "iht", label: "Nil rate band", type: "money", value: 32500000,
    source: "IHTA 1984 Sch 1, frozen at £325,000 (to 5 April 2030, extended to 2031 at Autumn Budget 2025)." },
  { key: "residenceNilRateBand", group: "iht", label: "Residence nil rate band", type: "money", value: 17500000,
    source: "IHTA 1984 s.8D, £175,000, frozen on the same basis as the nil rate band." },
  { key: "rnrbTaperThreshold", group: "iht", label: "Residence band taper starts at", type: "money", value: 200000000,
    source: "IHTA 1984 s.8D(5): net estate (before reliefs and exemptions) above £2,000,000." },
  { key: "rnrbTaperPercent", group: "iht", label: "Residence band lost per £1 above the taper", type: "percent", value: 50,
    source: "£1 of residence band lost for every £2 over the taper threshold." },
  // Making Tax Digital
  { key: "mtdQuarterBasis", group: "mtd", label: "MTD quarters", type: "select", options: [["tax", "Standard (6 April to 5 July...)"], ["calendar", "Calendar quarter election (1 April to 30 June...)"]], value: "tax",
    source: "HMRC MTD for Income Tax: standard update periods, or an election for calendar quarters. Deadlines are the same either way: 7 August, 7 November, 7 February, 7 May." },
  { key: "mtdThreshold2026", group: "mtd", label: "MTD from 6 April 2026 if qualifying income over", type: "money", value: 5000000,
    source: "HMRC: qualifying income (gross self-employment and property) over £50,000 in 2024-25." },
  { key: "mtdThreshold2027", group: "mtd", label: "MTD from 6 April 2027 if qualifying income over", type: "money", value: 3000000,
    source: "HMRC: over £30,000 in 2025-26." },
  { key: "mtdThreshold2028", group: "mtd", label: "MTD from 6 April 2028 if qualifying income over", type: "money", value: 2000000,
    source: "HMRC: over £20,000 in 2026-27 (announced, Finance Act 2026)." },
  // VAT
  { key: "vatRate", group: "vat", label: "VAT standard rate", type: "percent", value: 20,
    source: "VATA 1994 s.2. Used to take VAT out of rent received on opted property for MTD." },
  { key: "otaNotifyDays", group: "vat", label: "Days to notify an option to tax", type: "number", value: 30,
    source: "VATA 1994 Sch 10 para 20: notify HMRC (form VAT1614A) within 30 days of the option, or later if HMRC allow." },
];

const OWNER_TYPES = [["individual", "Individual"], ["trustees", "Trustees"], ["company", "Company"], ["partnership", "Partnership"]];

function defaultSettings() {
  const values = {};
  const sources = {};
  for (const d of SETTING_DEFS) {
    values[d.key] = d.value;
    sources[d.key] = { source: d.source, checked: DEFAULTS_CHECKED, by: "default" };
  }
  return {
    values,
    sources,
    owners: [{ key: "owner1", name: "Owner 1", type: "individual", defaultShare: 100, spouse: "", transferredNrbPercent: 0, transferredRnrbPercent: 0, transferredAllowance: 0, otherNetAssets: 0, mtdFrom: "" }],
    mtdDone: [],
  };
}

// The saved settings laid over the defaults, so a new setting gets its default.
async function loadSettings() {
  const saved = (await store.getDoc(SETTINGS_DOC)) || {};
  const base = defaultSettings();
  return {
    values: { ...base.values, ...(saved.values || {}) },
    sources: { ...base.sources, ...(saved.sources || {}) },
    owners: Array.isArray(saved.owners) && saved.owners.length ? saved.owners : base.owners,
    mtdDone: Array.isArray(saved.mtdDone) ? saved.mtdDone : [],
  };
}

function cleanSettingValue(def, v) {
  switch (def.type) {
    case "money": {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > 1e12) core.fail(`${def.label} must be a whole number of pence.`);
      return n;
    }
    case "percent": {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 100) core.fail(`${def.label} must be between 0 and 100.`);
      return n;
    }
    case "number": {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > 3650) core.fail(`${def.label} must be a whole number.`);
      return n;
    }
    case "bool":
      return v === true || v === "true" || v === "yes" || v === 1 || v === "1";
    case "date":
      return core.cleanValue({ label: def.label, type: "date", required: true }, v);
    case "select":
      if (!def.options.some((o) => o[0] === v)) core.fail(`${def.label}: "${String(v).slice(0, 20)}" is not one of the choices.`);
      return v;
    default:
      core.fail("Unknown setting.");
  }
  return null;
}

const OWNER_KEY = /^[a-z0-9][a-z0-9-]{0,23}$/;

function cleanOwners(list) {
  if (!Array.isArray(list) || !list.length) core.fail("Add at least one owner.");
  if (list.length > 12) core.fail("At most 12 owners.");
  const keys = new Set();
  const out = list.map((o, i) => {
    const key = String((o && o.key) || "").trim().toLowerCase();
    if (!OWNER_KEY.test(key)) core.fail(`Owner ${i + 1}: the short key must be letters, numbers or dashes, such as "tom".`);
    if (keys.has(key)) core.fail(`Owner key "${key}" is used twice.`);
    keys.add(key);
    const name = String(o.name || "").trim().slice(0, 80);
    if (!name) core.fail(`Owner ${i + 1} needs a name.`);
    const pct = (v, label) => {
      const n = Number(v || 0);
      if (!Number.isFinite(n) || n < 0 || n > 100) core.fail(`${name}: ${label} must be between 0 and 100.`);
      return n;
    };
    const pence = (v, label) => {
      const n = Number(v || 0);
      if (!Number.isInteger(n) || Math.abs(n) > 1e12) core.fail(`${name}: ${label} must be a whole number of pence.`);
      return n;
    };
    const type = OWNER_TYPES.some((t) => t[0] === o.type) ? o.type : "individual";
    const mtdFrom = o.mtdFrom ? core.cleanValue({ label: `${name}: MTD from`, type: "date" }, o.mtdFrom) : "";
    return {
      key,
      name,
      type,
      defaultShare: pct(o.defaultShare, "default share"),
      spouse: String(o.spouse || "").trim().toLowerCase().slice(0, 24),
      transferredNrbPercent: pct(o.transferredNrbPercent, "nil rate band transferred"),
      transferredRnrbPercent: pct(o.transferredRnrbPercent, "residence band transferred"),
      transferredAllowance: Math.max(0, pence(o.transferredAllowance, "allowance transferred")),
      otherNetAssets: pence(o.otherNetAssets, "other net assets"),
      mtdFrom,
    };
  });
  const total = out.reduce((s, o) => s + o.defaultShare, 0);
  if (Math.abs(total - 100) > 0.001) core.fail(`Default shares add up to ${total}%. They must add up to 100%.`);
  for (const o of out) if (o.spouse && !keys.has(o.spouse)) core.fail(`${o.name}: spouse "${o.spouse}" is not one of the owners.`);
  return out;
}

// body: { values: {key: v}, sources: {key: "text"}, owners: [...] }. Changing a
// value or its source stamps it as checked today by this person.
async function saveSettings(body, user, ctx) {
  const cur = await loadSettings();
  const next = JSON.parse(JSON.stringify(cur));
  const values = (body && body.values) || {};
  const sources = (body && body.sources) || {};
  for (const def of SETTING_DEFS) {
    const changedValue = def.key in values && JSON.stringify(cleanSettingValue(def, values[def.key])) !== JSON.stringify(cur.values[def.key]);
    const changedSource = def.key in sources && String(sources[def.key]).trim() !== cur.sources[def.key].source;
    if (changedValue) next.values[def.key] = cleanSettingValue(def, values[def.key]);
    if (changedSource) next.sources[def.key] = { ...next.sources[def.key], source: String(sources[def.key]).trim().slice(0, 600) };
    if (changedValue || changedSource || (Array.isArray(body.confirm) && body.confirm.includes(def.key))) {
      next.sources[def.key] = { ...next.sources[def.key], checked: ctx.today, by: user ? user.email : "system" };
    }
  }
  if (body && body.owners) next.owners = cleanOwners(body.owners);
  await store.setDoc(SETTINGS_DOC, next);
  return next;
}

function describeSettings(s) {
  return SETTING_DEFS.map((d) => ({ key: d.key, group: d.group, label: d.label, type: d.type, options: d.options, value: s.values[d.key], defaultValue: d.value, ...s.sources[d.key] }));
}

// --------------------------------------------------------------------------
// Small helpers
// --------------------------------------------------------------------------

function gbp(pence) {
  const p = Math.round(Number(pence) || 0);
  return (p < 0 ? "-£" : "£") + (Math.abs(p) / 100).toLocaleString("en-GB", { minimumFractionDigits: 0, maximumFractionDigits: 0 });
}

function isLive(t, today) {
  if (!t || t.archived) return false;
  if (t.status) return t.status !== "ended";
  return !(t.endDate && t.endDate < today);
}

async function loadIf(ctx, name) {
  return ctx.registers && ctx.registers[name] ? ctx.load(name) : [];
}

// "tom=60\njack=40" or ["tom=60", "jack: 40"] -> { tom: 60, jack: 40 }
function parseShares(lines) {
  const out = {};
  for (const line of lines || []) {
    const m = String(line).match(/^\s*([a-z0-9][a-z0-9-]*)\s*[=:]\s*(\d+(?:\.\d+)?)\s*%?\s*$/i);
    if (!m) core.fail(`Owner share "${String(line).slice(0, 30)}" should look like "tom=50".`);
    out[m[1].toLowerCase()] = (out[m[1].toLowerCase()] || 0) + Number(m[2]);
  }
  return out;
}

function sharesFor(override, owners) {
  if (override && Array.isArray(override.owners) && override.owners.length) return parseShares(override.owners);
  const out = {};
  for (const o of owners) if (o.defaultShare) out[o.key] = o.defaultShare;
  return out;
}

// --------------------------------------------------------------------------
// IHT: classification
// --------------------------------------------------------------------------

const RELIEFS = [
  ["auto", "Work it out"],
  ["apr", "APR (agricultural value)"],
  ["apr-bpr", "APR, with BPR on value above agricultural value"],
  ["apr-50", "APR at the let-before-1995 rate"],
  ["bpr", "BPR (trading business)"],
  ["woodland", "Woodland relief election (deferral)"],
  ["heritage", "Heritage conditional exemption"],
  ["none", "No relief"],
];
const RELIEF_LABEL = Object.fromEntries(RELIEFS);

const AG_LAND_USES = ["pasture", "meadow", "arable", "orchard", "yard-buildings"];
const ENV_SCHEMES = ["cs-higher-tier", "cs-mid-tier", "hls", "sfi", "woodland"];
const RESIDENTIAL_TYPES = ["ast", "periodic", "regulated", "long-lease"];
const AGRI_TYPES = ["fbt", "ahah-1986", "licence"];
const APR_100_FROM = "1995-09-01";

// Works out the likely relief for one asset from what the registers know.
// facts: { assetType: "property"|"parcel", kind, landUse, conditionallyExempt,
//          inHand, tenancies: [{tenancyType, startDate}], environmentalGrant,
//          override: ihtAssets record or null }
// Returns { relief, reasons: [], review: [] }. Reasons cite the IHTA 1984
// section the rule rests on so the adviser can check it.
function classify(f) {
  const o = f.override || {};
  const reasons = [];
  const review = [];
  const done = (relief) => ({ relief, reasons, review });

  if (o.relief && o.relief !== "auto") {
    reasons.push(`Set by hand: ${RELIEF_LABEL[o.relief] || o.relief}.`);
    if (o.relief === "heritage" && !f.conditionallyExempt) review.push("Set to heritage, but the property is not marked conditionally exempt.");
    return done(o.relief);
  }
  if (f.conditionallyExempt) {
    reasons.push("Conditionally exempt (IHTA 1984 ss.30 to 35): left out of the chargeable estate while the undertakings are kept. A breach, or a sale, brings a charge.");
    return done("heritage");
  }

  const types = (f.tenancies || []).map((t) => t.tenancyType || "other");
  const letForAgriculture = types.length && types.every((t) => AGRI_TYPES.includes(t));
  const ownTest = o.ownershipTest === "met" ? "met" : o.ownershipTest === "not-met" ? "not-met" : "unknown";
  const ownershipNote = (years) => {
    if (ownTest === "not-met") review.push(`The ${years} year ownership or occupation test is marked not met: no relief until it is.`);
    else if (ownTest === "unknown") review.push(`Confirm the ${years} year test (IHTA 1984 s.117 for APR, s.106 for BPR).`);
  };

  // Agricultural land and buildings: farms, land, and parcels used for farming.
  const agricultural = f.assetType === "parcel" ? AG_LAND_USES.includes(f.landUse) : ["farm", "land"].includes(f.kind);
  if (agricultural) {
    if (f.assetType === "parcel" && f.landUse === "yard-buildings") review.push("Farm buildings qualify only if of a character appropriate and occupied for agriculture (s.115(2)).");
    if (!types.length || f.inHand) {
      reasons.push("In hand: occupied for agriculture by the owner. APR (s.116(2)(a)) needs two years' occupation (s.117(a)).");
      if (f.assetType === "property") review.push("No current tenancy, so treated as farmed in hand. Confirm it is farmed by the owner and not let informally or idle.");
      ownershipNote(2);
      if (f.kind === "farm") {
        if (o.farmhouse === "character-appropriate") reasons.push("Farmhouse marked as of a character appropriate to the land (s.115(2)).");
        else if (o.farmhouse === "not-appropriate") review.push("Farmhouse marked not character appropriate: take its value out of the agricultural value.");
        else review.push("If there is a farmhouse, mark the character appropriate test (s.115(2), Lloyds TSB v IRC [2002] STC (SCD) 468).");
      }
      if (o.tradingBusiness) {
        reasons.push("Farmed as a trading business: BPR (s.104) may cover value above agricultural value (s.114 gives APR priority).");
        return done("apr-bpr");
      }
      return done("apr");
    }
    if (letForAgriculture) {
      const pre = (f.tenancies || []).filter((t) => t.tenancyType === "ahah-1986" && (!t.startDate || t.startDate < APR_100_FROM));
      if (pre.length) {
        if (pre.some((t) => !t.startDate)) review.push("A 1986 Act tenancy has no start date. Before 1 September 1995 means the lower rate.");
        reasons.push("Let on an Agricultural Holdings Act 1986 tenancy that began before 1 September 1995: APR at the lower rate (s.116(2)), which does not use the allowance. 1981 transitional relief, or a succession tenancy from 1 September 1995, gives 100%.");
        review.push("Check for 1981 transitional relief (s.116(2)(b)) and any succession since 1 September 1995.");
        ownershipNote(7);
        return done("apr-50");
      }
      if (types.includes("fbt")) reasons.push("Let on a farm business tenancy, so it began after 1 September 1995: APR at 100% (s.116(2)(c)).");
      if (types.includes("ahah-1986")) {
        reasons.push("1986 Act tenancy granted on or after 1 September 1995 (a succession tenancy): APR at 100% (s.116(2)(c)).");
        review.push("Check the 1986 Act tenancy really began on or after 1 September 1995.");
      }
      if (types.includes("licence")) {
        reasons.push("Grazing licence: APR if the land is occupied for agriculture, by the owner or the grazier (s.117(b)).");
        review.push("Check the licence is a true licence and not an FBT or a 1986 Act tenancy.");
      }
      reasons.push("Let land needs seven years' ownership while occupied for agriculture (s.117(b)).");
      ownershipNote(7);
      return done("apr");
    }
    if (types.includes("family-use")) {
      review.push("Family use on agricultural land: relief turns on who farms it and on what terms. Record the arrangement.");
      return done("none");
    }
    reasons.push("Let on a non-agricultural tenancy: not occupied for agriculture, so no APR. A letting is an investment, so no BPR (s.105(3)).");
    if (types.some((t) => AGRI_TYPES.includes(t))) review.push("Part let for agriculture and part not. Split the value with an override.");
    return done("none");
  }

  // Land under an environmental agreement (moss, scrub and the like).
  if (f.assetType === "parcel" && ["moss-wetland", "scrub"].includes(f.landUse)) {
    if (f.environmentalGrant || o.environmentalAgreement) {
      reasons.push("Land managed under an environmental agreement with a public body: APR from 6 April 2025 (the environmental land management extension).");
      ownershipNote(f.inHand ? 2 : 7);
      return done("apr");
    }
    reasons.push("Moss, wetland or scrub not in an environmental agreement and not farmed: no relief.");
    review.push("If it is grazed or in an environmental agreement, record it.");
    return done("none");
  }

  // Woodland.
  if (f.landUse === "woodland") {
    if (o.tradingBusiness) {
      reasons.push("Woodland run commercially as a business: BPR (s.104), as woodland managed for profit is a trade.");
      ownershipNote(2);
      review.push("Commercial woodland BPR needs evidence of a business run with a view to profit.");
      return done("bpr");
    }
    if (o.woodlandElection) {
      reasons.push("Woodland relief (s.125) elected: tax on the timber (not the land) is deferred until it is sold. Not taken off the estimate here.");
      return done("woodland");
    }
    reasons.push("Woodland not run as a business. Woodland occupied with agricultural land and ancillary to it can get APR (s.115(2)); otherwise consider woodland relief (s.125).");
    review.push("Decide: ancillary to the farm, commercial woodland, or woodland relief.");
    return done("none");
  }

  if (f.assetType === "parcel") {
    review.push("This land use does not fit a relief by itself. Set the relief by hand if it should have one.");
    return done("none");
  }

  // Buildings.
  if (f.kind === "dwelling") {
    if (o.farmhouse === "character-appropriate") {
      reasons.push("Farmhouse of a character appropriate, occupied with the farm: APR on its agricultural value (s.115(2)).");
      ownershipNote(types.length ? 7 : 2);
      return done("apr");
    }
    if (types.includes("service")) {
      if (o.agriculturalWorker) {
        reasons.push("Cottage occupied by a farm employee for the farming: APR (s.117, s.169).");
        ownershipNote(2);
        return done("apr");
      }
      reasons.push("Service occupancy. Only if the occupier works in the farming business does APR apply.");
      review.push("Mark 'Occupied by a farm employee' if they work on the farm.");
      return done("none");
    }
    if (o.tradingBusiness) {
      reasons.push("Marked as a serviced trading business: BPR is possible only with substantial services (Pawson [2013] UKUT 050 (TCC)). Holiday lets usually fail.");
      review.push("Take advice before relying on BPR for a holiday let.");
      ownershipNote(2);
      return done("bpr");
    }
    if (types.includes("family-use")) reasons.push("Family use: no relief. If it was given away, check the gift with reservation rules.");
    else if (types.some((t) => RESIDENTIAL_TYPES.includes(t))) reasons.push("Residential letting: an investment, so no APR and no BPR (s.105(3)).");
    else if (!types.length) reasons.push("Vacant or owner occupied house: no APR or BPR. It may carry the residence nil rate band.");
    else reasons.push("No relief for this kind of occupation.");
    return done("none");
  }
  if (f.kind === "commercial" || f.kind === "sporting" || f.kind === "other") {
    if (o.tradingBusiness) {
      reasons.push("Marked as used in the owner's trading business (for example a serviced holiday let business, equestrian centre run in hand): BPR (s.104) if mainly trading.");
      review.push("BPR is lost if the business is mainly making or holding investments, which includes letting (s.105(3)). Check.");
      ownershipNote(2);
      return done("bpr");
    }
    if (types.length) reasons.push(`${f.kind === "sporting" ? "Sporting rights let" : "Let commercial property"}: an investment business, so no BPR (s.105(3)).`);
    else reasons.push("Not let and not marked as used in a trading business: no relief.");
    if (f.kind === "other") review.push("Kind 'other': check what this is.");
    return done("none");
  }
  review.push("Not enough facts to classify. Set the relief by hand.");
  return done("none");
}

// Every property and parcel with its facts, its override and its relief.
async function gatherAssets(ctx, settings) {
  const [props, tens, parcels, grants, overrides] = await Promise.all([
    loadIf(ctx, "properties"), loadIf(ctx, "tenancies"), loadIf(ctx, "parcels"), loadIf(ctx, "grants"), ctx.load("ihtAssets"),
  ]);
  const live = tens.filter((t) => isLive(t, ctx.today));
  const tById = new Map(tens.map((t) => [t.id, t]));
  const gById = new Map(grants.map((g) => [g.id, g]));
  const byProp = new Map();
  const byParcel = new Map();
  for (const o of overrides) {
    if (o.archived) continue;
    if (o.parcel) byParcel.set(o.parcel, o);
    else if (o.property) byProp.set(o.property, o);
  }
  const out = [];
  for (const p of props) {
    if (p.archived) continue;
    const o = byProp.get(p.id) || null;
    const ts = live.filter((t) => t.property === p.id);
    const facts = { assetType: "property", kind: p.kind, conditionallyExempt: Boolean(p.conditionallyExempt), tenancies: ts.map((t) => ({ tenancyType: t.tenancyType, startDate: t.startDate })), override: o };
    out.push(buildAsset({ id: p.id, reg: "properties", name: p.name, kind: p.kind, facts, override: o, value: o && o.marketValue != null ? o.marketValue : p.capitalValue, valuationDate: (o && o.valuationDate) || p.valuationDate || null, tenancyTypes: ts.map((t) => t.tenancyType || "other"), toConfirm: p.toConfirm }, settings));
  }
  for (const pc of parcels) {
    if (pc.archived) continue;
    const o = byParcel.get(pc.id) || null;
    const t = pc.tenancy ? tById.get(pc.tenancy) : null;
    const ts = t && isLive(t, ctx.today) ? [t] : [];
    const env = (pc.grants || []).some((id) => {
      const g = gById.get(id);
      return g && !g.archived && g.status === "active" && ENV_SCHEMES.includes(g.scheme);
    });
    const facts = { assetType: "parcel", kind: "land", landUse: pc.landUse, inHand: Boolean(pc.inHand), tenancies: ts.map((x) => ({ tenancyType: x.tenancyType, startDate: x.startDate })), environmentalGrant: env, override: o };
    // A parcel's value is usually inside its property's capital value. It only
    // counts on its own when an override gives it a value.
    const own = o && o.marketValue != null;
    const asset = buildAsset({ id: pc.id, reg: "parcels", name: pc.name, kind: pc.landUse || "land", facts, override: o, value: own ? o.marketValue : null, valuationDate: (o && o.valuationDate) || null, tenancyTypes: ts.map((x) => x.tenancyType || "other"), toConfirm: pc.toConfirm, parcel: true, property: pc.property || null }, settings);
    if (!own) {
      asset.counted = false;
      asset.review = asset.review.filter((r) => !r.startsWith("No value"));
      asset.note = pc.property ? "Value counted in its property. Add an override with a value to model this parcel on its own." : "No value: add an override with a value to include it.";
    } else if (pc.property) asset.review.push("Check this parcel's value is not also inside its property's capital value.");
    out.push(asset);
  }
  return out;
}

function buildAsset(a, settings) {
  const c = classify(a.facts);
  const o = a.override || {};
  const review = c.review.slice();
  const value = Number.isInteger(a.value) ? a.value : null;
  if (value === null) review.push("No value. Add the capital value on the property or an override.");
  let agValue = null;
  if (["apr", "apr-bpr", "apr-50"].includes(c.relief)) {
    if (Number.isInteger(o.agriculturalValue)) {
      agValue = Math.min(o.agriculturalValue, value || 0);
      if (o.agriculturalValue > (value || 0)) review.push("Agricultural value is more than market value; capped at market value.");
    } else {
      agValue = value;
      review.push("Agricultural value not given: market value used. APR is on agricultural value only (s.115(3)); hope or development value is not relieved.");
    }
  }
  if (a.valuationDate && settings && a.valuationDate < shiftYears(settings.today || a.valuationDate, -3)) review.push(`Valuation dated ${a.valuationDate}, more than three years old.`);
  let shares;
  try {
    shares = sharesFor(o, settings.owners);
  } catch (e) {
    shares = {};
    review.push(e.message);
  }
  const shareTotal = Object.values(shares).reduce((s, v) => s + v, 0);
  if (Math.abs(shareTotal - 100) > 0.001) review.push(`Owner shares add up to ${shareTotal}%, not 100%.`);
  for (const k of Object.keys(shares)) if (!settings.owners.some((x) => x.key === k)) review.push(`Owner "${k}" is not in the settings.`);
  if (a.toConfirm) review.push("The underlying record is marked to confirm.");
  return {
    id: a.id,
    reg: a.reg,
    name: a.name,
    kind: a.kind,
    property: a.property || null,
    overrideId: a.override ? a.override.id : null,
    tenancyTypes: a.tenancyTypes,
    relief: c.relief,
    reliefLabel: RELIEF_LABEL[c.relief],
    value,
    agValue,
    valuationDate: a.valuationDate,
    shares,
    residence: Boolean(o.residence),
    reasons: c.reasons,
    review,
    needsReview: review.length > 0,
    counted: true,
    facts: a.facts,
  };
}

function shiftYears(iso, n) {
  return core.addMonthsExact(iso, 12 * n);
}

// --------------------------------------------------------------------------
// IHT: the estimate per owner
// --------------------------------------------------------------------------

// assets: from gatherAssets (or tests). settings: loadSettings(). today: ISO.
// All arithmetic in pence; rounding once per owner at the end of each line.
function computeIht(assets, settings, today) {
  const v = settings.values;
  const capped = today >= v.regimeFrom;
  const owners = settings.owners.map((ow) => {
    const lines = [];
    let gross = 0;
    let heritage = 0;
    let pool100 = 0;
    let pool50 = 0;
    let residenceValue = 0;
    const perAsset = [];
    for (const a of assets) {
      if (!a.counted || a.value === null) continue;
      const pct = (a.shares[ow.key] || 0) / 100;
      if (!pct) continue;
      const share = a.value * pct;
      const ag = (a.agValue === null ? 0 : a.agValue) * pct;
      gross += share;
      let q100 = 0;
      let q50 = 0;
      if (a.relief === "heritage") heritage += share;
      else if (a.relief === "apr") q100 = ag;
      else if (a.relief === "apr-bpr" || a.relief === "bpr") q100 = share;
      else if (a.relief === "apr-50") q50 = ag;
      pool100 += q100;
      pool50 += q50;
      if (a.residence) residenceValue += share;
      perAsset.push({ id: a.id, name: a.name, relief: a.relief, share: Math.round(share), q100: Math.round(q100), q50: Math.round(q50) });
    }
    const other = Number(ow.otherNetAssets) || 0;
    const estate = gross + other;
    const allowance = v.allowance + (v.allowanceTransferable ? Number(ow.transferredAllowance) || 0 : 0);
    const used = capped ? Math.min(pool100, allowance) : pool100;
    const relief100 = capped ? used + ((pool100 - used) * v.reliefAbove) / 100 : pool100;
    const relief50 = (pool50 * v.letPre1995Rate) / 100;
    // Each asset's share of the allowance, in proportion to its qualifying value.
    for (const pa of perAsset) {
      pa.allowanceUsed = pool100 ? Math.round((pa.q100 / pool100) * used) : 0;
      pa.reliefAmount = capped ? pa.allowanceUsed + Math.round(((pa.q100 - pa.allowanceUsed) * v.reliefAbove) / 100) + Math.round((pa.q50 * v.letPre1995Rate) / 100) : pa.q100 + Math.round((pa.q50 * v.letPre1995Rate) / 100);
    }
    const chargeable = Math.max(0, estate - heritage - relief100 - relief50);
    const nrb = v.nilRateBand * (1 + Math.min(100, Number(ow.transferredNrbPercent) || 0) / 100);
    const rnrbMax = v.residenceNilRateBand * (1 + Math.min(100, Number(ow.transferredRnrbPercent) || 0) / 100);
    // The taper looks at the net estate before reliefs and exemptions.
    const taper = Math.max(0, estate - v.rnrbTaperThreshold) * (v.rnrbTaperPercent / 100);
    const rnrbAvailable = Math.max(0, rnrbMax - taper);
    const rnrb = Math.min(rnrbAvailable, residenceValue);
    const taxable = Math.max(0, chargeable - nrb - rnrb);
    const tax = Math.round((taxable * v.ihtRate) / 100);
    const R = Math.round;
    lines.push(["Share of estate assets modelled", R(gross)]);
    if (other) lines.push(["Other net assets (from settings)", R(other)]);
    if (heritage) lines.push(["Less conditionally exempt heritage property", -R(heritage)]);
    if (pool100) {
      lines.push([`Value qualifying for 100% APR or BPR: ${gbp(pool100)}`, null]);
      lines.push([capped ? `Less allowance at 100% (allowance ${gbp(allowance)})` : "Less 100% relief (death before the cap applies)", -R(used)]);
      if (capped && pool100 > used) lines.push([`Less ${v.reliefAbove}% relief on ${gbp(pool100 - used)} above the allowance`, -R(relief100 - used)]);
    }
    if (pool50) lines.push([`Less ${v.letPre1995Rate}% APR on ${gbp(pool50)} let before 1 September 1995`, -R(relief50)]);
    lines.push(["Chargeable estate", R(chargeable)]);
    lines.push([`Less nil rate band${ow.transferredNrbPercent ? ` (with ${ow.transferredNrbPercent}% transferred)` : ""}`, -R(Math.min(nrb, chargeable))]);
    if (rnrb) lines.push([`Less residence nil rate band${taper ? ` (tapered by ${gbp(taper)})` : ""}`, -R(Math.min(rnrb, Math.max(0, chargeable - nrb)))]);
    lines.push([`Taxable at ${v.ihtRate}%`, R(taxable)]);
    lines.push(["Estimated inheritance tax", tax]);
    const review = [];
    if (ow.type !== "individual") review.push(`${ow.name} is recorded as ${ow.type}. The model treats every owner as an individual dying today; trusts have ten year and exit charges instead.`);
    if (!residenceValue) review.push("No residence marked for this owner, so no residence nil rate band.");
    return {
      key: ow.key,
      name: ow.name,
      type: ow.type,
      gross: R(gross),
      other: R(other),
      heritage: R(heritage),
      qualifying100: R(pool100),
      qualifying50: R(pool50),
      allowance: R(allowance),
      allowanceUsed: R(used),
      allowanceLeft: capped ? R(Math.max(0, allowance - used)) : null,
      relief: R(relief100 + relief50),
      chargeable: R(chargeable),
      nilRateBand: R(nrb),
      residenceBand: R(rnrb),
      taxable: R(taxable),
      tax,
      lines,
      assets: perAsset.filter((p) => p.share),
      review,
    };
  });
  return {
    capped,
    owners,
    totals: {
      gross: owners.reduce((s, o) => s + o.gross, 0),
      relief: owners.reduce((s, o) => s + o.relief, 0),
      tax: owners.reduce((s, o) => s + o.tax, 0),
    },
  };
}

// What changes if one asset's letting changes. Only scenarios that change the
// estimate are kept, largest first.
function sensitivity(assets, settings, today, limit = 20) {
  const base = computeIht(assets, settings, today).totals.tax;
  const out = [];
  const tryIt = (a, label, facts, extra = {}) => {
    const c = classify(facts);
    if (c.relief === a.relief) return;
    const changed = assets.map((x) => (x === a ? { ...x, relief: c.relief, agValue: ["apr", "apr-bpr", "apr-50"].includes(c.relief) ? (x.agValue === null ? x.value : x.agValue) : null, ...extra } : x));
    const tax = computeIht(changed, settings, today).totals.tax;
    if (tax !== base) out.push({ id: a.id, reg: a.reg, name: a.name, scenario: label, from: a.reliefLabel, to: RELIEF_LABEL[c.relief], taxBefore: base, taxAfter: tax, change: tax - base });
  };
  for (const a of assets) {
    if (!a.counted || a.value === null || !a.facts) continue;
    const f = a.facts;
    if (f.override && f.override.relief && f.override.relief !== "auto") continue;
    if (f.conditionallyExempt) {
      tryIt(a, "Heritage undertaking breached or ended", { ...f, conditionallyExempt: false });
      continue;
    }
    const types = (f.tenancies || []).map((t) => t.tenancyType);
    if (types.length) {
      tryIt(a, "Taken in hand and farmed", { ...f, tenancies: [], inHand: true });
      if (types.includes("ahah-1986")) tryIt(a, "1986 Act tenancy ends and is relet on an FBT", { ...f, tenancies: [{ tenancyType: "fbt", startDate: today }] });
      if (types.some((t) => AGRI_TYPES.includes(t))) tryIt(a, "Let on a business or residential tenancy instead", { ...f, tenancies: [{ tenancyType: f.kind === "dwelling" ? "ast" : "business-1954-out", startDate: today }] });
    } else if (["apr", "apr-bpr"].includes(a.relief)) {
      tryIt(a, "Let on a farm business tenancy", { ...f, tenancies: [{ tenancyType: "fbt", startDate: today }], inHand: false });
      tryIt(a, "Farming stops (let for non-farming use)", { ...f, tenancies: [{ tenancyType: "business-1954-out", startDate: today }], inHand: false });
    }
  }
  return out.sort((x, y) => Math.abs(y.change) - Math.abs(x.change)).slice(0, limit);
}

async function ihtReport(ctx) {
  const settings = await loadSettings();
  const assets = await gatherAssets(ctx, { ...settings, today: ctx.today });
  const model = computeIht(assets, settings, ctx.today);
  const strip = (a) => {
    const { facts, ...rest } = a;
    return rest;
  };
  return {
    today: ctx.today,
    label: "Planning estimate only, not advice. It assumes each owner died today, leaving everything to non-exempt beneficiaries, with no lifetime gifts, debts or other assets except those entered. Check every figure before relying on it.",
    settings: describeSettings(settings).filter((s) => s.group === "iht"),
    owners: settings.owners,
    model,
    assets: assets.map(strip),
    needsReview: assets.filter((a) => a.counted && a.needsReview).length,
    sensitivity: sensitivity(assets, settings, ctx.today),
  };
}

// --------------------------------------------------------------------------
// MTD for income tax: quarters, deadlines, figures
// --------------------------------------------------------------------------

const INCOME_CATS = [
  ["rentIncome", "Rent income"],
  ["premiums", "Premiums for the grant of a lease"],
  ["otherIncome", "Other property income"],
];
const EXPENSE_CATS = [
  ["premisesRunningCosts", "Premises running costs"],
  ["repairsAndMaintenance", "Repairs and maintenance"],
  ["financialCosts", "Financial costs (non-residential)"],
  ["residentialFinancialCost", "Residential finance costs (tax credit, not deductible)"],
  ["professionalFees", "Legal, management and professional fees"],
  ["costOfServices", "Cost of services provided"],
  ["travelCosts", "Travel costs"],
  ["other", "Other allowable property expenses"],
];
const ENTRY_CATS = [
  ["premiums", "Income: premium for the grant of a lease"],
  ["otherIncome", "Income: other property income"],
  ["premisesRunningCosts", "Expense: premises running costs (rates, insurance, utilities)"],
  ["repairsAndMaintenance", "Expense: repairs and maintenance"],
  ["financialCosts", "Expense: finance costs, non-residential"],
  ["residentialFinancialCost", "Expense: finance costs, residential"],
  ["professionalFees", "Expense: legal, management and professional fees"],
  ["costOfServices", "Expense: cost of services provided"],
  ["travelCosts", "Expense: travel"],
  ["other", "Expense: other"],
];
const INCOME_KEYS = INCOME_CATS.map((c) => c[0]);
const EXPENSE_KEYS = EXPENSE_CATS.map((c) => c[0]);

// The tax year a date falls in, by its starting calendar year: 2026-04-05 is
// in 2025 (2025-26), 2026-04-06 in 2026 (2026-27).
function taxYearOf(iso) {
  const y = Number(iso.slice(0, 4));
  return iso.slice(5) >= "04-06" ? y : y - 1;
}

function yearLabel(y) {
  return `${y}-${String((y + 1) % 100).padStart(2, "0")}`;
}

// The four update periods of tax year y. Each deadline is the 7th of the month
// after the month the standard quarter ends in, one month on: 7 August,
// 7 November, 7 February and 7 May. HMRC keeps the same deadlines for the
// calendar quarter election, so they do not move with the basis.
function quarters(y, basis = "tax") {
  const n = y + 1;
  const due = [`${y}-08-07`, `${y}-11-07`, `${n}-02-07`, `${n}-05-07`];
  const spans = basis === "calendar"
    ? [[`${y}-04-01`, `${y}-06-30`], [`${y}-07-01`, `${y}-09-30`], [`${y}-10-01`, `${y}-12-31`], [`${n}-01-01`, `${n}-03-31`]]
    : [[`${y}-04-06`, `${y}-07-05`], [`${y}-07-06`, `${y}-10-05`], [`${y}-10-06`, `${n}-01-05`], [`${n}-01-06`, `${n}-04-05`]];
  return spans.map(([start, end], i) => ({ n: i + 1, start, end, due: due[i], key: `${yearLabel(y)} Q${i + 1}` }));
}

// The final declaration for tax year y: 31 January after it ends.
function finalDeclarationDue(y) {
  return `${y + 2}-01-31`;
}

function quarterOf(qs, iso) {
  return qs.find((q) => iso >= q.start && iso <= q.end) || null;
}

function emptyFigures() {
  const f = {};
  for (const k of [...INCOME_KEYS, ...EXPENSE_KEYS]) f[k] = 0;
  return f;
}

// Lines of property income and expense, each with a date, category, amount
// (pence, positive) and the property it belongs to (for ownership shares).
async function propertyLines(ctx, settings) {
  const v = settings.values;
  const [props, tens, receipts, repairs, jobs, xero, entries] = await Promise.all([
    loadIf(ctx, "properties"), loadIf(ctx, "tenancies"), loadIf(ctx, "rentReceipts"), loadIf(ctx, "repairs"), loadIf(ctx, "workOrders"), loadIf(ctx, "xeroLines"), ctx.load("taxEntries"),
  ]);
  const tById = new Map(tens.map((t) => [t.id, t]));
  const pById = new Map(props.map((p) => [p.id, p]));
  const lines = [];
  const left = [];
  // Let on that date: a tenancy that is not family use covers it. Costs of a
  // property in hand belong to the farm or the house, not the letting.
  const letOn = (propertyId, date) => tens.some((t) => !t.archived && t.property === propertyId && t.tenancyType !== "family-use" && (!t.startDate || t.startDate <= date) && (!t.endDate || t.endDate >= date));

  for (const r of receipts) {
    if (r.archived || !r.date || !r.amount) continue;
    const t = tById.get(r.tenancy);
    if (!t) {
      left.push({ id: r.id, reg: "rentReceipts", date: r.date, amount: r.amount, why: "Rent receipt without a tenancy." });
      continue;
    }
    // VAT on rent is not income: take it out on opted property.
    const net = t.vatOnRent ? Math.round((r.amount * 100) / (100 + v.vatRate)) : r.amount;
    lines.push({ id: r.id, reg: "rentReceipts", date: r.date, category: "rentIncome", amount: net, property: t.property, note: t.vatOnRent ? `VAT of ${gbp(r.amount - net)} taken out` : undefined });
  }
  const cost = (rec, reg, date, amount) => {
    if (!date || !amount) return;
    if (rec.property && !letOn(rec.property, date)) {
      left.push({ id: rec.id, reg, date, amount, why: `${(pById.get(rec.property) || {}).name || rec.property} was not let on ${date}.` });
      return;
    }
    lines.push({ id: rec.id, reg, date, category: "repairsAndMaintenance", amount, property: rec.property || null });
  };
  for (const r of repairs) if (!r.archived && r.status !== "closed-no-action") cost(r, "repairs", r.completed, r.cost);
  for (const j of jobs) if (!j.archived) cost(j, "workOrders", j.done, j.cost);
  // Xero spend lines, once a categorised spend feed exists: amount negative
  // and a property income category set on the line.
  for (const x of xero) {
    const cat = x.taxCategory || x.mtdCategory;
    if (x.archived || !cat || !x.date || !x.amount) continue;
    if (EXPENSE_KEYS.includes(cat) && x.amount < 0) lines.push({ id: x.id, reg: "xeroLines", date: x.date, category: cat, amount: -x.amount, property: x.property || null });
    else if (["premiums", "otherIncome"].includes(cat) && x.amount > 0) lines.push({ id: x.id, reg: "xeroLines", date: x.date, category: cat, amount: x.amount, property: x.property || null });
  }
  for (const e of entries) {
    if (e.archived) continue;
    lines.push({ id: e.id, reg: "taxEntries", date: e.date, category: e.category, amount: e.amount, property: e.property || null, owner: e.owner || null });
  }
  return { lines, left, overrides: await ctx.load("ihtAssets"), pById };
}

// Splits each line across owners by the property's shares (override, else the
// default shares), totals by quarter and category.
function mtdFigures(data, settings, y) {
  const basis = settings.values.mtdQuarterBasis;
  const qs = quarters(y, basis);
  const byProp = new Map();
  for (const o of data.overrides) if (!o.archived && o.property && !o.parcel) byProp.set(o.property, o);
  const owners = settings.owners.map((ow) => ({ key: ow.key, name: ow.name, type: ow.type, mtdFrom: ow.mtdFrom || null, quarters: qs.map((q) => ({ ...q, figures: emptyFigures() })) }));
  const ownerByKey = new Map(owners.map((o) => [o.key, o]));
  const outside = [];
  for (const l of data.lines) {
    const q = quarterOf(qs, l.date);
    if (!q) continue;
    let shares;
    if (l.owner) shares = { [l.owner]: 100 };
    else {
      try {
        shares = sharesFor(l.property ? byProp.get(l.property) : null, settings.owners);
      } catch {
        shares = sharesFor(null, settings.owners);
      }
    }
    for (const [k, pct] of Object.entries(shares)) {
      const ow = ownerByKey.get(k);
      if (!ow) {
        outside.push({ ...l, why: `Owner "${k}" is not in the settings.` });
        continue;
      }
      ow.quarters[q.n - 1].figures[l.category] += Math.round((l.amount * pct) / 100);
    }
  }
  for (const ow of owners) {
    const ytd = emptyFigures();
    for (const q of ow.quarters) {
      for (const k of Object.keys(ytd)) ytd[k] += q.figures[k];
      q.ytd = { ...ytd };
      q.income = INCOME_KEYS.reduce((s, k) => s + q.figures[k], 0);
      // Residential finance costs are not deducted; they give a basic rate credit.
      q.expenses = EXPENSE_KEYS.filter((k) => k !== "residentialFinancialCost").reduce((s, k) => s + q.figures[k], 0);
      q.profit = q.income - q.expenses;
    }
    ow.year = { income: ow.quarters.reduce((s, q) => s + q.income, 0), expenses: ow.quarters.reduce((s, q) => s + q.expenses, 0) };
    ow.year.profit = ow.year.income - ow.year.expenses;
  }
  return { qs, owners, outside };
}

async function mtdReport(ctx, q) {
  const settings = await loadSettings();
  const y = q.year ? Number(q.year) : taxYearOf(ctx.today);
  if (!Number.isInteger(y) || y < 2020 || y > 2100) core.fail("Choose a tax year such as 2026.");
  const data = await propertyLines(ctx, settings);
  const fig = mtdFigures(data, settings, y);
  const done = new Set(settings.mtdDone);
  const thresholdFor = (year) => settings.values[`mtdThreshold${year}`];
  for (const ow of fig.owners) {
    for (const qq of ow.quarters) {
      qq.submitted = done.has(`${ow.key}:${qq.key}`);
      qq.urgency = qq.submitted ? "done" : core.urgency(qq.due, ctx.today);
    }
    // The threshold test looks at gross income two years earlier; this is the
    // property part only. Self-employment is not known here.
    const gross = ow.year.income;
    const t = thresholdFor(y + 2);
    ow.thresholdNote = t !== undefined
      ? `Gross property income ${yearLabel(y)} so far ${gbp(gross)}. MTD applies from 6 April ${y + 2} if qualifying income (property and self-employment, before expenses) for ${yearLabel(y)} is over ${gbp(t)}.`
      : `Gross property income ${yearLabel(y)} so far ${gbp(gross)}.`;
    if (ow.type !== "individual") ow.thresholdNote += ` Recorded as ${ow.type}: MTD for Income Tax is for individuals; check whether it applies.`;
  }
  return {
    today: ctx.today,
    year: y,
    yearLabel: yearLabel(y),
    basis: settings.values.mtdQuarterBasis,
    quarters: fig.qs,
    finalDeclarationDue: finalDeclarationDue(y),
    incomeCategories: INCOME_CATS,
    expenseCategories: EXPENSE_CATS,
    owners: fig.owners,
    leftOut: data.left.filter((l) => taxYearOf(l.date) === y).slice(0, 200),
    outside: fig.outside.slice(0, 50),
    label: "Working figures for the quarterly updates, not a submission. Rent is cash received; VAT is taken out of rent on opted property; repairs and planned maintenance are counted when done, only while the property is let. Check capital items are not included. Updates are cumulative: give HMRC the year to date figures.",
    submission: "Nothing is sent to HMRC from here. Sending updates needs HMRC developer registration and bridging software, or our own MTD client later. Use the CSV with your MTD software.",
  };
}

function mtdCsv(rep) {
  const header = ["owner", "tax_year", "quarter", "start", "end", "deadline", "category_type", "category", "quarter_amount", "year_to_date"];
  const rows = [];
  const pounds = (p) => (p / 100).toFixed(2);
  for (const ow of rep.owners) {
    for (const q of ow.quarters) {
      for (const [k, label] of INCOME_CATS) rows.push([ow.name, rep.yearLabel, `Q${q.n}`, q.start, q.end, q.due, "income", label, pounds(q.figures[k]), pounds(q.ytd[k])]);
      for (const [k, label] of EXPENSE_CATS) rows.push([ow.name, rep.yearLabel, `Q${q.n}`, q.start, q.end, q.due, "expense", label, pounds(q.figures[k]), pounds(q.ytd[k])]);
    }
  }
  return [header, ...rows].map((r) => r.map(core.csvCell).join(",")).join("\r\n") + "\r\n";
}

// --------------------------------------------------------------------------
// VAT: options to tax
// --------------------------------------------------------------------------

const DWELLING_TYPES = ["ast", "periodic", "regulated", "service", "family-use", "long-lease"];

function vatCheckFrom(props, tens, options, settings, today) {
  const v = settings.values;
  const live = tens.filter((t) => isLive(t, today));
  const opts = options.filter((o) => !o.archived && !(o.revokedOn && o.revokedOn <= today));
  const optedProps = new Map();
  for (const o of opts) {
    if (!optedProps.has(o.property)) optedProps.set(o.property, []);
    optedProps.get(o.property).push(o);
  }
  const pName = new Map(props.map((p) => [p.id, p.name]));
  const missing = [];
  const residential = [];
  const mismatch = [];
  for (const p of props) {
    if (p.archived) continue;
    const ts = live.filter((t) => t.property === p.id);
    const charging = ts.filter((t) => t.vatOnRent);
    const onFile = optedProps.get(p.id) || [];
    if ((charging.length || p.optionToTax) && !onFile.length) {
      missing.push({ property: p.id, name: p.name, kind: p.kind, tenants: charging.map((t) => t.tenant), why: charging.length ? `VAT charged on rent to ${charging.map((t) => t.tenant).join(", ")} but no option to tax on file.` : "Marked opted to tax on the property, but no option to tax on file." });
    }
    if (onFile.length) {
      const res = ts.filter((t) => DWELLING_TYPES.includes(t.tenancyType));
      if (res.length || p.kind === "dwelling") {
        residential.push({ property: p.id, name: p.name, option: onFile[0].id, tenants: res.map((t) => t.tenant), why: "Residential use on an opted building: the option does not apply to dwellings (VATA 1994 Sch 10 para 5), so this rent is exempt. Do not charge VAT on it; check partial exemption on related costs." });
      }
      if (!p.optionToTax) mismatch.push({ property: p.id, name: p.name, why: "An option is on file but the property is not marked opted to tax." });
      const noVat = ts.filter((t) => !t.vatOnRent && !DWELLING_TYPES.includes(t.tenancyType));
      if (noVat.length) mismatch.push({ property: p.id, name: p.name, why: `Opted, but no VAT is marked on rent to ${noVat.map((t) => t.tenant).join(", ")}.` });
    }
  }
  const late = [];
  for (const o of opts) {
    const deadline = addDays(o.dateOpted, v.otaNotifyDays);
    if (o.notifiedOn && o.notifiedOn > deadline) late.push({ id: o.id, name: pName.get(o.property) || o.property, why: `Notified ${o.notifiedOn}, after the ${v.otaNotifyDays} day limit (${deadline}). Keep HMRC's acceptance of the late notice.` });
  }
  return { options: opts.length, missing, residential, mismatch, late, ok: !missing.length && !residential.length && !mismatch.length && !late.length };
}

function addDays(iso, n) {
  return new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
}

async function vatCheck(ctx) {
  const settings = await loadSettings();
  const [props, tens, options] = await Promise.all([loadIf(ctx, "properties"), loadIf(ctx, "tenancies"), ctx.load("optionsToTax")]);
  return { today: ctx.today, ...vatCheckFrom(props, tens, options, settings, ctx.today), label: "A records check, not advice. VAT on rent should follow a valid option to tax." };
}

async function deriveOption(o, ctx) {
  const settings = await loadSettings();
  const v = settings.values;
  const warnings = [];
  const flags = [];
  const props = await loadIf(ctx, "properties");
  const p = props.find((x) => x.id === o.property);
  const tens = (await loadIf(ctx, "tenancies")).filter((t) => t.property === o.property && isLive(t, ctx.today));
  const deadline = o.dateOpted ? addDays(o.dateOpted, v.otaNotifyDays) : null;
  if (o.dateOpted && !o.notifiedOn) {
    warnings.push(deadline < ctx.today ? `HMRC has not been recorded as notified and the ${v.otaNotifyDays} day limit passed on ${deadline}.` : `Notify HMRC on form VAT1614A by ${deadline}.`);
    flags.push("Not notified");
  } else if (o.notifiedOn && deadline && o.notifiedOn > deadline) warnings.push(`Notified on ${o.notifiedOn}, after the limit of ${deadline}.`);
  if (o.notifiedOn && !o.hmrcAckDate) flags.push("No acknowledgement");
  if (!o.document) flags.push("No document");
  if (o.priorExemptSupplies === "unknown" || !o.priorExemptSupplies) warnings.push("Record whether exempt supplies of this property were made in the ten years before opting. If so, HMRC permission or the automatic conditions are needed (Sch 10 paras 28 to 30).");
  if (p && p.kind === "dwelling") warnings.push("This property is a dwelling. An option has no effect on supplies of dwellings (Sch 10 para 5).");
  const res = tens.filter((t) => DWELLING_TYPES.includes(t.tenancyType));
  if (res.length) warnings.push(`Residential occupation (${res.map((t) => t.tenant).join(", ")}) on an opted building: those supplies are exempt. Do not charge VAT on them.`);
  if (p && !p.optionToTax) warnings.push("The property record is not marked opted to tax.");
  const twenty = o.dateOpted ? core.addMonthsExact(o.dateOpted, 240) : null;
  if (o.toConfirm) flags.push("To confirm");
  return { revocableFrom: twenty, notifyBy: deadline, _warnings: warnings, _flag: flags.join(", ") || undefined };
}

// --------------------------------------------------------------------------
// Heritage undertakings
// --------------------------------------------------------------------------

const REPORT_MONTHS = { yearly: 12, "every-2-years": 24, "every-3-years": 36, "every-5-years": 60 };

function nextReport(u) {
  if (u.nextReportDue) return u.nextReportDue;
  if (u.lastReport && REPORT_MONTHS[u.reportingFrequency]) return core.addMonthsExact(u.lastReport, REPORT_MONTHS[u.reportingFrequency]);
  return null;
}

async function deriveUndertaking(u, ctx) {
  const warnings = [];
  const flags = [];
  const due = nextReport(u);
  if (!due) warnings.push("No next report date. Enter it, or the last report and how often HMRC asks.");
  else if (due < ctx.today) {
    warnings.push(`The report to HMRC was due on ${due}.`);
    flags.push("Report overdue");
  }
  if (!u.hmrcReference) flags.push("No HMRC reference");
  if (!u.accessPublished && (u.undertakings || []).includes("public-access")) warnings.push("Public access undertakings must be published on the HMRC tax-exempt heritage assets register. Record that the entry is current.");
  const props = await loadIf(ctx, "properties");
  const p = props.find((x) => x.id === u.property);
  if (p && !p.conditionallyExempt) warnings.push("The property is not marked conditionally exempt on its record.");
  if (u.toConfirm) flags.push("To confirm");
  return { nextReport: due, _warnings: warnings, _flag: flags.join(", ") || undefined };
}

// --------------------------------------------------------------------------
// Registers
// --------------------------------------------------------------------------

const ihtAssets = {
  name: "ihtAssets",
  label: "IHT asset facts",
  singular: "IHT asset facts",
  prefix: "IH",
  tab: false,
  help: "Optional. One record per property or parcel where the registers do not hold enough facts for the IHT model: values, agricultural value, the relief, ownership shares. Anything left blank is worked out.",
  columns: ["property", "parcel", "relief", "marketValue", "agriculturalValue"],
  title: (r) => r.label || r.property || r.parcel || r.id,
  fields: [
    { key: "label", label: "Label", type: "text", group: "Asset", placeholder: "Home Farm land" },
    { key: "property", label: "Property", type: "ref", ref: "properties", group: "Asset" },
    { key: "parcel", label: "Land parcel", type: "ref", ref: "parcels", group: "Asset", help: "Only for a parcel modelled on its own. Give it a value, and make sure that value is not also in its property's capital value." },
    { key: "marketValue", label: "Market value", type: "money", group: "Value", help: "Open market value. Blank uses the property's capital value." },
    { key: "agriculturalValue", label: "Agricultural value", type: "money", group: "Value", help: "Value if the land could only ever be used for agriculture (s.115(3)). APR is only on this; hope or development value is not relieved." },
    { key: "valuationDate", label: "Valuation date", type: "date", group: "Value" },
    { key: "valuationSource", label: "Valued by", type: "text", group: "Value" },
    { key: "relief", label: "Relief", type: "select", options: RELIEFS, default: "auto", group: "Relief" },
    { key: "ownershipTest", label: "Ownership or occupation period test", type: "select", options: [["unknown", "Not checked"], ["met", "Met"], ["not-met", "Not met"]], default: "unknown", group: "Relief", help: "APR: two years occupied for agriculture, or seven years owned while so occupied (s.117). BPR: two years owned (s.106)." },
    { key: "farmhouse", label: "Farmhouse test", type: "select", options: [["n-a", "No farmhouse"], ["unknown", "Not checked"], ["character-appropriate", "Character appropriate"], ["not-appropriate", "Not character appropriate"]], group: "Relief", help: "Manual. APR on a farmhouse needs it to be of a character appropriate to the land and occupied for agriculture." },
    { key: "agriculturalWorker", label: "Occupied by a farm employee", type: "bool", group: "Relief" },
    { key: "tradingBusiness", label: "Used in a trading business", type: "bool", group: "Relief", help: "Manual. Farming in hand, a serviced holiday let business with substantial services, an equestrian centre run in hand, commercial woodland. Not letting." },
    { key: "environmentalAgreement", label: "In an environmental agreement", type: "bool", group: "Relief", help: "APR on land managed under an environmental agreement, from 6 April 2025." },
    { key: "woodlandElection", label: "Woodland relief election intended", type: "bool", group: "Relief" },
    { key: "residence", label: "Residence passing to direct descendants", type: "bool", group: "Ownership", help: "For the residence nil rate band." },
    { key: "owners", label: "Owner shares", type: "list", max: 40, group: "Ownership", placeholder: "tom=50", help: "One line each, owner key=percent, adding up to 100. Blank uses the default shares in the tax settings." },
    { key: "remarks", label: "Notes", type: "textarea", group: "Records" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Records" },
  ],
  validate(r) {
    if (!r.property && !r.parcel) core.fail("Choose a property or a land parcel.");
    if (r.property && r.parcel) core.fail("Choose a property or a land parcel, not both.");
    if (r.owners && r.owners.length) {
      const s = parseShares(r.owners);
      const total = Object.values(s).reduce((a, b) => a + b, 0);
      if (Math.abs(total - 100) > 0.001) core.fail(`Owner shares add up to ${total}%. They must add up to 100%.`);
    }
  },
  derive: (r) => ({ _flag: r.toConfirm ? "To confirm" : undefined }),
};

const heritageUndertakings = {
  name: "heritageUndertakings",
  label: "Heritage undertakings",
  singular: "Heritage undertaking",
  prefix: "HU",
  help: "Undertakings given to HMRC for conditional exemption: public access, maintenance, preservation, and the reports HMRC asks for.",
  columns: ["property", "hmrcReference", "lastReport", "nextReport"],
  title: (r) => r.title,
  fields: [
    { key: "title", label: "Title", type: "text", required: true, group: "Undertaking", placeholder: "Hall and gardens" },
    { key: "property", label: "Property", type: "ref", ref: "properties", group: "Undertaking" },
    { key: "assets", label: "Assets covered", type: "textarea", group: "Undertaking", help: "Land, buildings or chattels covered, as in the undertaking." },
    { key: "undertakings", label: "Undertakings", type: "list", max: 120, group: "Undertaking", help: "One per line, for example public-access, maintenance, preservation." },
    { key: "publicAccessDays", label: "Public access days a year", type: "number", min: 0, max: 366, group: "Undertaking" },
    { key: "accessArrangements", label: "Access arrangements", type: "textarea", group: "Undertaking" },
    { key: "accessPublished", label: "Published on HMRC's heritage register", type: "bool", group: "Undertaking" },
    { key: "hmrcReference", label: "HMRC reference", type: "text", group: "HMRC" },
    { key: "designatedOn", label: "Exemption given on", type: "date", group: "HMRC" },
    { key: "reportingFrequency", label: "Report to HMRC", type: "select", options: [["yearly", "Every year"], ["every-2-years", "Every 2 years"], ["every-3-years", "Every 3 years"], ["every-5-years", "Every 5 years"], ["on-request", "When asked"]], group: "HMRC" },
    { key: "lastReport", label: "Last report", type: "date", group: "HMRC" },
    { key: "nextReportDue", label: "Next report due", type: "date", group: "HMRC", help: "Blank works it out from the last report and the frequency." },
    { key: "owner", label: "Who reports", type: "text", group: "HMRC" },
    { key: "remarks", label: "Notes", type: "textarea", group: "Records" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Records" },
    { key: "nextReport", label: "Next report", type: "date", computed: true },
  ],
  derive: deriveUndertaking,
};

const optionsToTax = {
  name: "optionsToTax",
  label: "Options to tax",
  singular: "Option to tax",
  prefix: "OT",
  help: "Every VAT option to tax, with HMRC's acknowledgement and the document. Each commercial unit charging VAT on rent should have one here.",
  columns: ["property", "dateOpted", "notifiedOn", "hmrcReference"],
  title: (r) => `Option ${r.dateOpted || ""}`.trim(),
  fields: [
    { key: "property", label: "Property", type: "ref", ref: "properties", required: true, group: "Option" },
    { key: "scope", label: "Building or land covered", type: "text", group: "Option", help: "An option covers the whole building, or the land as described." },
    { key: "dateOpted", label: "Date opted", type: "date", required: true, group: "Option" },
    { key: "priorExemptSupplies", label: "Exempt supplies in the 10 years before", type: "select", options: [["unknown", "Not checked"], ["none", "None"], ["automatic", "Yes, automatic permission conditions met"], ["permission", "Yes, HMRC permission granted"]], default: "unknown", group: "Option" },
    { key: "notifiedOn", label: "HMRC notified on (VAT1614A)", type: "date", group: "HMRC" },
    { key: "hmrcAckDate", label: "HMRC acknowledgement date", type: "date", group: "HMRC" },
    { key: "hmrcReference", label: "HMRC reference", type: "text", group: "HMRC" },
    { key: "document", label: "Document", type: "ref", ref: "docs", group: "HMRC", help: "The option, the VAT1614A and HMRC's acknowledgement." },
    { key: "revokedOn", label: "Revoked on", type: "date", group: "HMRC" },
    { key: "remarks", label: "Notes", type: "textarea", group: "Records" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Records" },
    { key: "notifyBy", label: "Notify by", type: "date", computed: true },
    { key: "revocableFrom", label: "Can be revoked from (20 years)", type: "date", computed: true },
  ],
  validate(r) {
    if (r.notifiedOn && r.dateOpted && r.notifiedOn < r.dateOpted) core.fail("HMRC cannot be notified before the option is made.");
    if (r.hmrcAckDate && r.notifiedOn && r.hmrcAckDate < r.notifiedOn) core.fail("The acknowledgement is dated before the notification.");
  },
  derive: deriveOption,
};

const taxEntries = {
  name: "taxEntries",
  label: "Property income and costs",
  singular: "Property tax entry",
  prefix: "TX",
  tab: false,
  help: "Property income and expenses the other registers do not hold (premiums, insurance, rates, finance costs, fees), for the MTD figures. Repairs, planned maintenance and rent come in by themselves.",
  columns: ["date", "category", "amount", "property"],
  title: (r) => `${r.date || ""} ${r.description || r.category || ""}`.trim(),
  fields: [
    { key: "date", label: "Date", type: "date", required: true },
    { key: "category", label: "Category", type: "select", options: ENTRY_CATS, required: true },
    { key: "amount", label: "Amount", type: "money", required: true, help: "Net of VAT you can recover." },
    { key: "property", label: "Property", type: "ref", ref: "properties", help: "Blank for estate-wide; split by default shares." },
    { key: "owner", label: "Owner key", type: "text", max: 24, help: "Only if it belongs to one owner alone." },
    { key: "description", label: "Description", type: "text" },
    { key: "xeroRef", label: "Xero reference", type: "text" },
    { key: "toConfirm", label: "To confirm", type: "bool" },
  ],
  derive: (r) => ({ _flag: r.toConfirm ? "To confirm" : undefined }),
};

// --------------------------------------------------------------------------
// Calendar, overview, digest
// --------------------------------------------------------------------------

async function obligations(ctx) {
  const out = [];
  const settings = await loadSettings();
  const props = await loadIf(ctx, "properties");
  const pName = new Map(props.map((p) => [p.id, p.name]));

  for (const u of await ctx.load("heritageUndertakings")) {
    if (u.archived) continue;
    const due = nextReport(u);
    if (due) out.push({ date: due, title: `Heritage undertaking report to HMRC: ${u.title}`, kind: "heritage", ref: { reg: "heritageUndertakings", id: u.id }, owner: u.owner || undefined, note: u.hmrcReference ? `HMRC reference ${u.hmrcReference}` : undefined });
  }

  for (const o of await ctx.load("optionsToTax")) {
    if (o.archived || o.notifiedOn || !o.dateOpted) continue;
    out.push({ date: addDays(o.dateOpted, settings.values.otaNotifyDays), title: `Notify HMRC of option to tax (VAT1614A): ${pName.get(o.property) || o.property}`, kind: "tax", ref: { reg: "optionsToTax", id: o.id } });
  }

  // MTD deadlines for owners who have a start date, over the next year and
  // anything not marked sent since their start.
  const done = new Set(settings.mtdDone);
  const horizon = core.addMonthsExact(ctx.today, 12);
  for (const ow of settings.owners) {
    if (!ow.mtdFrom) continue;
    const first = taxYearOf(ow.mtdFrom);
    for (let y = first; y <= taxYearOf(horizon); y++) {
      for (const q of quarters(y, settings.values.mtdQuarterBasis)) {
        if (q.end < ow.mtdFrom || q.due > horizon || done.has(`${ow.key}:${q.key}`)) continue;
        out.push({ date: q.due, title: `MTD quarterly update ${q.key}: ${ow.name}`, kind: "tax", owner: ow.name, note: `Property income ${q.start} to ${q.end}, year to date figures. Sent from MTD software, not from here.` });
      }
      const fd = finalDeclarationDue(y);
      if (fd <= horizon && !done.has(`${ow.key}:${yearLabel(y)} final`)) out.push({ date: fd, title: `MTD final declaration ${yearLabel(y)}: ${ow.name}`, kind: "tax", owner: ow.name });
    }
  }
  return out;
}

async function summary(ctx) {
  const settings = await loadSettings();
  const assets = await gatherAssets(ctx, { ...settings, today: ctx.today });
  const model = computeIht(assets, settings, ctx.today);
  const [props, tens, options, und] = await Promise.all([loadIf(ctx, "properties"), loadIf(ctx, "tenancies"), ctx.load("optionsToTax"), ctx.load("heritageUndertakings")]);
  const vat = vatCheckFrom(props, tens, options, settings, ctx.today);
  return {
    estimatedTax: model.totals.tax,
    relief: model.totals.relief,
    owners: model.owners.length,
    needsReview: assets.filter((a) => a.counted && a.needsReview).length,
    vatIssues: vat.missing.length + vat.residential.length + vat.mismatch.length + vat.late.length,
    heritageOverdue: und.filter((u) => !u.archived && nextReport(u) && nextReport(u) < ctx.today).length,
  };
}

async function digest(ctx) {
  const s = await summary(ctx);
  return [
    `Tax (planning estimate): inheritance tax about ${gbp(s.estimatedTax)} across ${s.owners} owner(s); ${s.needsReview} asset(s) need review.`,
    `VAT options to tax: ${s.vatIssues} issue(s). Heritage reports overdue: ${s.heritageOverdue}.`,
  ];
}

async function related(regName, rec, ctx) {
  if (regName !== "ihtAssets") return undefined;
  const settings = await loadSettings();
  const assets = await gatherAssets(ctx, { ...settings, today: ctx.today });
  const a = assets.find((x) => x.overrideId === rec.id);
  if (!a) return undefined;
  const { facts, ...rest } = a;
  return { iht: rest };
}

// --------------------------------------------------------------------------
// Routes
// --------------------------------------------------------------------------

const routes = {
  "GET taxsettings": async () => {
    const s = await loadSettings();
    return { settings: describeSettings(s), owners: s.owners, ownerTypes: OWNER_TYPES };
  },
  "POST taxsettings": async ({ user, body, ctx }) => {
    const s = await saveSettings(body || {}, user, ctx);
    return { settings: describeSettings(s), owners: s.owners, ownerTypes: OWNER_TYPES };
  },
  "GET taxiht": async ({ ctx }) => ihtReport(ctx),
  "GET taxmtd": async ({ q, ctx }) => mtdReport(ctx, q),
  "GET taxmtdcsv": async ({ res, q, ctx }) => {
    const rep = await mtdReport(ctx, q);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="mtd-property-${rep.yearLabel}-${ctx.today}.csv"`);
    res.status(200).end("\ufeff" + mtdCsv(rep));
    return undefined;
  },
  // body: { owner, period: "2026-27 Q1" | "2026-27 final", sent: true|false }
  "POST taxmtdmark": async ({ body }) => {
    const s = await loadSettings();
    const owner = String((body && body.owner) || "");
    const period = String((body && body.period) || "");
    if (!s.owners.some((o) => o.key === owner)) core.fail("Unknown owner.");
    if (!/^\d{4}-\d{2} (Q[1-4]|final)$/.test(period)) core.fail("Unknown period.");
    const key = `${owner}:${period}`;
    const set = new Set(s.mtdDone);
    if (body.sent === false) set.delete(key);
    else set.add(key);
    s.mtdDone = [...set].sort().slice(-400);
    await store.setDoc(SETTINGS_DOC, s);
    return { mtdDone: s.mtdDone };
  },
  "GET taxvat": async ({ ctx }) => vatCheck(ctx),
};

module.exports = {
  area: "estate",
  registers: [ihtAssets, heritageUndertakings, optionsToTax, taxEntries],
  routes,
  obligations,
  summary,
  digest,
  related,
  // For tests.
  SETTINGS_DOC,
  SETTING_DEFS,
  defaultSettings,
  loadSettings,
  classify,
  buildAsset,
  computeIht,
  sensitivity,
  quarters,
  taxYearOf,
  finalDeclarationDue,
  vatCheckFrom,
  parseShares,
  cleanOwners,
  mtdFigures,
};
