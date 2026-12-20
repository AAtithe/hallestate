// Land and woodland: the estate's field and wood parcels.
//
// One register, "parcels": each field, wood compartment, moss or yard with its
// RPA parcel id, land use, boundary (GeoJSON) and who farms it. A parcel links
// to a tenancy (let land) or is marked in hand, and to the grant agreements
// that pay on it, so the estate can answer "how many hectares does each
// holding rent, at what rent per hectare" and "what is under each agreement".
//
// Routes:
//   GET  landsummary  hectares by use, holding, grant, woodland compartment
//                     and designation, with what needs doing
//   GET  landfor      parcels linked to one tenancy, property or grant
//   POST landimport   boundaries from QGIS or RPA GeoJSON, or KML from Google
//                     Earth, PT Mapper or Avenza; dry run first, then commit
//
// Geometry is GeoJSON in [lng, lat] (WGS84) order, as every GIS tool writes
// it. British National Grid coordinates are converted on the way in.

const core = require("./core");
const { store } = require("../store");

// --------------------------------------------------------------------------
// Choices
// --------------------------------------------------------------------------

const LAND_USES = [
  ["woodland", "Woodland"],
  ["pasture", "Pasture"],
  ["meadow", "Meadow"],
  ["arable", "Arable"],
  ["moss-wetland", "Moss and wetland"],
  ["scrub", "Scrub"],
  ["orchard", "Orchard"],
  ["yard-buildings", "Yard and buildings"],
  ["water", "Water"],
  ["track", "Track"],
  ["other", "Other"],
];

const MANAGEMENT = [
  ["high-forest", "High forest"],
  ["coppice", "Coppice"],
  ["coppice-with-standards", "Coppice with standards"],
  ["wood-pasture", "Wood pasture"],
  ["minimum-intervention", "Minimum intervention"],
  ["plantation", "Plantation"],
  ["other", "Other"],
];

const label = (list, v) => (list.find((o) => o[0] === v) || [v, v || "Not recorded"])[1];

// Mainland Britain and its islands, generously (the same box as the map).
const GB = { lngMin: -9, lngMax: 2, latMin: 49, latMax: 61 };

// Limits that keep one record and one import a sensible size.
const GEOMETRY_MAX_CHARS = 500000;
const MAX_POSITIONS = 50000;
const IMPORT_MAX_CHARS = 3 * 1024 * 1024;
const IMPORT_MAX_FEATURES = 2000;
const PREVIEW_ROWS = 25;

// Stated and measured areas this far apart are worth a look.
const AREA_TOLERANCE = 0.05;

// --------------------------------------------------------------------------
// Area on the sphere
// --------------------------------------------------------------------------
//
// The ring area formula used by Turf, OpenLayers and most web GIS tools
// (Chamberlain and Duquette, "Some algorithms for polygons on a sphere", JPL
// 2007): for a closed ring of [lng, lat] points on a sphere of radius R,
//
//   area = |R^2 / 2 * sum over i of (lng[i+1] - lng[i-1]) * sin(lat[i])|
//
// with angles in radians. It is exact on the sphere; against the ellipsoid
// the error is a small fraction of a percent at British latitudes, well
// inside how accurately a field edge is ever drawn. R is the WGS84
// equatorial radius, as those tools use.

const R = 6378137;
const rad = (d) => (d * Math.PI) / 180;

function ringArea(ring) {
  const n = ring.length;
  if (n < 3) return 0;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const lower = ring[i];
    const middle = ring[(i + 1) % n];
    const upper = ring[(i + 2) % n];
    total += (rad(upper[0]) - rad(lower[0])) * Math.sin(rad(middle[1]));
  }
  return Math.abs((total * R * R) / 2);
}

// Square metres of a Polygon or MultiPolygon: outer rings less their holes.
function geometryArea(geo) {
  const polys = geo.type === "Polygon" ? [geo.coordinates] : geo.coordinates;
  let m2 = 0;
  for (const rings of polys) {
    rings.forEach((ring, i) => {
      // ringArea wants the ring without its closing point repeated.
      const open = ring.slice(0, -1);
      m2 += i === 0 ? ringArea(open) : -ringArea(open);
    });
  }
  return Math.max(0, m2);
}

function hectares(geo) {
  return Math.round(geometryArea(geo) / 100) / 100;
}

// --------------------------------------------------------------------------
// British National Grid to WGS84
// --------------------------------------------------------------------------
//
// Ordnance Survey, "A guide to coordinate systems in Great Britain" (2020),
// annex C: the inverse transverse Mercator projection on the Airy 1830
// ellipsoid gives OSGB36 latitude and longitude from eastings and northings.
// A seven-parameter Helmert transformation then moves OSGB36 to WGS84
// through earth-centred cartesian coordinates. The OS say the Helmert step is
// good to about 3 to 5 metres across Britain (OSTN15 is needed for
// centimetres), which is closer than a field boundary is ever surveyed for
// this register.

const AIRY = { a: 6377563.396, b: 6356256.909 };
const GRS80 = { a: 6378137, b: 6356752.314245 };
const TM = { F0: 0.9996012717, lat0: rad(49), lng0: rad(-2), E0: 400000, N0: -100000 };

// OSGB36 to WGS84 (the published WGS84 to OSGB36 parameters with signs
// reversed). Translations in metres, scale in parts per million, rotations
// in seconds of arc.
const HELMERT = { tx: 446.448, ty: -125.157, tz: 542.06, s: -20.4894, rx: 0.1502, ry: 0.247, rz: 0.8421 };

function meridionalArc(lat, b, F0, n) {
  const d = lat - TM.lat0;
  const s = lat + TM.lat0;
  return b * F0 * (
    (1 + n + (5 / 4) * n * n + (5 / 4) * n ** 3) * d -
    (3 * n + 3 * n * n + (21 / 8) * n ** 3) * Math.sin(d) * Math.cos(s) +
    ((15 / 8) * n * n + (15 / 8) * n ** 3) * Math.sin(2 * d) * Math.cos(2 * s) -
    (35 / 24) * n ** 3 * Math.sin(3 * d) * Math.cos(3 * s)
  );
}

// Eastings and northings to OSGB36 latitude and longitude, in degrees.
function bngToOsgb36(E, N) {
  const { a, b } = AIRY;
  const { F0, lat0, lng0, E0, N0 } = TM;
  const e2 = 1 - (b * b) / (a * a);
  const n = (a - b) / (a + b);
  // Iterate on latitude until the meridional arc reaches the northing.
  let lat = (N - N0) / (a * F0) + lat0;
  let M = meridionalArc(lat, b, F0, n);
  for (let i = 0; i < 20 && Math.abs(N - N0 - M) >= 0.00001; i++) {
    lat += (N - N0 - M) / (a * F0);
    M = meridionalArc(lat, b, F0, n);
  }
  const sin = Math.sin(lat);
  const nu = (a * F0) / Math.sqrt(1 - e2 * sin * sin);
  const rho = (a * F0 * (1 - e2)) / Math.pow(1 - e2 * sin * sin, 1.5);
  const eta2 = nu / rho - 1;
  const t = Math.tan(lat);
  const t2 = t * t, t4 = t2 * t2, t6 = t4 * t2;
  const sec = 1 / Math.cos(lat);
  const VII = t / (2 * rho * nu);
  const VIII = (t / (24 * rho * nu ** 3)) * (5 + 3 * t2 + eta2 - 9 * t2 * eta2);
  const IX = (t / (720 * rho * nu ** 5)) * (61 + 90 * t2 + 45 * t4);
  const X = sec / nu;
  const XI = (sec / (6 * nu ** 3)) * (nu / rho + 2 * t2);
  const XII = (sec / (120 * nu ** 5)) * (5 + 28 * t2 + 24 * t4);
  const XIIA = (sec / (5040 * nu ** 7)) * (61 + 662 * t2 + 1320 * t4 + 720 * t6);
  const dE = E - E0;
  const outLat = lat - VII * dE ** 2 + VIII * dE ** 4 - IX * dE ** 6;
  const outLng = lng0 + X * dE - XI * dE ** 3 + XII * dE ** 5 - XIIA * dE ** 7;
  return { lat: (outLat * 180) / Math.PI, lng: (outLng * 180) / Math.PI };
}

function toCartesian(latDeg, lngDeg, ell) {
  const e2 = 1 - (ell.b * ell.b) / (ell.a * ell.a);
  const lat = rad(latDeg), lng = rad(lngDeg);
  const nu = ell.a / Math.sqrt(1 - e2 * Math.sin(lat) ** 2);
  return { x: nu * Math.cos(lat) * Math.cos(lng), y: nu * Math.cos(lat) * Math.sin(lng), z: (1 - e2) * nu * Math.sin(lat) };
}

function fromCartesian({ x, y, z }, ell) {
  const e2 = 1 - (ell.b * ell.b) / (ell.a * ell.a);
  const p = Math.hypot(x, y);
  let lat = Math.atan2(z, p * (1 - e2));
  for (let i = 0; i < 10; i++) {
    const nu = ell.a / Math.sqrt(1 - e2 * Math.sin(lat) ** 2);
    lat = Math.atan2(z + e2 * nu * Math.sin(lat), p);
  }
  return { lat: (lat * 180) / Math.PI, lng: (Math.atan2(y, x) * 180) / Math.PI };
}

function helmert({ x, y, z }, h) {
  const s = h.s / 1e6;
  const sec = (v) => rad(v / 3600);
  const rx = sec(h.rx), ry = sec(h.ry), rz = sec(h.rz);
  return {
    x: h.tx + (1 + s) * x - rz * y + ry * z,
    y: h.ty + rz * x + (1 + s) * y - rx * z,
    z: h.tz - ry * x + rx * y + (1 + s) * z,
  };
}

// Eastings and northings to WGS84 latitude and longitude, in degrees.
function bngToWgs84(E, N) {
  const o = bngToOsgb36(E, N);
  return fromCartesian(helmert(toCartesian(o.lat, o.lng, AIRY), HELMERT), GRS80);
}

// Web Mercator metres (EPSG:3857), for files that declare it.
function mercatorToWgs84(x, y) {
  return { lat: (Math.atan(Math.sinh(y / R)) * 180) / Math.PI, lng: ((x / R) * 180) / Math.PI };
}

// --------------------------------------------------------------------------
// Geometry checks
// --------------------------------------------------------------------------

const round7 = (v) => Math.round(v * 1e7) / 1e7;

function looksBng(x, y) {
  return x >= 0 && x <= 700000 && y >= 0 && y <= 1300000 && (x > 180 || y > 90);
}

// Every position in a Polygon or MultiPolygon, for checks across a whole file.
function eachPosition(geo, fn) {
  const polys = geo.type === "Polygon" ? [geo.coordinates] : geo.coordinates;
  for (const rings of polys || []) for (const ring of rings || []) for (const pt of ring || []) fn(pt);
}

// Takes a parsed object and returns a tidy Polygon or MultiPolygon in WGS84
// [lng, lat], rings closed, coordinates to 7 places (about a centimetre).
// opts.project(x, y) -> {lat, lng} converts from another projection.
function normaliseGeometry(input, opts = {}) {
  let geo = input;
  if (geo && geo.type === "FeatureCollection") {
    if (!Array.isArray(geo.features) || geo.features.length !== 1) core.fail("That is a collection of several shapes. Use the boundary import on the Land page to load them as separate parcels.");
    geo = geo.features[0];
  }
  if (geo && geo.type === "Feature") geo = geo.geometry;
  if (!geo || typeof geo !== "object") core.fail("The boundary needs a GeoJSON Polygon or MultiPolygon.");
  if (geo.type !== "Polygon" && geo.type !== "MultiPolygon") core.fail(`The boundary is a ${String(geo.type || "shape of no type")}. It needs to be a Polygon or MultiPolygon.`);
  if (!Array.isArray(geo.coordinates)) core.fail("The boundary has no coordinates.");
  const polys = geo.type === "Polygon" ? [geo.coordinates] : geo.coordinates;
  if (!polys.length) core.fail("The boundary has no coordinates.");

  // Look at every position first, so a swapped or projected file gets one
  // clear message rather than a complaint about its first point.
  let swapped = 0, bng = 0, total = 0;
  for (const rings of polys) {
    if (!Array.isArray(rings) || !rings.length) core.fail("Each polygon needs at least one ring of points.");
    for (const ring of rings) {
      if (!Array.isArray(ring)) core.fail("A ring of the boundary is not a list of points.");
      for (const pt of ring) {
        if (!Array.isArray(pt) || pt.length < 2 || !Number.isFinite(Number(pt[0])) || !Number.isFinite(Number(pt[1]))) core.fail("Each point must be [longitude, latitude] numbers.");
        total++;
        const x = Number(pt[0]), y = Number(pt[1]);
        if (x >= GB.latMin && x <= GB.latMax && y >= GB.lngMin && y <= GB.lngMax) swapped++;
        if (looksBng(x, y)) bng++;
      }
    }
  }
  if (total > MAX_POSITIONS) core.fail(`The boundary has ${total} points; the most one parcel can hold is ${MAX_POSITIONS}. Simplify it in QGIS first.`);
  let project = opts.project || null;
  if (!project && bng === total) project = bngToWgs84;
  if (!project && swapped === total) core.fail("The coordinates look like latitude, longitude. GeoJSON puts longitude first, for example [-2.874, 54.256]. Swap each pair, or export again from QGIS or Google Earth.");

  const out = polys.map((rings, pi) => rings.map((ring, ri) => {
    const pts = ring.map((pt) => {
      let x = Number(pt[0]), y = Number(pt[1]);
      if (project) {
        const p = project(x, y);
        x = p.lng;
        y = p.lat;
      }
      if (x < GB.lngMin || x > GB.lngMax || y < GB.latMin || y > GB.latMax) {
        core.fail(`Point [${round7(x)}, ${round7(y)}] is outside Great Britain. Points are [longitude, latitude] in WGS84 (EPSG:4326) or British National Grid (EPSG:27700).`);
      }
      return [round7(x), round7(y)];
    });
    // Drop repeated points (a double-click while drawing leaves one).
    const clean = pts.filter((p, i) => i === 0 || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1]);
    const first = clean[0], last = clean[clean.length - 1];
    if (clean.length && (first[0] !== last[0] || first[1] !== last[1])) clean.push([first[0], first[1]]);
    if (clean.length < 4) core.fail(`Ring ${ri + 1} of polygon ${pi + 1} has fewer than three corners.`);
    return clean;
  }));
  return out.length === 1 ? { type: "Polygon", coordinates: out[0] } : { type: "MultiPolygon", coordinates: out };
}

// The geometry field is text; this reads it, or fails with a reason.
function parseGeometry(text) {
  if (core.isBlank(text)) return null;
  let obj;
  try {
    obj = typeof text === "string" ? JSON.parse(text) : text;
  } catch {
    core.fail("The boundary is not valid GeoJSON (the text could not be read as JSON).");
  }
  return normaliseGeometry(obj);
}

// The stored geometry, or null if missing or (for old records) unreadable.
function storedGeometry(rec) {
  if (!rec || core.isBlank(rec.geometry)) return null;
  try {
    return normaliseGeometry(JSON.parse(rec.geometry));
  } catch {
    return null;
  }
}

// --------------------------------------------------------------------------
// The register
// --------------------------------------------------------------------------

// A parcel's working area: measured from the boundary when there is one,
// otherwise the RPA or plan figure.
function ha(p) {
  if (typeof p.areaHa === "number" && Number.isFinite(p.areaHa)) return p.areaHa;
  if (typeof p.hectaresStated === "number" && Number.isFinite(p.hectaresStated)) return p.hectaresStated;
  return 0;
}

const round2 = (v) => Math.round(v * 100) / 100;

function normalParcelId(v) {
  return String(v || "").toUpperCase().replace(/\s+/g, "");
}

// "SD43821234" or "SD4382" + "1234" -> "SD4382 1234", the way the RPA write it.
function formatParcelId(sheet, parcel) {
  const s = String(sheet || "").trim().toUpperCase().replace(/\s+/g, "");
  const p = String(parcel || "").trim().toUpperCase().replace(/\s+/g, "");
  if (s && p) return p.startsWith(s) ? formatParcelId(p) : `${s} ${p}`;
  const one = s || p;
  const m = one.match(/^([A-Z]{2}\d{4})(\d{4})$/);
  if (m) return `${m[1]} ${m[2]}`;
  // Anything else is kept as written, tidied: other schemes have their own forms.
  return String(sheet || parcel || "").trim().toUpperCase().replace(/\s+/g, " ");
}

function validateParcel(rec) {
  if (!core.isBlank(rec.geometry)) {
    const geo = parseGeometry(rec.geometry);
    const text = JSON.stringify(geo);
    if (text.length > GEOMETRY_MAX_CHARS) core.fail("The boundary has too many points to store. Simplify it in QGIS (Vector, Geometry tools, Simplify) first.");
    rec.geometry = text;
    rec.areaHa = hectares(geo);
  } else {
    rec.geometry = null;
    rec.areaHa = null;
  }
  if (rec.parcelId) rec.parcelId = formatParcelId(rec.parcelId);
  if (Array.isArray(rec.designation)) rec.designation = [...new Set(rec.designation.map((d) => d.trim()).filter(Boolean))];
}

function isLiveTenancy(t, today) {
  if (!t || t.archived) return false;
  if (t.status) return t.status !== "ended";
  return !(t.endDate && t.endDate < today);
}

async function loadSafe(ctx, name) {
  if (!ctx.registers[name]) return [];
  return (await ctx.load(name)) || [];
}

async function deriveParcel(p, ctx) {
  const warnings = [];
  const flags = [];
  let areaHa = typeof p.areaHa === "number" ? p.areaHa : null;
  if (!core.isBlank(p.geometry) && areaHa === null) {
    const geo = storedGeometry(p);
    areaHa = geo ? hectares(geo) : null;
  }
  if (!core.isBlank(p.geometry) && areaHa === null) warnings.push("The stored boundary could not be read. Paste it again.");
  if (areaHa !== null && p.hectaresStated > 0) {
    const diff = (areaHa - p.hectaresStated) / p.hectaresStated;
    if (Math.abs(diff) > AREA_TOLERANCE) {
      warnings.push(`The boundary measures ${areaHa.toFixed(2)} ha but ${p.hectaresStated} ha is stated, ${Math.round(Math.abs(diff) * 100)}% ${diff > 0 ? "more" : "less"}. Check the boundary against the RPA map or the plan.`);
      flags.push("Area differs");
    }
  }
  if (p.tenancy) {
    const t = (await loadSafe(ctx, "tenancies")).find((x) => x.id === p.tenancy);
    if (!t) warnings.push("The linked tenancy is missing.");
    else if (!isLiveTenancy(t, ctx.today)) {
      warnings.push(`Linked to a tenancy that has ended (${t.tenant}). Link it to the new tenancy, or mark it in hand.`);
      flags.push("Tenancy ended");
    }
    if (p.inHand) warnings.push("Marked both let and in hand. Clear one.");
  }
  if (p.fellingLicenceExpires && p.fellingLicenceExpires < ctx.today) warnings.push(`The felling licence expired on ${p.fellingLicenceExpires}.`);
  if (p.wmpExpires && p.wmpExpires < ctx.today) warnings.push(`The woodland management plan expired on ${p.wmpExpires}.`);
  if (core.isBlank(p.geometry)) flags.push("No boundary");
  if (p.toConfirm) flags.push("To confirm");
  return { areaHa, _warnings: warnings, _flag: flags.join(", ") || undefined };
}

const parcels = {
  name: "parcels",
  label: "Land parcels",
  singular: "Parcel",
  prefix: "LP",
  help: "Every field, wood compartment, moss and yard, with its RPA parcel id, boundary and who farms it. Boundaries are GeoJSON; load many at once from the Land page.",
  columns: ["parcelId", "landUse", "areaHa", "compartment", "tenancy"],
  title: (r) => r.name,
  fields: [
    { key: "name", label: "Name", type: "text", required: true, group: "Parcel", placeholder: "Low Meadow" },
    { key: "parcelId", label: "RPA parcel id", type: "text", group: "Parcel", placeholder: "SD4382 1234", help: "OS sheet and parcel number, as on the Rural Payments land map." },
    { key: "landUse", label: "Land use", type: "select", options: LAND_USES, group: "Parcel" },
    { key: "hectaresStated", label: "Stated hectares", type: "number", min: 0, max: 100000, group: "Parcel", help: "From the RPA land data or the plan. Compared with the area measured from the boundary." },
    { key: "areaHa", label: "Measured hectares", type: "number", computed: true },
    { key: "property", label: "Property", type: "ref", ref: "properties", group: "Holding", help: "The farm or holding this land belongs to, if any." },
    { key: "tenancy", label: "Let under", type: "ref", ref: "tenancies", group: "Holding" },
    { key: "inHand", label: "In hand", type: "bool", group: "Holding", help: "Farmed or managed by the estate itself, not let." },
    { key: "grazing", label: "Grazing", type: "text", group: "Holding", placeholder: "Sheep, November to March" },
    { key: "grants", label: "Grant agreements", type: "list", group: "Holding", help: "Grant record ids (GR-...), one per line. Easier from the parcel page." },
    { key: "designation", label: "Designations", type: "list", group: "Holding", help: "One per line: SSSI, LNR, ancient woodland, PAWS, scheduled monument, flood zone, national park." },
    { key: "compartment", label: "Compartment", type: "text", group: "Woodland", placeholder: "18" },
    { key: "species", label: "Species", type: "text", group: "Woodland", placeholder: "Oak, ash, hazel coppice" },
    { key: "plantingYear", label: "Planting year", type: "number", min: 1000, max: 2200, group: "Woodland" },
    { key: "management", label: "Management", type: "select", options: MANAGEMENT, group: "Woodland" },
    { key: "fellingLicence", label: "Felling licence", type: "text", group: "Woodland", placeholder: "Licence number" },
    { key: "fellingLicenceExpires", label: "Felling licence expires", type: "date", group: "Woodland" },
    { key: "wmpExpires", label: "Management plan expires", type: "date", group: "Woodland", help: "The approved woodland management plan." },
    { key: "geometry", label: "Boundary (GeoJSON)", type: "textarea", max: GEOMETRY_MAX_CHARS, group: "Boundary", hideOnRecord: true, help: "A GeoJSON Polygon or MultiPolygon, [longitude, latitude]. Draw it on the map, or paste from QGIS. British National Grid is converted." },
    { key: "remarks", label: "Notes", type: "textarea", group: "Records", placeholder: "Soil, drainage, access, history" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Records", help: "Loaded from an old document; someone still has to check it." },
  ],
  derive: deriveParcel,
  validate: validateParcel,
};

// --------------------------------------------------------------------------
// Joins
// --------------------------------------------------------------------------

async function joined(ctx) {
  const [all, tenancies, grants, properties] = await Promise.all([
    loadSafe(ctx, "parcels"),
    loadSafe(ctx, "tenancies"),
    loadSafe(ctx, "grants"),
    loadSafe(ctx, "properties"),
  ]);
  const list = all.filter((p) => !p.archived);
  const tById = new Map(tenancies.map((t) => [t.id, t]));
  const gById = new Map(grants.map((g) => [g.id, g]));
  const pById = new Map(properties.map((p) => [p.id, p]));
  // A grant's own list of parcel ids (as written on the agreement) counts too.
  const grantsByParcelId = new Map();
  for (const g of grants) {
    if (g.archived) continue;
    for (const ref of g.parcels || []) {
      const key = normalParcelId(ref);
      if (!key) continue;
      if (!grantsByParcelId.has(key)) grantsByParcelId.set(key, []);
      grantsByParcelId.get(key).push(g.id);
    }
  }
  const grantIds = (p) => {
    const ids = new Set((p.grants || []).filter((id) => gById.has(id)));
    for (const id of grantsByParcelId.get(normalParcelId(p.parcelId)) || []) if (p.parcelId) ids.add(id);
    return [...ids];
  };
  return { list, tById, gById, pById, grantIds };
}

// "let", "in-hand", "ended" (linked to a tenancy that has ended) or "unknown".
function holding(p, tById, today) {
  if (p.tenancy) {
    const t = tById.get(p.tenancy);
    return t && isLiveTenancy(t, today) ? "let" : "ended";
  }
  return p.inHand ? "in-hand" : "unknown";
}

function addTo(map, key, p, extra) {
  const cur = map.get(key) || { hectares: 0, parcels: 0, ids: [], ...(extra || {}) };
  cur.hectares += ha(p);
  cur.parcels++;
  cur.ids.push(p.id);
  map.set(key, cur);
  return cur;
}

const byNumber = (a, b) => String(a).localeCompare(String(b), "en", { numeric: true });

async function landSummary(ctx) {
  const { list, tById, gById, pById, grantIds } = await joined(ctx);
  const total = list.reduce((s, p) => s + ha(p), 0);

  const uses = new Map();
  for (const p of list) addTo(uses, p.landUse || "", p);
  const byUse = [...uses].map(([k, v]) => ({ landUse: k || null, label: k ? label(LAND_USES, k) : "Not recorded", hectares: round2(v.hectares), parcels: v.parcels }))
    .sort((a, b) => b.hectares - a.hectares);

  const split = { let: 0, "in-hand": 0, ended: 0, unknown: 0 };
  const splitCount = { let: 0, "in-hand": 0, ended: 0, unknown: 0 };
  for (const p of list) {
    const k = holding(p, tById, ctx.today);
    split[k] += ha(p);
    splitCount[k]++;
  }

  const ten = new Map();
  for (const p of list) if (p.tenancy) addTo(ten, p.tenancy, p);
  const byTenancy = [...ten].map(([id, v]) => {
    const t = tById.get(id);
    const prop = t && pById.get(t.property);
    const rent = t && Number.isInteger(t.rent) && t.rent > 0 ? t.rent : null;
    const hectaresLet = round2(v.hectares);
    return {
      tenancy: id,
      tenant: t ? t.tenant : `${id} (missing)`,
      property: t ? t.property || null : null,
      propertyName: prop ? prop.name : null,
      tenancyType: t ? t.tenancyType || null : null,
      live: Boolean(t && isLiveTenancy(t, ctx.today)),
      hectares: hectaresLet,
      parcels: v.parcels,
      rent,
      // Pence per hectare a year. The whole rent over the land only, so a
      // farm let with its house and buildings reads high; it is a guide.
      rentPerHa: rent && hectaresLet > 0 ? Math.round(rent / hectaresLet) : null,
    };
  }).sort((a, b) => b.hectares - a.hectares);

  const gr = new Map();
  for (const p of list) for (const id of grantIds(p)) addTo(gr, id, p);
  const byGrant = [...gr].map(([id, v]) => {
    const g = gById.get(id);
    return { grant: id, title: g ? g.title || g.agreementNumber || id : id, scheme: g ? g.scheme || null : null, status: g ? g.status || null : null, ends: g ? g.ends || null : null, hectares: round2(v.hectares), parcels: v.parcels };
  }).sort((a, b) => b.hectares - a.hectares);

  const woods = list.filter((p) => p.landUse === "woodland" || p.management || p.compartment);
  const mgmt = new Map();
  for (const p of woods) addTo(mgmt, p.management || "", p);
  const woodlandByManagement = [...mgmt].map(([k, v]) => ({ management: k || null, label: k ? label(MANAGEMENT, k) : "Not recorded", hectares: round2(v.hectares), parcels: v.parcels }))
    .sort((a, b) => b.hectares - a.hectares);
  const cpts = new Map();
  for (const p of woods) {
    if (!p.compartment) continue;
    const c = addTo(cpts, p.compartment, p, { species: new Set(), management: new Set(), plantingYears: new Set(), designations: new Set() });
    if (p.species) c.species.add(p.species);
    if (p.management) c.management.add(label(MANAGEMENT, p.management));
    if (p.plantingYear) c.plantingYears.add(p.plantingYear);
    for (const d of p.designation || []) c.designations.add(d);
  }
  const compartments = [...cpts].map(([k, v]) => ({
    compartment: k,
    hectares: round2(v.hectares),
    parcels: v.ids,
    species: [...v.species].join("; ") || null,
    management: [...v.management].join(", ") || null,
    plantingYear: [...v.plantingYears].sort().join(", ") || null,
    designations: [...v.designations],
  })).sort((a, b) => byNumber(a.compartment, b.compartment));

  // Designations grouped without regard to case or spacing ("SSSI", "sssi ").
  const des = new Map();
  for (const p of list) {
    for (const d of new Set((p.designation || []).map((x) => x.trim()))) {
      const key = d.toLowerCase().replace(/\s+/g, " ");
      const cur = addTo(des, key, p, { name: d });
      if (!cur.name) cur.name = d;
    }
  }
  const designations = [...des].map(([, v]) => ({ designation: v.name, hectares: round2(v.hectares), parcels: v.parcels })).sort((a, b) => b.hectares - a.hectares);

  return {
    today: ctx.today,
    parcels: list.length,
    hectares: round2(total),
    mapped: list.filter((p) => !core.isBlank(p.geometry)).length,
    toConfirm: list.filter((p) => p.toConfirm).length,
    holding: {
      let: { hectares: round2(split.let), parcels: splitCount.let },
      inHand: { hectares: round2(split["in-hand"]), parcels: splitCount["in-hand"] },
      endedTenancy: { hectares: round2(split.ended), parcels: splitCount.ended },
      notRecorded: { hectares: round2(split.unknown), parcels: splitCount.unknown },
    },
    byUse,
    byTenancy,
    byGrant,
    woodland: {
      hectares: round2(woods.reduce((s, p) => s + ha(p), 0)),
      byManagement: woodlandByManagement,
      compartments,
    },
    designations,
    obligations: (await obligations(ctx)).map((o) => ({ ...o, urgency: core.urgency(o.date, ctx.today) })),
  };
}

// Felling licences and woodland plans running out, and land still linked to
// a tenancy that has ended. Parcels sharing a licence (or plan) and expiry
// are one item, as they are one renewal. A parcel with no use recorded is a
// gap in the register, not an obligation, so it is not listed here.
async function obligations(ctx) {
  const { list, tById } = await joined(ctx);
  const out = [];
  const group = (key, date, p) => {
    const hit = out.find((o) => o._key === key && o.date === date);
    if (hit) {
      hit._parcels.push(p);
      return null;
    }
    const o = { _key: key, date, _parcels: [p] };
    out.push(o);
    return o;
  };
  for (const p of list) {
    if (p.fellingLicenceExpires) group(`fl:${p.fellingLicence || p.id}`, p.fellingLicenceExpires, p);
    if (p.wmpExpires) group("wmp", p.wmpExpires, p);
  }
  const named = (ps) => ps.map((p) => (p.compartment ? `cpt ${p.compartment}` : p.name)).sort(byNumber).join(", ");
  const items = out.map((o) => {
    const ps = o._parcels;
    const isFl = o._key.startsWith("fl:");
    const licence = isFl && ps[0].fellingLicence ? ` ${ps[0].fellingLicence}` : "";
    return {
      date: o.date,
      title: isFl ? `Felling licence${licence} expires` : "Woodland management plan expires",
      kind: "woodland",
      ref: { reg: "parcels", id: ps[0].id },
      note: `${named(ps)}${ps.length > 1 ? ` (${ps.length} parcels)` : ""}`,
    };
  });

  const ended = new Map();
  for (const p of list) {
    if (holding(p, tById, ctx.today) !== "ended") continue;
    if (!ended.has(p.tenancy)) ended.set(p.tenancy, []);
    ended.get(p.tenancy).push(p);
  }
  for (const [id, ps] of ended) {
    const t = tById.get(id);
    const total = round2(ps.reduce((s, p) => s + ha(p), 0));
    items.push({
      date: (t && t.endDate) || ctx.today,
      title: `Land still linked to an ended tenancy${t ? `: ${t.tenant}` : ""}`,
      kind: "land",
      ref: t ? { reg: "tenancies", id } : { reg: "parcels", id: ps[0].id },
      note: `${ps.length} parcel${ps.length === 1 ? "" : "s"}, ${total} ha. Link them to the new tenancy or mark them in hand.`,
    });
  }
  return items.sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

async function summary(ctx) {
  const s = await landSummary(ctx);
  const horizon = core.addMonthsExact(ctx.today, 6);
  return {
    parcels: s.parcels,
    hectares: s.hectares,
    mapped: s.mapped,
    woodlandHa: s.woodland.hectares,
    letHa: s.holding.let.hectares,
    inHandHa: s.holding.inHand.hectares,
    notRecordedHa: s.holding.notRecorded.hectares,
    holdings: s.byTenancy.filter((t) => t.live).length,
    endedTenancyParcels: s.holding.endedTenancy.parcels,
    toConfirm: s.toConfirm,
    due: s.obligations.filter((o) => o.date <= horizon).slice(0, 6),
  };
}

// --------------------------------------------------------------------------
// For the map
// --------------------------------------------------------------------------

// Largest outer ring's area-weighted centroid, for labels. Planar maths on
// lng/lat is fine at field scale.
function centroid(ring) {
  let a = 0, x = 0, y = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x0, y0] = ring[i];
    const [x1, y1] = ring[i + 1];
    const f = x0 * y1 - x1 * y0;
    a += f;
    x += (x0 + x1) * f;
    y += (y0 + y1) * f;
  }
  if (Math.abs(a) < 1e-14) return [ring[0][1], ring[0][0]];
  return [round7(y / (3 * a)), round7(x / (3 * a))];
}

// Parcels as the map draws them. rings are [lat, lng] points without the
// closing point repeated (SVG closes a polygon itself); ringsPerPolygon says
// how they group (outer ring first, then its holes) so an edited shape can be
// written back as the same Polygon or MultiPolygon.
async function mapParcels(ctx) {
  if (!ctx.registers.parcels) return [];
  const { list, tById, gById, grantIds } = await joined(ctx);
  const out = [];
  for (const p of list) {
    const geo = storedGeometry(p);
    const polys = geo ? (geo.type === "Polygon" ? [geo.coordinates] : geo.coordinates) : [];
    const rings = [];
    const ringsPerPolygon = [];
    let biggest = null, biggestArea = -1;
    for (const poly of polys) {
      ringsPerPolygon.push(poly.length);
      poly.forEach((ring, i) => {
        rings.push(ring.slice(0, -1).map((pt) => [pt[1], pt[0]]));
        if (i === 0) {
          const a = ringArea(ring.slice(0, -1));
          if (a > biggestArea) { biggestArea = a; biggest = ring; }
        }
      });
    }
    const t = p.tenancy ? tById.get(p.tenancy) : null;
    out.push({
      id: p.id,
      name: p.name,
      parcelId: p.parcelId || null,
      landUse: p.landUse || null,
      compartment: p.compartment || null,
      management: p.management || null,
      species: p.species || null,
      areaHa: geo ? hectares(geo) : null,
      hectaresStated: typeof p.hectaresStated === "number" ? p.hectaresStated : null,
      hectares: round2(ha(p)),
      tenancy: p.tenancy || null,
      tenant: t ? t.tenant : null,
      rent: t && Number.isInteger(t.rent) ? t.rent : null,
      tenancyLive: t ? isLiveTenancy(t, ctx.today) : null,
      holding: holding(p, tById, ctx.today),
      inHand: Boolean(p.inHand),
      grants: grantIds(p).map((id) => ({ id, title: (gById.get(id) && (gById.get(id).title || gById.get(id).agreementNumber)) || id })),
      designations: p.designation || [],
      property: p.property || null,
      rings,
      ringsPerPolygon,
      centroid: biggest ? centroid(biggest) : null,
      toConfirm: Boolean(p.toConfirm),
    });
  }
  return out.sort((a, b) => byNumber(a.name, b.name));
}

// --------------------------------------------------------------------------
// Parcels for one tenancy, property or grant
// --------------------------------------------------------------------------

async function landFor(q, ctx) {
  const reg = String(q.reg || "");
  const id = String(q.id || "");
  if (!["tenancies", "properties", "grants"].includes(reg)) core.fail("Choose a tenancy, property or grant.");
  const { list, tById, grantIds } = await joined(ctx);
  let hits;
  if (reg === "tenancies") hits = list.filter((p) => p.tenancy === id);
  else if (reg === "grants") hits = list.filter((p) => grantIds(p).includes(id));
  else hits = list.filter((p) => p.property === id || (p.tenancy && tById.get(p.tenancy) && tById.get(p.tenancy).property === id));
  const parcelsOut = hits
    .map((p) => ({ id: p.id, name: p.name, parcelId: p.parcelId || null, landUse: p.landUse || null, compartment: p.compartment || null, hectares: round2(ha(p)), mapped: !core.isBlank(p.geometry) }))
    .sort((a, b) => byNumber(a.name, b.name));
  return { reg, id, parcels: parcelsOut, hectares: round2(parcelsOut.reduce((s, p) => s + p.hectares, 0)) };
}

// --------------------------------------------------------------------------
// Boundary import: GeoJSON and KML
// --------------------------------------------------------------------------

// Attribute names (compared without case or punctuation) tried in order.
const FIELD_GUESSES = {
  name: ["name", "fieldname", "parcelname", "title", "label", "field"],
  parcelId: ["parcelref", "parcelid", "rpaid", "rpaparcel", "landparcel", "nghparcel", "parcel"],
  sheet: ["sheetid", "sheet", "ossheet"],
  landUse: ["landuse", "landusedescription", "use", "landcover", "landcoverdescription", "cover", "habitat"],
  compartment: ["compartment", "cpt", "compt", "cmpt", "cptno", "compartmentno", "compartmentnumber", "subcompartment"],
  // Not plain "area": QGIS often fills that with square metres.
  hectaresStated: ["areaha", "hectares", "areahectares", "ha", "areahect"],
};

const squash = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, "");

function findKey(keys, wanted) {
  if (!wanted) return null;
  const want = squash(wanted);
  return keys.find((k) => squash(k) === want) || null;
}

function guessKey(keys, kind) {
  for (const g of FIELD_GUESSES[kind]) {
    const hit = keys.find((k) => squash(k) === g);
    if (hit) return hit;
  }
  return null;
}

// Free text from a GIS attribute to one of the land use choices.
function landUseFrom(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s) return null;
  const exact = LAND_USES.find((o) => o[0] === s || o[1].toLowerCase() === s);
  if (exact) return exact[0];
  const rules = [
    [/^pg\d|^tg\d|pasture|grass|grazing|ley|rough/, "pasture"],
    [/meadow|hay/, "meadow"],
    [/^ac\d|arable|crop|cereal|wheat|barley|maize|stubble/, "arable"],
    [/^wo\d|^fo\d|wood|forest|tree|plantation|coppice|conifer|broadleaf/, "woodland"],
    [/moss|bog|mire|marsh|wetland|fen|reed/, "moss-wetland"],
    [/scrub|bracken|gorse|heath/, "scrub"],
    [/orchard/, "orchard"],
    [/yard|building|farmstead|steading|house|garden/, "yard-buildings"],
    [/water|pond|lake|tarn|river|beck|stream|reservoir/, "water"],
    [/track|road|lane|path/, "track"],
  ];
  for (const [re, use] of rules) if (re.test(s)) return use;
  return "other";
}

function xmlText(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, "&")
    .trim();
}

// Tags may carry a namespace prefix (kml:Polygon) in some exports.
const tag = (name, flags) => new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${name}>`, flags);

function kmlRing(block) {
  const m = block.match(tag("coordinates", "i"));
  if (!m) return null;
  return xmlText(m[1]).split(/\s+/).filter(Boolean).map((tuple) => tuple.split(",").slice(0, 2).map(Number));
}

// A small, forgiving KML reader: each Placemark's name, ExtendedData
// attributes and Polygons (several in a MultiGeometry make a MultiPolygon).
// Points and lines are skipped.
function parseKml(text) {
  const features = [];
  const re = tag("Placemark", "gi");
  let m;
  while ((m = re.exec(text))) {
    const body = m[1];
    const props = {};
    const nameM = body.match(tag("name", "i"));
    if (nameM) props.name = xmlText(nameM[1]);
    const dataRe = /<(?:[\w-]+:)?Data\b[^>]*\bname\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/(?:[\w-]+:)?Data>/gi;
    let d;
    while ((d = dataRe.exec(body))) {
      const v = d[2].match(tag("value", "i"));
      props[xmlText(d[1])] = xmlText(v ? v[1] : d[2]);
    }
    const simpleRe = /<(?:[\w-]+:)?SimpleData\b[^>]*\bname\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/(?:[\w-]+:)?SimpleData>/gi;
    while ((d = simpleRe.exec(body))) props[xmlText(d[1])] = xmlText(d[2]);
    const polys = [];
    const polyRe = tag("Polygon", "gi");
    let pm;
    while ((pm = polyRe.exec(body))) {
      const outer = pm[1].match(tag("outerBoundaryIs", "i"));
      const outerRing = outer ? kmlRing(outer[1]) : kmlRing(pm[1]);
      if (!outerRing) continue;
      const rings = [outerRing];
      const innerRe = tag("innerBoundaryIs", "gi");
      let im;
      while ((im = innerRe.exec(pm[1]))) {
        const ring = kmlRing(im[1]);
        if (ring) rings.push(ring);
      }
      polys.push(rings);
    }
    const geometry = !polys.length ? null : polys.length === 1 ? { type: "Polygon", coordinates: polys[0] } : { type: "MultiPolygon", coordinates: polys };
    features.push({ properties: props, geometry });
  }
  return features;
}

function parseGeoJsonFeatures(text) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    core.fail("The file is not valid GeoJSON (it could not be read as JSON).");
  }
  let crs = null;
  const crsName = obj && obj.crs && obj.crs.properties && String(obj.crs.properties.name || "");
  if (crsName && /27700/.test(crsName)) crs = "bng";
  else if (crsName && /3857|900913/.test(crsName)) crs = "mercator";
  let features;
  if (obj && obj.type === "FeatureCollection") features = Array.isArray(obj.features) ? obj.features : [];
  else if (obj && obj.type === "Feature") features = [obj];
  else if (obj && (obj.type === "Polygon" || obj.type === "MultiPolygon")) features = [{ properties: {}, geometry: obj }];
  else core.fail("The file is not a GeoJSON FeatureCollection, Feature or Polygon.");
  return { crs, features: features.map((f) => ({ properties: (f && f.properties) || {}, geometry: (f && f.geometry) || null })) };
}

// Which projection the coordinates are in, from the numbers themselves.
function detectProjection(features) {
  let n = 0, wgs = 0, bng = 0;
  for (const f of features) {
    const g = f.geometry;
    if (!g || (g.type !== "Polygon" && g.type !== "MultiPolygon")) continue;
    try {
      eachPosition(g, (pt) => {
        const x = Number(pt[0]), y = Number(pt[1]);
        n++;
        if (Math.abs(x) <= 180 && Math.abs(y) <= 90) wgs++;
        else if (looksBng(x, y)) bng++;
      });
    } catch {
      // A malformed feature is reported on its own later.
    }
  }
  if (!n || wgs === n) return "wgs84";
  if (bng === n) return "bng";
  return "unknown";
}

const PROJECTIONS = {
  wgs84: { label: "WGS84 longitude and latitude", project: null },
  bng: { label: "British National Grid, converted to WGS84", project: (x, y) => bngToWgs84(x, y) },
  mercator: { label: "Web Mercator, converted to WGS84", project: (x, y) => mercatorToWgs84(x, y) },
};

async function landImport({ user, body, ctx }) {
  const E = require("./index");
  const reg = E.REGISTERS.parcels;
  const text = String(body.text || "");
  if (!text.trim()) core.fail("Paste or upload a GeoJSON or KML file first.");
  if (text.length > IMPORT_MAX_CHARS) core.fail("The file is over 3 MB. Split it, or simplify the boundaries in QGIS first.");
  const format = body.format === "kml" || (body.format !== "geojson" && /^\s*(<\?xml|<kml)/i.test(text)) ? "kml" : "geojson";

  let features, crs = null;
  if (format === "kml") features = parseKml(text);
  else ({ features, crs } = parseGeoJsonFeatures(text));
  if (!features.length) core.fail(format === "kml" ? "No placemarks were found in the KML." : "No features were found in the file.");
  if (features.length > IMPORT_MAX_FEATURES) core.fail(`The file has ${features.length} features; the most at once is ${IMPORT_MAX_FEATURES}. Split it.`);

  const projection = crs || detectProjection(features);
  if (projection === "unknown") core.fail("The coordinates are in a projection this import can't read. Export as WGS 84 (EPSG:4326) or British National Grid (EPSG:27700).");
  const proj = PROJECTIONS[projection];

  // The attribute names in the file, and which one fills each parcel field.
  const keys = [...new Set(features.flatMap((f) => Object.keys(f.properties || {})))];
  const mapping = {
    name: findKey(keys, body.nameField) || guessKey(keys, "name"),
    parcelId: findKey(keys, body.parcelIdField) || guessKey(keys, "parcelId"),
    sheet: guessKey(keys, "sheet"),
    landUse: findKey(keys, body.landUseField) || guessKey(keys, "landUse"),
    compartment: findKey(keys, body.compartmentField) || guessKey(keys, "compartment"),
    hectaresStated: guessKey(keys, "hectaresStated"),
  };
  for (const [k, field] of [["nameField", "name"], ["parcelIdField", "parcelId"], ["landUseField", "landUse"], ["compartmentField", "compartment"]]) {
    if (body[k] && !findKey(keys, body[k])) core.fail(`There is no "${body[k]}" attribute in the file. It has: ${keys.join(", ") || "none"}.`);
    if (body[k] === "") mapping[field] = null;
  }

  const existing = (await loadSafe(ctx, "parcels")).filter((p) => !p.archived);
  const byParcelId = new Map(existing.filter((p) => p.parcelId).map((p) => [normalParcelId(p.parcelId), p]));
  const seen = new Set();

  const rows = [];
  const errors = [];
  let skipped = 0;
  features.forEach((f, i) => {
    const props = f.properties || {};
    const get = (k) => (k && props[k] !== null && props[k] !== undefined ? String(props[k]).trim() : "");
    let parcelId = mapping.parcelId ? formatParcelId(get(mapping.sheet), get(mapping.parcelId)) : "";
    const name = get(mapping.name) || parcelId || `Parcel ${i + 1}`;
    const where = `Feature ${i + 1} (${name})`;
    if (!f.geometry) {
      skipped++;
      errors.push({ feature: i + 1, name, error: `${where} has no polygon (points and lines are skipped).` });
      return;
    }
    if (f.geometry.type !== "Polygon" && f.geometry.type !== "MultiPolygon") {
      skipped++;
      errors.push({ feature: i + 1, name, error: `${where} is a ${f.geometry.type}, not a polygon. Skipped.` });
      return;
    }
    let geo;
    try {
      geo = normaliseGeometry(f.geometry, { project: proj.project });
    } catch (err) {
      skipped++;
      errors.push({ feature: i + 1, name, error: `${where}: ${err.message}` });
      return;
    }
    const key = normalParcelId(parcelId);
    if (key && seen.has(key)) {
      skipped++;
      errors.push({ feature: i + 1, name, error: `${where}: parcel ${parcelId} appears twice in the file. Only the first is loaded.` });
      return;
    }
    if (key) seen.add(key);
    const stated = Number(get(mapping.hectaresStated));
    const match = key ? byParcelId.get(key) : null;
    rows.push({
      feature: i + 1,
      action: match ? "update" : "create",
      existing: match ? match.id : null,
      name,
      explicitName: Boolean(get(mapping.name)),
      parcelId: parcelId || null,
      landUse: landUseFrom(get(mapping.landUse)),
      compartment: get(mapping.compartment) || null,
      hectaresStated: Number.isFinite(stated) && stated > 0 && mapping.hectaresStated ? stated : null,
      areaHa: hectares(geo),
      geometry: geo,
    });
  });

  const result = {
    format,
    projection,
    projectionLabel: proj.label,
    features: features.length,
    fields: keys,
    mapping,
    create: rows.filter((r) => r.action === "create").length,
    update: rows.filter((r) => r.action === "update").length,
    skipped,
    hectares: round2(rows.reduce((s, r) => s + r.areaHa, 0)),
    errors: errors.slice(0, 100),
    preview: rows.slice(0, PREVIEW_ROWS).map(({ geometry, explicitName, ...r }) => r),
    committed: false,
  };
  if (body.commit !== true) return result;

  let saved = 0;
  const ids = [];
  for (const r of rows) {
    const input = { geometry: JSON.stringify(r.geometry) };
    if (r.landUse) input.landUse = r.landUse;
    if (r.compartment) input.compartment = r.compartment;
    if (r.hectaresStated !== null) input.hectaresStated = r.hectaresStated;
    try {
      let rec;
      if (r.existing) {
        const cur = await store.get(E.collection("parcels"), r.existing);
        if (r.explicitName) input.name = r.name;
        rec = core.update(reg, cur, input, user.email, { ctx });
        if (rec.updatedAt !== cur.updatedAt) await store.put(E.collection("parcels"), rec);
      } else {
        rec = core.create(reg, { ...input, name: r.name, parcelId: r.parcelId }, { by: user.email, ctx });
        await store.put(E.collection("parcels"), rec);
      }
      saved++;
      ids.push(rec.id);
    } catch (err) {
      result.errors.push({ feature: r.feature, name: r.name, error: `Feature ${r.feature} (${r.name}): ${err.message}` });
    }
  }
  ctx.forget("parcels");
  return { ...result, committed: true, saved, ids };
}

// --------------------------------------------------------------------------
// Record page
// --------------------------------------------------------------------------

async function related(regName, rec, ctx) {
  if (regName !== "parcels") return undefined;
  const { tById, gById, pById, grantIds } = await joined(ctx);
  const t = rec.tenancy ? tById.get(rec.tenancy) : null;
  const prop = rec.property ? pById.get(rec.property) : t ? pById.get(t.property) : null;
  return {
    tenancy: t ? { id: t.id, tenant: t.tenant, rent: Number.isInteger(t.rent) ? t.rent : null, status: t.status || null, live: isLiveTenancy(t, ctx.today), tenancyType: t.tenancyType || null } : null,
    property: prop ? { id: prop.id, name: prop.name } : null,
    grants: grantIds(rec).map((id) => {
      const g = gById.get(id);
      return { id, title: g.title || g.agreementNumber || id, scheme: g.scheme || null, status: g.status || null, ends: g.ends || null };
    }),
  };
}

module.exports = {
  area: "estate",
  registers: [parcels],
  routes: {
    "GET landsummary": ({ ctx }) => landSummary(ctx),
    "GET landfor": ({ q, ctx }) => landFor(q, ctx),
    "POST landimport": landImport,
  },
  obligations,
  summary,
  related,
  // For the map module and tests.
  LAND_USES,
  MANAGEMENT,
  GB,
  ringArea,
  geometryArea,
  hectares,
  bngToOsgb36,
  bngToWgs84,
  mercatorToWgs84,
  normaliseGeometry,
  parseGeometry,
  parseKml,
  formatParcelId,
  landUseFrom,
  detectProjection,
  mapParcels,
  landSummary,
};
