// The estate map: where each property is, coloured by what needs doing.
//
// No register of its own. Positions live on the property records (lat, lng,
// locationApprox, boundary), so they are edited, exported and audited like any
// other field. This module only gathers what the map draws and offers three
// routes:
//   GET  mapdata   every property with its position, occupancy, rent,
//                  compliance gaps and open repairs, and every land parcel
//                  with its boundary (from the land module, when present)
//   POST geocode   fill in missing positions from postcode centroids
//   POST mapmove   set one property's exact position (dragged on the map)
//
// The tile maths (Web Mercator, as used by OpenStreetMap tiles) is exported so
// it can be tested here; assets/js/estate-map.js holds the same formulas for
// the browser.

const core = require("./core");
const { store } = require("../store");

// Witherslack, for a map with nothing on it yet.
const CENTRE = { lat: 54.2565, lng: -2.874 };
const START_ZOOM = 14;

// Mainland Britain and its islands, generously. Anything outside is a typo.
const BOUNDS = { latMin: 49, latMax: 61, lngMin: -9, lngMax: 2 };

// Postcodes sharing one centroid are spread on a ring this far out, in metres,
// so their pins don't sit on top of each other.
const RING_METRES = 40;
const METRES_PER_DEGREE_LAT = 111320;

const POSTCODES_API = "https://api.postcodes.io/postcodes";
const POSTCODES_BATCH = 100;

// --------------------------------------------------------------------------
// Web Mercator tile maths
// --------------------------------------------------------------------------
//
// OpenStreetMap tiles split the world, projected with spherical Mercator, into
// 2^z by 2^z squares at zoom z. These return fractional tile coordinates: the
// integer part is the tile, the fraction is the position inside it. Multiply
// by 256 for pixels. x runs west to east from longitude -180; y runs north to
// south from latitude about 85.05 (where Mercator is cut off to make a square).

const MAX_LAT = 85.0511287798;

function lngToTileX(lng, z) {
  // Longitude maps linearly onto x.
  return ((lng + 180) / 360) * Math.pow(2, z);
}

function latToTileY(lat, z) {
  // Mercator: y = ln(tan(lat) + sec(lat)), which is 0 at the equator and
  // +/- pi at the cut-off latitude. Rescale that range to 0..1, north at 0.
  const clamped = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
  const rad = (clamped * Math.PI) / 180;
  const merc = Math.log(Math.tan(rad) + 1 / Math.cos(rad));
  return ((1 - merc / Math.PI) / 2) * Math.pow(2, z);
}

function tileXToLng(x, z) {
  return (x / Math.pow(2, z)) * 360 - 180;
}

function tileYToLat(y, z) {
  // The inverse: lat = atan(sinh(merc)).
  const merc = Math.PI * (1 - (2 * y) / Math.pow(2, z));
  return (Math.atan(Math.sinh(merc)) * 180) / Math.PI;
}

// --------------------------------------------------------------------------
// Reading property positions
// --------------------------------------------------------------------------

function num(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function inBounds(lat, lng) {
  return lat !== null && lng !== null && lat >= BOUNDS.latMin && lat <= BOUNDS.latMax && lng >= BOUNDS.lngMin && lng <= BOUNDS.lngMax;
}

// A boundary is a list of "lat,lng" lines. Bad lines are skipped rather than
// failing the whole map, and fewer than three good points is not a shape.
function parseBoundary(list) {
  if (!Array.isArray(list)) return [];
  const pts = [];
  for (const line of list) {
    const m = String(line).split(/[,\s]+/).filter(Boolean);
    if (m.length < 2) continue;
    const lat = num(m[0]);
    const lng = num(m[1]);
    if (inBounds(lat, lng)) pts.push([lat, lng]);
  }
  return pts.length >= 3 ? pts : [];
}

function hasPositionFields(reg) {
  return Boolean(reg && ["lat", "lng", "locationApprox"].every((k) => reg.fields.some((f) => f.key === k)));
}

// UK postcodes in one form ("LA11 6RS"), so properties sharing one group up.
function normalPostcode(pc) {
  const v = String(pc || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (v.length < 5 || v.length > 7) return null;
  return `${v.slice(0, -3)} ${v.slice(-3)}`;
}

// --------------------------------------------------------------------------
// Joins from other modules, each one optional
// --------------------------------------------------------------------------

async function loadSafe(ctx, name) {
  if (!ctx.registers[name]) return [];
  try {
    return (await ctx.load(name)).filter((r) => !r.archived);
  } catch (err) {
    console.error("Map could not load", name, err);
    return [];
  }
}

// Missing or expired certificates per property, or null where the compliance
// module is not there. One pass over all properties when gaps() is exported,
// otherwise propertyCompliance() for each.
async function complianceMissing(ctx, props) {
  let C;
  try {
    C = require("./compliance");
  } catch {
    return null;
  }
  const out = new Map();
  try {
    if (typeof C.gaps === "function") {
      const g = await C.gaps(ctx);
      for (const p of props) out.set(p.id, 0);
      for (const hit of g.properties || []) out.set(hit.property, (hit.missing || []).length);
      return out;
    }
    if (typeof C.propertyCompliance === "function") {
      for (const p of props) out.set(p.id, ((await C.propertyCompliance(p.id, ctx)).missing || []).length);
      return out;
    }
  } catch (err) {
    console.error("Map could not check compliance", err);
  }
  return null;
}

const OPEN_REPAIR = ["open", "in-progress"];
const HAZARD_CATEGORIES = ["damp-mould", "fire-safety"];

// A repair counts as a hazard if it is an emergency, is damp and mould or fire
// safety (the risks to health a landlord must act on fastest), or carries a
// hazard field set by the repairs register.
function isHazard(r) {
  if (r.priority === "emergency") return true;
  if (HAZARD_CATEGORIES.includes(r.category)) return true;
  const h = r.hazard;
  return h === true || (typeof h === "string" && h !== "" && !["no", "none", "false"].includes(h));
}

async function repairsByProperty(ctx) {
  if (!ctx.registers.repairs) return null;
  const out = new Map();
  for (const r of await loadSafe(ctx, "repairs")) {
    if (!r.property || !OPEN_REPAIR.includes(r.status || "open")) continue;
    const cur = out.get(r.property) || { open: 0, hazard: false };
    cur.open++;
    if (isHazard(r)) cur.hazard = true;
    out.set(r.property, cur);
  }
  return out;
}

const OPEN_CASE = ["new", "acknowledged", "in-progress", "waiting-tenant", "waiting-contractor"];

// Open tenant cases counted by property and by tenancy, or null where the
// cases module is not there.
async function casesBy(ctx) {
  if (!ctx.registers.cases) return null;
  const byProperty = new Map();
  const byTenancy = new Map();
  for (const c of await loadSafe(ctx, "cases")) {
    if (!OPEN_CASE.includes(c.status || "new")) continue;
    if (c.property) byProperty.set(c.property, (byProperty.get(c.property) || 0) + 1);
    if (c.tenancy) byTenancy.set(c.tenancy, (byTenancy.get(c.tenancy) || 0) + 1);
  }
  return { byProperty, byTenancy };
}

// A tenancy as the map's detail drawer shows it: who, what rent, and the
// dates that matter. Rent stays in pence.
function tenancySummary(t, propsById) {
  const prop = t.property ? propsById.get(t.property) : null;
  return {
    id: t.id,
    tenant: t.tenant || null,
    tenancyType: t.tenancyType || null,
    status: t.status || null,
    rent: Number.isInteger(t.rent) ? t.rent : null,
    startDate: t.startDate || null,
    endDate: t.endDate || null,
    reviewDate: t.reviewDate || null,
    breakDate: t.breakDate || null,
    property: t.property || null,
    propertyName: prop ? prop.name || prop.id : null,
  };
}

const HECTARES_PER_ACRE = 0.40468564224;

// --------------------------------------------------------------------------
// Base maps
// --------------------------------------------------------------------------
//
// OpenStreetMap is always there. Aerial imagery is optional: a tile URL
// template in MAP_AERIAL_URL ("https://host/path/{z}/{x}/{y}.jpg", with {r}
// where the provider has retina tiles as "@2x") and its credit line in
// MAP_AERIAL_ATTRIBUTION. The template reaches every signed-in browser, so a
// provider key in it must be one restricted to this site. The page's
// security policy must allow the host for images (see the README).
function aerialConfig(env = process.env) {
  const url = String(env.MAP_AERIAL_URL || "").trim();
  if (!url) return null;
  let host;
  try {
    const u = new URL(url.replace(/\{[a-z]\}/g, "0"));
    if (u.protocol !== "https:") return null;
    host = u.host;
  } catch {
    return null;
  }
  if (!["{z}", "{x}", "{y}"].every((k) => url.includes(k))) return null;
  const maxZoom = Math.round(Number(env.MAP_AERIAL_MAX_ZOOM));
  return {
    url,
    host,
    attribution: String(env.MAP_AERIAL_ATTRIBUTION || "").trim().slice(0, 200) || "Aerial imagery",
    maxZoom: maxZoom >= 10 && maxZoom <= 22 ? maxZoom : 19,
    retina: url.includes("{r}"),
  };
}

// Land parcels with their boundaries, or null where the land module is not
// there. A failure here must not take the property pins down with it.
async function landParcels(ctx) {
  if (!ctx.registers.parcels) return null;
  try {
    return await require("./land").mapParcels(ctx);
  } catch (err) {
    console.error("Map could not load land parcels", err);
    return null;
  }
}

// --------------------------------------------------------------------------
// Routes
// --------------------------------------------------------------------------

async function mapData(ctx) {
  const E = require("./index");
  const reg = E.REGISTERS.properties;
  const props = await loadSafe(ctx, "properties");
  const [missing, repairs, parcels, cases, tenancies] = await Promise.all([
    complianceMissing(ctx, props),
    repairsByProperty(ctx),
    landParcels(ctx),
    casesBy(ctx),
    loadSafe(ctx, "tenancies"),
  ]);
  const propsById = new Map(props.map((p) => [p.id, p]));
  const isLive = require("./properties").isLive;
  // Every tenancy a pin or a parcel points at, for the detail drawer.
  const tenancyOut = {};
  const wantTenancy = (t) => {
    if (!t || tenancyOut[t.id]) return;
    const s = tenancySummary(t, propsById);
    s.openCases = cases ? cases.byTenancy.get(t.id) || 0 : null;
    const rep = repairs && t.property ? repairs.get(t.property) : null;
    s.openRepairs = repairs ? (rep ? rep.open : 0) : null;
    tenancyOut[t.id] = s;
  };
  const tById = new Map(tenancies.map((t) => [t.id, t]));
  for (const p of parcels || []) if (p.tenancy) wantTenancy(tById.get(p.tenancy));

  const out = [];
  for (const p of props) {
    // Occupancy, tenant and rent come from the properties register's own
    // derive, so the map always agrees with the register.
    const d = await E.derived(reg, p, ctx);
    const lat = num(p.lat);
    const lng = num(p.lng);
    const placed = inBounds(lat, lng);
    const rep = repairs ? repairs.get(p.id) || { open: 0, hazard: false } : null;
    // Live tenancies, newest first, the same rule as the register's derive.
    const live = tenancies
      .filter((t) => t.property === p.id && isLive(t, ctx.today))
      .sort((a, b) => String(b.startDate || "").localeCompare(String(a.startDate || "")));
    live.forEach(wantTenancy);
    const acres = num(p.acres);
    out.push({
      id: p.id,
      name: p.name || p.id,
      kind: p.kind || "other",
      postcode: p.postcode || null,
      lat: placed ? lat : null,
      lng: placed ? lng : null,
      locationApprox: placed ? Boolean(p.locationApprox) : false,
      boundary: parseBoundary(p.boundary),
      occupancy: d.occupancy || null,
      tenant: d.currentTenant || null,
      annualRent: d.annualRent || 0,
      complianceMissing: missing ? missing.get(p.id) || 0 : null,
      openRepairs: rep ? rep.open : null,
      hazard: rep ? rep.hazard : null,
      openCases: cases ? cases.byProperty.get(p.id) || 0 : null,
      tenancies: live.map((t) => t.id),
      // From the acres on the record; the page prefers measured parcels.
      hectares: acres !== null && acres > 0 ? Math.round(acres * HECTARES_PER_ACRE * 100) / 100 : null,
    });
  }
  out.sort((a, b) => String(a.name).localeCompare(String(b.name), "en", { numeric: true }));
  return {
    centre: CENTRE,
    zoom: START_ZOOM,
    bounds: BOUNDS,
    canPosition: hasPositionFields(reg),
    checks: { compliance: missing !== null, repairs: repairs !== null, land: parcels !== null, cases: cases !== null },
    // Base maps the page may offer. Aerial is null unless configured.
    basemaps: { osm: true, aerial: publicAerial(aerialConfig()) },
    properties: out,
    tenancies: tenancyOut,
    // Land parcels drawn under the pins; see land.mapParcels for the shape.
    parcels: parcels || [],
  };
}

// What the browser needs of the aerial setting (not the host on its own).
function publicAerial(a) {
  return a ? { url: a.url, attribution: a.attribution, maxZoom: a.maxZoom, retina: a.retina } : null;
}

// Places n pins evenly on a ring of RING_METRES around a centroid. One pin
// sits on the centroid itself. A degree of longitude shrinks with cos(lat).
function ringPositions(lat, lng, n) {
  if (n <= 1) return [[lat, lng]];
  const dLat = RING_METRES / METRES_PER_DEGREE_LAT;
  const dLng = RING_METRES / (METRES_PER_DEGREE_LAT * Math.cos((lat * Math.PI) / 180));
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    out.push([round6(lat + dLat * Math.cos(a)), round6(lng + dLng * Math.sin(a))]);
  }
  return out;
}

function round6(v) {
  return Math.round(v * 1e6) / 1e6;
}

// postcodes.io bulk lookup. Returns Map(postcode -> {lat, lng}) for those found.
async function lookupPostcodes(postcodes) {
  const found = new Map();
  for (let i = 0; i < postcodes.length; i += POSTCODES_BATCH) {
    const batch = postcodes.slice(i, i + POSTCODES_BATCH);
    const res = await fetch(POSTCODES_API, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ postcodes: batch }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`postcodes.io HTTP ${res.status}`);
    const data = await res.json();
    for (const row of (data && data.result) || []) {
      const r = row && row.result;
      if (!r || !Number.isFinite(r.latitude) || !Number.isFinite(r.longitude)) continue;
      const key = normalPostcode(row.query);
      if (key) found.set(key, { lat: r.latitude, lng: r.longitude });
    }
  }
  return found;
}

function propertiesRegister() {
  const reg = require("./index").REGISTERS.properties;
  if (!hasPositionFields(reg)) core.fail("The properties register has no position fields yet.");
  return reg;
}

async function geocode({ user, ctx }) {
  const E = require("./index");
  const reg = propertiesRegister();
  const props = await loadSafe(ctx, "properties");

  // Only properties with no position at all. An approximate one already set
  // is left alone, so re-running never moves pins someone has checked.
  const byPostcode = new Map();
  const noPostcode = [];
  for (const p of props) {
    if (inBounds(num(p.lat), num(p.lng))) continue;
    const pc = normalPostcode(p.postcode);
    if (!pc) {
      noPostcode.push(p);
      continue;
    }
    if (!byPostcode.has(pc)) byPostcode.set(pc, []);
    byPostcode.get(pc).push(p);
  }
  if (!byPostcode.size) return { updated: 0, notFound: [], noPostcode: noPostcode.map((p) => p.name || p.id) };

  let found;
  try {
    found = await lookupPostcodes([...byPostcode.keys()]);
  } catch (err) {
    console.error("Postcode lookup failed", err);
    return { updated: 0, notFound: [], noPostcode: noPostcode.map((p) => p.name || p.id), error: "The postcode lookup did not answer. Nothing was changed. Try again later." };
  }

  let updated = 0;
  const notFound = [];
  for (const [pc, group] of byPostcode) {
    const c = found.get(pc);
    if (!c || !inBounds(c.lat, c.lng)) {
      notFound.push(...group.map((p) => ({ id: p.id, name: p.name || p.id, postcode: pc })));
      continue;
    }
    // Sorted by id so re-running puts the same property in the same place.
    const sorted = [...group].sort((a, b) => a.id.localeCompare(b.id));
    const spots = ringPositions(c.lat, c.lng, sorted.length);
    for (let i = 0; i < sorted.length; i++) {
      const next = core.update(reg, sorted[i], { lat: spots[i][0], lng: spots[i][1], locationApprox: true }, user.email, { ctx });
      await store.put(E.collection(reg.name), next);
      updated++;
    }
  }
  ctx.forget("properties");
  return { updated, notFound, noPostcode: noPostcode.map((p) => p.name || p.id) };
}

async function mapMove({ user, body, ctx }) {
  const E = require("./index");
  const reg = propertiesRegister();
  const lat = num(body.lat);
  const lng = num(body.lng);
  if (lat === null || lat < BOUNDS.latMin || lat > BOUNDS.latMax) core.fail("Latitude must be between 49 and 61.");
  if (lng === null || lng < BOUNDS.lngMin || lng > BOUNDS.lngMax) core.fail("Longitude must be between -9 and 2.");
  const rec = await store.get(E.collection(reg.name), String(body.id || ""));
  if (!rec) core.fail("Property not found.");
  const next = core.update(reg, rec, { lat: round6(lat), lng: round6(lng), locationApprox: false }, user.email, { ctx });
  if (next.updatedAt !== rec.updatedAt) await store.put(E.collection(reg.name), next);
  ctx.forget("properties");
  return { id: next.id, lat: next.lat, lng: next.lng, locationApprox: next.locationApprox };
}

module.exports = {
  area: "estate",
  registers: [],
  routes: {
    "GET mapdata": ({ ctx }) => mapData(ctx),
    "POST geocode": geocode,
    "POST mapmove": mapMove,
  },
  // For tests and other modules.
  CENTRE,
  BOUNDS,
  lngToTileX,
  latToTileY,
  tileXToLng,
  tileYToLat,
  parseBoundary,
  normalPostcode,
  ringPositions,
  isHazard,
  aerialConfig,
  tenancySummary,
};
