// Who may see and change what in the estate backend.
//
// A person is either an owner (everything, plus team, activity, backups and
// security) or a member with a level per permission group: "view" or "edit"
// (edit includes view; a missing group means none). Every register, every
// estate module and every admin route belongs to one group. Anything not in
// the maps below is owner only, so a new register or module stays closed until
// someone decides who should see it.
//
// People saved before groups existed have `businesses` (areas) instead of
// `permissions`; effective() reads those as the legacy mapping below.
//
// Pure functions, no store access, so the browser contract and the tests can
// rely on them. Do not require auth.js here (auth.js requires this file).

const GROUPS = [
  { key: "bookings", label: "Halecat bookings", description: "Halecat House bookings and the Halecat website settings." },
  { key: "firewood", label: "Firewood", description: "Woodlands firewood orders and settings." },
  { key: "shop", label: "Orchards shop", description: "Orchards shop orders and settings." },
  { key: "lettings", label: "Lettings", description: "Properties, tenancies, rent reviews, the lease schedule, tenant cases and communications." },
  { key: "maintenance", label: "Maintenance", description: "Repairs, inspections and planned maintenance." },
  { key: "compliance", label: "Compliance", description: "Certificates, obligations and insurance." },
  { key: "land", label: "Land", description: "Land parcels and the map." },
  { key: "grants", label: "Grants", description: "Grants, grant payments, evidence and woodland condition." },
  { key: "finance", label: "Finance", description: "Rent received, Xero, takings, customers and exports." },
  { key: "governance", label: "Governance", description: "Risks, decisions and the board pack." },
  { key: "people", label: "People", description: "Staff records and tickets." },
];
const GROUP_KEYS = GROUPS.map((g) => g.key);
const LEVELS = ["none", "view", "edit"];
const RANK = { none: 0, view: 1, edit: 2 };

const ESTATE_GROUPS = ["lettings", "maintenance", "compliance", "land", "grants", "finance", "governance"];

function all(level, except = []) {
  return Object.fromEntries(GROUP_KEYS.filter((k) => !except.includes(k)).map((k) => [k, level]));
}

const PRESETS = [
  {
    key: "estate-manager",
    label: "Estate manager",
    description: "Runs the estate registers. Can view staff records.",
    permissions: { ...Object.fromEntries(ESTATE_GROUPS.map((k) => [k, "edit"])), people: "view" },
  },
  { key: "lettings", label: "Lettings", description: "Tenancies, tenants and repairs. Can view compliance and rent received.", permissions: { lettings: "edit", maintenance: "edit", compliance: "view", finance: "view" } },
  { key: "maintenance", label: "Maintenance", description: "Repairs and planned work. Can view properties and compliance.", permissions: { maintenance: "edit", lettings: "view", compliance: "view" } },
  { key: "grants-officer", label: "Grants officer", description: "Grants, evidence and land. Can view compliance and governance.", permissions: { grants: "edit", land: "edit", compliance: "view", governance: "view" } },
  { key: "woodyard", label: "Woodyard", description: "Firewood orders. Can view maintenance and land.", permissions: { firewood: "edit", maintenance: "view", land: "view" } },
  { key: "halecat", label: "Halecat", description: "Halecat House bookings. Can view maintenance.", permissions: { bookings: "edit", maintenance: "view" } },
  { key: "orchards", label: "Orchards", description: "Orchards shop orders.", permissions: { shop: "edit" } },
  { key: "accountant", label: "Accountant", description: "Views the money: finance, lettings, grants, the three businesses and governance.", permissions: { finance: "view", lettings: "view", grants: "view", bookings: "view", firewood: "view", shop: "view", governance: "view" } },
  { key: "board", label: "Board member", description: "Views everything except staff records.", permissions: all("view", ["people"]) },
  { key: "hr", label: "HR", description: "Staff records and tickets.", permissions: { people: "edit" } },
  { key: "custom", label: "Custom", description: "Choose each area yourself.", permissions: {} },
];

// Old areas and what they now mean.
const LEGACY = {
  halecat: ["bookings"],
  woodlands: ["firewood"],
  orchards: ["shop"],
  estate: ESTATE_GROUPS,
  people: ["people"],
};
// The one group an old area check (auth.canSee) now asks about.
const AREA_GROUP = { halecat: "bookings", woodlands: "firewood", orchards: "shop", estate: "lettings", people: "people" };

// Estate registers by name. "docs" is special: see documents below.
const DOCUMENTS = "documents";
const REGISTER_GROUP = {
  properties: "lettings",
  tenancies: "lettings",
  rentReviews: "lettings",
  cases: "lettings",
  comms: "lettings",
  repairs: "maintenance",
  inspections: "maintenance",
  maintenancePlans: "maintenance",
  workOrders: "maintenance",
  certificates: "compliance",
  obligations: "compliance",
  policies: "compliance",
  parcels: "land",
  plans: "land",
  fieldRecords: "land",
  treeSafety: "maintenance",
  contractors: "maintenance",
  jobSheets: "maintenance",
  portalAccess: "lettings",
  mailItems: "lettings",
  valuations: "finance",
  budgets: "finance",
  cashLines: "finance",
  mandates: "finance",
  ddPayments: "finance",
  healthTargets: "governance",
  spreadsheets: "governance",
  carbonProjects: "grants",
  carbonUnits: "grants",
  bngSites: "grants",
  bngAllocations: "grants",
  schemeOptions: "grants",
  timberInventory: "grants",
  grants: "grants",
  grantPayments: "grants",
  evidence: "grants",
  woodlandSurveys: "grants",
  woodlandPlots: "grants",
  workItems: "grants",
  rentReceipts: "finance",
  xeroLines: "finance",
  risks: "governance",
  decisions: "governance",
  people: "people",
  tickets: "people",
  docs: DOCUMENTS,
};

// Estate modules (api/_lib/estate/index.js) and their default group.
const MODULE_GROUP = {
  properties: "lettings",
  rentreview: "lettings",
  leases: "lettings",
  cases: "lettings",
  repairs: "maintenance",
  maintenance: "maintenance",
  compliance: "compliance",
  insurance: "compliance",
  land: "land",
  plans: "land",
  field: "land",
  map: "land",
  contractors: "maintenance",
  portal: "lettings",
  maillog: "lettings",
  finance: "finance",
  directdebit: "finance",
  health: "governance",
  natcap: "grants",
  grants: "grants",
  evidence: "grants",
  woodcondition: "grants",
  programme: "grants",
  xero: "finance",
  governance: "governance",
  people: "people",
  documents: DOCUMENTS,
};

// Deliberately owner only: inheritance tax, heritage and VAT planning. Listed
// so a missing mapping elsewhere is still caught as an oversight.
const OWNER_ONLY = ["tax", "ihtAssets", "heritageUndertakings", "optionsToTax", "taxEntries"];

// Module routes that need something other than their module's group.
// { any: [groups] } passes with the level on any one of them; "owner" is owner
// only; DOCUMENTS leaves the per-document check to documents.js.
const ROUTE_GROUP = {
  "GET mapdata": { any: ["land", "lettings"] },
  // Both move or place property pins, so they change the properties register.
  "POST geocode": "lettings",
  "POST mapmove": "lettings",
  "GET xeroconnect": "owner",
  "POST xerodisconnect": "owner",
  "POST backupverify": "owner",
  "GET arrearsexceptions": { any: ["finance", "lettings"] },
  "GET fielddata": { any: ["land", "grants", "maintenance"] },
  "POST fieldsync": { any: ["land", "grants", "maintenance"] },
};

function isOwner(user) {
  return Boolean(user) && user.role === "owner";
}

function levelOf(v) {
  return v === "edit" || v === "view" ? v : "none";
}

// The full map, one entry per group, after legacy mapping and owner expansion.
function effective(user) {
  if (!user) return all("none");
  if (isOwner(user)) return all("edit");
  const out = all("none");
  if (user.permissions && typeof user.permissions === "object") {
    for (const k of GROUP_KEYS) out[k] = levelOf(user.permissions[k]);
    return out;
  }
  for (const area of user.businesses || []) for (const k of LEGACY[area] || []) out[k] = "edit";
  return out;
}

function can(user, group, level = "view") {
  if (!user) return false;
  if (isOwner(user)) return true;
  if (group === "owner") return false;
  if (!GROUP_KEYS.includes(group)) return false;
  return RANK[effective(user)[group]] >= (RANK[level] || 1);
}

function canAny(user, groups, level = "view") {
  return groups.some((g) => can(user, g, level));
}

// Some view (or edit) anywhere in the estate registers: the bar for opening
// the documents library, whose items are then checked one by one.
function canAnyEstate(user, level = "view") {
  return canAny(user, [...ESTATE_GROUPS, "people"], level);
}

function registerGroup(regName) {
  return REGISTER_GROUP[regName] || null;
}

// A register: unknown names are owner only. Documents need some estate access
// here; documents.js decides per document.
function canRegister(user, regName, level = "view") {
  const g = registerGroup(regName);
  if (!g) return isOwner(user);
  if (g === DOCUMENTS) return canAnyEstate(user, level);
  return can(user, g, level);
}

// A module's overview card, calendar entries and board pack section.
function canModule(user, modName, level = "view") {
  const g = MODULE_GROUP[modName];
  if (!g) return isOwner(user);
  if (g === DOCUMENTS) return canAnyEstate(user, level);
  return can(user, g, level);
}

// A module's own route. GET needs view, everything else edit.
function canRoute(user, method, key, modName) {
  const level = method === "GET" ? "view" : "edit";
  const rule = ROUTE_GROUP[key] !== undefined ? ROUTE_GROUP[key] : MODULE_GROUP[modName];
  if (!rule || rule === "owner") return isOwner(user);
  if (rule === DOCUMENTS) return canAnyEstate(user, level);
  if (typeof rule === "object") return canAny(user, rule.any, level);
  return can(user, rule, level);
}

// Validates what the owner sent. Returns the map without "none" entries, or
// throws an Error whose message can be shown.
function clean(given) {
  if (given === null || given === undefined) return {};
  if (typeof given !== "object" || Array.isArray(given)) throw new Error("Permissions must be a list of areas and levels.");
  const out = {};
  for (const [k, v] of Object.entries(given)) {
    if (!GROUP_KEYS.includes(k)) throw new Error(`There is no area called ${String(k).slice(0, 40)}.`);
    if (!LEVELS.includes(v)) throw new Error(`"${String(v).slice(0, 20)}" is not a level. Use none, view or edit.`);
    if (v !== "none") out[k] = v;
  }
  return out;
}

function preset(key) {
  const p = PRESETS.find((x) => x.key === key);
  return p ? { ...p.permissions } : null;
}

// Old-style areas worked out from groups, kept on saved users so anything
// still reading `businesses` keeps working.
function businessesFor(perms) {
  const p = perms || {};
  return Object.keys(LEGACY).filter((area) => LEGACY[area].some((g) => p[g] === "view" || p[g] === "edit"));
}

function meta() {
  return { groups: GROUPS.map((g) => ({ ...g })), levels: LEVELS.slice(), presets: PRESETS.map((p) => ({ ...p, permissions: { ...p.permissions } })) };
}

module.exports = {
  GROUPS,
  GROUP_KEYS,
  LEVELS,
  PRESETS,
  LEGACY,
  AREA_GROUP,
  DOCUMENTS,
  REGISTER_GROUP,
  OWNER_ONLY,
  MODULE_GROUP,
  ROUTE_GROUP,
  isOwner,
  effective,
  can,
  canAny,
  canAnyEstate,
  registerGroup,
  canRegister,
  canModule,
  canRoute,
  clean,
  preset,
  businessesFor,
  meta,
};
