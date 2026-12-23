// node --test tests/estate-plans.test.js
// Plan overlays: the fitting maths (affine, projective, residuals), pin
// checks, the plans register through the generic routes, mapplans,
// planpoints and who may change pins. The browser's copy of the maths
// (assets/js/estate-map.js) is checked against the server's.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.DOCS_FILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "estate-plan-docs-"));
delete process.env.VERCEL;
delete process.env.BLOB_READ_WRITE_TOKEN;
for (const k of ["SHAREPOINT_TENANT_ID", "SHAREPOINT_CLIENT_ID", "SHAREPOINT_CLIENT_SECRET", "SHAREPOINT_DRIVE_ID", "SHAREPOINT_FOLDER"]) delete process.env[k];

const PL = require("../api/_lib/estate/plans");
const E = require("../api/_lib/estate");
const Perm = require("../api/_lib/permissions");
const land = require("../api/_lib/estate/land");
const browser = require("../assets/js/estate-map");

// Until the lead adds "plans" to index.js MODULES and the permission maps,
// put it in place here the same way, before the router is first loaded.
if (!E.MODULES.some((m) => m.name === "plans")) {
  E.MODULES.push({ name: "plans", ...PL });
  for (const reg of PL.registers) E.REGISTERS[reg.name] = { ...reg, area: reg.area || PL.area, module: "plans" };
}
if (!Perm.REGISTER_GROUP.plans) Perm.REGISTER_GROUP.plans = "land";
if (!Perm.MODULE_GROUP.plans) Perm.MODULE_GROUP.plans = "land";

const admin = require("../api/admin");

let owner;
test.before(async () => { owner = await H.signIn(); });
const api = (r, opts = {}) => H.estate(r, { ...opts, cookie: owner });
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`);

function through(M, pts) {
  return pts.map(([x, y]) => {
    const q = PL.applyH(M, x, y);
    return [x, y, q.x, q.y];
  });
}
function sameMatrix(A, B, eps = 1e-9) {
  A.forEach((v, i) => near(v, B[i], eps * Math.max(1, Math.abs(B[i]))));
}

// ---------------------------------------------------------------------------
// Maths
// ---------------------------------------------------------------------------

test("affine: exact from three pairs, least squares from more, null in a line", () => {
  const M = [0.42, -0.07, 345200, 0.06, 0.41, 484100, 0, 0, 1];
  const three = through(M, [[10, 20], [3900, 150], [2000, 2900]]);
  sameMatrix(PL.solveAffine(three), M);
  // Extra exact pairs still recover it, with nothing left over.
  const six = through(M, [[10, 20], [3900, 150], [2000, 2900], [0, 3000], [4000, 3000], [1234, 567]]);
  const fit = PL.solveAffine(six);
  sameMatrix(fit, M);
  PL.residuals(fit, six).forEach((r) => assert.ok(r < 1e-6));
  assert.equal(PL.solveAffine(three.slice(0, 2)), null);
  assert.equal(PL.solveAffine([[0, 0, 0, 0], [1, 1, 5, 5], [2, 2, 9, 9]]), null);
});

test("homography: exact from four pairs and from many, inverse, degenerate", () => {
  // A photo at an angle: real perspective terms.
  const M = [0.9, 0.12, 30, -0.2, 1.1, 50, 0.00011, 0.00004, 1];
  const four = through(M, [[0, 0], [4000, 0], [4000, 3000], [0, 3000]]);
  sameMatrix(PL.solveHomography(four), M, 1e-8);
  const many = through(M, [[0, 0], [4000, 0], [4000, 3000], [0, 3000], [2000, 1500], [1000, 2500], [3300, 700]]);
  const fit = PL.solveHomography(many);
  sameMatrix(fit, M, 1e-8);
  PL.residuals(fit, many).forEach((r) => assert.ok(r < 1e-6));
  // The inverse takes the targets back to the image.
  const inv = PL.invert3(fit);
  const back = PL.applyH(inv, many[4][2], many[4][3]);
  near(back.x, 2000, 1e-6);
  near(back.y, 1500, 1e-6);
  // Too few, or three of four in a line: no answer rather than a wrong one.
  assert.equal(PL.solveHomography(four.slice(0, 3)), null);
  assert.equal(PL.solveHomography([[0, 0, 0, 0], [1, 0, 1, 0], [2, 0, 2, 0], [0, 1, 0, 1]]), null);
  assert.equal(PL.solvePairs(four.slice(0, 3)).length, 9);
});

test("residuals: one bad pin stands out, in metres", () => {
  // A north-up plan at 0.5 m a pixel, centred on a point near the Hall.
  const f = PL.localFrame([{ lat: 54.26, lng: -2.87 }]);
  const pin = (px, py, dx = 0, dy = 0) => {
    const ll = PL.fromLocal(f, (px - 2000) * 0.5 + dx, -(py - 1500) * 0.5 + dy);
    return { px, py, lat: ll.lat, lng: ll.lng };
  };
  const good = [pin(100, 100), pin(3900, 100), pin(3900, 2900), pin(100, 2900), pin(2000, 1500)];
  const fit = PL.fitPlan(good);
  assert.equal(fit.kind, "projective");
  assert.ok(fit.check);
  assert.ok(fit.rms < 0.01, String(fit.rms));
  // Pin 5 pinned 40 m east of where it is on the plan.
  const bad = good.slice(0, 4).concat([pin(2000, 1500, 40, 0)]);
  const fb = PL.fitPlan(bad);
  assert.ok(fb.rms > 10);
  assert.equal(fb.residuals.indexOf(Math.max(...fb.residuals)), 4);
  // Three pins: affine, exact, nothing to check against.
  const three = PL.fitPlan(good.slice(0, 3));
  assert.equal(three.kind, "affine");
  assert.equal(three.check, false);
  assert.ok(three.rms < 1e-6);
});

test("the browser has the same maths", () => {
  const M = [0.9, 0.12, 30, -0.2, 1.1, 50, 0.00011, 0.00004, 1];
  const many = through(M, [[0, 0], [4000, 0], [4000, 3000], [0, 3000], [2000, 1500]]);
  sameMatrix(browser.solveHomography(many), PL.solveHomography(many), 1e-9);
  sameMatrix(browser.solveAffine(many.slice(0, 3)), PL.solveAffine(many.slice(0, 3)), 1e-9);
  const pts = [{ px: 0, py: 0, lat: 54.27, lng: -2.89 }, { px: 3000, py: 0, lat: 54.27, lng: -2.85 }, { px: 3000, py: 4000, lat: 54.25, lng: -2.85 }, { px: 0, py: 4000, lat: 54.25, lng: -2.891 }, { px: 1500, py: 2000, lat: 54.2601, lng: -2.87 }];
  const a = browser.fitPlan(pts), b = PL.fitPlan(pts);
  assert.equal(a.kind, b.kind);
  near(a.rms, b.rms, 1e-6);
  // The CSS matrix3d is column major, with the perspective row last.
  const css = browser.cssMatrix(M);
  assert.match(css, /^matrix3d\(/);
  const nums = css.slice(9, -1).split(",").map(Number);
  assert.equal(nums.length, 16);
  near(nums[3], M[6]);
  near(nums[12], M[2]);
  assert.match(browser.cssMatrix([2, 0, 5, 0, 2, 7, 0, 0, 1]), /^matrix\(2, 0, 0, 2, 5, 7\)$/);
  // British National Grid, as land.js converts it.
  const g1 = browser.bngToWgs84(345860, 484758), g2 = land.bngToWgs84(345860, 484758);
  near(g1.lat, g2.lat, 1e-9);
  near(g1.lng, g2.lng, 1e-9);
});

test("pins: parsing and the messages for bad ones", () => {
  const ok = [{ px: 10, py: 10, lat: 54.26, lng: -2.88 }, { px: 900, py: 10, lat: 54.26, lng: -2.86 }, { px: 450, py: 700, lat: 54.25, lng: -2.87 }];
  assert.equal(PL.parsePoints(JSON.stringify(ok), 1000, 800).length, 3);
  assert.throws(() => PL.parsePoints("not json", 1000, 800), /not valid JSON/);
  assert.throws(() => PL.parsePoints("{}", 1000, 800), /list/);
  assert.throws(() => PL.parsePoints(ok.slice(0, 2), 1000, 800), /at least three/);
  assert.throws(() => PL.parsePoints([...ok.slice(0, 2), { px: 1200, py: 10, lat: 54.25, lng: -2.87 }], 1000, 800), /Pin 3 is outside the image/);
  assert.throws(() => PL.parsePoints([...ok.slice(0, 2), { px: 5, py: 10, lat: 40, lng: -2.87 }], 1000, 800), /Pin 3 is not in Great Britain/);
  assert.throws(() => PL.parsePoints([...ok.slice(0, 2), { px: 5, lat: 54.2, lng: -2.87 }], 1000, 800), /Pin 3 needs px, py/);
  assert.throws(() => PL.parsePoints([...ok, { px: 10.4, py: 10.2, lat: 54.255, lng: -2.875 }], 1000, 800), /Pins 1 and 4 are on the same spot/);
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// A plan 2000 by 1500 pixels, north up, 0.5 m a pixel, near the Hall.
function planPins(shiftLast = 0) {
  const f = PL.localFrame([{ lat: 54.262, lng: -2.872 }]);
  return [[50, 50], [1950, 60], [1940, 1450], [60, 1440], [1000, 750]].map(([px, py], i) => {
    const ll = PL.fromLocal(f, (px - 1000) * 0.5 + (i === 4 ? shiftLast : 0), -(py - 750) * 0.5);
    return { px, py, lat: ll.lat, lng: ll.lng };
  });
}

// A real (tiny) PNG, different each time so uploads are never duplicates.
function png(tag) {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`plan ${tag}`)]).toString("base64");
}

let n = 0;
async function member(permissions) {
  n += 1;
  const email = `plans${n}@example.com`;
  const res = await H.call(admin, { method: "POST", query: { r: "users" }, cookie: owner, body: { name: `Plans ${n}`, email, password: "member-password-1", permissions } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return H.signIn(email, "member-password-1");
}

test("plans register: create, validation, derived fit, warnings", async () => {
  const base = { title: "Tenancy plan", drawing: "KE84-19-01", imageWidth: 2000, imageHeight: 1500, visible: true };
  const made = await api("item", { method: "POST", query: { reg: "plans" }, body: { ...base, controlPoints: JSON.stringify(planPins().slice(0, 3)) } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const rec = made.body.record;
  assert.match(rec.id, /^PN-/);
  assert.equal(rec.opacity, 0.6);
  assert.equal(JSON.parse(rec.controlPoints).length, 3);

  const item = await api("item", { query: { reg: "plans", id: rec.id } });
  assert.equal(item.body.record.transformKind, "affine");
  assert.equal(item.body.record.rmsMetres, null);
  assert.match(item.body.record.pinCheck, /No spare pins/);
  near(item.body.record.metresPerPixel, 0.5, 0.001);
  // No image yet.
  assert.equal(item.body.record._flag, "No image");

  // Validation through the generic route.
  const bad = async (body, re) => {
    const r = await api("item", { method: "POST", query: { reg: "plans" }, body: { ...base, ...body } });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, re);
  };
  await bad({ controlPoints: "[1,2" }, /not valid JSON/);
  await bad({ controlPoints: JSON.stringify(planPins().slice(0, 2)) }, /at least three/);
  await bad({ controlPoints: JSON.stringify([{ px: 10, py: 10, lat: 54.26, lng: -2.88 }, { px: 500, py: 500, lat: 54.25, lng: -2.87 }, { px: 1000, py: 1000, lat: 54.24, lng: -2.86 }]) }, /straight line on the image/);
  await bad({ imageWidth: 100, controlPoints: JSON.stringify(planPins().slice(0, 3)) }, /outside the image/);
  await bad({ title: "", controlPoints: JSON.stringify(planPins().slice(0, 3)) }, /Title is needed/);
  await bad({ opacity: 2, controlPoints: JSON.stringify(planPins().slice(0, 3)) }, /at most 1/);
  await bad({ document: "DOC-NOPE", controlPoints: JSON.stringify(planPins().slice(0, 3)) }, /not found/);

  // Five pins with one 60 m out: a warning naming it.
  const off = await api("item", { method: "PATCH", query: { reg: "plans", id: rec.id }, body: { controlPoints: JSON.stringify(planPins(60)) } });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  const again = (await api("item", { query: { reg: "plans", id: rec.id } })).body.record;
  assert.equal(again.transformKind, "projective");
  assert.ok(again.rmsMetres > 15, String(again.rmsMetres));
  assert.ok(again._warnings.some((w) => /Pin 5 is furthest out/.test(w)));
});

test("image upload, mapplans and planpoints", async () => {
  const made = await api("item", { method: "POST", query: { reg: "plans" }, body: { title: "Estate plan 2019", imageWidth: 2000, imageHeight: 1500, visible: true, controlPoints: JSON.stringify(planPins().slice(0, 3)) } });
  const id = made.body.record.id;
  const up = await api("docupload", { method: "POST", body: { filename: "tenancy-plan.png", dataBase64: png("a"), links: [`plans:${id}`], docType: "plan-map" } });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const doc = up.body.record;
  const linked = await api("item", { method: "PATCH", query: { reg: "plans", id }, body: { document: doc.id } });
  assert.equal(linked.status, 200, JSON.stringify(linked.body));

  // A PDF is not an image for the map.
  const pdf = await api("docupload", { method: "POST", body: { filename: "plan.pdf", dataBase64: Buffer.from("%PDF-1.4\n% x\n%%EOF").toString("base64"), links: [`plans:${id}`] } });
  assert.equal(pdf.status, 200, JSON.stringify(pdf.body));
  const wrong = await api("item", { method: "PATCH", query: { reg: "plans", id }, body: { document: pdf.body.record.id } });
  assert.equal(wrong.status, 400);
  assert.match(wrong.body.error, /JPEG or PNG/);

  const mp = await api("mapplans");
  assert.equal(mp.status, 200, JSON.stringify(mp.body));
  assert.equal(mp.body.canEdit, true);
  const p = mp.body.plans.find((x) => x.id === id);
  assert.equal(p.document, doc.id);
  assert.equal(p.kind, "affine");
  assert.equal(p.controlPoints.length, 3);
  assert.equal(p.corners.length, 4);
  assert.equal(p.visible, true);
  near(p.metresPerPixel, 0.5, 0.001);
  // The north-west corner is north and west of the south-east one.
  assert.ok(p.corners[0].lat > p.corners[2].lat && p.corners[0].lng < p.corners[2].lng);

  // The image itself comes from the documents route.
  const file = await api("docdownload", { query: { id: doc.id, inline: "1" } });
  assert.equal(file.status, 200);
  assert.equal(file.headers["content-type"], "image/png");

  // Saving pins after aligning.
  const saved = await api("planpoints", { method: "POST", body: { id, controlPoints: planPins() } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.plan.kind, "projective");
  assert.equal(saved.body.plan.controlPoints.length, 5);
  assert.ok(saved.body.plan.rmsMetres < 0.5);
  const rec = (await api("item", { query: { reg: "plans", id } })).body.record;
  assert.ok(rec.history.some((h) => /Pins/.test(h.detail || "")));
  const badPins = await api("planpoints", { method: "POST", body: { id, controlPoints: planPins().slice(0, 2) } });
  assert.equal(badPins.status, 400);
  assert.equal((await api("planpoints", { method: "POST", body: { id: "PN-NOPE", controlPoints: planPins() } })).status, 400);

  // Archived plans leave the map.
  await api("archive", { method: "POST", query: { reg: "plans", id }, body: { archived: true } });
  assert.ok(!(await api("mapplans")).body.plans.some((x) => x.id === id));
});

test("permissions: land view sees plans but cannot move pins; no land, nothing", async () => {
  const made = await api("item", { method: "POST", query: { reg: "plans" }, body: { title: "Viewers plan", imageWidth: 2000, imageHeight: 1500, controlPoints: JSON.stringify(planPins().slice(0, 4)) } });
  const id = made.body.record.id;
  const viewer = await member({ land: "view" });
  const mp = await H.estate("mapplans", { cookie: viewer });
  assert.equal(mp.status, 200, JSON.stringify(mp.body));
  assert.equal(mp.body.canEdit, false);
  assert.ok(mp.body.plans.some((x) => x.id === id));
  const refused = await H.estate("planpoints", { method: "POST", cookie: viewer, body: { id, controlPoints: planPins() } });
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /view this but not change it/);
  const patch = await H.estate("item", { method: "PATCH", query: { reg: "plans", id }, cookie: viewer, body: { opacity: 0.3 } });
  assert.equal(patch.status, 403);

  const editor = await member({ land: "edit" });
  const ok = await H.estate("planpoints", { method: "POST", cookie: editor, body: { id, controlPoints: planPins() } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));

  const lettings = await member({ lettings: "edit" });
  assert.equal((await H.estate("mapplans", { cookie: lettings })).status, 403);
});
