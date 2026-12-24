// Reads the open data behind Defra's MAGIC map for one piece of land.
//
// MAGIC (https://magic.defra.gov.uk/) is a viewer: it has no way for an estate
// to send anything in. The layers it shows are published by Natural England as
// open data, and those are what this reads:
//   SSSI units       the site, unit, Natural England's condition and its date
//   SAC              Special Areas of Conservation
//   ancient woodland semi-natural (ASNW) and replanted (PAWS)
//   priority habitat for the "favourable land cover within 5.6 km" question
//
// Only a rectangle around the land is sent, never a name, SBI or agreement
// number. Overlaps are found by testing a grid of points in the land against
// each layer, which is within about one percent and needs no GIS library.

const core = require("./core");
const Geo = require("../../../assets/js/field");

const BASE = "https://services.arcgis.com/JJzESW51TqeY9uat/arcgis/rest/services";
const LAYERS = {
  sssi: { path: "SSSI_Units_England/FeatureServer/1", fields: "SSSI_NAME,NUMBER,CONDITION,COND_DATE" },
  sac: { path: "Special_Areas_of_Conservation_England/FeatureServer/1", fields: "SAC_NAME" },
  ancient: { path: "Ancient_Woodland_England/FeatureServer/0", fields: "NAME,STATUS" },
  habitat: { path: "Priority_Habitats_Inventory_England/FeatureServer/0", fields: "MainHabs" },
};
const PAGE = 2000;
const MAX_PAGES = 10;
const TIMEOUT_MS = 20000;
const RADIUS_M = 5600;
const POINTS_IN_LAND = 3000;
const COVER_STEP_M = 150;
const M_PER_DEG_LAT = 111320;

// Sylva's list for the land cover question: priority grassland, heathland,
// limestone pavement, bog, fen, flushes and reedbeds, deciduous woodland and
// orchards. Grass moorland and "good quality semi-improved" grassland are not
// priority habitats and wood pasture is a separate dataset, so all three are
// left out: the figure is a floor, not a guess on the high side.
const FAVOURABLE = [
  "coastal and floodplain grazing marsh", "lowland calcareous grassland", "lowland dry acid grassland", "lowland meadows",
  "purple moor grass and rush pastures", "upland calcareous grassland", "upland hay meadows", "lowland heathland", "upland heathland",
  "mountain heaths and willow scrub", "limestone pavement", "blanket bog", "lowland raised bog", "lowland fens",
  "upland flushes fens and swamps", "reedbeds", "deciduous woodland", "traditional orchard",
];

function favourable(mainHabs) {
  return String(mainHabs || "").split(",").some((h) => FAVOURABLE.includes(h.trim().toLowerCase()));
}

function polygons(geo) {
  return geo.type === "Polygon" ? [geo.coordinates] : geo.coordinates;
}

function bboxOf(rings) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const ring of rings) for (const [x, y] of ring) {
    if (x < b[0]) b[0] = x;
    if (y < b[1]) b[1] = y;
    if (x > b[2]) b[2] = x;
    if (y > b[3]) b[3] = y;
  }
  return b;
}

// Even-odd over every ring, so holes and islands both come out right.
function inside(x, y, rings) {
  let hit = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
    }
  }
  return hit;
}

function inBox(x, y, b) {
  return x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3];
}

async function fetchLayer(key, bbox, offsetDeg) {
  const layer = LAYERS[key];
  const out = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({
      geometry: bbox.map((v) => v.toFixed(6)).join(","), geometryType: "esriGeometryEnvelope", inSR: "4326", outSR: "4326",
      spatialRel: "esriSpatialRelIntersects", outFields: layer.fields, returnGeometry: "true", geometryPrecision: "6",
      orderByFields: "OBJECTID", resultOffset: String(page * PAGE), resultRecordCount: String(PAGE), f: "json",
    });
    if (offsetDeg) q.set("maxAllowableOffset", String(offsetDeg));
    let data;
    try {
      const res = await fetch(`${BASE}/${layer.path}/query?${q}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
      if (data.error || !Array.isArray(data.features)) throw new Error(data.error ? data.error.message : "unexpected answer");
    } catch (err) {
      console.error("Natural England data failed", key, err);
      core.fail("Natural England's map data did not answer. Nothing was changed; try again in a few minutes.");
    }
    for (const f of data.features) {
      const rings = f.geometry && f.geometry.rings;
      if (rings && rings.length) out.push({ a: f.attributes || {}, rings, box: bboxOf(rings) });
    }
    if (!data.exceededTransferLimit) return out;
  }
  // Part of a layer would give a wrong figure that looks right.
  core.fail("There is too much map data around this land to check in one go.");
  return out;
}

function gridIn(geo) {
  const polys = polygons(geo);
  const box = bboxOf(polys.flat());
  const cos = Math.cos((((box[1] + box[3]) / 2) * Math.PI) / 180);
  const w = (box[2] - box[0]) * cos;
  const h = box[3] - box[1];
  // Aim for POINTS_IN_LAND inside the land, whatever share of its box it fills.
  let step = Math.sqrt((w * h) / POINTS_IN_LAND);
  let pts = [];
  for (let go = 0; go < 4; go++) {
    pts = [];
    for (let y = box[1] + step / 2; y < box[3]; y += step) {
      for (let x = box[0] + step / cos / 2; x < box[2]; x += step / cos) if (polys.some((p) => inside(x, y, p))) pts.push([x, y]);
    }
    if (pts.length >= POINTS_IN_LAND * 0.7) break;
    step *= Math.sqrt(Math.max(pts.length, 20) / POINTS_IN_LAND);
  }
  return { pts, box };
}

function overlaps(pts, features, keyOf, hectares) {
  const found = new Map();
  for (const [x, y] of pts) {
    const seen = new Set();
    for (const f of features) {
      if (!inBox(x, y, f.box) || !inside(x, y, f.rings)) continue;
      const k = keyOf(f.a);
      if (seen.has(k)) continue;
      seen.add(k);
      const cur = found.get(k) || { a: f.a, n: 0 };
      cur.n++;
      found.set(k, cur);
    }
  }
  return [...found.values()]
    .map((v) => ({ a: v.a, pct: Math.round((v.n / pts.length) * 1000) / 10, ha: Math.round((v.n / pts.length) * hectares * 10) / 10 }))
    .filter((v) => v.pct >= 0.5)
    .sort((a, b) => b.pct - a.pct);
}

const isoDay = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null);
const sentence = (s) => (s ? String(s).charAt(0).toUpperCase() + String(s).slice(1).toLowerCase() : null);

async function designations(geo, hectares) {
  const { pts, box } = gridIn(geo);
  if (!pts.length) core.fail("The boundary on this parcel has no area.");
  const [sssi, sac, ancient] = await Promise.all(["sssi", "sac", "ancient"].map((k) => fetchLayer(k, box)));
  return {
    sssi: overlaps(pts, sssi, (a) => `${a.SSSI_NAME}|${a.NUMBER}`, hectares).map((v) => ({ site: v.a.SSSI_NAME, unit: v.a.NUMBER, condition: sentence(v.a.CONDITION), assessed: isoDay(v.a.COND_DATE), ha: v.ha, pct: v.pct })),
    sac: overlaps(pts, sac, (a) => a.SAC_NAME, hectares).map((v) => ({ name: v.a.SAC_NAME, ha: v.ha, pct: v.pct })),
    ancient: overlaps(pts, ancient, (a) => a.STATUS, hectares).map((v) => ({ status: v.a.STATUS, ha: v.ha, pct: v.pct })),
  };
}

// Share of the land within 5.6 km of the wood, the wood included, that is
// favourable habitat.
async function landCover(geo) {
  const box = bboxOf(polygons(geo).flat());
  const lat0 = (box[1] + box[3]) / 2;
  const perLng = M_PER_DEG_LAT * Math.cos((lat0 * Math.PI) / 180);
  const wide = [box[0] - RADIUS_M / perLng, box[1] - RADIUS_M / M_PER_DEG_LAT, box[2] + RADIUS_M / perLng, box[3] + RADIUS_M / M_PER_DEG_LAT];
  const habitat = (await fetchLayer("habitat", wide, 0.0001)).filter((f) => favourable(f.a.MainHabs));
  // Outer edges in metres, simplified: 25 m is nothing against 5.6 km.
  const edges = polygons(geo).map((p) => Geo.simplifyRing(p[0].map(([x, y]) => [y, x]), 25).map(([y, x]) => [(x - box[0]) * perLng, (y - box[1]) * M_PER_DEG_LAT]));
  const near = (x, y) => edges.some((ring) => {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [ax, ay] = ring[j];
      const dx = ring[i][0] - ax;
      const dy = ring[i][1] - ay;
      const len = dx * dx + dy * dy;
      const t = len ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len)) : 0;
      if ((x - ax - t * dx) ** 2 + (y - ay - t * dy) ** 2 <= RADIUS_M ** 2) return true;
    }
    return false;
  });
  let total = 0;
  let good = 0;
  for (let y = wide[1]; y <= wide[3]; y += COVER_STEP_M / M_PER_DEG_LAT) {
    for (let x = wide[0]; x <= wide[2]; x += COVER_STEP_M / perLng) {
      if (!near((x - box[0]) * perLng, (y - box[1]) * M_PER_DEG_LAT) && !polygons(geo).some((p) => inside(x, y, p))) continue;
      total++;
      if (habitat.some((f) => inBox(x, y, f.box) && inside(x, y, f.rings))) good++;
    }
  }
  return { pct: Math.round((good / total) * 1000) / 10, radiusM: RADIUS_M };
}

module.exports = { designations, landCover, favourable, inside, gridIn, overlaps };
