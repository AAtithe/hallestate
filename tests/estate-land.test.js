// node --test tests/estate-land.test.js
// Land and woodland: area on the sphere, geometry checks, British National
// Grid conversion, boundary import, the land summary and obligations.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../api/_lib/estate/land");
const E = require("../api/_lib/estate");

let owner;
test.before(async () => { owner = await H.signIn(); });
const api = (r, opts = {}) => H.estate(r, { ...opts, cookie: owner });

async function add(reg, body) {
  const res = await api("item", { method: "POST", query: { reg }, body });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.record;
}

// A square of side d degrees with its south-west corner at (lat, lng).
function square(lat, lng, d = 0.01, close = true) {
  const ring = [[lng, lat], [lng + d, lat], [lng + d, lat + d], [lng, lat + d]];
  if (close) ring.push([lng, lat]);
  return { type: "Polygon", coordinates: [ring] };
}

test("area of a 0.01 degree square near 54.25N matches a simple reference", () => {
  // Reference worked out independently: width along the middle parallel
  // times height along the meridian, on a sphere of the WGS84 radius.
  const R = 6378137;
  const d = (0.01 * Math.PI) / 180;
  const reference = R * d * Math.cos((54.255 * Math.PI) / 180) * R * d;
  const m2 = L.geometryArea(L.normaliseGeometry(square(54.25, -2.88)));
  assert.ok(Math.abs(m2 - reference) / reference < 0.005, `${m2} against ${reference}`);
  assert.equal(L.hectares(L.normaliseGeometry(square(54.25, -2.88))), Math.round(m2 / 100) / 100);
  // A hole comes off; a MultiPolygon adds up.
  const holed = { type: "Polygon", coordinates: [square(54.25, -2.88).coordinates[0], square(54.252, -2.878, 0.005).coordinates[0]] };
  const hole = L.geometryArea(L.normaliseGeometry(square(54.252, -2.878, 0.005)));
  assert.ok(Math.abs(L.geometryArea(L.normaliseGeometry(holed)) - (m2 - hole)) < 1);
  const two = { type: "MultiPolygon", coordinates: [square(54.25, -2.88).coordinates, square(54.27, -2.88).coordinates] };
  const m2b = L.geometryArea(L.normaliseGeometry(square(54.27, -2.88)));
  assert.ok(Math.abs(L.geometryArea(L.normaliseGeometry(two)) - (m2 + m2b)) < 1);
});

test("geometry: rings closed, Features unwrapped, mistakes explained", () => {
  const open = L.normaliseGeometry(square(54.25, -2.88, 0.01, false));
  assert.deepEqual(open.coordinates[0][0], open.coordinates[0].at(-1));
  assert.equal(open.coordinates[0].length, 5);
  const feat = L.parseGeometry(JSON.stringify({ type: "Feature", properties: {}, geometry: square(54.25, -2.88) }));
  assert.equal(feat.type, "Polygon");
  assert.throws(() => L.parseGeometry("{nope"), /not valid GeoJSON/);
  assert.throws(() => L.parseGeometry(JSON.stringify({ type: "Point", coordinates: [-2.8, 54.2] })), /Polygon or MultiPolygon/);
  assert.throws(() => L.parseGeometry(JSON.stringify({ type: "Polygon", coordinates: [[[-2.8, 54.2], [-2.7, 54.2], [-2.8, 54.2]]] })), /fewer than three corners/);
  // Latitude first: a helpful message, not "outside Britain".
  const swapped = { type: "Polygon", coordinates: [square(54.25, -2.88).coordinates[0].map(([x, y]) => [y, x])] };
  assert.throws(() => L.parseGeometry(JSON.stringify(swapped)), /latitude, longitude/);
  assert.throws(() => L.parseGeometry(JSON.stringify(square(40.7, -74))), /outside Great Britain/);
  assert.throws(() => L.parseGeometry(JSON.stringify({ type: "Polygon", coordinates: [[["a", 1], [2, 3], [4, 5], [6, 7]]] })), /numbers/);
  // British National Grid coordinates are converted.
  const bng = { type: "Polygon", coordinates: [[[343700, 485700], [343800, 485700], [343800, 485800], [343700, 485800]]] };
  const g = L.parseGeometry(JSON.stringify(bng));
  assert.ok(Math.abs(g.coordinates[0][0][0] + 2.866) < 0.01 && Math.abs(g.coordinates[0][0][1] - 54.264) < 0.01, JSON.stringify(g.coordinates[0][0]));
  // 100 m by 100 m is one hectare, within a percent (grid scale factor).
  assert.ok(Math.abs(L.hectares(g) - 1) < 0.01, String(L.hectares(g)));
  assert.equal(L.formatParcelId("SD4382", "1234"), "SD4382 1234");
  assert.equal(L.formatParcelId("SD43821234"), "SD4382 1234");
  assert.equal(L.formatParcelId("sd4382", "SD43821234"), "SD4382 1234");
});

test("British National Grid to WGS84: the Ordnance Survey worked example", () => {
  // OS guide, annex C: E 651409.903, N 313177.270 is 52 39 27.2531 N,
  // 1 43 4.5177 E on OSGB36.
  const o = L.bngToOsgb36(651409.903, 313177.27);
  const dms = (d, m, s) => d + m / 60 + s / 3600;
  assert.ok(Math.abs(o.lat - dms(52, 39, 27.2531)) < 0.0005, String(o.lat));
  assert.ok(Math.abs(o.lng - dms(1, 43, 4.5177)) < 0.0005, String(o.lng));
  assert.ok(Math.abs(o.lat - 52.6576) < 0.0005 && Math.abs(o.lng - 1.7179) < 0.0005);
  // After Helmert the WGS84 point moves about 100 m west and 45 m north, as
  // the OSGB36 datum shift does in East Anglia.
  const w = L.bngToWgs84(651409.903, 313177.27);
  assert.ok(w.lat > o.lat && w.lat - o.lat < 0.001, `lat ${w.lat}`);
  assert.ok(w.lng < o.lng && o.lng - w.lng < 0.003, `lng ${w.lng}`);
  assert.ok(Math.abs(w.lat - 52.65798) < 0.0002 && Math.abs(w.lng - 1.71605) < 0.0002);
  // Witherslack: grid square SD, about SD 437 857, below Whitbarrow Scar.
  const wx = L.bngToWgs84(343700, 485700);
  assert.ok(wx.lat > 54.24 && wx.lat < 54.29 && wx.lng > -2.9 && wx.lng < -2.84, JSON.stringify(wx));
});

test("parcels: area measured from the boundary, warned when the stated area differs", async () => {
  const exact = L.hectares(L.normaliseGeometry(square(54.25, -2.88)));
  const p = await add("parcels", { name: "Land Test Square", parcelId: "sd43821234", landUse: "pasture", hectaresStated: 50, geometry: JSON.stringify({ type: "Feature", geometry: square(54.25, -2.88, 0.01, false) }) });
  assert.equal(p.areaHa, exact);
  assert.equal(p.parcelId, "SD4382 1234");
  assert.equal(JSON.parse(p.geometry).coordinates[0].length, 5);
  const item = await api("item", { query: { reg: "parcels", id: p.id } });
  assert.equal(item.body.record.areaHa, exact);
  assert.ok(item.body.record._warnings.some((w) => /measures 72\.\d\d ha but 50 ha/.test(w)), JSON.stringify(item.body.record._warnings));
  assert.match(item.body.record._flag, /Area differs/);
  // Within 5 percent: no warning.
  const fixed = await api("item", { method: "PATCH", query: { reg: "parcels", id: p.id }, body: { hectaresStated: exact * 1.03 } });
  assert.equal(fixed.status, 200);
  const again = await api("item", { query: { reg: "parcels", id: p.id } });
  assert.ok(!again.body.record._warnings.some((w) => /measures/.test(w)));
  // A bad boundary is refused with the reason.
  const bad = await api("item", { method: "POST", query: { reg: "parcels" }, body: { name: "Bad", geometry: "[54.2, -2.8]" } });
  assert.equal(bad.status, 400);
});

const GEOJSON = {
  type: "FeatureCollection",
  features: [
    { type: "Feature", properties: { SHEET_ID: "SD4483", PARCEL_ID: "0001", NAME: "Import Top Field", LAND_USE: "Permanent grassland", AREA_HA: 18 }, geometry: square(54.26, -2.86, 0.006) },
    { type: "Feature", properties: { SHEET_ID: "SD4483", PARCEL_ID: "0002", NAME: "Import Wood", LAND_USE: "Broadleaved woodland", Compartment: "18" }, geometry: square(54.262, -2.85, 0.004) },
    { type: "Feature", properties: { SHEET_ID: "SD4483", PARCEL_ID: "0003", NAME: "Import Point" }, geometry: { type: "Point", coordinates: [-2.85, 54.26] } },
  ],
};

test("GeoJSON import: dry run first, then commit creates and later updates by parcel id", async () => {
  const text = JSON.stringify(GEOJSON);
  const dry = await api("landimport", { method: "POST", body: { text, format: "geojson" } });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.committed, false);
  assert.equal(dry.body.projection, "wgs84");
  assert.equal(dry.body.features, 3);
  assert.equal(dry.body.create, 2);
  assert.equal(dry.body.skipped, 1);
  assert.match(dry.body.errors[0].error, /Point/);
  assert.equal(dry.body.mapping.parcelId, "PARCEL_ID");
  assert.equal(dry.body.mapping.compartment, "Compartment");
  const top = dry.body.preview.find((r) => r.parcelId === "SD4483 0001");
  assert.equal(top.name, "Import Top Field");
  assert.equal(top.landUse, "pasture");
  assert.equal(top.hectaresStated, 18);
  assert.equal(dry.body.preview.find((r) => r.parcelId === "SD4483 0002").landUse, "woodland");
  // Nothing saved by a dry run.
  let list = await api("list", { query: { reg: "parcels", q: "Import" } });
  assert.equal(list.body.records.length, 0);

  const done = await api("landimport", { method: "POST", body: { text, format: "geojson", commit: true } });
  assert.equal(done.body.saved, 2);
  list = await api("list", { query: { reg: "parcels", q: "Import" } });
  assert.equal(list.body.records.length, 2);
  const wood = list.body.records.find((r) => r.name === "Import Wood");
  assert.equal(wood.compartment, "18");
  assert.ok(wood.areaHa > 10);

  // Same file again with a moved boundary: updates, no duplicates.
  GEOJSON.features[1].geometry = square(54.262, -2.85, 0.003);
  const re = await api("landimport", { method: "POST", body: { text: JSON.stringify(GEOJSON), commit: true } });
  assert.equal(re.body.update, 2);
  assert.equal(re.body.create, 0);
  list = await api("list", { query: { reg: "parcels", q: "Import" } });
  assert.equal(list.body.records.length, 2);
  assert.ok(list.body.records.find((r) => r.name === "Import Wood").areaHa < wood.areaHa);

  // Chosen attribute names, and one that is not in the file.
  const named = await api("landimport", { method: "POST", body: { text, nameField: "LAND_USE" } });
  assert.equal(named.body.preview[0].name, "Permanent grassland");
  const missing = await api("landimport", { method: "POST", body: { text, nameField: "FIELDNAME" } });
  assert.equal(missing.status, 400);
  assert.match(missing.body.error, /no "FIELDNAME" attribute/);
});

test("GeoJSON in British National Grid is detected and converted", async () => {
  const fc = {
    type: "FeatureCollection",
    features: [{ type: "Feature", properties: { name: "BNG Field" }, geometry: { type: "Polygon", coordinates: [[[343700, 485700], [343900, 485700], [343900, 485900], [343700, 485900], [343700, 485700]]] } }],
  };
  const dry = await api("landimport", { method: "POST", body: { text: JSON.stringify(fc) } });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.projection, "bng");
  assert.ok(Math.abs(dry.body.preview[0].areaHa - 4) < 0.05, String(dry.body.preview[0].areaHa));
  const tooBig = await api("landimport", { method: "POST", body: { text: " ".repeat(3 * 1024 * 1024 + 1) + "{}" } });
  assert.equal(tooBig.status, 400);
  assert.match(tooBig.body.error, /3 MB/);
});

const KML = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>Estate</name>
<Placemark><name>KML Moss &amp; Mire</name>
  <ExtendedData><Data name="CPT"><value>21</value></Data><SchemaData><SimpleData name="LAND_USE">Moss</SimpleData></SchemaData></ExtendedData>
  <Polygon><outerBoundaryIs><LinearRing><coordinates>
    -2.86,54.25,0 -2.85,54.25,0 -2.85,54.255,0 -2.86,54.255,0 -2.86,54.25,0
  </coordinates></LinearRing></outerBoundaryIs>
  <innerBoundaryIs><LinearRing><coordinates>-2.858,54.251 -2.857,54.251 -2.857,54.252 -2.858,54.252</coordinates></LinearRing></innerBoundaryIs>
  </Polygon></Placemark>
<Placemark><name><![CDATA[KML Islands]]></name><MultiGeometry>
  <Polygon><outerBoundaryIs><LinearRing><coordinates>-2.87,54.26 -2.869,54.26 -2.869,54.261 -2.87,54.261</coordinates></LinearRing></outerBoundaryIs></Polygon>
  <Polygon><outerBoundaryIs><LinearRing><coordinates>-2.868,54.26 -2.867,54.26 -2.867,54.261 -2.868,54.261</coordinates></LinearRing></outerBoundaryIs></Polygon>
</MultiGeometry></Placemark>
<Placemark><name>KML Gate</name><Point><coordinates>-2.86,54.25</coordinates></Point></Placemark>
</Document></kml>`;

test("KML import: names, ExtendedData, holes and MultiGeometry", async () => {
  const feats = L.parseKml(KML);
  assert.equal(feats.length, 3);
  assert.equal(feats[0].properties.name, "KML Moss & Mire");
  assert.equal(feats[0].properties.CPT, "21");
  assert.equal(feats[0].properties.LAND_USE, "Moss");
  assert.equal(feats[0].geometry.coordinates.length, 2, "outer ring and one hole");
  assert.equal(feats[1].properties.name, "KML Islands");
  assert.equal(feats[1].geometry.type, "MultiPolygon");
  assert.equal(feats[2].geometry, null);

  const dry = await api("landimport", { method: "POST", body: { text: KML } });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.format, "kml");
  assert.equal(dry.body.create, 2);
  assert.equal(dry.body.skipped, 1);
  const moss = dry.body.preview.find((r) => r.name === "KML Moss & Mire");
  assert.equal(moss.landUse, "moss-wetland");
  assert.equal(moss.compartment, "21");
  const done = await api("landimport", { method: "POST", body: { text: KML, format: "kml", commit: true } });
  assert.equal(done.body.saved, 2);
  const list = await api("list", { query: { reg: "parcels", q: "KML" } });
  assert.equal(JSON.parse(list.body.records.find((r) => r.name === "KML Islands").geometry).type, "MultiPolygon");
});

test("land summary: use, holdings with rent per hectare, grants, woodland, designations, obligations", async () => {
  const farm = await add("properties", { name: "Land Test Farm", kind: "farm" });
  const fbt = await add("tenancies", { property: farm.id, tenant: "C. Farmer", tenancyType: "fbt", status: "current", rent: 1000000, startDate: "2020-03-25" });
  const old = await add("tenancies", { property: farm.id, tenant: "D. Former", tenancyType: "fbt", status: "ended", rent: 50000, startDate: "2010-03-25", endDate: "2025-03-24" });
  const cs = await add("grants", { title: "Land Test CS Higher Tier", scheme: "cs-higher-tier", status: "active", parcels: ["SD9999 0003"] });
  const geo = (lat) => JSON.stringify(square(lat, -2.95, 0.005));
  const a = await add("parcels", { name: "LS Field A", landUse: "pasture", tenancy: fbt.id, geometry: geo(54.3), grants: [cs.id] });
  await add("parcels", { name: "LS Field B", landUse: "meadow", tenancy: fbt.id, hectaresStated: 10 });
  await add("parcels", { name: "LS Wood 18", landUse: "woodland", inHand: true, compartment: "18", management: "coppice-with-standards", species: "Oak, hazel", designation: ["SSSI", "Ancient woodland"], fellingLicence: "FL-1", fellingLicenceExpires: "2027-03-31", wmpExpires: "2026-12-01", hectaresStated: 4, parcelId: "SD9999 0003" });
  await add("parcels", { name: "LS Wood 19", landUse: "woodland", inHand: true, compartment: "19", management: "coppice-with-standards", designation: ["sssi"], fellingLicence: "FL-1", fellingLicenceExpires: "2027-03-31", hectaresStated: 2 });
  await add("parcels", { name: "LS Old Let", landUse: "pasture", tenancy: old.id, hectaresStated: 3 });
  await add("parcels", { name: "LS Unknown", hectaresStated: 1 });

  const res = await api("landsummary");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const s = res.body;
  const ten = s.byTenancy.find((t) => t.tenancy === fbt.id);
  const haA = L.hectares(L.normaliseGeometry(square(54.3, -2.95, 0.005)));
  assert.equal(ten.hectares, Math.round((haA + 10) * 100) / 100);
  assert.equal(ten.rentPerHa, Math.round(1000000 / ten.hectares));
  assert.equal(ten.tenant, "C. Farmer");
  assert.equal(ten.live, true);
  assert.equal(s.byTenancy.find((t) => t.tenancy === old.id).live, false);

  // Grants count the parcel's own link and the agreement's parcel list.
  const g = s.byGrant.find((x) => x.grant === cs.id);
  assert.equal(g.parcels, 2);
  assert.equal(g.hectares, Math.round((haA + 4) * 100) / 100);

  const cpts = s.woodland.compartments.map((c) => c.compartment);
  assert.ok(cpts.indexOf("18") < cpts.indexOf("19"));
  assert.equal(s.woodland.compartments.find((c) => c.compartment === "18").species, "Oak, hazel");
  assert.ok(s.woodland.byManagement.some((m) => m.management === "coppice-with-standards" && m.parcels >= 2));
  const sssi = s.designations.find((d) => d.designation.toLowerCase() === "sssi");
  assert.ok(sssi.parcels >= 2 && sssi.hectares >= 6, "SSSI grouped regardless of case");
  assert.ok(s.byUse.some((u) => u.landUse === null && u.label === "Not recorded"));
  assert.ok(s.holding.endedTenancy.parcels >= 1);
  assert.ok(s.holding.inHand.hectares >= 6);

  // Obligations: one felling licence item for both compartments, the plan,
  // and the land left on an ended tenancy. No use recorded is not one.
  const fl = s.obligations.filter((o) => /Felling licence FL-1/.test(o.title));
  assert.equal(fl.length, 1);
  assert.match(fl[0].note, /cpt 18, cpt 19 \(2 parcels\)/);
  assert.ok(s.obligations.some((o) => /management plan/.test(o.title) && o.date === "2026-12-01"));
  const ended = s.obligations.find((o) => /ended tenancy: D\. Former/.test(o.title));
  assert.deepEqual(ended.ref, { reg: "tenancies", id: old.id });
  assert.ok(!s.obligations.some((o) => /LS Unknown/.test(o.note || "")));

  // The calendar carries them too, and the overview card has a summary.
  const cal = await api("calendar", { query: { from: "2026-01-01", to: "2027-12-31" } });
  assert.ok(cal.body.items.some((o) => o.module === "land" && /Felling licence/.test(o.title)));
  const sum = await api("summary");
  assert.ok(sum.body.land.hectares > 0);
  assert.ok(sum.body.land.woodlandHa >= 6);

  // Parcels for a tenancy, a property and a grant.
  const forT = await api("landfor", { query: { reg: "tenancies", id: fbt.id } });
  assert.equal(forT.body.parcels.length, 2);
  const forP = await api("landfor", { query: { reg: "properties", id: farm.id } });
  assert.equal(forP.body.parcels.length, 3);
  const forG = await api("landfor", { query: { reg: "grants", id: cs.id } });
  assert.equal(forG.body.parcels.length, 2);
  assert.equal((await api("landfor", { query: { reg: "people", id: "x" } })).status, 400);

  // The parcel page shows its tenancy and grants.
  const item = await api("item", { query: { reg: "parcels", id: a.id } });
  assert.equal(item.body.related.tenancy.tenant, "C. Farmer");
  assert.equal(item.body.related.grants[0].id, cs.id);
  const oldParcel = (await api("list", { query: { reg: "parcels", q: "LS Old Let" } })).body.records[0];
  assert.match(oldParcel._flag, /Tenancy ended/);
});

test("the land routes need a signed-in user", async () => {
  const handler = require("../api/estate");
  assert.equal((await H.call(handler, { query: { r: "landsummary" } })).status, 401);
  assert.ok(E.REGISTERS.parcels);
});
