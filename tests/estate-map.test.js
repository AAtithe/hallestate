// node --test tests/estate-map.test.js
// The estate map: tile maths, the map data join, postcode look-up and moving pins.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../api/_lib/estate/map");
const C = require("../api/_lib/estate/compliance");
const E = require("../api/_lib/estate");
const browser = require("../assets/js/estate-map");

let owner;
test.before(async () => { owner = await H.signIn(); });
// Calls /api/estate as the signed-in owner.
const api = (r, opts = {}) => H.estate(r, { ...opts, cookie: owner });

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} is not ${b}`);

async function add(reg, body) {
  const res = await api("item", { method: "POST", query: { reg }, body });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.record;
}
async function mapdata() {
  const res = await api("mapdata");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

test("tile maths: Web Mercator both ways, same in the browser", () => {
  for (const P of [M, browser]) {
    near(P.lngToTileX(0, 0), 0.5);
    near(P.latToTileY(0, 0), 0.5);
    near(P.lngToTileX(-180, 3), 0);
    near(P.lngToTileX(180, 3), 8);
    near(P.latToTileY(85.0511287798, 0), 0, 1e-6);
    near(P.latToTileY(-85.0511287798, 0), 1, 1e-6);
    // Witherslack at zoom 14 falls in OSM tile 14/8061/5240.
    assert.equal(Math.floor(P.lngToTileX(-2.874, 14)), 8061);
    assert.equal(Math.floor(P.latToTileY(54.2565, 14)), 5240);
    // Round trips.
    near(P.tileXToLng(P.lngToTileX(-2.874, 16), 16), -2.874);
    near(P.tileYToLat(P.latToTileY(54.2565, 16), 16), 54.2565);
    near(P.tileYToLat(0.5, 0), 0);
  }
  assert.equal(browser.TILE, 256);
});

test("boundaries, postcodes and hazards are read defensively", () => {
  assert.deepEqual(M.parseBoundary(["54.25,-2.87", "54.26, -2.86", "bad", "54.25 -2.85"]), [[54.25, -2.87], [54.26, -2.86], [54.25, -2.85]]);
  assert.deepEqual(M.parseBoundary(["54.25,-2.87", "54.26,-2.86"]), []);
  assert.deepEqual(M.parseBoundary(null), []);
  assert.deepEqual(M.parseBoundary(["0,0", "1,1", "2,2"]), []);
  assert.equal(M.normalPostcode("la116rs"), "LA11 6RS");
  assert.equal(M.normalPostcode(" LA11  6RS "), "LA11 6RS");
  assert.equal(M.normalPostcode("nope"), null);
  assert.ok(M.isHazard({ priority: "emergency" }));
  assert.ok(M.isHazard({ category: "damp-mould", priority: "routine" }));
  assert.ok(M.isHazard({ hazard: "category-1" }));
  assert.ok(!M.isHazard({ category: "roof", priority: "routine", hazard: "none" }));
});

test("ring spreading keeps shared postcodes about 40 m apart from the centroid", () => {
  assert.deepEqual(M.ringPositions(54.25, -2.87, 1), [[54.25, -2.87]]);
  const spots = M.ringPositions(54.25, -2.87, 4);
  assert.equal(spots.length, 4);
  const metres = ([lat, lng]) => {
    const dy = (lat - 54.25) * 111320;
    const dx = (lng + 2.87) * 111320 * Math.cos((54.25 * Math.PI) / 180);
    return Math.hypot(dx, dy);
  };
  for (const s of spots) near(metres(s), 40, 0.2);
  assert.equal(new Set(spots.map(String)).size, 4);
});

test("mapdata joins tenancies, certificates and positions", async () => {
  const cottage = await add("properties", { name: "Map Test Cottage", kind: "dwelling", postcode: "LA11 6RS", heating: "electric", lat: 54.25, lng: -2.87, boundary: ["54.25,-2.87", "54.251,-2.87", "54.251,-2.869"] });
  const empty = await add("properties", { name: "Map Test Empty", kind: "dwelling", postcode: "LA11 6RS" });
  const field = await add("properties", { name: "Map Test Field", kind: "land", lat: 54.26, lng: -2.88, locationApprox: true });
  const gone = await add("properties", { name: "Map Test Gone", kind: "farm" });
  await api("archive", { method: "POST", query: { reg: "properties", id: gone.id }, body: {} });
  await add("tenancies", { property: cottage.id, tenant: "A. Tenant", tenancyType: "ast", status: "current", rent: 900000, startDate: "2025-01-01" });
  await add("tenancies", { property: field.id, tenant: "B. Grazier", tenancyType: "fbt", status: "current", rent: 120000, startDate: "2024-03-25" });

  let d = await mapdata();
  assert.deepEqual(d.centre, { lat: 54.2565, lng: -2.874 });
  assert.equal(d.zoom, 14);
  assert.equal(d.canPosition, true);
  assert.ok(!d.properties.some((p) => p.id === gone.id), "archived properties are left off");

  const c = d.properties.find((p) => p.id === cottage.id);
  assert.equal(c.occupancy, "Let");
  assert.equal(c.tenant, "A. Tenant");
  assert.equal(c.annualRent, 900000);
  assert.equal(c.lat, 54.25);
  assert.equal(c.locationApprox, false);
  assert.deepEqual(c.boundary, [[54.25, -2.87], [54.251, -2.87], [54.251, -2.869]]);
  const before = c.complianceMissing;
  assert.ok(before > 0);
  const ctx = E.context();
  assert.equal(before, (await C.propertyCompliance(cottage.id, ctx)).missing.length);

  const e = d.properties.find((p) => p.id === empty.id);
  assert.equal(e.occupancy, "Vacant");
  assert.equal(e.lat, null);
  assert.equal(e.complianceMissing, 0);
  const f = d.properties.find((p) => p.id === field.id);
  assert.equal(f.locationApprox, true);
  assert.equal(f.tenant, "B. Grazier");

  // Repairs count where the repairs register exists.
  if (d.checks.repairs) assert.equal(c.openRepairs, 0);
  else assert.equal(c.openRepairs, null);

  // A certificate on file takes one off what is missing.
  await add("certificates", { property: cottage.id, certType: "eicr", issued: "2025-06-01", documentUrl: "https://example.com/eicr.pdf" });
  d = await mapdata();
  assert.equal(d.properties.find((p) => p.id === cottage.id).complianceMissing, before - 1);
});

test("open repairs and hazards show on the map when repairs are recorded", async (t) => {
  if (!E.REGISTERS.repairs) return t.skip("No repairs register yet.");
  const p = await add("properties", { name: "Map Test Leaky", kind: "dwelling", lat: 54.255, lng: -2.875 });
  await add("repairs", { property: p.id, title: "Gutter", category: "roof", priority: "routine", reported: "2026-12-01", status: "open" });
  let hit = (await mapdata()).properties.find((x) => x.id === p.id);
  assert.equal(hit.openRepairs, 1);
  assert.equal(hit.hazard, false);
  await add("repairs", { property: p.id, title: "Mould in bedroom", category: "damp-mould", priority: "urgent", reported: "2026-12-02", status: "in-progress" });
  await add("repairs", { property: p.id, title: "Old job", category: "plumbing", priority: "emergency", reported: "2026-01-02", status: "done" });
  hit = (await mapdata()).properties.find((x) => x.id === p.id);
  assert.equal(hit.openRepairs, 2);
  assert.equal(hit.hazard, true);
});

test("geocode places properties from postcodes, spread on a ring, and reports misses", async (t) => {
  const a = await add("properties", { name: "Map Geo A", kind: "dwelling", postcode: "la8 0ab" });
  const b = await add("properties", { name: "Map Geo B", kind: "dwelling", postcode: "LA8 0AB" });
  const lone = await add("properties", { name: "Map Geo Lone", kind: "farm", postcode: "LA8 0XY" });
  const lost = await add("properties", { name: "Map Geo Lost", kind: "land", postcode: "ZZ9 9ZZ" });
  const fixed = await add("properties", { name: "Map Geo Fixed", kind: "land", postcode: "LA8 0AB", lat: 54.3, lng: -2.8 });

  const realFetch = global.fetch;
  const asked = [];
  global.fetch = async (url, opts) => {
    asked.push({ url, body: JSON.parse(opts.body) });
    const known = { "LA8 0AB": [54.25, -2.87], "LA8 0XY": [54.27, -2.9], "LA11 6RS": [54.24, -2.88] };
    return {
      ok: true,
      json: async () => ({
        status: 200,
        result: JSON.parse(opts.body).postcodes.map((q) => ({ query: q, result: known[q] ? { latitude: known[q][0], longitude: known[q][1] } : null })),
      }),
    };
  };
  t.after(() => { global.fetch = realFetch; });

  const res = await api("geocode", { method: "POST", body: {} });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(asked.length, 1);
  assert.equal(asked[0].url, "https://api.postcodes.io/postcodes");
  assert.ok(asked[0].body.postcodes.includes("LA8 0AB"));
  assert.equal(new Set(asked[0].body.postcodes).size, asked[0].body.postcodes.length, "each postcode asked once");
  assert.ok(res.body.notFound.some((n) => n.id === lost.id && n.postcode === "ZZ9 9ZZ"));
  assert.ok(res.body.updated >= 3);

  const d = await mapdata();
  const get = (id) => d.properties.find((p) => p.id === id);
  // Two sharing a postcode: both approximate, on opposite sides of the centroid.
  for (const p of [get(a.id), get(b.id)]) {
    assert.equal(p.locationApprox, true);
    const m = Math.hypot((p.lat - 54.25) * 111320, (p.lng + 2.87) * 111320 * Math.cos((54.25 * Math.PI) / 180));
    near(m, 40, 0.5);
  }
  assert.notDeepEqual([get(a.id).lat, get(a.id).lng], [get(b.id).lat, get(b.id).lng]);
  // A postcode of its own goes on the centroid.
  assert.deepEqual([get(lone.id).lat, get(lone.id).lng], [54.27, -2.9]);
  // One already placed is not moved; one not found stays off the map.
  assert.deepEqual([get(fixed.id).lat, get(fixed.id).lng, get(fixed.id).locationApprox], [54.3, -2.8, false]);
  assert.equal(get(lost.id).lat, null);

  // History records who placed it.
  const item = await api("item", { query: { reg: "properties", id: a.id } });
  assert.match(item.body.record.history.at(-1).detail, /Latitude/);
  assert.equal(item.body.record.history.at(-1).by, "owner@example.com");
});

test("geocode copes with the look-up failing", async (t) => {
  await add("properties", { name: "Map Geo Offline", kind: "dwelling", postcode: "LA8 0QQ" });
  const realFetch = global.fetch;
  global.fetch = async () => { throw new Error("network down"); };
  t.after(() => { global.fetch = realFetch; });
  const errLog = console.error;
  console.error = () => {};
  const res = await api("geocode", { method: "POST", body: {} });
  console.error = errLog;
  assert.equal(res.status, 200);
  assert.equal(res.body.updated, 0);
  assert.match(res.body.error, /did not answer/);
});

test("mapmove sets an exact position and checks it is in Britain", async () => {
  const p = await add("properties", { name: "Map Move", kind: "dwelling", lat: 54.2, lng: -2.8, locationApprox: true });
  const move = (body) => api("mapmove", { method: "POST", body });
  const ok = await move({ id: p.id, lat: 54.25612345678, lng: -2.8741 });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body, { id: p.id, lat: 54.256123, lng: -2.8741, locationApprox: false });

  assert.match((await move({ id: p.id, lat: 48.9, lng: -2 })).body.error, /Latitude/);
  assert.match((await move({ id: p.id, lat: 61.1, lng: -2 })).body.error, /Latitude/);
  assert.match((await move({ id: p.id, lat: 54, lng: -9.5 })).body.error, /Longitude/);
  assert.match((await move({ id: p.id, lat: 54, lng: 2.1 })).body.error, /Longitude/);
  assert.match((await move({ id: p.id, lat: "x", lng: -2 })).body.error, /Latitude/);
  assert.equal((await move({ id: "PR-NOPE00", lat: 54, lng: -2 })).status, 400);

  const item = await api("item", { query: { reg: "properties", id: p.id } });
  assert.equal(item.body.record.lat, 54.256123);
  assert.equal(item.body.record.locationApprox, false);
});

test("the map routes need a signed-in user", async () => {
  const handler = require("../api/estate");
  const res = await H.call(handler, { query: { r: "mapdata" } });
  assert.equal(res.status, 401);
});

test("mapdata includes land parcels with rings, centroid, tenant and grants", async (t) => {
  if (!E.REGISTERS.parcels) return t.skip("No land register yet.");
  const farm = await add("properties", { name: "Map Land Farm", kind: "farm" });
  const ten = await add("tenancies", { property: farm.id, tenant: "E. Grazier", tenancyType: "fbt", status: "current", rent: 240000, startDate: "2024-03-25" });
  const grant = await add("grants", { title: "Map Land SFI", scheme: "sfi", status: "active" });
  const ring = [[-2.88, 54.25], [-2.87, 54.25], [-2.87, 54.256], [-2.88, 54.256], [-2.88, 54.25]];
  const hole = [[-2.876, 54.252], [-2.875, 54.252], [-2.875, 54.253], [-2.876, 54.253], [-2.876, 54.252]];
  const p = await add("parcels", { name: "Map Land Field", parcelId: "SD4382 0001", landUse: "pasture", tenancy: ten.id, grants: [grant.id], designation: ["SSSI"], geometry: JSON.stringify({ type: "Polygon", coordinates: [ring, hole] }) });
  const bare = await add("parcels", { name: "Map Land Unmapped", landUse: "woodland", inHand: true, compartment: "18", hectaresStated: 3 });

  const d = await mapdata();
  assert.equal(d.checks.land, true);
  const hit = d.parcels.find((x) => x.id === p.id);
  assert.equal(hit.tenant, "E. Grazier");
  assert.equal(hit.tenancy, ten.id);
  assert.equal(hit.rent, 240000);
  assert.equal(hit.holding, "let");
  assert.deepEqual(hit.grants, [{ id: grant.id, title: "Map Land SFI" }]);
  assert.deepEqual(hit.designations, ["SSSI"]);
  assert.deepEqual(hit.ringsPerPolygon, [2]);
  assert.equal(hit.rings.length, 2);
  // [lat, lng] order, closing point left off for drawing.
  assert.deepEqual(hit.rings[0], [[54.25, -2.88], [54.25, -2.87], [54.256, -2.87], [54.256, -2.88]]);
  near(hit.centroid[0], 54.253, 0.001);
  near(hit.centroid[1], -2.875, 0.001);
  assert.equal(hit.areaHa, p.areaHa);
  const b = d.parcels.find((x) => x.id === bare.id);
  assert.deepEqual(b.rings, []);
  assert.equal(b.hectares, 3);
  assert.equal(b.holding, "in-hand");
  assert.equal(b.compartment, "18");
});

test("browser parcel helpers: hit test with holes, area, rings back to GeoJSON", () => {
  const outer = [[54.25, -2.88], [54.25, -2.87], [54.26, -2.87], [54.26, -2.88]];
  const hole = [[54.254, -2.876], [54.254, -2.874], [54.256, -2.874], [54.256, -2.876]];
  assert.ok(browser.pointInRings(54.252, -2.875, [outer, hole]));
  assert.ok(!browser.pointInRings(54.255, -2.875, [outer, hole]), "inside the hole is outside");
  assert.ok(!browser.pointInRings(54.27, -2.875, [outer]));
  // Same sphere formula as the server.
  const L = require("../api/_lib/estate/land");
  const geo = browser.ringsToGeometry([outer, hole], [2]);
  assert.equal(geo.type, "Polygon");
  assert.deepEqual(geo.coordinates[0][0], [-2.88, 54.25]);
  assert.deepEqual(geo.coordinates[0][0], geo.coordinates[0].at(-1));
  near(browser.ringHectares(outer), L.geometryArea(L.normaliseGeometry({ type: "Polygon", coordinates: [geo.coordinates[0]] })) / 10000, 1e-6);
  const multi = browser.ringsToGeometry([outer, hole, outer], [2, 1]);
  assert.equal(multi.type, "MultiPolygon");
  assert.equal(multi.coordinates.length, 2);
  assert.deepEqual(browser.bboxOf([outer]), [54.25, -2.88, 54.26, -2.87]);
});

test("aerial imagery is offered only when a safe tile template is set", () => {
  assert.equal(M.aerialConfig({}), null);
  assert.equal(M.aerialConfig({ MAP_AERIAL_URL: "http://tiles.example.com/{z}/{x}/{y}.jpg" }), null, "https only");
  assert.equal(M.aerialConfig({ MAP_AERIAL_URL: "https://tiles.example.com/{z}/{x}.jpg" }), null, "needs z, x and y");
  assert.equal(M.aerialConfig({ MAP_AERIAL_URL: "not a url {z}{x}{y}" }), null);
  const a = M.aerialConfig({ MAP_AERIAL_URL: "https://tiles.example.com/aerial/{z}/{x}/{y}{r}.jpg?key=abc", MAP_AERIAL_ATTRIBUTION: "Imagery: Example Ltd", MAP_AERIAL_MAX_ZOOM: "20" });
  assert.deepEqual(a, { url: "https://tiles.example.com/aerial/{z}/{x}/{y}{r}.jpg?key=abc", host: "tiles.example.com", attribution: "Imagery: Example Ltd", maxZoom: 20, retina: true });
  const b = M.aerialConfig({ MAP_AERIAL_URL: "https://img.example.org/{z}/{y}/{x}", MAP_AERIAL_MAX_ZOOM: "99" });
  assert.equal(b.attribution, "Aerial imagery");
  assert.equal(b.maxZoom, 19);
  assert.equal(b.retina, false);
});

test("mapdata carries base maps, lease dates and open cases for the detail drawer", async (t) => {
  const saved = { url: process.env.MAP_AERIAL_URL, attr: process.env.MAP_AERIAL_ATTRIBUTION };
  t.after(() => {
    if (saved.url === undefined) delete process.env.MAP_AERIAL_URL; else process.env.MAP_AERIAL_URL = saved.url;
    if (saved.attr === undefined) delete process.env.MAP_AERIAL_ATTRIBUTION; else process.env.MAP_AERIAL_ATTRIBUTION = saved.attr;
  });
  delete process.env.MAP_AERIAL_URL;
  let d = await mapdata();
  assert.deepEqual(d.basemaps, { osm: true, aerial: null });

  process.env.MAP_AERIAL_URL = "https://aerial.example.com/{z}/{x}/{y}.jpg";
  process.env.MAP_AERIAL_ATTRIBUTION = "Imagery: Example";
  const farm = await add("properties", { name: "Map Drawer Farm", kind: "farm", acres: 100, lat: 54.25, lng: -2.87 });
  const ten = await add("tenancies", { property: farm.id, tenant: "D. Drawer", tenancyType: "fbt", status: "current", rent: 1200000, startDate: "2020-03-25", endDate: "2030-03-24", reviewDate: "2027-03-25" });
  await add("tenancies", { property: farm.id, tenant: "Old Tenant", tenancyType: "fbt", status: "ended", rent: 100, startDate: "2010-01-01", endDate: "2019-12-31" });
  if (E.REGISTERS.cases) {
    await add("cases", { title: "Gate broken", property: farm.id, tenancy: ten.id, opened: "2026-12-01", status: "new" });
    await add("cases", { title: "Done one", property: farm.id, tenancy: ten.id, opened: "2026-11-01", status: "closed" });
  }
  d = await mapdata();
  assert.deepEqual(d.basemaps.aerial, { url: "https://aerial.example.com/{z}/{x}/{y}.jpg", attribution: "Imagery: Example", maxZoom: 19, retina: false });
  const p = d.properties.find((x) => x.id === farm.id);
  assert.deepEqual(p.tenancies, [ten.id], "only live tenancies");
  assert.equal(p.hectares, 40.47);
  const s = d.tenancies[ten.id];
  assert.equal(s.tenant, "D. Drawer");
  assert.equal(s.rent, 1200000);
  assert.equal(s.startDate, "2020-03-25");
  assert.equal(s.endDate, "2030-03-24");
  assert.equal(s.reviewDate, "2027-03-25");
  assert.equal(s.propertyName, "Map Drawer Farm");
  if (E.REGISTERS.cases) {
    assert.equal(d.checks.cases, true);
    assert.equal(p.openCases, 1);
    assert.equal(s.openCases, 1);
  } else {
    assert.equal(p.openCases, null);
  }
});
