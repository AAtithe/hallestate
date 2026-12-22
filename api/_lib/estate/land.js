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
//   POST landimport   boundaries from QGIS or RPA GeoJSON, KML from Google
//                     Earth, PT Mapper or Avenza, or a zipped shapefile;
//                     shapes are linked to tenancies by a holding label.
//                     Dry run first, then commit
//
// Geometry is GeoJSON in [lng, lat] (WGS84) order, as every GIS tool writes
// it. British National Grid coordinates are converted on the way in.

const zlib = require("zlib");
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
    { key: "holding", label: "Label on the source plan", type: "text", group: "Holding", placeholder: "Kirkethook Farm", help: "The holding's name as the tenancy plan or GIS file gives it. Kept even when it is not linked to a tenancy." },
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
      // What the holdings layer labels and colours a parcel by: the tenant
      // when linked, else the plan's own label, so an unlinked holding
      // still shows as one coloured block.
      holdingLabel: t ? t.tenant : p.holding || null,
      holdingKey: p.tenancy ? `tenancy:${p.tenancy}` : p.holding ? `label:${holdingKeyOf(p.holding) || p.holding.toLowerCase()}` : p.inHand ? "in-hand" : null,
      planLabel: p.holding || null,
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
  colourHoldings(out);
  return out.sort((a, b) => byNumber(a.name, b.name));
}

// The same sixteen colours as the map, given to holdings largest first
// across the whole estate, so a holding keeps its colour from page to page
// whether it is linked to a tenancy or only labelled.
const HOLDING_PALETTE = ["#4C5F73", "#9A4A3E", "#6A4A65", "#B07A45", "#4F7A7A", "#8B4A63", "#4E6B51", "#6E5A48", "#B39A4E", "#4D5875", "#3F6A62", "#A0603F", "#5A4A3E", "#7F9460", "#5F7E99", "#7A5A85"];

function colourHoldings(parcelsOut) {
  const size = new Map();
  for (const p of parcelsOut) {
    if (!p.holdingKey || p.holdingKey === "in-hand") continue;
    size.set(p.holdingKey, (size.get(p.holdingKey) || 0) + (p.hectares || 0));
  }
  const ranked = [...size].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const colour = new Map(ranked.map(([k], i) => [k, HOLDING_PALETTE[i % HOLDING_PALETTE.length]]));
  for (const p of parcelsOut) p.holdingColour = colour.get(p.holdingKey) || null;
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
  // The label of the holding on a tenancy plan (the legend's name).
  holding: ["holding", "holdingname", "tenant", "tenantname", "nameoftenant", "tenancy", "occupier", "letto", "legend", "layer", "category"],
  toConfirm: ["toconfirm", "confirm", "tobechecked", "check", "unconfirmed"],
  // Not "description": KML fills it with HTML.
  remarks: ["remarks", "notes", "note", "comments", "comment"],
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

// --------------------------------------------------------------------------
// Shapefiles
// --------------------------------------------------------------------------
//
// A shapefile is several files with one name: .shp (the shapes), .dbf (the
// attribute table, one row per shape, in the same order), .prj (the
// projection as WKT text) and sometimes .cpg (the text encoding of the .dbf).
// They usually travel zipped. ESRI, "Shapefile technical description" (1998)
// gives the .shp layout; the .dbf is dBase III. Both are read here with
// Node's own zlib, so the import needs no packages.

const ZIP_MAX_ENTRIES = 50;
const ZIP_MAX_UNCOMPRESSED = 20 * 1024 * 1024;

const SHAPE_TYPES = {
  0: "no shapes", 1: "points", 3: "lines", 5: "polygons", 8: "multipoints",
  11: "points (Z)", 13: "lines (Z)", 15: "polygons (Z)", 18: "multipoints (Z)",
  21: "points (M)", 23: "lines (M)", 25: "polygons (M)", 28: "multipoints (M)", 31: "multipatch",
};
const POLYGON_TYPES = new Set([5, 15, 25]);

function zipFail(why) {
  core.fail(`The zip could not be read: ${why}`);
}

// The entries of a zip, from its central directory. Only names, sizes and
// where each entry's data starts; nothing is unpacked here.
function readZipEntries(buf) {
  // The end of central directory record is in the last 64 KB (its comment
  // can be up to 65535 bytes long), so search backwards for its signature.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) zipFail("it is not a zip file, or it is cut short.");
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) zipFail("it is a ZIP64 archive. Zip the shapefile again with the ordinary Send to, Compressed folder.");
  if (count > ZIP_MAX_ENTRIES) zipFail(`it holds ${count} files; the most is ${ZIP_MAX_ENTRIES}. Zip just the one layer's files.`);
  if (cdOffset + cdSize > buf.length) zipFail("its table of contents is outside the file.");
  const entries = [];
  let total = 0;
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) zipFail("its table of contents is damaged.");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen > buf.length) zipFail("its table of contents is damaged.");
    const name = buf.toString(flags & 0x800 ? "utf8" : "latin1", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (flags & 0x1) zipFail(`${name} is encrypted. Zip it again without a password.`);
    if (compSize === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) zipFail("it is a ZIP64 archive. Zip the shapefile again with the ordinary Send to, Compressed folder.");
    total += size;
    if (total > ZIP_MAX_UNCOMPRESSED) zipFail("it unpacks to more than 20 MB. Zip just the one layer, or simplify it in QGIS first.");
    // Folders, and the resource forks a Mac adds, carry nothing we read.
    if (/\/$/.test(name) || /(^|\/)__MACOSX\//.test(name) || /(^|\/)\._/.test(name)) continue;
    entries.push({ name, method, compSize, size, offset });
  }
  return entries;
}

// One entry's bytes. Names are only ever looked at, never written to disk, so
// a name like ../../x can do no harm here.
function zipEntryData(buf, e) {
  if (e.offset + 30 > buf.length || buf.readUInt32LE(e.offset) !== 0x04034b50) zipFail(`the entry for ${e.name} is damaged.`);
  const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
  if (start + e.compSize > buf.length) zipFail(`${e.name} is cut short.`);
  const raw = buf.subarray(start, start + e.compSize);
  let out;
  if (e.method === 0) out = raw;
  else if (e.method === 8) {
    try {
      // maxOutputLength stops an entry that lies about its size from
      // unpacking into gigabytes.
      out = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, e.size) });
    } catch {
      zipFail(`${e.name} could not be unpacked.`);
    }
  } else zipFail(`${e.name} uses a compression method (${e.method}) this import can't read. Zip it again with the ordinary Send to, Compressed folder.`);
  if (out.length !== e.size) zipFail(`${e.name} is not the size the zip says.`);
  return out;
}

// The shapefile layers among a list of file names: [{ name, files: { shp,
// dbf, prj, cpg } }], each file by its name in the upload.
function groupLayers(names) {
  const layers = new Map();
  for (const name of names) {
    const m = name.match(/^(.*)\.(shp|dbf|prj|cpg)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (!layers.has(key)) layers.set(key, { name: m[1].split(/[\\/]/).pop(), files: {} });
    layers.get(key).files[m[2].toLowerCase()] = name;
  }
  return [...layers.values()].filter((l) => l.files.shp);
}

// The shapes in a .shp, as GeoJSON-like geometries (null for a null shape)
// in the file's own coordinates.
function readShpHeader(buf, name) {
  if (buf.length < 100 || buf.readInt32BE(0) !== 9994) core.fail(`${name} is not a shapefile (.shp).`);
  return buf.readInt32LE(32);
}

function parseShp(buf, name) {
  const type = readShpHeader(buf, name);
  if (!POLYGON_TYPES.has(type)) {
    core.fail(`${name} holds ${SHAPE_TYPES[type] || `shape type ${type}`}, not polygons. Only polygon layers can be loaded as parcels.`);
  }
  const shapes = [];
  let p = 100;
  while (p + 8 <= buf.length) {
    const len = buf.readInt32BE(p + 4) * 2;
    const c = p + 8;
    if (len < 4 || c + len > buf.length) core.fail(`${name} is damaged near shape ${shapes.length + 1}.`);
    const st = buf.readInt32LE(c);
    if (st === 0) shapes.push(null);
    else if (!POLYGON_TYPES.has(st)) shapes.push({ bad: SHAPE_TYPES[st] || `shape type ${st}` });
    else {
      if (len < 44) core.fail(`${name} is damaged at shape ${shapes.length + 1}.`);
      const numParts = buf.readInt32LE(c + 36);
      const numPoints = buf.readInt32LE(c + 40);
      const ptsAt = c + 44 + 4 * numParts;
      if (numParts < 1 || numPoints < 1 || numPoints > MAX_POSITIONS || ptsAt + 16 * numPoints > c + len) core.fail(`${name} is damaged at shape ${shapes.length + 1}.`);
      const starts = [];
      for (let i = 0; i < numParts; i++) starts.push(buf.readInt32LE(c + 44 + 4 * i));
      const rings = starts.map((s, i) => {
        const end = i + 1 < numParts ? starts[i + 1] : numPoints;
        const ring = [];
        for (let k = Math.max(0, s); k < end && k < numPoints; k++) ring.push([buf.readDoubleLE(ptsAt + 16 * k), buf.readDoubleLE(ptsAt + 16 * k + 8)]);
        return ring;
      });
      shapes.push(ringsToGeometry(rings));
    }
    p = c + len;
  }
  return shapes;
}

// Twice the signed area of a ring (shoelace): negative when clockwise with
// y pointing north, as a shapefile writes its outer rings.
function signedArea2(ring) {
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x0, y0] = ring[i];
    const [x1, y1] = ring[(i + 1) % ring.length];
    s += x0 * y1 - x1 * y0;
  }
  return s;
}

function pointInRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// A shapefile polygon is a flat list of rings: clockwise outers and
// anticlockwise holes. Each hole goes to the smallest outer ring that holds
// it; a hole inside no outer ring (a file written the wrong way round) is
// kept as an outer ring rather than lost.
function ringsToGeometry(rings) {
  const outers = [];
  const holes = [];
  for (const ring of rings) {
    if (ring.length < 3) continue;
    const a = signedArea2(ring);
    if (a === 0) continue;
    (a < 0 ? outers : holes).push({ ring, area: Math.abs(a), holes: [] });
  }
  if (!outers.length) {
    // Every ring anticlockwise: read them all as outers.
    outers.push(...holes.splice(0));
  }
  for (const h of holes) {
    const home = outers.filter((o) => pointInRing(h.ring[0], o.ring)).sort((a, b) => a.area - b.area)[0];
    if (home) home.holes.push(h.ring);
    else outers.push(h);
  }
  if (!outers.length) return null;
  const polys = outers.map((o) => [o.ring, ...o.holes]);
  return polys.length === 1 ? { type: "Polygon", coordinates: polys[0] } : { type: "MultiPolygon", coordinates: polys };
}

// The attribute table: dBase III, as every shapefile writer produces.
function parseDbf(buf, name, encoding) {
  if (buf.length < 33) core.fail(`${name} is not an attribute table (.dbf).`);
  const count = buf.readUInt32LE(4);
  const headerLen = buf.readUInt16LE(8);
  const recordLen = buf.readUInt16LE(10);
  if (headerLen > buf.length || recordLen < 1) core.fail(`${name} is damaged.`);
  const fields = [];
  let at = 1;
  for (let p = 32; p + 32 <= headerLen && buf[p] !== 0x0d; p += 32) {
    let fname = buf.toString("latin1", p, p + 11).replace(/\0[\s\S]*$/, "").trim() || `FIELD${fields.length + 1}`;
    while (fields.some((f) => f.name === fname)) fname += "_";
    const len = buf[p + 16];
    fields.push({ name: fname, type: String.fromCharCode(buf[p + 11]), at, len });
    at += len;
  }
  const rows = [];
  for (let r = 0; r < count; r++) {
    const s = headerLen + r * recordLen;
    if (s + recordLen > buf.length) break;
    const props = {};
    for (const f of fields) {
      let v = buf.toString(encoding, s + f.at, s + f.at + f.len).replace(/\0+/g, "").trim();
      if (f.type === "L") v = /^[TtYy]$/.test(v) ? "true" : /^[FfNn]$/.test(v) ? "false" : "";
      props[f.name] = v;
    }
    rows.push({ deleted: buf[s] === 0x2a, props });
  }
  return { fields: fields.map((f) => f.name), rows };
}

// The projection from the .prj text, or null to work it out from the numbers.
function projectionFromPrj(text) {
  const t = String(text || "");
  if (!t.trim()) return null;
  if (/^\s*PROJCS/i.test(t)) {
    if (/British_National_Grid|OSGB[ _]?1936|OSGB36|27700/i.test(t)) return "bng";
    if (/Mercator_Auxiliary_Sphere|Pseudo[ _-]?Mercator|Web[ _]?Mercator|Popular_Visualisation|3857|900913/i.test(t)) return "mercator";
    return null;
  }
  if (/^\s*GEOGCS/i.test(t) && /WGS[ _]?(19)?84|ETRS[ _]?(19)?89/i.test(t)) return "wgs84";
  return null;
}

// Decodes the upload. A zip is the usual case; a lone .shp (no attributes)
// and a set of loose files ({ name, dataBase64 }) are taken too.
function decodeBase64(s, what) {
  const clean = String(s || "").replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
  if (!clean) core.fail(`${what} is empty.`);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) core.fail(`${what} did not arrive as base64. Choose the file again.`);
  return Buffer.from(clean, "base64");
}

function shapefileFiles(body) {
  if (Array.isArray(body.files) && body.files.length) {
    if (body.files.length > ZIP_MAX_ENTRIES) core.fail(`That is ${body.files.length} files; the most is ${ZIP_MAX_ENTRIES}.`);
    // A zip among loose files is unpacked as if it were the upload.
    const zip = body.files.find((f) => /\.zip$/i.test(String(f && f.name)));
    if (zip) return shapefileFiles({ dataBase64: zip.dataBase64 });
    const map = new Map();
    let total = 0;
    for (const f of body.files) {
      const data = decodeBase64(f && f.dataBase64, String((f && f.name) || "A file"));
      total += data.length;
      if (total > ZIP_MAX_UNCOMPRESSED) core.fail("The files come to more than 20 MB. Simplify the layer in QGIS first.");
      map.set(String(f.name).split(/[\\/]/).pop(), () => data);
    }
    return map;
  }
  const buf = decodeBase64(body.dataBase64, "The file");
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
    const map = new Map();
    for (const e of readZipEntries(buf)) map.set(e.name, () => zipEntryData(buf, e));
    return map;
  }
  if (buf.length >= 4 && buf.readInt32BE(0) === 9994) return new Map([["upload.shp", () => buf]]);
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x06054b50) core.fail("The zip is empty.");
  return core.fail("That is not a zipped shapefile. Zip the .shp, .dbf and .prj files of one layer together and load the zip.");
}

function readShapefile(body) {
  const files = shapefileFiles(body);
  const read = (name) => files.get(name)();
  const layers = groupLayers([...files.keys()]);
  if (!layers.length) {
    const names = [...files.keys()].map((n) => n.split(/[\\/]/).pop());
    core.fail(`No .shp file was found${names.length ? ` (the zip holds ${names.slice(0, 8).join(", ")}${names.length > 8 ? " and more" : ""})` : ""}. Zip the .shp, .dbf and .prj files of the layer together.`);
  }
  // Each layer's shape type and number of shapes, so the right one is taken
  // and the rest are listed.
  for (const l of layers) {
    const shp = read(l.files.shp);
    try {
      l.type = readShpHeader(shp, `${l.name}.shp`);
    } catch (err) {
      l.type = -1;
      l.problem = err.message;
    }
    l.shapes = 0;
    for (let p = 100; p + 8 <= shp.length; p += 8 + shp.readInt32BE(p + 4) * 2) {
      if (shp.readInt32BE(p + 4) < 0) break;
      l.shapes++;
    }
    l.polygons = POLYGON_TYPES.has(l.type);
  }
  let chosen;
  if (!core.isBlank(body.layer)) {
    const want = String(body.layer).replace(/\.shp$/i, "").toLowerCase();
    chosen = layers.find((l) => l.name.toLowerCase() === want);
    if (!chosen) core.fail(`There is no layer "${body.layer}" in the zip. It has: ${layers.map((l) => l.name).join(", ")}.`);
  } else {
    chosen = layers.filter((l) => l.polygons).sort((a, b) => b.shapes - a.shapes)[0] || layers[0];
  }
  if (chosen.problem) core.fail(chosen.problem);

  const shapes = parseShp(read(chosen.files.shp), `${chosen.name}.shp`);
  const cpg = chosen.files.cpg ? read(chosen.files.cpg).toString("latin1") : "";
  const encoding = /utf-?8|65001/i.test(cpg) ? "utf8" : "latin1";
  const table = chosen.files.dbf ? parseDbf(read(chosen.files.dbf), `${chosen.name}.dbf`, encoding) : { fields: [], rows: [] };
  const prj = chosen.files.prj ? read(chosen.files.prj).toString("latin1") : "";

  const features = shapes.map((g, i) => {
    const row = table.rows[i] || { deleted: false, props: {} };
    const f = { properties: row.props, geometry: g && !g.bad ? g : null };
    if (row.deleted) f.skip = "is marked deleted in the attribute table";
    else if (!g) f.skip = "has a null shape (no boundary drawn)";
    else if (g.bad) f.skip = `is ${g.bad}, not a polygon`;
    return f;
  });
  const notes = [];
  if (!chosen.files.dbf) notes.push("There is no .dbf, so the shapes have no attributes.");
  if (table.rows.length && table.rows.length !== shapes.length) notes.push(`The attribute table has ${table.rows.length} rows for ${shapes.length} shapes. They are paired in order; check the result.`);
  if (!chosen.files.prj) notes.push("There is no .prj, so the projection was worked out from the coordinates.");
  return {
    format: "shapefile",
    features,
    crs: projectionFromPrj(prj),
    prj: prj.slice(0, 200) || null,
    encoding,
    layer: chosen.name,
    layers: layers.map((l) => ({ name: l.name, shapes: l.shapes, type: SHAPE_TYPES[l.type] || "unreadable", polygons: l.polygons, chosen: l === chosen })),
    notes,
  };
}

// --------------------------------------------------------------------------
// Holdings: linking imported shapes to tenancies
// --------------------------------------------------------------------------
//
// A tenancy plan colours each holding and its legend names the tenant or the
// farm ("Kirkethook Farm", "Mossland-Carter", "Fields"). The label is matched
// to a live tenancy by its tenant or its property's name; labels that mean
// the estate's own land mark the parcel in hand. The label is always kept on
// the parcel, so one that did not match is not lost.

const IN_HAND_WORDS = new Set(["fields", "field", "woodlands", "woodland", "woods", "wood", "in hand", "inhand", "estate", "estate in hand", "in hand land", "estate land"]);
const NOISE_WORDS = new Set(["the", "and", "farm", "farms", "ltd", "limited", "llp", "plc", "co", "company", "partners", "partnership", "mr", "mrs", "ms", "miss", "dr", "messrs", "of", "at", "land"]);

function holdingWords(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[&+]/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w && !NOISE_WORDS.has(w));
}

const holdingKeyOf = (s) => holdingWords(s).join(" ");

function meansInHand(s) {
  return IN_HAND_WORDS.has(String(s || "").toLowerCase().replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim());
}

// Surnames in a tenant's name: the last word of each person ("Adam Crowe &
// Helen Rawlinson" gives crowe and rawlinson).
function surnames(tenant) {
  return String(tenant || "")
    .toLowerCase()
    .split(/\s*(?:&|\+|,|\band\b)\s*/)
    .map((part) => holdingWords(part).filter((w) => w.length > 2 && !/^\d+$/.test(w)).pop())
    .filter(Boolean);
}

// The word just before a surname in a tenant's name, if it is written as
// "First Surname" ("Harvey Cook" gives harvey; "B Crowe" gives b).
function givenNameBefore(tenant, surname) {
  for (const part of String(tenant || "").toLowerCase().split(/\s*(?:&|\+|,|\band\b)\s*/)) {
    const ws = holdingWords(part);
    const i = ws.lastIndexOf(surname);
    if (i > 0 && i === ws.length - 1) return ws[i - 1];
  }
  return null;
}

// Live tenancies with what a plan label might call them.
function tenancyMatcher(tenancies, properties, today) {
  const pById = new Map(properties.map((p) => [p.id, p]));
  const live = tenancies.filter((t) => isLiveTenancy(t, today)).map((t) => {
    const prop = pById.get(t.property);
    return {
      t,
      propertyName: prop ? prop.name : null,
      names: [holdingKeyOf(t.tenant), prop ? holdingKeyOf(prop.name) : ""].filter(Boolean),
      words: [holdingWords(t.tenant), prop ? holdingWords(prop.name) : []].filter((w) => w.length),
      surnames: surnames(t.tenant),
    };
  });
  const surnameCount = new Map();
  for (const c of live) for (const s of new Set(c.surnames)) surnameCount.set(s, (surnameCount.get(s) || 0) + 1);

  const one = (hits) => {
    const ids = [...new Set(hits.map((c) => c.t.id))];
    return ids.length === 1 ? hits[0] : ids.length > 1 ? "several" : null;
  };
  const found = (c, quality) => ({ quality, tenancy: c.t.id, tenant: c.t.tenant, propertyName: c.propertyName });

  return function match(text) {
    const raw = String(text || "").trim();
    if (!raw) return { quality: "none", tenancy: null, tenant: null };
    if (meansInHand(raw)) return { quality: "in-hand", tenancy: null, tenant: null };
    const key = holdingKeyOf(raw);
    const words = new Set(holdingWords(raw));
    // A tenancy id written into the file is as exact as it gets.
    const byId = live.find((c) => c.t.id.toLowerCase() === raw.toLowerCase());
    if (byId) return found(byId, "exact");
    if (!key) return { quality: "none", tenancy: null, tenant: null };
    // Exact: the whole label is the tenant or the property, give or take
    // "Farm", "Ltd", "the" and "&".
    const exact = one(live.filter((c) => c.names.includes(key)));
    if (exact && exact !== "several") return found(exact, "exact");
    // Likely: every word of the tenant or the property is in the label, or
    // every word of the label is in one of them.
    const within = one(live.filter((c) => c.words.some((ws) => ws.every((w) => words.has(w)) || [...words].every((w) => ws.includes(w)))));
    if (within && within !== "several") return found(within, "likely");
    // Likely: the label carries a surname that only one live tenant has.
    // A different first name in front of it rules it out: "John Cook" is not
    // Harvey Cook just because Harvey is the only Cook with a tenancy.
    // Only a word joined by a space counts: "Mossfield-Carter" names a
    // place and a tenant, "John Carter" names a person.
    const lower = raw.toLowerCase();
    const before = (s) => {
      const hit = new RegExp(`([a-z]+)[ \\t]+${s}\\b`).exec(lower);
      return hit && !NOISE_WORDS.has(hit[1]) ? hit[1] : null;
    };
    const clash = (c, s) => {
      const theirs = givenNameBefore(c.t.tenant, s);
      const ours = before(s);
      return Boolean(theirs && ours && theirs.length > 1 && ours !== theirs);
    };
    const bySurname = one(live.filter((c) => c.surnames.some((s) => words.has(s) && surnameCount.get(s) === 1 && !clash(c, s))));
    if (bySurname && bySurname !== "several") return found(bySurname, "likely");
    const several = [exact, within, bySurname].includes("several");
    return { quality: "none", tenancy: null, tenant: null, note: several ? "Fits more than one tenancy. Link it by hand." : undefined };
  };
}

const truthy = (v) => /^(true|yes|y|1|t|x)$/i.test(String(v || "").trim());

// A label that names the outline of the whole estate is not a parcel.
const isBoundaryLabel = (s) => /\bboundary\b/i.test(String(s || ""));

// --------------------------------------------------------------------------
// The import itself
// --------------------------------------------------------------------------

// Reads the request into features, whichever format it is in.
function readImportSource(body) {
  const isShape = body.format === "shapefile" || (!body.format && (!core.isBlank(body.dataBase64) || (Array.isArray(body.files) && body.files.length)));
  if (isShape) {
    const size = String(body.dataBase64 || "").length + (Array.isArray(body.files) ? body.files.reduce((s, f) => s + String((f && f.dataBase64) || "").length, 0) : 0);
    if (!size) core.fail("Choose a zipped shapefile first.");
    if (size > IMPORT_MAX_CHARS) core.fail("The shapefile is over 3 MB once prepared for upload (about 2.2 MB as a zip). Zip only the layer you need, or simplify it in QGIS (Vector, Geometry tools, Simplify) first.");
    return readShapefile(body);
  }
  const text = String(body.text || "");
  if (!text.trim()) core.fail("Paste or upload a GeoJSON or KML file, or choose a zipped shapefile, first.");
  if (text.length > IMPORT_MAX_CHARS) core.fail("The file is over 3 MB. Split it, or simplify the boundaries in QGIS first.");
  const format = body.format === "kml" || (body.format !== "geojson" && /^\s*(<\?xml|<kml)/i.test(text)) ? "kml" : "geojson";
  if (format === "kml") return { format, features: parseKml(text), crs: null };
  return { format, ...parseGeoJsonFeatures(text) };
}

async function landImport({ user, body, ctx }) {
  const src = readImportSource(body || {});
  return importFeatures(src, { user, body: body || {}, ctx });
}

// The shared row pipeline: KML, GeoJSON and shapefiles all end up here.
async function importFeatures(src, { user, body, ctx }) {
  const E = require("./index");
  const reg = E.REGISTERS.parcels;
  const { format, features } = src;
  if (!features.length) core.fail(format === "kml" ? "No placemarks were found in the KML." : format === "shapefile" ? "The shapefile has no shapes." : "No features were found in the file.");
  if (features.length > IMPORT_MAX_FEATURES) core.fail(`The file has ${features.length} features; the most at once is ${IMPORT_MAX_FEATURES}. Split it.`);

  const projection = src.crs || detectProjection(features);
  if (projection === "unknown") core.fail(`The coordinates are in a projection this import can't read${src.prj ? ` (${src.prj.match(/^\s*\w+\["([^"]*)"/) ? src.prj.match(/^\s*\w+\["([^"]*)"/)[1] : "see the .prj"})` : ""}. Export as WGS 84 (EPSG:4326) or British National Grid (EPSG:27700).`);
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
    holding: findKey(keys, body.holdingField) || guessKey(keys, "holding"),
    toConfirm: guessKey(keys, "toConfirm"),
    remarks: guessKey(keys, "remarks"),
  };
  // The same attribute is not both the name and the holding unless chosen so.
  if (mapping.holding && mapping.holding === mapping.name && !body.holdingField && !body.nameField) mapping.name = null;
  for (const [k, field] of [["nameField", "name"], ["parcelIdField", "parcelId"], ["landUseField", "landUse"], ["compartmentField", "compartment"], ["holdingField", "holding"]]) {
    if (body[k] && !findKey(keys, body[k])) core.fail(`There is no "${body[k]}" attribute in the file. It has: ${keys.join(", ") || "none"}.`);
    if (body[k] === "") mapping[field] = null;
  }

  const [existingAll, tenancies, properties] = await Promise.all([loadSafe(ctx, "parcels"), loadSafe(ctx, "tenancies"), loadSafe(ctx, "properties")]);
  const existing = existingAll.filter((p) => !p.archived);
  const byParcelId = new Map(existing.filter((p) => p.parcelId).map((p) => [normalParcelId(p.parcelId), p]));
  const match = tenancyMatcher(tenancies, properties, ctx.today);
  const matchCache = new Map();
  const matchHolding = (text) => {
    if (!matchCache.has(text)) matchCache.set(text, match(text));
    return matchCache.get(text);
  };
  const seen = new Set();
  const perHolding = new Map();

  const rows = [];
  const errors = [];
  let skipped = 0;
  features.forEach((f, i) => {
    const props = f.properties || {};
    const get = (k) => (k && props[k] !== null && props[k] !== undefined ? String(props[k]).trim() : "");
    const parcelId = mapping.parcelId ? formatParcelId(get(mapping.sheet), get(mapping.parcelId)) : "";
    const holdingText = get(mapping.holding);
    // With no name in the file, a holding label numbered within the file
    // reads better than "Parcel 12".
    const n = holdingText ? (perHolding.get(holdingText) || 0) + 1 : 0;
    if (holdingText) perHolding.set(holdingText, n);
    const name = get(mapping.name) || parcelId || (holdingText ? `${holdingText} ${n}` : `Parcel ${i + 1}`);
    const where = `Feature ${i + 1} (${name})`;
    const skip = (error) => {
      skipped++;
      errors.push({ feature: i + 1, name, error });
    };
    if (f.skip) return skip(`${where} ${f.skip}. Skipped.`);
    if (!f.geometry) return skip(`${where} has no polygon (points and lines are skipped).`);
    if (f.geometry.type !== "Polygon" && f.geometry.type !== "MultiPolygon") return skip(`${where} is a ${f.geometry.type}, not a polygon. Skipped.`);
    if (isBoundaryLabel(holdingText) && !body.keepBoundary) return skip(`${where} is labelled "${holdingText}", the outline of the estate rather than a parcel. Skipped.`);
    let geo;
    try {
      geo = normaliseGeometry(f.geometry, { project: proj.project });
    } catch (err) {
      return skip(`${where}: ${err.message}`);
    }
    const key = normalParcelId(parcelId);
    if (key && seen.has(key)) return skip(`${where}: parcel ${parcelId} appears twice in the file. Only the first is loaded.`);
    if (key) seen.add(key);
    const stated = Number(get(mapping.hectaresStated));
    const existingRec = key ? byParcelId.get(key) : null;
    const m = holdingText ? matchHolding(holdingText) : { quality: "none", tenancy: null, tenant: null };
    rows.push({
      feature: i + 1,
      action: existingRec ? "update" : "create",
      existing: existingRec ? existingRec.id : null,
      name,
      explicitName: Boolean(get(mapping.name)),
      parcelId: parcelId || null,
      landUse: landUseFrom(get(mapping.landUse)),
      compartment: get(mapping.compartment) || null,
      hectaresStated: Number.isFinite(stated) && stated > 0 && mapping.hectaresStated ? stated : null,
      areaHa: hectares(geo),
      holding: holdingText || null,
      tenancy: m.tenancy,
      tenant: m.tenant,
      match: holdingText ? m.quality : null,
      inHand: m.quality === "in-hand",
      toConfirm: body.toConfirm === true || truthy(get(mapping.toConfirm)),
      remarks: get(mapping.remarks) || null,
      geometry: geo,
    });
  });

  // One line per holding label, for checking the matches at a glance.
  const holdings = new Map();
  for (const r of rows) {
    if (!r.holding) continue;
    const cur = holdings.get(r.holding) || { holding: r.holding, parcels: 0, hectares: 0, match: r.match, tenancy: r.tenancy, tenant: r.tenant, note: matchHolding(r.holding).note || null };
    cur.parcels++;
    cur.hectares = round2(cur.hectares + r.areaHa);
    holdings.set(r.holding, cur);
  }
  const holdingList = [...holdings.values()].sort((a, b) => b.hectares - a.hectares);
  const count = (q) => rows.filter((r) => r.match === q).length;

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
    matched: { exact: count("exact"), likely: count("likely"), inHand: count("in-hand"), none: count("none"), noLabel: rows.filter((r) => !r.holding).length },
    holdings: holdingList,
    toConfirm: rows.filter((r) => r.toConfirm).length,
    errors: errors.slice(0, 100),
    preview: rows.slice(0, PREVIEW_ROWS).map(({ geometry, explicitName, ...r }) => r),
    committed: false,
  };
  if (format === "shapefile") Object.assign(result, { layer: src.layer, layers: src.layers, encoding: src.encoding, notes: src.notes });
  if (body.commit !== true) return result;

  let saved = 0;
  const ids = [];
  for (const r of rows) {
    const input = { geometry: JSON.stringify(r.geometry) };
    if (r.landUse) input.landUse = r.landUse;
    if (r.compartment) input.compartment = r.compartment;
    if (r.hectaresStated !== null) input.hectaresStated = r.hectaresStated;
    if (r.holding) input.holding = r.holding;
    // A match from the file sets the link; no match leaves what is there.
    if (r.tenancy) Object.assign(input, { tenancy: r.tenancy, inHand: false });
    else if (r.inHand) Object.assign(input, { tenancy: "", inHand: true });
    if (r.toConfirm) input.toConfirm = true;
    if (r.remarks) input.remarks = r.remarks;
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
  parseShp,
  parseDbf,
  readZipEntries,
  readShapefile,
  ringsToGeometry,
  projectionFromPrj,
  tenancyMatcher,
  formatParcelId,
  landUseFrom,
  detectProjection,
  mapParcels,
  landSummary,
};
