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

// --------------------------------------------------------------------------
// Shapefile encoders, written here so the reader is tested against files
// built byte by byte from the published layouts.
// --------------------------------------------------------------------------

const zlib = require("zlib");

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// entries: [{ name, data: Buffer, deflate?, flags?, size? }]. opts.count
// overrides the entry count in the end record (for the ZIP64 refusal).
function makeZip(entries, opts = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const comp = e.deflate ? zlib.deflateRawSync(e.data) : e.data;
    const method = e.deflate ? 8 : 0;
    const size = e.size !== undefined ? e.size : e.data.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(e.flags || 0, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc32(e.data), 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(size, 22);
    lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(e.flags || 0, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc32(e.data), 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(size, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, comp);
    central.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(opts.count !== undefined ? opts.count : entries.length, 8);
  end.writeUInt16LE(opts.count !== undefined ? opts.count : entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// shapes: null, or a list of rings of [x, y] (closed). type 5 polygons, or
// 1 for points (each shape one [x, y]).
function makeShp(shapes, type = 5) {
  const recs = shapes.map((rings, i) => {
    let content;
    if (rings === null) {
      content = Buffer.alloc(4);
      content.writeInt32LE(0, 0);
    } else if (type === 1) {
      content = Buffer.alloc(20);
      content.writeInt32LE(1, 0);
      content.writeDoubleLE(rings[0], 4);
      content.writeDoubleLE(rings[1], 12);
    } else {
      const pts = rings.flat();
      content = Buffer.alloc(44 + 4 * rings.length + 16 * pts.length);
      content.writeInt32LE(type, 0);
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].forEach((v, k) => content.writeDoubleLE(v, 4 + 8 * k));
      content.writeInt32LE(rings.length, 36);
      content.writeInt32LE(pts.length, 40);
      let at = 0;
      rings.forEach((r, k) => { content.writeInt32LE(at, 44 + 4 * k); at += r.length; });
      const base = 44 + 4 * rings.length;
      pts.forEach((p, k) => { content.writeDoubleLE(p[0], base + 16 * k); content.writeDoubleLE(p[1], base + 16 * k + 8); });
    }
    const head = Buffer.alloc(8);
    head.writeInt32BE(i + 1, 0);
    head.writeInt32BE(content.length / 2, 4);
    return Buffer.concat([head, content]);
  });
  const body = Buffer.concat(recs);
  const header = Buffer.alloc(100);
  header.writeInt32BE(9994, 0);
  header.writeInt32BE((100 + body.length) / 2, 24);
  header.writeInt32LE(1000, 28);
  header.writeInt32LE(type, 32);
  return Buffer.concat([header, body]);
}

// rows: [{ FIELD: "value" }]; every field text, 60 wide. deleted: row indexes.
function makeDbf(fields, rows, encoding = "latin1", deleted = []) {
  const W = 60;
  const headerLen = 32 + 32 * fields.length + 1;
  const recordLen = 1 + W * fields.length;
  const head = Buffer.alloc(headerLen);
  head[0] = 3;
  head.writeUInt32LE(rows.length, 4);
  head.writeUInt16LE(headerLen, 8);
  head.writeUInt16LE(recordLen, 10);
  fields.forEach((f, i) => {
    head.write(f, 32 + 32 * i, 10, "latin1");
    head[32 + 32 * i + 11] = "C".charCodeAt(0);
    head[32 + 32 * i + 16] = W;
  });
  head[headerLen - 1] = 0x0d;
  const recs = rows.map((r, i) => {
    const b = Buffer.alloc(recordLen, 0x20);
    b[0] = deleted.includes(i) ? 0x2a : 0x20;
    fields.forEach((f, k) => b.write(String(r[f] ?? ""), 1 + W * k, W, encoding));
    return b;
  });
  return Buffer.concat([head, ...recs, Buffer.from([0x1a])]);
}

const PRJ_BNG = 'PROJCS["British_National_Grid",GEOGCS["GCS_OSGB_1936",DATUM["D_OSGB_1936",SPHEROID["Airy_1830",6377563.396,299.3249646]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],UNIT["Meter",1.0]]';
const PRJ_WGS = 'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';

// A clockwise (outer) square of side d with its south-west corner at x, y,
// and an anticlockwise one for a hole.
const cw = (x, y, d) => [[x, y], [x, y + d], [x + d, y + d], [x + d, y], [x, y]];
const ccw = (x, y, d) => cw(x, y, d).reverse();

function bngLayer() {
  const E0 = 343000, N0 = 485000;
  const shapes = [
    [cw(E0, N0, 200), ccw(E0 + 50, N0 + 50, 100)],               // 4 ha less a 1 ha hole
    [cw(E0 + 300, N0, 100), cw(E0 + 500, N0, 100)],               // two parts, 1 ha each
    null,                                                         // null shape
    [cw(E0, N0 + 300, 100)],                                      // in hand
    [cw(E0 + 300, N0 + 300, 100)],                                // surname
    [cw(E0 + 500, N0 + 300, 100)],                                // unmatched
    [cw(E0 - 1000, N0 - 1000, 3000)],                             // the estate outline
  ];
  const rows = [
    { PARCEL_ID: "SD4385 0001", TENANT: "Lowfold Farm", NOTES: "Wet in winter" },
    { PARCEL_ID: "SD4385 0002", TENANT: "Tom Bell and Ann Dawes" },
    { PARCEL_ID: "SD4385 0003", TENANT: "Lowfold Farm" },
    { PARCEL_ID: "SD4385 0004", TENANT: "Woodlands", CONFIRM: "yes" },
    { PARCEL_ID: "SD4385 0005", TENANT: "Mossfield-Fenwick" },
    { PARCEL_ID: "SD4385 0006", TENANT: "Greystone Orchard" },
    { PARCEL_ID: "", TENANT: "Estate Boundary" },
  ];
  return { shp: makeShp(shapes), dbf: makeDbf(["PARCEL_ID", "TENANT", "NOTES", "CONFIRM"], rows) };
}

function bngZip(extra = []) {
  const { shp, dbf } = bngLayer();
  return makeZip([
    { name: "plan/holdings.shp", data: shp, deflate: true },
    { name: "plan/holdings.dbf", data: dbf, deflate: true },
    { name: "plan/holdings.prj", data: Buffer.from(PRJ_BNG) },
    { name: "plan/holdings.shx", data: Buffer.alloc(100) },
    ...extra,
  ]);
}

test("shapefile reader: zip, polygons with holes, multipart, null shapes, dBase and projection", () => {
  const src = L.readShapefile({ dataBase64: bngZip().toString("base64") });
  assert.equal(src.format, "shapefile");
  assert.equal(src.crs, "bng");
  assert.equal(src.layer, "holdings");
  assert.equal(src.features.length, 7);
  const [holed, multi, nul] = src.features;
  assert.equal(holed.geometry.type, "Polygon");
  assert.equal(holed.geometry.coordinates.length, 2, "outer ring and its hole");
  assert.equal(holed.properties.TENANT, "Lowfold Farm");
  assert.equal(holed.properties.NOTES, "Wet in winter");
  assert.equal(multi.geometry.type, "MultiPolygon");
  assert.equal(multi.geometry.coordinates.length, 2);
  assert.equal(nul.geometry, null);
  assert.match(nul.skip, /null shape/);
  // The hole comes off the area: 4 ha less 1 ha, within the grid scale.
  const g = L.normaliseGeometry(holed.geometry, { project: L.bngToWgs84 });
  assert.ok(Math.abs(L.hectares(g) - 3) < 0.03, String(L.hectares(g)));

  // Holes go to the outer ring that holds them, whatever the order.
  const two = L.ringsToGeometry([ccw(10.5, 0.5, 0.2), cw(0, 0, 2), cw(10, 0, 2), ccw(0.5, 0.5, 0.5)]);
  assert.equal(two.type, "MultiPolygon");
  assert.deepEqual(two.coordinates.map((p) => p.length), [2, 2]);
  assert.deepEqual(two.coordinates[1][1][0], [10.5, 0.5]);

  assert.equal(L.projectionFromPrj(PRJ_BNG), "bng");
  assert.equal(L.projectionFromPrj(PRJ_WGS), "wgs84");
  assert.equal(L.projectionFromPrj('PROJCS["WGS_1984_Web_Mercator_Auxiliary_Sphere",GEOGCS["GCS_WGS_1984"]]'), "mercator");
  assert.equal(L.projectionFromPrj('PROJCS["ETRS89_UTM_zone_30N"]'), null);
});

test("shapefile reader: stored entries, UTF-8 attributes, deleted rows, layer choice and refusals", () => {
  const lng = -2.87, lat = 54.25;
  const shp = makeShp([[cw(lng, lat, 0.004)], [cw(lng + 0.01, lat, 0.004)]]);
  const dbf = makeDbf(["NAME", "HOLDING"], [{ NAME: "Hëlm Close", HOLDING: "Fields" }, { NAME: "Gone", HOLDING: "Fields" }], "utf8", [1]);
  const points = makeShp([[lng, lat], [lng, lat + 0.001], [lng, lat + 0.002]], 1);
  const zip = makeZip([
    { name: "wgs/fields.shp", data: shp },
    { name: "wgs/fields.dbf", data: dbf },
    { name: "wgs/fields.prj", data: Buffer.from(PRJ_WGS) },
    { name: "wgs/fields.cpg", data: Buffer.from("UTF-8") },
    { name: "wgs/gates.shp", data: points },
    { name: "__MACOSX/wgs/._fields.shp", data: Buffer.from("junk") },
  ]);
  const b64 = zip.toString("base64");
  const src = L.readShapefile({ dataBase64: b64 });
  assert.equal(src.crs, "wgs84");
  assert.equal(src.encoding, "utf8");
  assert.equal(src.layer, "fields", "the polygon layer, though the points layer has more shapes");
  assert.deepEqual(src.layers.map((l) => [l.name, l.polygons, l.shapes]).sort(), [["fields", true, 2], ["gates", false, 3]]);
  assert.equal(src.features[0].properties.NAME, "Hëlm Close");
  assert.match(src.features[1].skip, /deleted/);
  // Without a .cpg the table is read as Latin-1.
  const latin = makeZip([{ name: "a.shp", data: shp }, { name: "a.dbf", data: makeDbf(["NAME"], [{ NAME: "Hëlm" }]) }]);
  assert.equal(L.readShapefile({ dataBase64: latin.toString("base64") }).features[0].properties.NAME, "Hëlm");
  // Choosing the points layer is refused with the reason.
  assert.throws(() => L.readShapefile({ dataBase64: b64, layer: "gates" }), /holds points, not polygons/);
  assert.throws(() => L.readShapefile({ dataBase64: b64, layer: "roads" }), /no layer "roads".*fields, gates/);

  const refuse = (buf, re) => assert.throws(() => L.readShapefile({ dataBase64: buf.toString("base64") }), re);
  refuse(Buffer.from("not a zip at all, just text"), /not a zipped shapefile/);
  refuse(makeZip([{ name: "a.shp", data: shp, flags: 1 }]), /encrypted/);
  refuse(makeZip(Array.from({ length: 51 }, (_, i) => ({ name: `f${i}.txt`, data: Buffer.from("x") }))), /51 files/);
  refuse(makeZip([{ name: "a.shp", data: shp, size: 21 * 1024 * 1024 }]), /more than 20 MB/);
  refuse(makeZip([{ name: "a.shp", data: shp }], { count: 0xffff }), /ZIP64/);
  refuse(makeZip([{ name: "a.txt", data: Buffer.from("hello") }]), /No \.shp file.*a\.txt/);
  refuse(makeZip([{ name: "a.shp", data: shp, size: shp.length + 5 }]), /not the size/);
  refuse(makeZip([{ name: "a.shp", data: shp, deflate: true, size: 10 }]), /could not be unpacked|not the size/);
  refuse(bngZip().subarray(0, 200), /not a zip file|cut short|damaged/);
  // A lone .shp is taken, with no attributes.
  assert.equal(L.readShapefile({ dataBase64: shp.toString("base64") }).features.length, 2);
});

test("holding labels match tenancies: exact, ampersand, property, surname, in hand, unmatched", () => {
  const properties = [{ id: "PR-1", name: "Lowfold Farm" }, { id: "PR-2", name: "Beck Cottage" }];
  const tenancies = [
    { id: "TN-A", property: "PR-1", tenant: "Ruth Ashby", status: "current" },
    { id: "TN-B", property: "PR-2", tenant: "Tom Bell & Ann Dawes", status: "current" },
    { id: "TN-C", property: "PR-2", tenant: "Jo Fenwick", status: "current" },
    { id: "TN-D", property: "PR-2", tenant: "Sam Ashby", status: "ended" },
  ];
  const m = L.tenancyMatcher(tenancies, properties, "2026-12-22");
  assert.deepEqual([m("Ruth Ashby").quality, m("Ruth Ashby").tenancy], ["exact", "TN-A"]);
  assert.deepEqual([m("Lowfold").quality, m("Lowfold").tenancy], ["exact", "TN-A"], "property name, without Farm");
  assert.deepEqual([m("Tom Bell and Ann Dawes").quality, m("Tom Bell and Ann Dawes").tenancy], ["exact", "TN-B"]);
  assert.deepEqual([m("Lowfold Farm SCF").quality, m("Lowfold Farm SCF").tenancy], ["likely", "TN-A"]);
  assert.deepEqual([m("Mossfield-Fenwick").quality, m("Mossfield-Fenwick").tenancy], ["likely", "TN-C"]);
  // Ashby is Ruth's alone: Sam's tenancy has ended.
  assert.equal(m("Low Intake - Ashby").tenancy, "TN-A");
  // A different first name is a different person, even with the only Fenwick.
  assert.equal(m("Paul Fenwick").quality, "none");
  assert.equal(m("Woodlands").quality, "in-hand");
  assert.equal(m("In hand").quality, "in-hand");
  assert.equal(m("Greystone Orchard").quality, "none");
  // Beck Cottage has two live tenancies: not guessed.
  const beck = m("Beck Cottage");
  assert.equal(beck.quality, "none");
  assert.match(beck.note, /more than one/);
  assert.equal(m("TN-C").tenancy, "TN-C");
});

test("shapefile import: dry run shows matches, commit links tenancies and keeps the plan label", async () => {
  const farm = await add("properties", { name: "Lowfold Farm", kind: "farm" });
  const cot = await add("properties", { name: "Shp Test Cottage", kind: "dwelling" });
  const lowfold = await add("tenancies", { property: farm.id, tenant: "Ruth Ashby", tenancyType: "fbt", status: "current" });
  const bell = await add("tenancies", { property: cot.id, tenant: "Tom Bell & Ann Dawes", tenancyType: "ast", status: "current" });
  const fen = await add("tenancies", { property: cot.id, tenant: "Jo Fenwick", tenancyType: "licence", status: "current" });
  const dataBase64 = bngZip().toString("base64");

  const dry = await api("landimport", { method: "POST", body: { format: "shapefile", dataBase64 } });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  const r = dry.body;
  assert.equal(r.format, "shapefile");
  assert.equal(r.projection, "bng");
  assert.equal(r.layer, "holdings");
  assert.equal(r.mapping.holding, "TENANT");
  assert.equal(r.mapping.remarks, "NOTES");
  assert.equal(r.create, 5);
  assert.equal(r.skipped, 2);
  assert.ok(r.errors.some((e) => /null shape/.test(e.error)));
  assert.ok(r.errors.some((e) => /outline of the estate/.test(e.error)));
  assert.deepEqual(r.matched, { exact: 2, likely: 1, inHand: 1, none: 1, noLabel: 0 });
  const row = (pid) => r.preview.find((p) => p.parcelId === pid);
  assert.deepEqual([row("SD4385 0001").match, row("SD4385 0001").tenancy, row("SD4385 0001").holding], ["exact", lowfold.id, "Lowfold Farm"]);
  assert.equal(row("SD4385 0001").remarks, "Wet in winter");
  assert.equal(row("SD4385 0002").tenancy, bell.id);
  assert.equal(row("SD4385 0005").tenancy, fen.id);
  assert.equal(row("SD4385 0005").match, "likely");
  assert.equal(row("SD4385 0004").inHand, true);
  assert.equal(row("SD4385 0004").toConfirm, true);
  assert.equal(row("SD4385 0006").match, "none");
  assert.equal(r.holdings.find((h) => h.holding === "Greystone Orchard").match, "none");
  assert.ok(Math.abs(row("SD4385 0001").areaHa - 3) < 0.03);

  // Auto-detected from dataBase64 alone, and everything marked to confirm.
  const done = await api("landimport", { method: "POST", body: { dataBase64, commit: true, toConfirm: true } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.saved, 5);
  const list = (await api("list", { query: { reg: "parcels", q: "SD4385" } })).body.records;
  const rec = (pid) => list.find((p) => p.parcelId === pid);
  assert.equal(rec("SD4385 0001").tenancy, lowfold.id);
  assert.equal(rec("SD4385 0001").holding, "Lowfold Farm");
  assert.equal(rec("SD4385 0001").remarks, "Wet in winter");
  assert.equal(rec("SD4385 0004").inHand, true);
  assert.equal(rec("SD4385 0006").tenancy, null);
  assert.equal(rec("SD4385 0006").holding, "Greystone Orchard");
  assert.ok(list.every((p) => p.toConfirm));

  // The map labels and colours an unlinked holding by its plan label.
  const md = (await api("mapdata")).body.parcels;
  const unl = md.find((p) => p.parcelId === "SD4385 0006");
  assert.equal(unl.holdingLabel, "Greystone Orchard");
  assert.ok(/^#/.test(unl.holdingColour));
  const linked = md.filter((p) => p.tenancy === lowfold.id);
  assert.equal(linked[0].holdingLabel, "Ruth Ashby");
  assert.equal(new Set(linked.map((p) => p.holdingColour)).size, 1);

  // Again with the label changed to one that matches nothing: the tenancy
  // link stays, the label follows the file.
  const dbf = makeDbf(["PARCEL_ID", "TENANT"], [{ PARCEL_ID: "SD4385 0001", TENANT: "Top Allotment" }]);
  const again = makeZip([{ name: "a.shp", data: makeShp([[cw(343000, 485000, 200)]]) }, { name: "a.dbf", data: dbf }, { name: "a.prj", data: Buffer.from(PRJ_BNG) }]);
  const re = await api("landimport", { method: "POST", body: { dataBase64: again.toString("base64"), commit: true } });
  assert.equal(re.body.update, 1);
  const after = (await api("item", { query: { reg: "parcels", id: rec("SD4385 0001").id } })).body.record;
  assert.equal(after.tenancy, lowfold.id);
  assert.equal(after.holding, "Top Allotment");

  // A chosen holding attribute, one that is not there, and the size limit.
  const chosen = await api("landimport", { method: "POST", body: { dataBase64, holdingField: "NOTES" } });
  assert.equal(chosen.body.mapping.holding, "NOTES");
  assert.equal((await api("landimport", { method: "POST", body: { dataBase64, holdingField: "OWNER" } })).status, 400);
  const big = await api("landimport", { method: "POST", body: { format: "shapefile", dataBase64: "A".repeat(3 * 1024 * 1024 + 4) } });
  assert.equal(big.status, 400);
  assert.match(big.body.error, /over 3 MB/);
});

test("the land routes need a signed-in user", async () => {
  const handler = require("../api/estate");
  assert.equal((await H.call(handler, { query: { r: "landsummary" } })).status, 401);
  assert.ok(E.REGISTERS.parcels);
});
