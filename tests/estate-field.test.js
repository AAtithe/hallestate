// node --test tests/estate-field.test.js
// The field app's backend: parcel lookup by point, grid references, the lean
// parcels sent to phones, fieldsync routing into the right register,
// idempotency (a repeat send makes nothing new), validation of what a phone
// sends (photos by their bytes), and who may record what.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.DOCS_FILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "estate-field-docs-"));
delete process.env.VERCEL;
delete process.env.BLOB_READ_WRITE_TOKEN;
for (const k of ["SHAREPOINT_TENANT_ID", "SHAREPOINT_CLIENT_ID", "SHAREPOINT_CLIENT_SECRET", "SHAREPOINT_DRIVE_ID", "SHAREPOINT_FOLDER"]) delete process.env[k];

const F = require("../api/_lib/estate/field");
const E = require("../api/_lib/estate");
const Perm = require("../api/_lib/permissions");
const Geo = require("../assets/js/field");
const land = require("../api/_lib/estate/land");
const { store } = require("../api/_lib/store");

// Until the lead adds "field" to index.js MODULES and the permission maps,
// put it in place here the same way, before the router is first loaded.
if (!E.MODULES.some((m) => m.name === "field")) {
  E.MODULES.push({ name: "field", ...F });
  for (const reg of F.registers) E.REGISTERS[reg.name] = { ...reg, area: reg.area || F.area, module: "field" };
}
if (!Perm.REGISTER_GROUP.treeSafety) Perm.REGISTER_GROUP.treeSafety = "maintenance";
if (!Perm.REGISTER_GROUP.fieldRecords) Perm.REGISTER_GROUP.fieldRecords = "land";
if (!Perm.MODULE_GROUP.field) Perm.MODULE_GROUP.field = "land";
if (!Perm.ROUTE_GROUP["GET fielddata"]) Perm.ROUTE_GROUP["GET fielddata"] = { any: ["land", "grants", "maintenance"] };
if (!Perm.ROUTE_GROUP["POST fieldsync"]) Perm.ROUTE_GROUP["POST fieldsync"] = { any: ["land", "grants", "maintenance"] };

const admin = require("../api/admin");

let owner;
const api = (r, opts = {}) => H.estate(r, { ...opts, cookie: opts.cookie || owner });

let n = 0;
async function member(permissions) {
  n += 1;
  const email = `fieldmember${n}@example.com`;
  const res = await H.call(admin, { method: "POST", query: { r: "users" }, cookie: owner, body: { name: `Field Member ${n}`, email, password: "member-password-1", permissions } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return H.signIn(email, "member-password-1");
}

// A tiny but well-formed JPEG: SOI, an APP0 segment, padding, EOI. Differs
// each time so documents are never deduplicated by content.
let jpegs = 0;
function jpeg() {
  jpegs += 1;
  const app0 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
  return Buffer.concat([app0, Buffer.from(`field-${jpegs}-`), Buffer.alloc(200, 0x20), Buffer.from([0xff, 0xd9])]).toString("base64");
}
function png() {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300, 1)]).toString("base64");
}

let keys = 0;
function key() {
  keys += 1;
  return `k${Date.now().toString(36)}x${keys}abcdefghij`;
}

// Two woods near Witherslack: Low Wood with a compartment drawn inside it,
// and a separate meadow with a pond (a hole) in it.
const LOW_WOOD = [[-2.88, 54.25], [-2.87, 54.25], [-2.87, 54.26], [-2.88, 54.26], [-2.88, 54.25]];
const CPT_18 = [[-2.878, 54.252], [-2.874, 54.252], [-2.874, 54.256], [-2.878, 54.256], [-2.878, 54.252]];
const MEADOW = [[-2.86, 54.25], [-2.85, 54.25], [-2.85, 54.26], [-2.86, 54.26], [-2.86, 54.25]];
const POND = [[-2.857, 54.253], [-2.853, 54.253], [-2.853, 54.257], [-2.857, 54.257], [-2.857, 54.253]];

let grant, lowWood, cpt18, meadow;
const today = () => require("../assets/js/stays").today();

test.before(async () => {
  owner = await H.signIn();
  grant = (await api("item", { method: "POST", query: { reg: "grants" }, body: {
    title: "Witherslack woods CS", scheme: "cs-higher-tier", status: "active", starts: "2024-01-01", ends: "2028-12-31",
    options: ["WD2 Woodland improvement", "WD3 Woodland edges"], commitments: ["Control grey squirrels", "Coppice hazel"],
  } })).body.record;
  assert.ok(grant && grant.id);
  const parcel = async (body) => (await api("item", { method: "POST", query: { reg: "parcels" }, body })).body.record;
  lowWood = await parcel({ name: "Low Wood", landUse: "woodland", parcelId: "SD4382 1111", grants: [grant.id], geometry: JSON.stringify({ type: "Polygon", coordinates: [LOW_WOOD] }) });
  cpt18 = await parcel({ name: "Compartment 18", landUse: "woodland", compartment: "18", fellingLicence: "FL-001", fellingLicenceExpires: "2020-01-01", geometry: JSON.stringify({ type: "Polygon", coordinates: [CPT_18] }) });
  meadow = await parcel({ name: "Pond Meadow", landUse: "meadow", geometry: JSON.stringify({ type: "Polygon", coordinates: [MEADOW, POND] }) });
  assert.ok(lowWood.id && cpt18.id && meadow.id);
});

// ---------------------------------------------------------------------------
// Geo maths
// ---------------------------------------------------------------------------

test("grid references: the Ordnance Survey worked example and a round trip", () => {
  const w = land.bngToWgs84(651409, 313177);
  const g = Geo.wgs84ToBng(w.lat, w.lng);
  assert.ok(Math.abs(g.e - 651409) < 0.5 && Math.abs(g.n - 313177) < 0.5);
  assert.equal(Geo.gridRef(651409, 313177, 10), "TG 51409 13177");
  assert.equal(Geo.gridRef(343821, 485123), "SD 4382 8512");
  assert.equal(Geo.gridRef(216999, 771288, 6), "NN 169 712");
  assert.equal(Geo.wgs84ToBng(NaN, 1), null);
});

test("parcel by point: smallest overlapping parcel wins, holes are outside, near misses are named", async () => {
  const parcels = await F.fieldParcels(E.context());
  const at = (lat, lng) => Geo.parcelAt(parcels, lat, lng);
  assert.equal(at(54.254, -2.876).parcel.name, "Compartment 18");
  assert.equal(at(54.254, -2.876).inside, true);
  assert.equal(at(54.251, -2.879).parcel.name, "Low Wood");
  // In the pond: not in the meadow. The pond edge is 0.002 degrees of
  // longitude away, about 130 m, so nothing is near enough either.
  assert.equal(at(54.255, -2.855), null);
  // Ten metres north of the meadow: named as near, not inside.
  const near = at(54.26009, -2.855);
  assert.equal(near.parcel.name, "Pond Meadow");
  assert.equal(near.inside, false);
  assert.ok(near.metres > 5 && near.metres < 15, String(near.metres));
  assert.equal(at(54.3, -2.9), null);
});

test("simplifying keeps the shape within tolerance and never fewer than three corners", () => {
  const wiggly = [];
  for (let i = 0; i <= 100; i++) wiggly.push([54.25, -2.88 + i * 0.0001 + (i % 2 ? 1e-7 : 0)]);
  wiggly.push([54.26, -2.87], [54.26, -2.88]);
  const lean = Geo.simplifyRing(wiggly, 1.5);
  assert.ok(lean.length < 10, String(lean.length));
  assert.ok(lean.length >= 3);
  assert.equal(Geo.simplifyRing([[1, 1], [1, 2], [2, 2]], 1000).length, 3);
});

// ---------------------------------------------------------------------------
// fielddata
// ---------------------------------------------------------------------------

test("fielddata: lean parcels with grants and compartments, no rents or tenants, and what may be recorded", async () => {
  const res = await api("fielddata");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const d = res.body;
  assert.deepEqual(d.can, { evidence: true, "woodland-plot": true, "tree-safety": true, felling: true, hazard: true, note: true });
  const lw = d.parcels.find((p) => p.id === lowWood.id);
  assert.deepEqual(lw.grants, [grant.id]);
  assert.equal(lw.rent, undefined);
  assert.equal(lw.tenant, undefined);
  assert.equal(d.parcels.find((p) => p.id === meadow.id).ringsPerPolygon[0], 2);
  assert.equal(d.parcels.find((p) => p.id === cpt18.id).fellingLicence, "FL-001");
  const g = d.grants.find((x) => x.id === grant.id);
  assert.deepEqual(g.options, ["WD2 Woodland improvement", "WD3 Woodland edges"]);
  assert.equal(d.photosStored, true);
});

// ---------------------------------------------------------------------------
// fieldsync: routing and idempotency
// ---------------------------------------------------------------------------

function base(type, fields, extra = {}) {
  return { key: key(), type, capturedAt: new Date().toISOString(), date: today(), time: "10:15", lat: 54.254, lng: -2.876, accuracy: 6, heading: 92, fields, ...extra };
}

test("evidence goes to the evidence register with its photo as a linked document; a repeat send makes nothing new", async () => {
  const body = base("evidence", { grant: grant.id, option: "WD2", commitment: "control grey squirrels", activity: "Squirrel traps checked", quantity: "6 traps" }, { photos: [{ dataBase64: jpeg() }] });
  const first = await api("fieldsync", { method: "POST", body });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.reg, "evidence");
  assert.equal(first.body.photos.length, 1);
  const ev = (await api("item", { query: { reg: "evidence", id: first.body.id } })).body.record;
  assert.equal(ev.option, "WD2 Woodland improvement");
  assert.equal(ev.commitment, "Control grey squirrels");
  // In Compartment 18, which has no RPA parcel id, so its name is used.
  assert.equal(ev.parcel, "Compartment 18");
  assert.match(ev.gridRef, /^SD \d{5} \d{5}$/);
  assert.equal(ev.photos[0], `/api/estate?r=docdownload&id=${first.body.photos[0]}&inline=1`);
  const docs = (await api("docsfor", { query: { reg: "evidence", id: ev.id } })).body.documents;
  assert.equal(docs.length, 1);
  assert.equal(docs[0].docType, "photo");
  const file = await api("docdownload", { query: { id: docs[0].id } });
  assert.equal(file.status, 200);

  const again = await api("fieldsync", { method: "POST", body });
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.id, first.body.id);
  const evidence = (await api("list", { query: { reg: "evidence" } })).body.records.filter((r) => r.id === first.body.id);
  assert.equal(evidence.length, 1);
  const allDocs = (await store.list(E.collection("docs"))).filter((d) => d.fieldKey === body.key);
  assert.equal(allDocs.length, 1);
});

test("a send that died half way is finished by the retry with the same ids; a fresh lock answers 409", async () => {
  const body = base("note", { notes: "Badger sett by the ride" });
  const user = { email: "owner@example.com" };
  const lockId = F.lockId(user, body.key);
  // Someone else is saving it right now.
  await store.put(F.LOCKS, { id: lockId, key: body.key, by: user.email, state: "pending", startedAt: new Date().toISOString() });
  const busy = await api("fieldsync", { method: "POST", body });
  assert.equal(busy.status, 409);
  // That attempt died long ago: the retry takes over.
  await store.put(F.LOCKS, { id: lockId, key: body.key, by: user.email, state: "pending", startedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() });
  const ok = await api("fieldsync", { method: "POST", body });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.id, F.idFor("FLD", `${user.email}|${body.key}|record`));
});

test("routing: tree safety to treeSafety, felling, hazards and notes to fieldRecords", async () => {
  const tree = await api("fieldsync", { method: "POST", body: base("tree-safety", { species: "Ash", treeTag: "T41", dbhCm: "55", defects: ["Ash dieback", "Deadwood"], target: "footpath", risk: "high", action: "fell" }) });
  assert.equal(tree.status, 200, JSON.stringify(tree.body));
  assert.equal(tree.body.reg, "treeSafety");
  const t = (await api("item", { query: { reg: "treeSafety", id: tree.body.id } })).body.record;
  assert.equal(t.parcel, cpt18.id);
  assert.equal(t.compartment, "18");
  assert.equal(t.heading, 92);
  assert.equal(t.actionDue, F.actionDue({ ...t }));
  assert.ok(t._warnings.some((w) => /public path/.test(w)));

  const fell = await api("fieldsync", { method: "POST", body: base("felling", { species: "Sitka spruce", fellingType: "thinning", stems: "12", volumeM3: "6.5", licenceRef: "" }) });
  assert.equal(fell.status, 200, JSON.stringify(fell.body));
  assert.equal(fell.body.reg, "fieldRecords");
  const f = (await api("item", { query: { reg: "fieldRecords", id: fell.body.id } })).body.record;
  assert.equal(f.kind, "felling");
  assert.equal(f.volumeM3, 6.5);
  assert.equal(f._flag, "Check licence");

  const licensed = await api("fieldsync", { method: "POST", body: base("felling", { species: "Larch", volumeM3: "3", licenceRef: "FL-001" }) });
  const l = (await api("item", { query: { reg: "fieldRecords", id: licensed.body.id } })).body.record;
  assert.equal(l._flag, "Licence expired");

  const hz = await api("fieldsync", { method: "POST", body: base("hazard", { hazardType: "fallen-tree", severity: "high", notes: "Across the main ride" }, { lat: 54.251, lng: -2.879 }) });
  assert.equal(hz.status, 200, JSON.stringify(hz.body));
  const h = (await api("item", { query: { reg: "fieldRecords", id: hz.body.id } })).body.record;
  assert.equal(h.parcel, lowWood.id);
  assert.equal(h.status, "open");
  assert.equal(h._flag, "Hazard, act now");

  // The phone's own choice of parcel stands over the point.
  const note = await api("fieldsync", { method: "POST", body: base("note", { notes: "Deer browsing" }, { parcel: meadow.id }) });
  assert.equal((await api("item", { query: { reg: "fieldRecords", id: note.body.id } })).body.record.parcel, meadow.id);

  const cal = (await api("calendar")).body.items;
  assert.ok(cal.some((i) => i.ref && i.ref.id === tree.body.id));
  assert.ok(cal.some((i) => i.ref && i.ref.id === hz.body.id));
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

test("validation: keys, photos by their bytes, dates, places, options and required answers", async () => {
  const send = (body) => api("fieldsync", { method: "POST", body });
  const bad = async (body, re) => {
    const res = await send(body);
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.match(res.body.error, re);
  };
  await bad({ ...base("note", { notes: "x" }), key: "short" }, /valid key/);
  await bad(base("bonfire", { notes: "x" }), /Unknown kind/);
  await bad(base("note", { notes: "x" }, { photos: [{ dataBase64: png() }] }), /not a JPEG/);
  await bad(base("note", { notes: "x" }, { photos: [{ dataBase64: "%%%%" }] }), /whole/);
  await bad(base("note", { notes: "x" }, { photos: Array.from({ length: 5 }, () => ({ dataBase64: jpeg() })) }), /At most 4/);
  const big = Buffer.alloc(2.6 * 1000 * 1000, 0x20);
  big[0] = 0xff; big[1] = 0xd8; big[2] = 0xff; big[big.length - 2] = 0xff; big[big.length - 1] = 0xd9;
  await bad(base("note", { notes: "x" }, { photos: [{ dataBase64: big.toString("base64") }] }), /over 2.5 MB/);
  await bad(base("note", { notes: "x" }, { date: "2999-01-01" }), /future/);
  await bad(base("note", { notes: "x" }, { capturedAt: "yesterday-ish" }), /capture time/);
  await bad(base("note", { notes: "x" }, { lat: 48.0, lng: -2.8 }), /Great Britain/);
  await bad(base("note", { notes: "x" }, { lat: 54.2, lng: null }), /latitude and longitude/);
  await bad(base("note", { notes: "x" }, { parcel: "LP-NOPE00" }), /not on the estate map/);
  await bad(base("note", { notes: "" }), /empty/);
  await bad(base("evidence", { grant: grant.id, option: "WD9", activity: "x" }), /options/);
  await bad(base("evidence", { grant: grant.id, activity: "x" }), /Choose the option/);
  await bad(base("evidence", { grant: grant.id, option: "WD3", commitment: "Plant oaks", activity: "x" }), /commitments/);
  await bad(base("evidence", { grant: "GR-NOPE00", option: "WD3", activity: "x" }), /grant/);
  await bad(base("tree-safety", { species: "Oak", action: "fell" }), /risk/);
  await bad(base("tree-safety", { species: "Oak", risk: "extreme", action: "fell" }), /not one of the choices/);
  await bad(base("felling", { species: "Oak" }), /volume/);
  await bad(base("hazard", { notes: "something" }), /what the hazard is/);
  // Nothing was written by any of those.
  assert.equal((await store.list(F.LOCKS)).filter((l) => l.state === "pending").length, 0);

  assert.equal(F.isJpeg(Buffer.from(jpeg(), "base64")), true);
  assert.equal(F.nearestOption(["WD2 Woodland improvement", "WD2a Other"], "wd2"), "WD2 Woodland improvement");
  assert.equal(F.nearestOption(["WD2 One", "WD2 Two"], "WD2"), null);
});

test("writes need the admin header", async () => {
  const handler = require("../api/estate");
  const res = await H.call(handler, { method: "POST", query: { r: "fieldsync" }, body: base("note", { notes: "x" }), cookie: owner, headers: { "x-estate-admin": "" } });
  assert.equal(res.status, 403);
});

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

test("permissions: grants or land for evidence, maintenance for tree safety, view is not enough", async () => {
  const maint = await member({ maintenance: "edit" });
  const data = await api("fielddata", { cookie: maint });
  assert.equal(data.status, 200);
  assert.deepEqual(data.body.can, { evidence: false, "woodland-plot": false, "tree-safety": true, felling: false, hazard: true, note: true });
  assert.deepEqual(data.body.grants, []);
  assert.equal((await api("fieldsync", { method: "POST", cookie: maint, body: base("evidence", { grant: grant.id, option: "WD2", activity: "x" }) })).status, 403);
  assert.equal((await api("fieldsync", { method: "POST", cookie: maint, body: base("tree-safety", { species: "Oak", risk: "low", action: "monitor" }) })).status, 200);

  const grantsOfficer = await member({ grants: "edit" });
  assert.equal((await api("fieldsync", { method: "POST", cookie: grantsOfficer, body: base("evidence", { grant: grant.id, option: "WD3", activity: "Edge cut" }) })).status, 200);
  assert.equal((await api("fieldsync", { method: "POST", cookie: grantsOfficer, body: base("tree-safety", { species: "Oak", risk: "low", action: "monitor" }) })).status, 403);

  const landEdit = await member({ land: "edit" });
  assert.equal((await api("fieldsync", { method: "POST", cookie: landEdit, body: base("evidence", { grant: grant.id, option: "WD3", activity: "Edge cut" }) })).status, 200);
  assert.equal((await api("fieldsync", { method: "POST", cookie: landEdit, body: base("felling", { species: "Oak", volumeM3: 1 }) })).status, 200);

  const viewer = await member({ land: "view", maintenance: "view" });
  assert.equal((await api("fielddata", { cookie: viewer })).status, 200);
  const denied = await api("fieldsync", { method: "POST", cookie: viewer, body: base("note", { notes: "x" }) });
  assert.equal(denied.status, 403);

  const lettings = await member({ lettings: "edit" });
  assert.equal((await api("fielddata", { cookie: lettings })).status, 403);

  // Keys are per person: the same key from two people is two records.
  const shared = base("note", { notes: "Same key" });
  const a = await api("fieldsync", { method: "POST", cookie: landEdit, body: shared });
  const b = await api("fieldsync", { method: "POST", cookie: maint, body: shared });
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.notEqual(a.body.id, b.body.id);
  assert.equal(b.body.duplicate, undefined);
});
