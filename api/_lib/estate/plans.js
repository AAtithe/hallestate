// Plan overlays: a scanned or photographed estate plan laid over the live map.
//
// One register, "plans": each plan's title, drawing number, surveyor and date,
// the image (a JPEG or PNG uploaded through the documents module and attached
// to the plan record), its size in pixels, and its pins. A pin ties one spot
// on the image (px, py, pixels from the top left) to where that spot really
// is (lat, lng). Three pins fix an affine fit (scale, rotation, shear); four
// or more fit a projective one, which also takes out the keystone of a photo
// taken at an angle. With more pins than the fit needs, each pin's residual
// (how far the fit puts it from where it was pinned) shows how good the
// georeference is.
//
// Routes:
//   GET  mapplans    every plan with what the map needs to draw it
//   POST planpoints  save a plan's pins after aligning them on the map
//
// The maths is plain least squares, exported for the tests; the browser
// (assets/js/estate-map.js) holds the same functions.

const core = require("./core");
const { store } = require("../store");

const REG = "plans";

// Mainland Britain and its islands, generously (the same box as the map).
const GB = { latMin: 49, latMax: 61, lngMin: -9, lngMax: 2 };
const MAX_PINS = 60;
const MAX_SIDE = 20000;
// A fit worse than this (root mean square, metres) is worth checking. A plan
// at 1:7500 drawn to half a millimetre is about 4 m; a hand-held photo of it
// rather more.
const RMS_WARN_METRES = 15;
const METRES_PER_DEGREE_LAT = 111320;
const IMAGE_TYPES = ["image/jpeg", "image/png"];

// --------------------------------------------------------------------------
// 3 by 3 matrices, flat arrays of nine numbers row by row
// --------------------------------------------------------------------------

function mul3(a, b) {
  var out = [];
  for (var r = 0; r < 3; r++) {
    for (var c = 0; c < 3; c++) out.push(a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c]);
  }
  return out;
}

function invert3(m) {
  var A = m[4] * m[8] - m[5] * m[7];
  var B = m[5] * m[6] - m[3] * m[8];
  var C = m[3] * m[7] - m[4] * m[6];
  var det = m[0] * A + m[1] * B + m[2] * C;
  if (!det || !isFinite(det)) return null;
  return [
    A / det, (m[2] * m[7] - m[1] * m[8]) / det, (m[1] * m[5] - m[2] * m[4]) / det,
    B / det, (m[0] * m[8] - m[2] * m[6]) / det, (m[2] * m[3] - m[0] * m[5]) / det,
    C / det, (m[1] * m[6] - m[0] * m[7]) / det, (m[0] * m[4] - m[1] * m[3]) / det,
  ];
}

// A point through a transform: x' = (a x + b y + c) / (g x + h y + i).
function applyH(H, x, y) {
  var w = H[6] * x + H[7] * y + H[8];
  return { x: (H[0] * x + H[1] * y + H[2]) / w, y: (H[3] * x + H[4] * y + H[5]) / w };
}

// Hartley's normalisation: move the points' centre to the origin and scale
// them so their mean distance from it is root 2. Without it the equations
// mix pixel counts in the thousands with ones and lose precision.
function normaliser(pts) {
  var n = pts.length, mx = 0, my = 0, d = 0;
  pts.forEach(function (p) { mx += p[0] / n; my += p[1] / n; });
  pts.forEach(function (p) { d += Math.hypot(p[0] - mx, p[1] - my) / n; });
  var s = d > 0 ? Math.SQRT2 / d : 1;
  return [s, 0, -s * mx, 0, s, -s * my, 0, 0, 1];
}

// Gaussian elimination with partial pivoting. Null when (nearly) singular.
function solveLinear(M, b) {
  var n = b.length;
  var a = M.map(function (row, i) { return row.slice().concat([b[i]]); });
  for (var col = 0; col < n; col++) {
    var piv = col;
    for (var r = col + 1; r < n; r++) if (Math.abs(a[r][col]) > Math.abs(a[piv][col])) piv = r;
    if (Math.abs(a[piv][col]) < 1e-12) return null;
    var tmp = a[col]; a[col] = a[piv]; a[piv] = tmp;
    for (var r2 = col + 1; r2 < n; r2++) {
      var f = a[r2][col] / a[col][col];
      for (var k = col; k <= n; k++) a[r2][k] -= f * a[col][k];
    }
  }
  var x = new Array(n);
  for (var i = n - 1; i >= 0; i--) {
    var s = a[i][n];
    for (var j = i + 1; j < n; j++) s -= a[i][j] * x[j];
    x[i] = s / a[i][i];
  }
  return x;
}

// Eigenvalues and eigenvectors of a symmetric matrix by cyclic Jacobi
// rotations (Numerical Recipes, section 11.1). Vectors are the columns of v.
function jacobiEigen(S) {
  var n = S.length;
  var a = S.map(function (row) { return row.slice(); });
  var v = [];
  for (var i = 0; i < n; i++) { v.push([]); for (var j = 0; j < n; j++) v[i].push(i === j ? 1 : 0); }
  for (var sweep = 0; sweep < 100; sweep++) {
    var off = 0, diag = 0;
    for (var p = 0; p < n; p++) {
      diag += a[p][p] * a[p][p];
      for (var q = p + 1; q < n; q++) off += a[p][q] * a[p][q];
    }
    if (off <= 1e-30 * (diag || 1)) break;
    for (var p2 = 0; p2 < n; p2++) {
      for (var q2 = p2 + 1; q2 < n; q2++) {
        if (a[p2][q2] === 0) continue;
        var theta = (a[q2][q2] - a[p2][p2]) / (2 * a[p2][q2]);
        var t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        var c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (var k = 0; k < n; k++) {
          var akp = a[k][p2], akq = a[k][q2];
          a[k][p2] = c * akp - s * akq;
          a[k][q2] = s * akp + c * akq;
        }
        for (var k2 = 0; k2 < n; k2++) {
          var apk = a[p2][k2], aqk = a[q2][k2];
          a[p2][k2] = c * apk - s * aqk;
          a[q2][k2] = s * apk + c * aqk;
        }
        for (var k3 = 0; k3 < n; k3++) {
          var vkp = v[k3][p2], vkq = v[k3][q2];
          v[k3][p2] = c * vkp - s * vkq;
          v[k3][q2] = s * vkp + c * vkq;
        }
      }
    }
  }
  return { values: a.map(function (row, i) { return row[i]; }), vectors: v };
}

// pairs: [[x, y, X, Y], ...], from (x, y) to (X, Y).
function split(pairs) {
  return {
    src: pairs.map(function (p) { return [p[0], p[1]]; }),
    dst: pairs.map(function (p) { return [p[2], p[3]]; }),
  };
}

// How spread out points are: the smaller eigenvalue of their covariance after
// normalisation (2 for a perfect spread, 0 for points on one line).
function spread(pts) {
  if (pts.length < 3) return 0;
  var T = normaliser(pts), sxx = 0, syy = 0, sxy = 0, n = pts.length;
  pts.forEach(function (p) {
    var q = applyH(T, p[0], p[1]);
    sxx += (q.x * q.x) / n; syy += (q.y * q.y) / n; sxy += (q.x * q.y) / n;
  });
  var tr = sxx + syy, det = sxx * syy - sxy * sxy;
  return tr / 2 - Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
}

// Least squares affine fit (six unknowns, at least three pairs; exact for
// three). Returns the 3 by 3 matrix, or null for pins in a line.
function solveAffine(pairs) {
  if (!pairs || pairs.length < 3) return null;
  var sd = split(pairs);
  var T1 = normaliser(sd.src), T2 = normaliser(sd.dst);
  var N = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], rx = [0, 0, 0], ry = [0, 0, 0];
  pairs.forEach(function (p) {
    var a = applyH(T1, p[0], p[1]), b = applyH(T2, p[2], p[3]);
    var row = [a.x, a.y, 1];
    for (var i = 0; i < 3; i++) {
      for (var j = 0; j < 3; j++) N[i][j] += row[i] * row[j];
      rx[i] += row[i] * b.x;
      ry[i] += row[i] * b.y;
    }
  });
  var abc = solveLinear(N, rx), def = solveLinear(N, ry);
  if (!abc || !def) return null;
  var T2i = invert3(T2);
  var H = mul3(T2i, mul3([abc[0], abc[1], abc[2], def[0], def[1], def[2], 0, 0, 1], T1));
  return finite(H) ? H : null;
}

// Projective fit by the direct linear transform (Hartley and Zisserman,
// "Multiple View Geometry", algorithm 4.2): each pair gives two equations in
// the nine entries of H; the least squares answer is the eigenvector of
// A'A with the smallest eigenvalue. Exact for four pairs. Null when the pins
// do not pin the plan down (three in a line, say).
function solveHomography(pairs) {
  if (!pairs || pairs.length < 4) return null;
  var sd = split(pairs);
  var T1 = normaliser(sd.src), T2 = normaliser(sd.dst);
  var M = [];
  for (var i = 0; i < 9; i++) M.push([0, 0, 0, 0, 0, 0, 0, 0, 0]);
  function add(row) {
    for (var r = 0; r < 9; r++) for (var c = 0; c < 9; c++) M[r][c] += row[r] * row[c];
  }
  pairs.forEach(function (p) {
    var a = applyH(T1, p[0], p[1]), b = applyH(T2, p[2], p[3]);
    add([-a.x, -a.y, -1, 0, 0, 0, b.x * a.x, b.x * a.y, b.x]);
    add([0, 0, 0, -a.x, -a.y, -1, b.y * a.x, b.y * a.y, b.y]);
  });
  var e = jacobiEigen(M);
  var order = e.values.map(function (v, k) { return k; }).sort(function (x, y) { return e.values[x] - e.values[y]; });
  var largest = e.values[order[8]];
  // A second (near) zero eigenvalue: more than one answer fits.
  if (!(largest > 0) || e.values[order[1]] < 1e-10 * largest) return null;
  var h = e.vectors.map(function (row) { return row[order[0]]; });
  var H = mul3(invert3(T2), mul3(h, T1));
  var scale = Math.abs(H[8]) > 1e-12 ? H[8] : Math.hypot.apply(null, H);
  H = H.map(function (x) { return x / scale; });
  return finite(H) ? H : null;
}

function finite(H) {
  return H.every(function (x) { return isFinite(x); });
}

// Affine for three pairs, projective for four or more.
function solvePairs(pairs) {
  return pairs.length >= 4 ? solveHomography(pairs) : solveAffine(pairs);
}

// Distance from where the transform puts each source point to its target.
function residuals(H, pairs) {
  return pairs.map(function (p) {
    var q = applyH(H, p[0], p[1]);
    return Math.hypot(q.x - p[2], q.y - p[3]);
  });
}

// A flat frame in metres around the pins' middle (east, north). At estate
// scale the error against a proper projection is far below a pin's.
function localFrame(points) {
  var lat0 = 0, lng0 = 0;
  points.forEach(function (p) { lat0 += p.lat / points.length; lng0 += p.lng / points.length; });
  return { lat0: lat0, lng0: lng0, k: METRES_PER_DEGREE_LAT, cos: Math.cos((lat0 * Math.PI) / 180) };
}
function toLocal(f, lat, lng) {
  return [(lng - f.lng0) * f.k * f.cos, (lat - f.lat0) * f.k];
}
function fromLocal(f, x, y) {
  return { lat: f.lat0 + y / f.k, lng: f.lng0 + x / (f.k * f.cos) };
}

// The plan's fit from image pixels to metres on the ground, with each pin's
// residual. check is false when there are no spare pins to check against.
function fitPlan(points) {
  if (!points || points.length < 3) return null;
  var frame = localFrame(points);
  var pairs = points.map(function (p) { return [p.px, p.py].concat(toLocal(frame, p.lat, p.lng)); });
  var kind = points.length >= 4 ? "projective" : "affine";
  var H = solvePairs(pairs);
  if (!H) return null;
  var res = residuals(H, pairs);
  var rms = Math.sqrt(res.reduce(function (s, r) { return s + r * r; }, 0) / res.length);
  return { kind: kind, H: H, frame: frame, residuals: res, rms: rms, check: points.length > (kind === "affine" ? 3 : 4) };
}

// --------------------------------------------------------------------------
// Reading pins
// --------------------------------------------------------------------------

const r2 = (v) => Math.round(v * 100) / 100;
const r7 = (v) => Math.round(v * 1e7) / 1e7;

// Text (JSON) or an array to a tidy list of pins; throws a plain message.
function parsePoints(value, width, height) {
  let list = value;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      core.fail("The pins are not valid JSON. They need to be a list like [{\"px\": 10, \"py\": 20, \"lat\": 54.25, \"lng\": -2.87}, ...].");
    }
  }
  if (!Array.isArray(list)) core.fail("The pins need to be a list of {px, py, lat, lng}.");
  if (list.length < 3) core.fail("A plan needs at least three pins to place it on the map.");
  if (list.length > MAX_PINS) core.fail(`A plan can have at most ${MAX_PINS} pins.`);
  const out = list.map((p, i) => {
    const n = i + 1;
    if (!p || typeof p !== "object") core.fail(`Pin ${n} is not a {px, py, lat, lng} entry.`);
    const px = Number(p.px), py = Number(p.py), lat = Number(p.lat), lng = Number(p.lng);
    if (![px, py, lat, lng].every(Number.isFinite) || [p.px, p.py, p.lat, p.lng].some((v) => v === null || v === "" || v === undefined)) {
      core.fail(`Pin ${n} needs px, py, lat and lng as numbers.`);
    }
    if (px < 0 || py < 0 || (width && px > width) || (height && py > height)) core.fail(`Pin ${n} is outside the image (${width} by ${height} pixels).`);
    if (lat < GB.latMin || lat > GB.latMax || lng < GB.lngMin || lng > GB.lngMax) core.fail(`Pin ${n} is not in Great Britain. Latitude must be 49 to 61 and longitude -9 to 2.`);
    return { px: r2(px), py: r2(py), lat: r7(lat), lng: r7(lng) };
  });
  for (let i = 0; i < out.length; i++) {
    for (let j = i + 1; j < out.length; j++) {
      if (Math.abs(out[i].px - out[j].px) < 1 && Math.abs(out[i].py - out[j].py) < 1) core.fail(`Pins ${i + 1} and ${j + 1} are on the same spot of the image.`);
    }
  }
  return out;
}

// The image corners through a fit: all on the same side of the vanishing
// line, or the pins fold the plan over itself.
function folds(H, width, height) {
  const ws = [[0, 0], [width, 0], [width, height], [0, height]].map((c) => H[6] * c[0] + H[7] * c[1] + H[8]);
  return !(ws.every((w) => w > 0) || ws.every((w) => w < 0));
}

// Checks the pins fit together: spread out, not folding the plan.
function checkFit(points, width, height) {
  if (spread(points.map((p) => [p.px, p.py])) < 1e-3) core.fail("The pins are in a straight line on the image. Spread them around the plan, near the corners.");
  const frame = localFrame(points);
  if (spread(points.map((p) => toLocal(frame, p.lat, p.lng))) < 1e-3) core.fail("The pins are in a straight line on the map. Spread them around the plan, near the corners.");
  const fit = fitPlan(points);
  if (!fit) core.fail("These pins do not fix the plan in place. Move one so no three are in a line.");
  if (fit.kind === "projective" && folds(fit.H, width, height)) core.fail("These pins fold the plan over itself. Check each pin is on the matching spot.");
  return fit;
}

// --------------------------------------------------------------------------
// The register
// --------------------------------------------------------------------------

function validate(rec) {
  if (!rec.imageWidth || !rec.imageHeight) core.fail("The image width and height in pixels are needed.");
  if (!Number.isInteger(rec.imageWidth) || !Number.isInteger(rec.imageHeight)) core.fail("The image width and height must be whole pixels.");
  const pts = parsePoints(rec.controlPoints, rec.imageWidth, rec.imageHeight);
  checkFit(pts, rec.imageWidth, rec.imageHeight);
  rec.controlPoints = JSON.stringify(pts);
  if (rec.opacity === null || rec.opacity === undefined) rec.opacity = 0.6;
}

// The image must be an uploaded JPEG or PNG the documents module holds.
async function validateAsync(rec, ctx) {
  if (!rec.document || !ctx.registers.docs) return;
  const doc = (await ctx.load("docs")).find((d) => d.id === rec.document);
  if (!doc) core.fail(`Document ${rec.document} was not found.`);
  if (!IMAGE_TYPES.includes(doc.contentType)) core.fail("The plan image must be a JPEG or PNG.");
}

function pointsOf(rec) {
  try {
    return parsePoints(rec.controlPoints, rec.imageWidth, rec.imageHeight);
  } catch {
    return null;
  }
}

// Kind of fit, error and per-pin residuals, and where the image corners land.
function planFit(rec) {
  const pts = pointsOf(rec);
  const fit = pts && fitPlan(pts);
  if (!fit) return null;
  const W = rec.imageWidth, Hh = rec.imageHeight;
  const corners = [[0, 0], [W, 0], [W, Hh], [0, Hh]].map((c) => {
    const m = applyH(fit.H, c[0], c[1]);
    const ll = fromLocal(fit.frame, m.x, m.y);
    return { lat: r7(ll.lat), lng: r7(ll.lng) };
  });
  // Ground metres per image pixel at the middle of the image.
  const a = applyH(fit.H, W / 2, Hh / 2), b = applyH(fit.H, W / 2 + 1, Hh / 2), c = applyH(fit.H, W / 2, Hh / 2 + 1);
  const mpp = (Math.hypot(b.x - a.x, b.y - a.y) + Math.hypot(c.x - a.x, c.y - a.y)) / 2;
  return {
    points: pts,
    kind: fit.kind,
    rms: r2(fit.rms),
    check: fit.check,
    residuals: fit.residuals.map(r2),
    corners,
    metresPerPixel: Math.round(mpp * 1000) / 1000,
  };
}

function derivePlan(rec) {
  const f = planFit(rec);
  if (!f) return { _warnings: ["The pins could not be read, so the plan is not on the map."], _flag: "Not placed" };
  const out = {
    transformKind: f.kind,
    rmsMetres: f.check ? f.rms : null,
    pinCheck: f.check
      ? f.residuals.map((r, i) => `Pin ${i + 1}: ${r} m`).join("\n")
      : `No spare pins to check against yet. Add ${f.kind === "affine" ? "a fourth and fifth" : "a fifth"} pin to see how well the plan fits.`,
    metresPerPixel: f.metresPerPixel,
  };
  const warnings = [];
  if (f.check && f.rms > RMS_WARN_METRES) {
    const worst = f.residuals.indexOf(Math.max.apply(null, f.residuals)) + 1;
    warnings.push(`The pins disagree by ${f.rms} m on average (root mean square), more than ${RMS_WARN_METRES} m. Pin ${worst} is furthest out; check it is on the matching spot.`);
  }
  if (!rec.document) warnings.push("No image is attached, so there is nothing to show on the map.");
  if (warnings.length) {
    out._warnings = warnings;
    out._flag = rec.document ? "Check pins" : "No image";
  }
  return out;
}

const plans = {
  name: REG,
  label: "Plans",
  singular: "Plan",
  prefix: "PN",
  tab: false,
  help: "Scanned or photographed estate plans laid over the map. Add and align them from the map.",
  columns: ["drawing", "planDate", "transformKind", "rmsMetres"],
  title: (r) => r.title,
  fields: [
    { key: "title", label: "Title", type: "text", required: true, group: "Plan", placeholder: "Tenancy plan" },
    { key: "drawing", label: "Drawing number", type: "text", group: "Plan", placeholder: "KE84-19-01" },
    { key: "surveyor", label: "Drawn by", type: "text", group: "Plan", placeholder: "Land agent or surveyor" },
    { key: "planDate", label: "Plan date", type: "date", group: "Plan" },
    { key: "document", label: "Image", type: "ref", ref: "docs", group: "Image", help: "A JPEG or PNG in the documents library, attached to this plan." },
    { key: "imageWidth", label: "Image width (pixels)", type: "number", min: 1, max: MAX_SIDE, required: true, group: "Image" },
    { key: "imageHeight", label: "Image height (pixels)", type: "number", min: 1, max: MAX_SIDE, required: true, group: "Image" },
    { key: "controlPoints", label: "Pins", type: "textarea", max: 20000, required: true, group: "Image", hideOnRecord: true, help: "JSON list of {px, py, lat, lng}: a spot on the image in pixels from the top left, and where it is. Easier with Align plan on the map." },
    { key: "opacity", label: "Opacity", type: "number", min: 0, max: 1, group: "Display", help: "0 is invisible, 1 hides the map underneath. 0.6 if left blank." },
    { key: "visible", label: "Shown on the map", type: "bool", group: "Display" },
    { key: "transformKind", label: "Fit", type: "text", computed: true },
    { key: "rmsMetres", label: "Pin error (m)", type: "number", computed: true },
    { key: "pinCheck", label: "Pin check", type: "textarea", computed: true },
    { key: "metresPerPixel", label: "Metres per pixel", type: "number", computed: true },
    { key: "remarks", label: "Notes", type: "textarea", group: "Records" },
  ],
  derive: derivePlan,
  validate,
  validateAsync,
};

// --------------------------------------------------------------------------
// Routes
// --------------------------------------------------------------------------

function canChange(user) {
  return require("../permissions").canRoute(user, "POST", "POST planpoints", "plans");
}

function mapEntry(rec) {
  const f = planFit(rec);
  if (!f) return null;
  return {
    id: rec.id,
    title: rec.title,
    drawing: rec.drawing || null,
    surveyor: rec.surveyor || null,
    planDate: rec.planDate || null,
    document: rec.document || null,
    imageWidth: rec.imageWidth,
    imageHeight: rec.imageHeight,
    opacity: typeof rec.opacity === "number" ? rec.opacity : 0.6,
    visible: Boolean(rec.visible),
    controlPoints: f.points,
    kind: f.kind,
    rmsMetres: f.check ? f.rms : null,
    residuals: f.residuals,
    corners: f.corners,
    metresPerPixel: f.metresPerPixel,
  };
}

// Every plan not archived; "visible" says which the map turns on at first.
async function mapPlans({ user, ctx }) {
  const list = (await ctx.load(REG)).filter((r) => !r.archived);
  const out = list.map(mapEntry).filter(Boolean);
  out.sort((a, b) => String(a.title).localeCompare(String(b.title), "en", { numeric: true }));
  return { plans: out, canEdit: canChange(user) };
}

async function planPoints({ user, body, ctx }) {
  const E = require("./index");
  const reg = E.REGISTERS[REG];
  const rec = await store.get(E.collection(REG), String(body.id || ""));
  if (!rec || rec.archived) core.fail("Plan not found.");
  const pts = Array.isArray(body.controlPoints) ? JSON.stringify(body.controlPoints) : body.controlPoints;
  const next = core.update(reg, rec, { controlPoints: pts }, user.email, { ctx });
  if (next.updatedAt !== rec.updatedAt) await store.put(E.collection(REG), next);
  ctx.forget(REG);
  return { plan: mapEntry(next) };
}

module.exports = {
  area: "estate",
  registers: [plans],
  routes: {
    "GET mapplans": mapPlans,
    "POST planpoints": planPoints,
  },
  // For tests.
  RMS_WARN_METRES,
  mul3,
  invert3,
  applyH,
  solveLinear,
  jacobiEigen,
  solveAffine,
  solveHomography,
  solvePairs,
  residuals,
  spread,
  fitPlan,
  localFrame,
  toLocal,
  fromLocal,
  parsePoints,
  planFit,
};
