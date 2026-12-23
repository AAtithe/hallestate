// Estate map: /admin/#/map
//
// A small slippy map drawn from OpenStreetMap raster tiles, with no map
// library. The page's security policy allows images from tile.openstreetmap.org
// and styles set on elements from script, which is all this needs.
//
// Layers, from the bottom: tiles (img), plan overlays (one img per plan,
// see below), land parcels (one SVG), property boundaries (one SVG), pins
// (div per property), the drawing layer (one SVG: a parcel being drawn or
// reshaped, or a plan's pins while aligning it), then the controls and the
// attribution.
//
// Plan overlays come from the plans module (api/_lib/estate/plans.js). The
// image is fetched from the documents route as a Blob and shown through an
// object URL, placed with a CSS transform fitted on every redraw from the
// plan's pins (image pixels to where each pin is on screen). The overlay
// never takes the pointer, so parcels can be clicked and traced over it.
//
// Land parcels come from the land module (api/_lib/estate/land.js) in the
// same mapdata call. They are coloured by one of four land layers (land use,
// holdings, grants, woodland) independently of what colours the pins. A
// click that is not a drag is hit-tested against the parcels here, so a
// parcel never blocks dragging the map.
//
// OSM tile policy, which this follows: attribution is always visible; only
// tiles in the viewport plus a one-tile margin are requested; the browser's
// own cache is used (no cache-busting); the request carries the page origin as
// Referer (the site's same-origin policy would otherwise strip it).
(function () {
  "use strict";

  // ------------------------------------------------------------------------
  // Web Mercator maths (the same formulas as api/_lib/estate/map.js)
  // ------------------------------------------------------------------------
  //
  // At zoom z the world is 2^z by 2^z tiles of 256 pixels. These give
  // fractional tile coordinates; times 256 gives "world pixels" at that zoom.
  // x grows eastward from longitude -180, y grows southward from the
  // Mercator cut-off at about 85.05 degrees north.

  var TILE = 256;
  var MAX_LAT = 85.0511287798;

  function lngToTileX(lng, z) {
    return ((lng + 180) / 360) * Math.pow(2, z);
  }
  function latToTileY(lat, z) {
    // y = ln(tan(lat) + sec(lat)) runs from -pi to pi over the map; rescale
    // to 0..1 with north at the top.
    var c = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
    var rad = (c * Math.PI) / 180;
    return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * Math.pow(2, z);
  }
  function tileXToLng(x, z) {
    return (x / Math.pow(2, z)) * 360 - 180;
  }
  function tileYToLat(y, z) {
    // Inverse Mercator: lat = atan(sinh(y')).
    var m = Math.PI * (1 - (2 * y) / Math.pow(2, z));
    return (Math.atan(Math.sinh(m)) * 180) / Math.PI;
  }

  // ------------------------------------------------------------------------
  // Parcel geometry helpers (rings are [lat, lng] points, not closed)
  // ------------------------------------------------------------------------

  // Even-odd ray casting over every ring, so a point in a hole is outside.
  // Planar on lat/lng, which is fine at field scale.
  function pointInRings(lat, lng, rings) {
    var inside = false;
    (rings || []).forEach(function (ring) {
      for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        var yi = ring[i][0], xi = ring[i][1], yj = ring[j][0], xj = ring[j][1];
        if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
      }
    });
    return inside;
  }

  // Hectares of one ring on the sphere: the same formula as the server
  // (api/_lib/estate/land.js ringArea), for the estimate shown while drawing.
  function ringHectares(ring) {
    var R = 6378137, n = ring.length, total = 0;
    if (n < 3) return 0;
    for (var i = 0; i < n; i++) {
      var lo = ring[i], mid = ring[(i + 1) % n], up = ring[(i + 2) % n];
      total += ((up[1] - lo[1]) * Math.PI / 180) * Math.sin((mid[0] * Math.PI) / 180);
    }
    return Math.abs((total * R * R) / 2) / 10000;
  }

  // Draft rings back to GeoJSON: [lng, lat], each ring closed, grouped into
  // a Polygon or a MultiPolygon by ringsPerPolygon (outer ring then holes).
  function ringsToGeometry(rings, ringsPerPolygon) {
    var groups = ringsPerPolygon && ringsPerPolygon.length ? ringsPerPolygon : [rings.length];
    var polys = [], k = 0;
    groups.forEach(function (count) {
      var poly = [];
      for (var i = 0; i < count; i++, k++) {
        var ring = rings[k].map(function (pt) { return [Math.round(pt[1] * 1e7) / 1e7, Math.round(pt[0] * 1e7) / 1e7]; });
        if (ring.length) ring.push([ring[0][0], ring[0][1]]);
        poly.push(ring);
      }
      polys.push(poly);
    });
    return polys.length === 1 ? { type: "Polygon", coordinates: polys[0] } : { type: "MultiPolygon", coordinates: polys };
  }

  function bboxOf(rings) {
    var b = null;
    (rings || []).forEach(function (ring) {
      ring.forEach(function (pt) {
        if (!b) b = [pt[0], pt[1], pt[0], pt[1]];
        else { b[0] = Math.min(b[0], pt[0]); b[1] = Math.min(b[1], pt[1]); b[2] = Math.max(b[2], pt[0]); b[3] = Math.max(b[3], pt[1]); }
      });
    });
    return b;
  }


  // ------------------------------------------------------------------------
  // Plan overlays: fitting a plan image to the map
  // ------------------------------------------------------------------------
  //
  // The same functions as api/_lib/estate/plans.js (the tests check they
  // agree). A transform is a 3 by 3 matrix, a flat array of nine numbers row
  // by row, taking image pixels to somewhere else: screen pixels to draw the
  // image, or metres on the ground to measure how well the pins agree.

  var METRES_PER_DEGREE_LAT = 111320;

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

  // A transform as CSS for an element whose transform origin is its top
  // left corner: matrix() when affine, otherwise matrix3d(), which is column
  // major with the perspective row (g, h, i) in the fourth row.
  function cssMatrix(M) {
    if (M[6] === 0 && M[7] === 0 && M[8] === 1) return "matrix(" + [M[0], M[3], M[1], M[4], M[2], M[5]].join(", ") + ")";
    return "matrix3d(" + [M[0], M[3], 0, M[6], M[1], M[4], 0, M[7], 0, 0, 1, 0, M[2], M[5], 0, M[8]].join(",") + ")";
  }

  // British National Grid eastings and northings to WGS84, ported from
  // api/_lib/estate/land.js (Ordnance Survey's inverse transverse Mercator
  // on Airy 1830, then a Helmert shift to WGS84; good to a few metres).
  var BNG = {
    airy: { a: 6377563.396, b: 6356256.909 },
    grs80: { a: 6378137, b: 6356752.314245 },
    F0: 0.9996012717, lat0: (49 * Math.PI) / 180, lng0: (-2 * Math.PI) / 180, E0: 400000, N0: -100000,
    helmert: { tx: 446.448, ty: -125.157, tz: 542.06, s: -20.4894, rx: 0.1502, ry: 0.247, rz: 0.8421 },
  };
  function meridionalArc(lat, b, F0, n) {
    var d = lat - BNG.lat0, s = lat + BNG.lat0;
    return b * F0 * (
      (1 + n + (5 / 4) * n * n + (5 / 4) * n * n * n) * d -
      (3 * n + 3 * n * n + (21 / 8) * n * n * n) * Math.sin(d) * Math.cos(s) +
      ((15 / 8) * n * n + (15 / 8) * n * n * n) * Math.sin(2 * d) * Math.cos(2 * s) -
      (35 / 24) * n * n * n * Math.sin(3 * d) * Math.cos(3 * s)
    );
  }
  function bngToOsgb36(E, N) {
    var a = BNG.airy.a, b = BNG.airy.b, F0 = BNG.F0;
    var e2 = 1 - (b * b) / (a * a), n = (a - b) / (a + b);
    var lat = (N - BNG.N0) / (a * F0) + BNG.lat0;
    var M = meridionalArc(lat, b, F0, n);
    for (var i = 0; i < 20 && Math.abs(N - BNG.N0 - M) >= 0.00001; i++) {
      lat += (N - BNG.N0 - M) / (a * F0);
      M = meridionalArc(lat, b, F0, n);
    }
    var sin = Math.sin(lat);
    var nu = (a * F0) / Math.sqrt(1 - e2 * sin * sin);
    var rho = (a * F0 * (1 - e2)) / Math.pow(1 - e2 * sin * sin, 1.5);
    var eta2 = nu / rho - 1;
    var t = Math.tan(lat), t2 = t * t, t4 = t2 * t2, t6 = t4 * t2;
    var sec = 1 / Math.cos(lat);
    var VII = t / (2 * rho * nu);
    var VIII = (t / (24 * rho * Math.pow(nu, 3))) * (5 + 3 * t2 + eta2 - 9 * t2 * eta2);
    var IX = (t / (720 * rho * Math.pow(nu, 5))) * (61 + 90 * t2 + 45 * t4);
    var X = sec / nu;
    var XI = (sec / (6 * Math.pow(nu, 3))) * (nu / rho + 2 * t2);
    var XII = (sec / (120 * Math.pow(nu, 5))) * (5 + 28 * t2 + 24 * t4);
    var XIIA = (sec / (5040 * Math.pow(nu, 7))) * (61 + 662 * t2 + 1320 * t4 + 720 * t6);
    var dE = E - BNG.E0;
    var outLat = lat - VII * Math.pow(dE, 2) + VIII * Math.pow(dE, 4) - IX * Math.pow(dE, 6);
    var outLng = BNG.lng0 + X * dE - XI * Math.pow(dE, 3) + XII * Math.pow(dE, 5) - XIIA * Math.pow(dE, 7);
    return { lat: (outLat * 180) / Math.PI, lng: (outLng * 180) / Math.PI };
  }
  function bngToWgs84(E, N) {
    var o = bngToOsgb36(E, N);
    // To earth-centred cartesian on Airy, Helmert shift, back on GRS80.
    var ell = BNG.airy, e2 = 1 - (ell.b * ell.b) / (ell.a * ell.a);
    var la = (o.lat * Math.PI) / 180, lo = (o.lng * Math.PI) / 180;
    var nu = ell.a / Math.sqrt(1 - e2 * Math.pow(Math.sin(la), 2));
    var x = nu * Math.cos(la) * Math.cos(lo), y = nu * Math.cos(la) * Math.sin(lo), z = (1 - e2) * nu * Math.sin(la);
    var hp = BNG.helmert, s = hp.s / 1e6;
    function sec(v) { return ((v / 3600) * Math.PI) / 180; }
    var rx = sec(hp.rx), ry = sec(hp.ry), rz = sec(hp.rz);
    var X2 = hp.tx + (1 + s) * x - rz * y + ry * z;
    var Y2 = hp.ty + rz * x + (1 + s) * y - rx * z;
    var Z2 = hp.tz - ry * x + rx * y + (1 + s) * z;
    var g = BNG.grs80, e22 = 1 - (g.b * g.b) / (g.a * g.a);
    var p = Math.hypot(X2, Y2);
    var lat = Math.atan2(Z2, p * (1 - e22));
    for (var i = 0; i < 10; i++) {
      var nu2 = g.a / Math.sqrt(1 - e22 * Math.pow(Math.sin(lat), 2));
      lat = Math.atan2(Z2 + e22 * nu2 * Math.sin(lat), p);
    }
    return { lat: (lat * 180) / Math.PI, lng: (Math.atan2(Y2, X2) * 180) / Math.PI };
  }

  // ------------------------------------------------------------------------
  // Drawing and measuring helpers
  // ------------------------------------------------------------------------

  // Douglas-Peucker on a flat list [x0, y0, x1, y1, ...] in pixels: keeps
  // the corners that matter at this zoom and drops those within tol pixels
  // of the line between their neighbours. Iterative (no recursion limit).
  // A ring keeps at least its first, middle and last points so a small field
  // never collapses to a line.
  function simplify(flat, tol) {
    var n = flat.length / 2;
    if (n <= 4 || !(tol > 0)) return flat.slice();
    var keep = new Uint8Array(n);
    keep[0] = keep[n - 1] = keep[n >> 1] = 1;
    var stack = [0, n >> 1, n >> 1, n - 1];
    var t2 = tol * tol;
    while (stack.length) {
      var last = stack.pop(), first = stack.pop();
      var ax = flat[first * 2], ay = flat[first * 2 + 1], bx = flat[last * 2], by = flat[last * 2 + 1];
      var dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy, worst = 0, at = -1;
      for (var i = first + 1; i < last; i++) {
        var px = flat[i * 2] - ax, py = flat[i * 2 + 1] - ay, d2;
        if (len2 === 0) d2 = px * px + py * py;
        else {
          var c = (px * dy - py * dx);
          d2 = (c * c) / len2;
        }
        if (d2 > worst) { worst = d2; at = i; }
      }
      if (at >= 0 && worst > t2) {
        keep[at] = 1;
        stack.push(first, at, at, last);
      }
    }
    var out = [];
    for (var k = 0; k < n; k++) if (keep[k]) out.push(flat[k * 2], flat[k * 2 + 1]);
    return out;
  }

  // Great circle distance in metres (haversine, mean earth radius).
  function metresBetween(a, b) {
    var R = 6371008.8, rad = Math.PI / 180;
    var dLat = (b[0] - a[0]) * rad, dLng = (b[1] - a[1]) * rad;
    var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }
  function pathMetres(pts, closed) {
    var total = 0;
    for (var i = 1; i < pts.length; i++) total += metresBetween(pts[i - 1], pts[i]);
    if (closed && pts.length > 2) total += metresBetween(pts[pts.length - 1], pts[0]);
    return total;
  }

  // Ground metres per screen pixel at a latitude and (fractional) zoom.
  function metresPerPixel(lat, z) {
    return (40075016.686 * Math.cos((lat * Math.PI) / 180)) / (TILE * Math.pow(2, z));
  }

  // The longest round length (1, 2 or 5 times a power of ten) in metres that
  // fits in maxPx pixels, and its width on screen.
  function niceScale(mpp, maxPx) {
    var max = mpp * maxPx;
    var p = Math.pow(10, Math.floor(Math.log10(max)));
    var m = max / p >= 5 ? 5 : max / p >= 2 ? 2 : 1;
    var metres = m * p;
    return { metres: metres, px: metres / mpp, text: metres >= 1000 ? metres / 1000 + " km" : metres + " m" };
  }

  // A distance or area as the estate office writes them.
  function distanceText(m) {
    return m >= 1000 ? (m / 1000).toLocaleString("en-GB", { maximumFractionDigits: 2 }) + " km" : Math.round(m).toLocaleString("en-GB") + " m";
  }

  var P = {
    TILE: TILE, lngToTileX: lngToTileX, latToTileY: latToTileY, tileXToLng: tileXToLng, tileYToLat: tileYToLat,
    pointInRings: pointInRings, ringHectares: ringHectares, ringsToGeometry: ringsToGeometry, bboxOf: bboxOf,
    applyH: applyH, invert3: invert3, solveAffine: solveAffine, solveHomography: solveHomography, solvePairs: solvePairs,
    residuals: residuals, fitPlan: fitPlan, cssMatrix: cssMatrix, bngToWgs84: bngToWgs84,
    simplify: simplify, metresBetween: metresBetween, pathMetres: pathMetres, metresPerPixel: metresPerPixel, niceScale: niceScale, distanceText: distanceText,
  };

  // Under Node (tests) only the maths is wanted.
  if (typeof module !== "undefined" && module.exports) {
    module.exports = P;
    return;
  }


  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  var h = A.h;
  var SVG = "http://www.w3.org/2000/svg";

  // The view may zoom past the tiles' own maximum; the last tiles are then
  // scaled up, which is useful for tracing a plan closely.
  var MIN_Z = 10;
  var MAX_Z = 20;
  var OSM = {
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    maxZoom: 19,
    credit: function () {
      return h("span", null, "\u00a9 ", h("a", { href: "https://www.openstreetmap.org/copyright", target: "_blank", rel: "noopener", text: "OpenStreetMap contributors" }));
    },
  };
  // The muted base map: OSM tiles through a CSS filter (see map.css). The
  // same filter is used when exporting a picture of the map.
  var MUTED_FILTER = "grayscale(0.7) sepia(0.22) saturate(0.85) brightness(1.05) contrast(0.88)";
  var REDUCED_MOTION = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ------------------------------------------------------------------------
  // Layers: what colours a pin
  // ------------------------------------------------------------------------

  var GREEN = "#4E6B51", AMBER = "#B08A3E", RED = "#9A4A3E", GREY = "#8A857D";
  var KIND_COLOURS = { dwelling: "#4C5F73", farm: "#8A6D35", land: "#5E7A52", commercial: "#6A4A65", sporting: "#8B4A43", other: "#6E6A64" };
  var KIND_LABELS = { dwelling: "Dwelling", farm: "Farm", land: "Land", commercial: "Commercial", sporting: "Sporting", other: "Other" };

  // Each legend row's colour is also its category, so a legend row can hide
  // the pins of that colour.
  var LAYERS = {
    occupancy: {
      label: "Occupancy",
      legend: [[GREEN, "Let"], [RED, "Vacant"], [GREY, "Family use or in hand"]],
      colour: function (p) {
        if (p.occupancy === "Let") return GREEN;
        if (p.occupancy === "Vacant") return RED;
        return GREY;
      },
    },
    compliance: {
      label: "Compliance",
      legend: [[GREEN, "Nothing missing"], [AMBER, "1 or 2 missing"], [RED, "3 or more missing"], [GREY, "Not checked"]],
      colour: function (p) {
        var n = p.complianceMissing;
        if (n === null || n === undefined) return GREY;
        return n === 0 ? GREEN : n <= 2 ? AMBER : RED;
      },
    },
    repairs: {
      label: "Repairs",
      legend: [[RED, "Open hazard"], [AMBER, "Open repairs"], [GREEN, "None open"], [GREY, "Not recorded"]],
      colour: function (p) {
        if (p.openRepairs === null || p.openRepairs === undefined) return GREY;
        if (p.hazard) return RED;
        return p.openRepairs ? AMBER : GREEN;
      },
    },
    kind: {
      label: "Kind",
      legend: Object.keys(KIND_COLOURS).map(function (k) { return [KIND_COLOURS[k], KIND_LABELS[k]]; }),
      colour: function (p) { return KIND_COLOURS[p.kind] || KIND_COLOURS.other; },
    },
  };

  // ------------------------------------------------------------------------
  // Land layers: what colours a parcel
  // ------------------------------------------------------------------------

  var USE_COLOURS = {
    woodland: "#3F5A3A", pasture: "#93A872", meadow: "#B8B26E", arable: "#C2A57A", "moss-wetland": "#869598",
    scrub: "#7F7A4E", orchard: "#7A5A75", "yard-buildings": "#A39E95", water: "#5F86A3", track: "#A8968A", other: "#BEB9B0",
  };
  var USE_LABELS = {
    woodland: "Woodland", pasture: "Pasture", meadow: "Meadow", arable: "Arable", "moss-wetland": "Moss and wetland",
    scrub: "Scrub", orchard: "Orchard", "yard-buildings": "Yard and buildings", water: "Water", track: "Track", other: "Other",
  };
  var MGMT_COLOURS = {
    "high-forest": "#3F5A3A", coppice: "#8E8A4A", "coppice-with-standards": "#5F7550", "wood-pasture": "#A8968A",
    "minimum-intervention": "#4F716A", plantation: "#4D5875", other: "#8A857D",
  };
  var MGMT_LABELS = {
    "high-forest": "High forest", coppice: "Coppice", "coppice-with-standards": "Coppice with standards", "wood-pasture": "Wood pasture",
    "minimum-intervention": "Minimum intervention", plantation: "Plantation", other: "Other",
  };
  // Distinct colours for holdings and grant agreements, in order of size.
  var PALETTE = ["#4C5F73", "#9A4A3E", "#6A4A65", "#B07A45", "#4F7A7A", "#8B4A63", "#4E6B51", "#6E5A48", "#B39A4E", "#4D5875", "#3F6A62", "#A0603F", "#5A4A3E", "#7F9460", "#5F7E99", "#7A5A85"];
  var OUTLINE = "#8A857D";
  var WOOD_DEFAULT = "#6F8A62";
  var HATCH = "url(#estate-map-hatch)";

  function woody(p) { return p.landUse === "woodland" || Boolean(p.management) || Boolean(p.compartment); }

  // style(p, keys) gives { fill, stroke, dashed } (fill null draws the
  // outline only); cat(p, keys) is the legend row a parcel belongs to, so a
  // legend row can hide or pick out its parcels.
  var LAND_LAYERS = {
    holdings: {
      label: "Holdings",
      style: function (p, keys) {
        if (p.holding === "in-hand") return { fill: HATCH, stroke: "#6E6A64" };
        if (p.tenancy && keys.tenancy[p.tenancy]) return { fill: keys.tenancy[p.tenancy], stroke: keys.tenancy[p.tenancy], dashed: p.holding === "ended" };
        // A holding named on an imported plan but not yet linked to a
        // tenancy: the plan's colour, dashed until someone links it.
        if (p.holdingColour) return { fill: p.holdingColour, stroke: p.holdingColour, dashed: true };
        return { fill: null, stroke: OUTLINE };
      },
      cat: function (p, keys) {
        if (p.holding === "in-hand") return "in-hand";
        if (p.tenancy && keys.tenancy[p.tenancy]) return "t:" + p.tenancy;
        if (p.holdingColour) return "u:" + (p.holdingKey || p.holdingLabel || p.holdingColour);
        return "none";
      },
      text: function (p) { return p.holdingLabel || p.tenant || p.name; },
      // Holdings span many fields: one label per holding.
      onePerText: true,
    },
    landuse: {
      label: "Land use",
      style: function (p) { var c = USE_COLOURS[p.landUse]; return c ? { fill: c, stroke: c } : { fill: null, stroke: OUTLINE }; },
      cat: function (p) { return p.landUse && USE_COLOURS[p.landUse] ? p.landUse : ""; },
      text: function (p) { return p.name; },
    },
    woodland: {
      label: "Woodland",
      style: function (p) {
        if (!woody(p)) return { fill: null, stroke: "#B5B0A7" };
        var c = MGMT_COLOURS[p.management] || WOOD_DEFAULT;
        return { fill: c, stroke: c };
      },
      cat: function (p) { return !woody(p) ? "open" : MGMT_COLOURS[p.management] ? p.management : "unrecorded"; },
      // Compartment numbers, the way the forestry team refer to them.
      text: function (p) { return p.compartment ? "Cpt " + p.compartment : p.landUse === "woodland" ? p.name : ""; },
    },
    grants: {
      label: "Grants",
      style: function (p, keys) {
        var g = (p.grants || [])[0];
        return g && keys.grant[g.id] ? { fill: keys.grant[g.id], stroke: keys.grant[g.id] } : { fill: null, stroke: OUTLINE };
      },
      cat: function (p, keys) { var g = (p.grants || [])[0]; return g && keys.grant[g.id] ? "g:" + g.id : "none"; },
      text: function (p) { return p.name; },
    },
    none: { label: "Off", style: function () { return null; }, cat: function () { return ""; }, text: function () { return ""; } },
  };

  // Remembered between visits to the page in this tab.
  var saved = {
    layer: "occupancy", land: "holdings", filter: "", pins: true, plansOn: true, base: "muted",
    hiddenLand: {}, hiddenPins: {}, legendOpen: null, layersOpen: null,
    z: null, lat: null, lng: null, select: null, focus: false, plans: {},
  };
  // Object URLs of plan images on the page, revoked when the map is drawn again.
  var planUrls = [];

  function css(el, styles) {
    Object.keys(styles).forEach(function (k) { el.style[k] = styles[k]; });
    return el;
  }
  function svgEl(name, attrs) {
    var el = document.createElementNS(SVG, name);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, String(attrs[k])); });
    return el;
  }
  // A small line icon for the map's buttons, from one or more SVG paths.
  function icon(paths) {
    var s = svgEl("svg", { viewBox: "0 0 20 20", width: 18, height: 18, "aria-hidden": "true", focusable: "false", class: "emap-icon" });
    [].concat(paths).forEach(function (d) { s.appendChild(svgEl("path", { d: d })); });
    return s;
  }
  var ICONS = {
    plus: "M10 4v12M4 10h12",
    minus: "M4 10h12",
    fit: ["M3 7V3h4", "M13 3h4v4", "M17 13v4h-4", "M7 17H3v-4", "M7.5 7.5h5v5h-5z"],
    ruler: ["M3 14 14 3l3 3L6 17z", "M6 11l1.5 1.5", "M8.5 8.5 10 10", "M11 6l1.5 1.5"],
    area: ["M4 5l9-2 4 8-6 6-7-3z", "M4 5v0"],
    full: ["M3 8V3h5", "M12 3h5v5", "M17 12v5h-5", "M8 17H3v-5"],
    unfull: ["M8 3v5H3", "M17 8h-5V3", "M12 17v-5h5", "M3 12h5v5"],
    picture: ["M3 4h14v12H3z", "M3 13l4-4 3 3 2-2 5 5", "M13 7.5a1 1 0 1 0 0 .01"],
    print: ["M6 8V3h8v5", "M5 14H3V8h14v6h-2", "M6 11h8v6H6z"],
    close: "M5 5l10 10M15 5 5 15",
    search: ["M8.5 14a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11z", "M12.5 12.5 17 17"],
    layers: ["M10 3 2.5 7 10 11l7.5-4z", "M2.5 10.5 10 14.5l7.5-4", "M2.5 14 10 18l7.5-4"],
  };

  function clampZ(z) { return Math.max(MIN_Z, Math.min(MAX_Z, z)); }
  function ease(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
  function easeOut(t) { return 1 - Math.pow(1 - t, 3); }

  // ------------------------------------------------------------------------
  // The map view
  // ------------------------------------------------------------------------
  //
  // State is a zoom z, which may be fractional, and the centre in world
  // pixels at that zoom (cx, cy). Everything on screen is placed relative to
  // the top-left corner: world - (centre - size / 2). World pixels reach
  // hundreds of millions at high zoom, beyond what CSS lays out precisely, so
  // elements are positioned in screen pixels, never world ones.
  //
  // Drawing is batched into one animation frame. While the map moves (a
  // drag, a fling, a wheel or pinch zoom, a fly-to) the land is not redrawn:
  // the SVG group drawn when it settled is moved and scaled with a transform
  // (strokes stay one pixel through vector-effect), tiles of the zoom it
  // started at are scaled, and labels fade out. When it settles everything
  // is drawn afresh at the new zoom with sharp tiles. Parcels are projected
  // and simplified (Douglas-Peucker, half a pixel) once per whole zoom and
  // kept, and only those near the view are drawn.
  //
  // Reusable: window.EstateMapView. new EstateMapView({ lat, lng, z }) gives
  // a map with tiles, pins (setItems) and parcels; opts callbacks (layer,
  // landLayer, landKeys, parcelShown, isShown, selected, onSelect, onHover,
  // onMove ...) are all optional.

  function MapView(opts) {
    var self = this;
    opts = opts || {};
    this.opts = opts;
    this.z = clampZ(opts.z || 14);
    this.cx = lngToTileX(opts.lng, this.z) * TILE;
    this.cy = latToTileY(opts.lat, this.z) * TILE;
    this.base = opts.base || "map";
    this.aerial = opts.aerial || null;
    this.tiles = {}; // "base|z/x/y" -> img
    this.tileZ = null;
    this.items = []; // properties
    this.parcels = [];
    this.plans = [];
    this.align = null; // { plan, points: [{px, py, lat, lng}], pending: {px, py} or null }
    this.mode = null; // null, "draw", "edit", "align", "measure-line" or "measure-area"
    this.draft = null; // { rings: [[[lat, lng], ...]], ringsPerPolygon: [n] }
    this.measure = null; // { pts: [[lat, lng]], cursor: [lat, lng] or null, done }
    this.editing = false;
    this.hover = null;
    this.emph = null; // function (parcel) -> bool, from a legend row under the pointer
    this.frame = 0;
    this.anim = null;
    this.inertia = null;
    this.wheel = null;
    this.dragging = false;
    this.holdUntil = 0;
    this.vf = null; // where the land was last drawn: { z, ox, oy, w, h }
    this.dirty = true;
    this.labels = [];
    this.w = 600;
    this.h = 400;

    this.el = h("div", { class: "estate-map emap-view", tabindex: "0", role: "application", "aria-label": opts.label || "Estate map. Arrow keys move, plus and minus zoom." });
    this.tileLayer = h("div", { class: "emap-tiles" });
    this.planLayer = h("div", { class: "emap-plans" });

    // Land parcels and property boundaries, in one group moved as a whole
    // while the map moves. Not clickable itself: a click is hit-tested
    // against the shapes (see bindPointer), so a shape never blocks a drag.
    this.vecSvg = svgEl("svg", { class: "emap-svg emap-vectors" });
    this.vecSvg.appendChild(hatchDefs());
    this.vecGroup = svgEl("g", { class: "emap-vec" });
    this.vecSvg.appendChild(this.vecGroup);
    // The selected, hovered or picked-out shapes, drawn over the rest.
    this.hiSvg = svgEl("svg", { class: "emap-svg emap-highlight" });
    this.labelSvg = svgEl("svg", { class: "emap-svg emap-labels" });
    this.pinLayer = h("div", { class: "emap-pins" });
    // A parcel being drawn or reshaped, a plan's pins while aligning it, or
    // a measurement. Only the handles take the pointer.
    this.editSvg = svgEl("svg", { class: "emap-svg emap-edit" });

    this.scaleBar = h("div", { class: "emap-scale", "aria-hidden": "true" }, h("span", { class: "emap-scale__text" }));
    this.credit = h("div", { class: "emap-credit" });
    var foot = h("div", { class: "emap-foot" }, this.scaleBar, this.credit);
    foot.addEventListener("pointerdown", function (e) { e.stopPropagation(); });

    [this.tileLayer, this.planLayer, this.vecSvg, this.hiSvg, this.labelSvg, this.pinLayer, this.editSvg, foot].forEach(function (x) { self.el.appendChild(x); });
    if (opts.controls !== false) {
      var zoom = h("div", { class: "emap-zoom" },
        h("button", { type: "button", class: "emap-btn", "aria-label": "Zoom in", title: "Zoom in", onclick: function () { self.zoomBy(1); } }, icon(ICONS.plus)),
        h("button", { type: "button", class: "emap-btn", "aria-label": "Zoom out", title: "Zoom out", onclick: function () { self.zoomBy(-1); } }, icon(ICONS.minus)));
      zoom.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
      this.el.appendChild(zoom);
    }
    this.setBase(this.base);
    this.bindPointer();
    this.bindWheel();
    this.bindKeys();
    if (window.ResizeObserver) {
      new ResizeObserver(function () { self.measureSize(); self.dirty = true; self.redraw(); }).observe(this.el);
    }
  }

  // The size is read once per resize, never while drawing, so drawing
  // never forces the browser to lay the page out.
  MapView.prototype.measureSize = function () {
    this.w = this.el.clientWidth || this.w;
    this.h = this.el.clientHeight || this.h;
  };
  MapView.prototype.size = function () { return { w: this.w, h: this.h }; };

  // Top-left corner of the view in world pixels.
  MapView.prototype.origin = function () {
    return { x: this.cx - this.w / 2, y: this.cy - this.h / 2 };
  };
  MapView.prototype.toScreen = function (lat, lng) {
    var o = this.origin();
    return { x: lngToTileX(lng, this.z) * TILE - o.x, y: latToTileY(lat, this.z) * TILE - o.y };
  };
  MapView.prototype.toLatLng = function (sx, sy) {
    var o = this.origin();
    return { lat: tileYToLat((o.y + sy) / TILE, this.z), lng: tileXToLng((o.x + sx) / TILE, this.z) };
  };
  MapView.prototype.centre = function () {
    return { lat: tileYToLat(this.cy / TILE, this.z), lng: tileXToLng(this.cx / TILE, this.z), z: this.z };
  };

  // Keep the centre on the world so you can't drag off into empty space.
  MapView.prototype.clamp = function () {
    var world = Math.pow(2, this.z) * TILE;
    this.cx = Math.max(0, Math.min(world, this.cx));
    this.cy = Math.max(0, Math.min(world, this.cy));
  };

  // Zoom to nz keeping the point under (sx, sy) where it is. In world pixels
  // a change of zoom multiplies everything by 2^dz. The anchor a = origin + s
  // must land back at the same screen point s afterwards:
  // a * k = cx' - w/2 + s, so cx' = a * k - s + w/2.
  MapView.prototype.zoomAround = function (nz, sx, sy) {
    nz = clampZ(nz);
    if (sx === undefined) { sx = this.w / 2; sy = this.h / 2; }
    var o = this.origin();
    var k = Math.pow(2, nz - this.z);
    this.cx = (o.x + sx) * k - sx + this.w / 2;
    this.cy = (o.y + sy) * k - sy + this.h / 2;
    this.z = nz;
  };

  MapView.prototype.isMoving = function () {
    return Boolean(this.anim || this.inertia || this.wheel || this.dragging || performance.now() < this.holdUntil);
  };
  // Treat the map as moving for a moment longer (between wheel events), and
  // draw once it has settled.
  MapView.prototype.hold = function (ms) {
    var self = this;
    this.holdUntil = performance.now() + ms;
    clearTimeout(this.holdTimer);
    this.holdTimer = setTimeout(function () { self.redraw(); }, ms + 16);
  };
  MapView.prototype.stop = function () {
    this.anim = null;
    this.inertia = null;
    this.wheel = null;
  };

  MapView.prototype.setView = function (lat, lng, z) {
    this.stop();
    this.z = clampZ(Math.round(z));
    this.cx = lngToTileX(lng, this.z) * TILE;
    this.cy = latToTileY(lat, this.z) * TILE;
    this.redraw();
  };

  // Animated zoom around a screen point, to a whole zoom so tiles are sharp.
  MapView.prototype.zoomBy = function (dz, sx, sy) {
    var from = this.anim && this.anim.type === "zoom" ? this.anim.z1 : this.z;
    var to = clampZ(Math.round(from + dz));
    if (to === this.z && !this.anim) return;
    this.zoomTo(to, sx, sy);
  };
  MapView.prototype.zoomTo = function (z1, sx, sy) {
    this.inertia = null;
    this.wheel = null;
    if (sx === undefined) { sx = this.w / 2; sy = this.h / 2; }
    this.anim = { type: "zoom", start: performance.now(), dur: REDUCED_MOTION ? 0 : 260, z0: this.z, z1: clampZ(z1), sx: sx, sy: sy };
    this.redraw();
  };

  // Fly to a place: along the way the map zooms out enough to keep both
  // ends in sight, then in, so a long move never feels like a jump.
  // Positions are interpolated as fractions of the world (zoom 0 tiles).
  MapView.prototype.flyTo = function (lat, lng, z1) {
    this.inertia = null;
    this.wheel = null;
    z1 = clampZ(z1 === undefined ? this.z : z1);
    var W0 = TILE * Math.pow(2, this.z);
    var n0 = { x: this.cx / W0, y: this.cy / W0 };
    var n1 = { x: lngToTileX(lng, 0), y: latToTileY(lat, 0) };
    var distPx = Math.hypot(n1.x - n0.x, n1.y - n0.y) * W0;
    var span = Math.max(1, Math.min(this.w, this.h));
    var zFit = this.z - Math.log(Math.max(1, distPx / span)) / Math.LN2;
    var zPeak = Math.min(this.z, z1, zFit);
    var mid = (this.z + z1) / 2;
    var dip = Math.max(0, mid - zPeak);
    var dur = REDUCED_MOTION ? 0 : Math.min(1500, 420 + 90 * Math.abs(z1 - this.z) + 160 * dip);
    this.anim = { type: "fly", start: performance.now(), dur: dur, z0: this.z, z1: z1, n0: n0, n1: n1, dip: dip };
    this.redraw();
  };

  MapView.prototype.panBy = function (dx, dy) {
    this.cx -= dx;
    this.cy -= dy;
    this.redraw();
  };
  // A short eased pan, for the arrow keys.
  MapView.prototype.panSmooth = function (dx, dy) {
    var W = TILE * Math.pow(2, this.z);
    var to = { x: this.cx - dx, y: this.cy - dy };
    this.anim = { type: "fly", start: performance.now(), dur: REDUCED_MOTION ? 0 : 200, z0: this.z, z1: this.z, n0: { x: this.cx / W, y: this.cy / W }, n1: { x: to.x / W, y: to.y / W }, dip: 0 };
    this.redraw();
  };

  MapView.prototype.stepAnim = function (now) {
    var a = this.anim;
    var t = a.dur ? Math.min(1, (now - a.start) / a.dur) : 1;
    if (a.type === "zoom") {
      this.zoomAround(a.z0 + (a.z1 - a.z0) * easeOut(t), a.sx, a.sy);
    } else {
      var u = ease(t);
      this.z = clampZ(a.z0 + (a.z1 - a.z0) * u - a.dip * Math.sin(Math.PI * u));
      var W = TILE * Math.pow(2, this.z);
      this.cx = (a.n0.x + (a.n1.x - a.n0.x) * u) * W;
      this.cy = (a.n0.y + (a.n1.y - a.n0.y) * u) * W;
    }
    if (t >= 1) { this.anim = null; return false; }
    return true;
  };

  // A fling: the map keeps sliding at the speed it was let go, slowing
  // smoothly to a stop.
  MapView.prototype.stepInertia = function (now) {
    var f = this.inertia;
    var dt = Math.min(48, now - f.t);
    f.t = now;
    var decay = Math.exp(-dt / 260);
    f.vx *= decay;
    f.vy *= decay;
    this.cx -= f.vx * dt;
    this.cy -= f.vy * dt;
    if (Math.abs(f.vx) + Math.abs(f.vy) < 0.02) { this.inertia = null; return false; }
    return true;
  };

  // The wheel and trackpad set a target zoom; the map eases towards it
  // around the pointer.
  MapView.prototype.stepWheel = function (now) {
    var w = this.wheel;
    var dt = Math.min(48, now - w.t);
    w.t = now;
    var diff = w.target - this.z;
    if (Math.abs(diff) < 0.002) {
      this.zoomAround(w.target, w.sx, w.sy);
      this.wheel = null;
      return false;
    }
    this.zoomAround(this.z + diff * Math.min(1, dt / 70), w.sx, w.sy);
    return true;
  };

  // Several changes in one frame draw once.
  MapView.prototype.redraw = function () {
    var self = this;
    if (this.frame) return;
    this.frame = requestAnimationFrame(function (now) {
      self.frame = 0;
      var more = false;
      if (self.anim) more = self.stepAnim(now) || more;
      if (self.inertia) more = self.stepInertia(now) || more;
      if (self.wheel) more = self.stepWheel(now) || more;
      self.draw();
      if (more) self.redraw();
    });
  };
  // Something drawn on the map changed (a layer, a filter, the data): the
  // land is drawn again at the next frame.
  MapView.prototype.invalidate = function () {
    this.dirty = true;
    this.redraw();
  };

  MapView.prototype.draw = function () {
    this.clamp();
    var moving = this.isMoving();
    this.el.classList.toggle("is-moving", moving);
    this.drawTiles(moving);
    this.drawPlans();
    var key = [this.z, this.cx, this.cy, this.w, this.h].join(",");
    if (!moving) {
      if (this.dirty || key !== this.drawnKey) {
        this.drawVectors();
        this.drawLabels();
        this.drawnKey = key;
        this.dirty = false;
      }
    } else if (this.dirty || !this.placeVectors()) {
      this.drawVectors();
      this.dirty = false;
      this.drawnKey = null;
    }
    this.drawHighlight();
    this.drawPins();
    this.drawEdit();
    this.drawScale();
    if (!moving && this.opts.onMove && key !== this.movedKey) {
      this.movedKey = key;
      this.opts.onMove(this.centre());
    }
  };

  // The diagonal hatch used for land in hand. A pattern needs an id in the
  // document; there is only ever one map on the page.
  function hatchDefs() {
    var defs = svgEl("defs");
    var pat = svgEl("pattern", { id: "estate-map-hatch", patternUnits: "userSpaceOnUse", width: 7, height: 7, patternTransform: "rotate(45)" });
    pat.appendChild(svgEl("rect", { width: 7, height: 7, fill: "#ECE8E1" }));
    pat.appendChild(svgEl("rect", { width: 1.2, height: 7, fill: "#8A857D" }));
    defs.appendChild(pat);
    return defs;
  }

  // ---- Base map tiles -------------------------------------------------------

  MapView.prototype.source = function () {
    return this.base === "aerial" && this.aerial ? this.aerial : OSM;
  };
  MapView.prototype.setBase = function (base) {
    if (base === "aerial" && !this.aerial) base = "muted";
    this.base = base;
    this.el.classList.toggle("is-muted", base === "muted");
    this.el.classList.toggle("is-aerial", base === "aerial");
    this.credit.textContent = "";
    var src = this.source();
    this.credit.appendChild(src === OSM ? OSM.credit() : h("span", { text: src.attribution }));
    this.tileZ = null;
    this.redraw();
  };
  MapView.prototype.tileUrl = function (z, x, y) {
    var src = this.source();
    var retina = window.devicePixelRatio > 1.4 && src.retina ? "@2x" : "";
    return src.url.replace("{z}", z).replace("{x}", x).replace("{y}", y).replace("{r}", retina);
  };

  // Only the tiles that cover the view, plus a tile all round so a short
  // drag doesn't show gaps. Tiles are placed with a transform (no layout).
  // While moving, the tiles of the zoom it started at are scaled rather
  // than fetching every zoom passed through. Tiles of an older zoom stay
  // underneath until the new ones have loaded, so the map never flashes
  // blank; then they are removed so the browser can drop them, and their
  // requests are cancelled if still loading.
  MapView.prototype.drawTiles = function (moving) {
    var src = this.source();
    var maxTz = Math.min(src.maxZoom || 19, 19);
    var want = Math.min(maxTz, Math.round(this.z));
    var tz = this.tileZ;
    if (tz === null || !moving || this.base + "" !== this.tileBase) tz = want;
    // Zooming out a long way on old tiles would need too many of them.
    if (this.z - tz < -1.2 || this.z - tz > 2.5) tz = want;
    this.tileZ = tz;
    this.tileBase = this.base;
    var o = this.origin();
    var s = Math.pow(2, this.z - tz);
    var size = TILE * s;
    var n = Math.pow(2, tz);
    var margin = moving ? 0 : 1;
    var x0 = Math.max(0, Math.floor(o.x / size) - margin);
    var x1 = Math.min(n - 1, Math.floor((o.x + this.w) / size) + margin);
    var y0 = Math.max(0, Math.floor(o.y / size) - margin);
    var y1 = Math.min(n - 1, Math.floor((o.y + this.h) / size) + margin);
    var wanted = {};
    var allLoaded = true;
    var self = this;
    for (var x = x0; x <= x1; x++) {
      for (var y = y0; y <= y1; y++) {
        var key = this.base + "|" + tz + "/" + x + "/" + y;
        wanted[key] = true;
        var img = this.tiles[key];
        if (!img) {
          img = document.createElement("img");
          img.alt = "";
          img.draggable = false;
          img.decoding = "async";
          // Send our origin as Referer, as the OSM tile policy asks.
          img.referrerPolicy = "strict-origin-when-cross-origin";
          img.className = "emap-tile";
          img._z = tz;
          img._x = x;
          img._y = y;
          img.onload = function () { this._ok = true; this.classList.add("is-loaded"); self.redraw(); };
          img.onerror = function () { this._ok = true; this._failed = true; };
          img.src = this.tileUrl(tz, x, y);
          this.tileLayer.appendChild(img);
          this.tiles[key] = img;
        }
        if (!img._ok) allLoaded = false;
        this.placeTile(img, o, 2);
      }
    }
    for (var k in this.tiles) {
      if (wanted[k]) continue;
      var t = this.tiles[k];
      // Older tiles stay underneath while the new ones load, if near.
      if (!allLoaded && t._ok && !t._failed && Math.abs(t._z - tz) <= 3 && this.tileOnScreen(t, o)) {
        this.placeTile(t, o, 1);
        continue;
      }
      t.removeAttribute("src");
      t.remove();
      delete this.tiles[k];
    }
  };
  MapView.prototype.tileRect = function (img, o) {
    var s = Math.pow(2, this.z - img._z);
    return { x: img._x * TILE * s - o.x, y: img._y * TILE * s - o.y, s: s };
  };
  MapView.prototype.tileOnScreen = function (img, o) {
    var r = this.tileRect(img, o), size = TILE * r.s;
    return r.x < this.w && r.y < this.h && r.x + size > 0 && r.y + size > 0;
  };
  MapView.prototype.placeTile = function (img, o, layer) {
    var r = this.tileRect(img, o);
    // A hair over a tile's width hides the seams of scaled tiles.
    var sc = r.s === 1 ? 1 : (TILE * r.s + 0.5) / TILE;
    var tx = r.s === 1 ? Math.round(r.x) : r.x;
    var ty = r.s === 1 ? Math.round(r.y) : r.y;
    img.style.transform = "translate3d(" + tx + "px," + ty + "px,0) scale(" + sc + ")";
    img.style.zIndex = String(layer);
  };

  // ---- Land and property boundaries ---------------------------------------

  // The screen box of the view in lat/lng (south, west, north, east), with
  // an extra margin in screen widths all round.
  MapView.prototype.viewBox = function (margin) {
    var m = margin || 0;
    var nw = this.toLatLng(-this.w * m, -this.h * m), se = this.toLatLng(this.w * (1 + m), this.h * (1 + m));
    return [se.lat, nw.lng, nw.lat, se.lng];
  };

  function overlaps(a, b) {
    return a && b && a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
  }

  MapView.prototype.parcelShown = function (p) {
    return this.opts.parcelShown ? this.opts.parcelShown(p) : true;
  };
  MapView.prototype.landLayer = function () {
    return LAND_LAYERS[this.opts.landLayer ? this.opts.landLayer() : "landuse"] || LAND_LAYERS.none;
  };
  MapView.prototype.keys = function () {
    return this.opts.landKeys ? this.opts.landKeys() : { tenancy: {}, grant: {} };
  };

  // A shape's rings in world pixels at whole zoom zr, simplified to half a
  // pixel there, kept on the shape (one entry per zoom used).
  function projected(shape, rings, zr) {
    var cache = shape._proj || (shape._proj = {});
    if (cache[zr]) return cache[zr];
    var out = rings.map(function (ring) {
      var flat = [];
      for (var i = 0; i < ring.length; i++) flat.push(lngToTileX(ring[i][1], zr) * TILE, latToTileY(ring[i][0], zr) * TILE);
      return simplify(flat, 0.5);
    });
    cache[zr] = out;
    return out;
  }

  // Path data for projected rings at the current view.
  MapView.prototype.pathData = function (shape, rings) {
    var zr = Math.max(0, Math.min(22, Math.round(this.z)));
    var k = Math.pow(2, this.z - zr);
    var o = this.origin();
    var d = "";
    projected(shape, rings, zr).forEach(function (flat) {
      if (flat.length < 6) return;
      d += "M";
      for (var i = 0; i < flat.length; i += 2) {
        d += (i ? "L" : "") + (flat[i] * k - o.x).toFixed(1) + "," + (flat[i + 1] * k - o.y).toFixed(1);
      }
      d += "Z";
    });
    return d;
  };

  function bboxCached(p) {
    if (!p._bbox) p._bbox = bboxOf(p.rings);
    return p._bbox;
  }

  // The parcels drawn now, in the order drawn: those shown by the filter
  // and the legend, with a boundary, near the view.
  MapView.prototype.visibleParcels = function (margin) {
    var self = this;
    var layer = this.landLayer();
    if (layer === LAND_LAYERS.none) return [];
    var view = this.viewBox(margin);
    var editingId = this.mode === "edit" && this.draft ? this.draft.id : null;
    return this.parcels.filter(function (p) {
      return p.rings && p.rings.length && p.id !== editingId && self.parcelShown(p) && overlaps(bboxCached(p), view);
    });
  };

  MapView.prototype.drawVectors = function () {
    var self = this;
    var g = this.vecGroup;
    var layer = this.landLayer();
    var keys = this.keys();
    var frag = document.createDocumentFragment();
    // Half a screen of margin all round, so a drag shows land already drawn.
    this.visibleParcels(0.5).forEach(function (p) {
      var st = layer.style(p, keys);
      if (!st) return;
      var d = self.pathData(p, p.rings);
      if (!d) return;
      var path = svgEl("path", { d: d, class: "emap-parcel" + (st.dashed ? " is-dashed" : ""), fill: st.fill || "none", stroke: st.stroke });
      if (st.fill === HATCH) path.setAttribute("fill-opacity", "0.85");
      frag.appendChild(path);
    });
    var pinLayer = this.pinColours();
    var view = this.viewBox(0.5);
    this.items.forEach(function (p) {
      if (!p.boundary || !p.boundary.length || !self.visible(p)) return;
      if (!p._bbox) p._bbox = bboxOf([p.boundary]);
      if (!overlaps(p._bbox, view)) return;
      var colour = pinLayer ? pinLayer.colour(p) : GREY;
      frag.appendChild(svgEl("path", { d: self.pathData(p, [p.boundary]), class: "emap-boundary", fill: colour, stroke: colour }));
    });
    while (g.firstChild) g.removeChild(g.firstChild);
    g.appendChild(frag);
    g.removeAttribute("transform");
    var o = this.origin();
    this.vf = { z: this.z, ox: o.x, oy: o.y };
  };

  // While moving: shift and scale the land drawn when the map last settled.
  // False when that drawing no longer covers the view well enough.
  MapView.prototype.placeVectors = function () {
    var vf = this.vf;
    if (!vf) return false;
    var k = Math.pow(2, this.z - vf.z);
    if (k < 0.6 || k > 2.5) return false;
    var o = this.origin();
    var tx = vf.ox * k - o.x, ty = vf.oy * k - o.y;
    // The drawing reaches half a screen beyond the view it was drawn for.
    if (tx > this.w * 0.5 * k || ty > this.h * 0.5 * k || tx + this.w * 1.5 * k < this.w || ty + this.h * 1.5 * k < this.h) return false;
    this.vecGroup.setAttribute("transform", "translate(" + tx.toFixed(2) + " " + ty.toFixed(2) + ") scale(" + k.toFixed(5) + ")");
    return true;
  };

  MapView.prototype.selectedItem = function () {
    var id = this.opts.selected ? this.opts.selected() : null;
    if (!id) return null;
    for (var i = 0; i < this.parcels.length; i++) if (this.parcels[i].id === id) return this.parcels[i];
    for (var j = 0; j < this.items.length; j++) if (this.items[j].id === id) return this.items[j];
    return null;
  };

  // The selected shape gets a fine dark outline over everything else, which
  // dims slightly; a shape under the pointer a lighter one; the parcels of a
  // legend row under the pointer are picked out.
  MapView.prototype.drawHighlight = function () {
    var self = this;
    var svg = this.hiSvg;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    var sel = this.selectedItem();
    var layer = this.landLayer();
    var keys = this.keys();
    var dim = false;
    function shape(p, cls) {
      var rings = p.rings ? p.rings : p.boundary && p.boundary.length ? [p.boundary] : null;
      if (!rings || !rings.length) return;
      var st = p.rings ? layer.style(p, keys) : null;
      var fill = st && st.fill ? st.fill : p.rings ? "none" : (self.pinColours() ? self.pinColours().colour(p) : GREY);
      svg.appendChild(svgEl("path", { d: self.pathData(p, rings), class: cls, fill: fill }));
    }
    if (this.emph) {
      dim = true;
      this.visibleParcels(0).forEach(function (p) { if (self.emph(p)) shape(p, "emap-emph"); });
    }
    if (sel && (!sel.rings || (self.parcelShown(sel) && layer !== LAND_LAYERS.none))) {
      dim = true;
      shape(sel, "emap-selected");
    }
    if (this.hover && this.hover !== sel) shape(this.hover, "emap-hover");
    this.vecGroup.classList.toggle("is-dim", dim);
  };

  // ---- Labels ----------------------------------------------------------------
  //
  // Drawn only when the map has settled. Each candidate has a priority (big
  // parcels first, then pins); a label is placed only where it does not
  // overlap one already placed, and a parcel's name only once the parcel is
  // wide enough on screen to hold it, so labels arrive as you zoom in.

  var LABEL_FONT = 11;
  function textWidth(t) { return t.length * LABEL_FONT * 0.56 + 6; }

  MapView.prototype.drawLabels = function () {
    var self = this;
    var svg = this.labelSvg;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    this.labels = [];
    var layer = this.landLayer();
    var cands = [];
    var byText = {};
    this.visibleParcels(0).forEach(function (p) {
      var text = layer.text(p);
      if (!text || !p.centroid) return;
      var b = bboxCached(p);
      var nw = self.toScreen(b[2], b[1]), se = self.toScreen(b[0], b[3]);
      var wpx = se.x - nw.x, hpx = se.y - nw.y;
      var tw = textWidth(text);
      if (wpx < tw * 0.8 || hpx < 14) return;
      var c = self.toScreen(p.centroid[0], p.centroid[1]);
      if (c.x < 0 || c.y < 0 || c.x > self.w || c.y > self.h) return;
      var cand = { x: c.x, y: c.y, text: text, w: tw, pri: p.hectares || 0, anchor: "middle" };
      // One label per holding: the biggest of its parcels in view.
      if (layer.onePerText) {
        if (byText[text] && byText[text].pri >= cand.pri) return;
        byText[text] = cand;
      }
      cands.push(cand);
    });
    if (layer.onePerText) cands = Object.keys(byText).map(function (k) { return byText[k]; });
    // Property names beside their pins once close in.
    if (this.z >= 16 && this.pinsOn()) {
      this.items.forEach(function (p) {
        if (p.lat === null || !self.visible(p)) return;
        var c = self.toScreen(p.lat, p.lng);
        if (c.x < 0 || c.y < 0 || c.x > self.w || c.y > self.h) return;
        var tw = textWidth(p.name);
        cands.push({ x: c.x + 10, y: c.y, text: p.name, w: tw, pri: 1e6, anchor: "start" });
      });
    }
    cands.sort(function (a, b) { return b.pri - a.pri; });
    var placed = [];
    // Pins themselves are obstacles for labels.
    this.items.forEach(function (p) {
      if (p._shown) placed.push({ x0: p._sx - 7, y0: p._sy - 7, x1: p._sx + 7, y1: p._sy + 7 });
    });
    cands.forEach(function (c) {
      var x0 = c.anchor === "middle" ? c.x - c.w / 2 : c.x, y0 = c.y - 8;
      var box = { x0: x0 - 2, y0: y0 - 2, x1: x0 + c.w + 2, y1: y0 + 18 };
      for (var i = 0; i < placed.length; i++) {
        var q = placed[i];
        if (box.x0 < q.x1 && box.x1 > q.x0 && box.y0 < q.y1 && box.y1 > q.y0) return;
      }
      placed.push(box);
      var t = svgEl("text", { x: c.x.toFixed(1), y: c.y.toFixed(1), "text-anchor": c.anchor, "dominant-baseline": "central", class: "emap-label" + (c.anchor === "start" ? " is-pin" : "") });
      t.textContent = c.text;
      svg.appendChild(t);
      self.labels.push(c);
    });
  };

  // ---- Hit testing -------------------------------------------------------------

  // The smallest shown parcel under a screen point, or null.
  MapView.prototype.parcelAt = function (sx, sy) {
    var self = this;
    var pos = this.toLatLng(sx, sy);
    if (this.landLayer() === LAND_LAYERS.none) return null;
    var hits = this.parcels.filter(function (p) {
      if (!p.rings || !p.rings.length || !self.parcelShown(p)) return false;
      var b = bboxCached(p);
      if (pos.lat < b[0] || pos.lat > b[2] || pos.lng < b[1] || pos.lng > b[3]) return false;
      return pointInRings(pos.lat, pos.lng, p.rings);
    });
    hits.sort(function (a, b) { return (a.hectares || 0) - (b.hectares || 0); });
    return hits[0] || null;
  };
  // A property whose boundary is under a screen point, or null.
  MapView.prototype.boundaryAt = function (sx, sy) {
    var self = this;
    var pos = this.toLatLng(sx, sy);
    for (var i = 0; i < this.items.length; i++) {
      var p = this.items[i];
      if (!p.boundary || !p.boundary.length || !self.visible(p)) continue;
      if (!p._bbox) p._bbox = bboxOf([p.boundary]);
      var b = p._bbox;
      if (pos.lat < b[0] || pos.lat > b[2] || pos.lng < b[1] || pos.lng > b[3]) continue;
      if (pointInRings(pos.lat, pos.lng, [p.boundary])) return p;
    }
    return null;
  };
  MapView.prototype.shapeAt = function (sx, sy) {
    return this.boundaryAt(sx, sy) || this.parcelAt(sx, sy);
  };

  MapView.prototype.setHover = function (item, sx, sy) {
    if (this.opts.onHover) this.opts.onHover(item, sx, sy);
    if (item === this.hover) return;
    this.hover = item;
    this.drawHighlight();
  };
  MapView.prototype.setEmphasis = function (fn) {
    this.emph = fn;
    this.drawHighlight();
  };

  // ---- Drawing, reshaping and measuring --------------------------------------

  // The shape being drawn or reshaped, with a handle on each corner. While
  // reshaping, a smaller handle on each edge adds a corner when dragged.
  MapView.prototype.drawEdit = function () {
    var self = this;
    var svg = this.editSvg;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    if (this.mode === "align") return this.drawAlign();
    if (this.mode === "measure-line" || this.mode === "measure-area") return this.drawMeasure();
    if (!this.mode || !this.draft) return;
    this.draft.rings.forEach(function (ring, ri) {
      var pts = ring.map(function (pt) { return self.toScreen(pt[0], pt[1]); });
      if (pts.length >= 2) {
        svg.appendChild(svgEl(self.mode === "draw" ? "polyline" : "polygon", {
          points: pts.map(function (q) { return q.x.toFixed(1) + "," + q.y.toFixed(1); }).join(" "),
          class: "emap-draft" + (self.mode === "draw" ? " is-open" : ""),
        }));
        if (self.mode === "draw" && pts.length >= 3) {
          svg.appendChild(svgEl("line", { x1: pts[pts.length - 1].x, y1: pts[pts.length - 1].y, x2: pts[0].x, y2: pts[0].y, class: "emap-draft-close" }));
        }
      }
      if (self.mode === "edit") {
        pts.forEach(function (q, i) {
          var next = pts[(i + 1) % pts.length];
          svg.appendChild(self.handle((q.x + next.x) / 2, (q.y + next.y) / 2, 4, ri, i + 1, true));
        });
      }
      pts.forEach(function (q, i) { svg.appendChild(self.handle(q.x, q.y, 5.5, ri, i, false)); });
    });
  };

  // A corner handle. Dragging moves the corner (a midpoint handle first
  // inserts one). Double-clicking a corner removes it, keeping at least three.
  // Clicking the first corner while drawing closes the shape.
  MapView.prototype.handle = function (x, y, r, ri, index, isMid) {
    var self = this;
    var c = svgEl("circle", { cx: x.toFixed(1), cy: y.toFixed(1), r: r, class: "emap-handle" + (isMid ? " is-mid" : "") });
    c.style.cursor = this.mode === "edit" ? "move" : "pointer";
    c.addEventListener("click", function (e) { e.stopPropagation(); });
    c.addEventListener("dblclick", function (e) {
      e.stopPropagation();
      e.preventDefault();
      var ring = self.draft.rings[ri];
      if (self.mode === "edit" && !isMid && ring.length > 3) {
        ring.splice(index, 1);
        self.drawEdit();
      }
    });
    c.addEventListener("pointerdown", function (e) {
      e.stopPropagation();
      e.preventDefault();
      var ring = self.draft.rings[ri];
      if (self.mode === "draw") {
        if (index === 0 && ring.length >= 3 && self.opts.onFinishDraw) self.opts.onFinishDraw();
        return;
      }
      var i = index;
      if (isMid) ring.splice(i, 0, ring[i - 1].slice());
      c.setPointerCapture(e.pointerId);
      var rect = self.el.getBoundingClientRect();
      function move(ev) {
        var pos = self.toLatLng(ev.clientX - rect.left, ev.clientY - rect.top);
        ring[i] = [pos.lat, pos.lng];
        self.drawEdit();
      }
      function up() {
        c.removeEventListener("pointermove", move);
        c.removeEventListener("pointerup", up);
        c.removeEventListener("pointercancel", up);
        self.drawEdit();
        if (self.opts.onDraftChange) self.opts.onDraftChange();
      }
      c.addEventListener("pointermove", move);
      c.addEventListener("pointerup", up);
      c.addEventListener("pointercancel", up);
    });
    return c;
  };

  // Measuring: a line (distance) or a shape (area), with the next segment
  // following the pointer until it is finished.
  MapView.prototype.startMeasure = function (kind) {
    this.mode = kind === "area" ? "measure-area" : "measure-line";
    this.measure = { pts: [], cursor: null, done: false };
    this.el.classList.add("is-crosshair");
    this.redraw();
    this.measureChanged();
  };
  MapView.prototype.endMeasure = function () {
    if (this.mode === "measure-line" || this.mode === "measure-area") this.mode = null;
    this.measure = null;
    this.el.classList.remove("is-crosshair");
    this.redraw();
    this.measureChanged();
  };
  MapView.prototype.measureChanged = function () {
    if (this.opts.onMeasure) this.opts.onMeasure(this.measureResult());
  };
  // { kind, metres, hectares, points } for what has been measured so far.
  MapView.prototype.measureResult = function () {
    var m = this.measure;
    if (!m) return null;
    var pts = m.pts.slice();
    if (!m.done && m.cursor && pts.length) pts.push(m.cursor);
    var area = this.mode === "measure-area";
    return {
      kind: area ? "area" : "line",
      points: m.pts.length,
      done: m.done,
      metres: pathMetres(pts, area),
      hectares: area && pts.length >= 3 ? ringHectares(pts) : 0,
    };
  };
  MapView.prototype.drawMeasure = function () {
    var self = this;
    var m = this.measure;
    if (!m) return;
    var pts = m.pts.slice();
    if (!m.done && m.cursor && pts.length) pts.push(m.cursor);
    var sc = pts.map(function (p) { return self.toScreen(p[0], p[1]); });
    var area = this.mode === "measure-area";
    if (sc.length >= 2) {
      this.editSvg.appendChild(svgEl(area && sc.length >= 3 ? "polygon" : "polyline", {
        points: sc.map(function (q) { return q.x.toFixed(1) + "," + q.y.toFixed(1); }).join(" "),
        class: "emap-mline" + (area ? " is-area" : ""),
      }));
    }
    m.pts.forEach(function (p) {
      var q = self.toScreen(p[0], p[1]);
      self.editSvg.appendChild(svgEl("circle", { cx: q.x.toFixed(1), cy: q.y.toFixed(1), r: 3.5, class: "emap-mline-pt" }));
    });
  };

  // ---- Plan overlays ----------------------------------------------------------

  // The transform from a plan's image pixels to screen pixels now, fitted
  // to where its pins are on screen: affine for three, projective for more.
  // While aligning, the pins being moved are used instead of the saved ones.
  MapView.prototype.planMatrix = function (plan) {
    var self = this;
    var pts = this.align && this.align.plan === plan ? this.align.points : plan.controlPoints;
    if (!pts || pts.length < 3) return null;
    return solvePairs(pts.map(function (p) {
      var s = self.toScreen(p.lat, p.lng);
      return [p.px, p.py, s.x, s.y];
    }));
  };

  // The image keeps its own pixel frame (width and height as stored on the
  // plan) and the CSS transform does the rest, so tiles stay below and the
  // parcels' SVG above.
  MapView.prototype.addPlanImage = function (plan, url) {
    var img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    img.decoding = "async";
    img.className = "emap-plan";
    css(img, { width: plan.imageWidth + "px", height: plan.imageHeight + "px", display: "none" });
    img.src = url;
    if (plan._img) plan._img.remove();
    plan._img = img;
    this.planLayer.appendChild(img);
    this.redraw();
  };

  MapView.prototype.plansOn = function () { return this.opts.plansOn ? this.opts.plansOn() : true; };

  MapView.prototype.drawPlans = function () {
    var self = this;
    var on = this.plansOn();
    this.plans.forEach(function (plan) {
      var img = plan._img;
      if (!img) return;
      var M = plan.shown && (on || (self.align && self.align.plan === plan)) ? self.planMatrix(plan) : null;
      if (!M) { img.style.display = "none"; return; }
      img.style.display = "block";
      img.style.opacity = String(plan.opacity);
      img.style.transform = cssMatrix(M);
    });
  };

  // Aligning: each pin is a pair. The square is the pin's spot on the plan
  // where the current fit puts it; the numbered circle is where it was
  // pinned on the map. The line between them is the pin's residual. The
  // circle can be dragged; double-clicking it removes the pin (three stay).
  MapView.prototype.drawAlign = function () {
    var self = this;
    var a = this.align;
    var svg = this.editSvg;
    if (!a) return;
    var M = this.planMatrix(a.plan);
    a.points.forEach(function (p, i) {
      var m = self.toScreen(p.lat, p.lng);
      var q = M ? applyH(M, p.px, p.py) : m;
      svg.appendChild(svgEl("line", { x1: q.x.toFixed(1), y1: q.y.toFixed(1), x2: m.x.toFixed(1), y2: m.y.toFixed(1), class: "emap-align-line" }));
      svg.appendChild(svgEl("rect", { x: (q.x - 4).toFixed(1), y: (q.y - 4).toFixed(1), width: 8, height: 8, class: "emap-align-spot" }));
      var c = svgEl("circle", { cx: m.x.toFixed(1), cy: m.y.toFixed(1), r: 10, class: "emap-align-pin" });
      c.style.cursor = "move";
      var label = svgEl("text", { x: m.x.toFixed(1), y: m.y.toFixed(1), "text-anchor": "middle", "dominant-baseline": "central", class: "emap-align-num" });
      label.textContent = String(i + 1);
      self.bindAlignHandle(c, label, p);
      svg.appendChild(c);
      svg.appendChild(label);
    });
    if (a.pending && M) {
      var q = applyH(M, a.pending.px, a.pending.py);
      svg.appendChild(svgEl("circle", { cx: q.x.toFixed(1), cy: q.y.toFixed(1), r: 10, class: "emap-align-pending" }));
      svg.appendChild(svgEl("line", { x1: (q.x - 14).toFixed(1), y1: q.y.toFixed(1), x2: (q.x + 14).toFixed(1), y2: q.y.toFixed(1), class: "emap-align-line" }));
      svg.appendChild(svgEl("line", { x1: q.x.toFixed(1), y1: (q.y - 14).toFixed(1), x2: q.x.toFixed(1), y2: (q.y + 14).toFixed(1), class: "emap-align-line" }));
    }
  };

  // While dragging only the circle and the image move; the whole layer is
  // redrawn on release (rebuilding it mid-drag would drop the pointer).
  MapView.prototype.bindAlignHandle = function (c, label, p) {
    var self = this;
    c.addEventListener("click", function (e) { e.stopPropagation(); });
    c.addEventListener("dblclick", function (e) {
      e.stopPropagation();
      e.preventDefault();
      var pts = self.align.points;
      if (pts.length > 3) {
        pts.splice(pts.indexOf(p), 1);
        self.redraw();
        if (self.opts.onAlignChange) self.opts.onAlignChange();
      }
    });
    c.addEventListener("pointerdown", function (e) {
      e.stopPropagation();
      e.preventDefault();
      c.setPointerCapture(e.pointerId);
      var rect = self.el.getBoundingClientRect();
      function move(ev) {
        var pos = self.toLatLng(ev.clientX - rect.left, ev.clientY - rect.top);
        p.lat = pos.lat;
        p.lng = pos.lng;
        var m = self.toScreen(p.lat, p.lng);
        c.setAttribute("cx", m.x.toFixed(1));
        c.setAttribute("cy", m.y.toFixed(1));
        label.setAttribute("x", m.x.toFixed(1));
        label.setAttribute("y", m.y.toFixed(1));
        self.drawPlans();
      }
      function up() {
        c.removeEventListener("pointermove", move);
        c.removeEventListener("pointerup", up);
        c.removeEventListener("pointercancel", up);
        self.redraw();
        if (self.opts.onAlignChange) self.opts.onAlignChange();
      }
      c.addEventListener("pointermove", move);
      c.addEventListener("pointerup", up);
      c.addEventListener("pointercancel", up);
    });
  };

  // ---- Pins ----------------------------------------------------------------------

  MapView.prototype.visible = function (p) {
    return this.opts.isShown ? this.opts.isShown(p) : true;
  };
  MapView.prototype.pinsOn = function () {
    return this.opts.pinsOn ? this.opts.pinsOn() : true;
  };
  MapView.prototype.pinColours = function () {
    return LAYERS[this.opts.layer ? this.opts.layer() : "occupancy"] || LAYERS.occupancy;
  };

  MapView.prototype.drawPins = function () {
    var self = this;
    var layer = this.pinColours();
    var on = this.pinsOn();
    var sel = this.opts.selected ? this.opts.selected() : null;
    this.items.forEach(function (p) {
      var pin = p._pin;
      p._shown = false;
      if (!on || p.lat === null || p.lng === null || !self.visible(p)) {
        if (pin) pin.style.display = "none";
        return;
      }
      if (!pin) pin = p._pin = self.makePin(p);
      var pt = p._drag || self.toScreen(p.lat, p.lng);
      // Off screen pins are hidden rather than laid out far away.
      if (pt.x < -20 || pt.y < -20 || pt.x > self.w + 20 || pt.y > self.h + 20) {
        pin.style.display = "none";
        return;
      }
      p._shown = true;
      p._sx = pt.x;
      p._sy = pt.y;
      var colour = layer.colour(p);
      if (pin._colour !== colour || pin._approx !== p.locationApprox) {
        pin._colour = colour;
        pin._approx = p.locationApprox;
        // Approximate positions (from a postcode) are hollow and dashed.
        pin.style.background = p.locationApprox ? "rgba(253,252,250,0.85)" : colour;
        pin.style.borderColor = p.locationApprox ? colour : "";
        pin.classList.toggle("is-approx", Boolean(p.locationApprox));
      }
      pin.classList.toggle("is-selected", sel === p.id);
      pin.classList.toggle("is-editing", self.editing);
      pin.style.display = "block";
      pin.style.transform = "translate3d(" + pt.x.toFixed(1) + "px," + pt.y.toFixed(1) + "px,0)";
    });
  };

  MapView.prototype.makePin = function (p) {
    var self = this;
    var pin = h("div", { class: "emap-pin", role: "button", tabindex: "0", "aria-label": p.name });
    pin.addEventListener("click", function (e) {
      e.stopPropagation();
      if (!pin._moved && self.opts.onSelect) self.opts.onSelect(p, { from: "map" });
      pin._moved = false;
    });
    pin.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); if (self.opts.onSelect) self.opts.onSelect(p, { from: "map" }); }
    });
    pin.addEventListener("pointerenter", function (e) {
      if (e.pointerType !== "mouse") return;
      var r = self.el.getBoundingClientRect();
      self.setHover(p, e.clientX - r.left, e.clientY - r.top);
    });
    pin.addEventListener("pointerleave", function () { self.setHover(null); });
    // Dragging a pin, only while editing positions.
    pin.addEventListener("pointerdown", function (e) {
      if (!self.editing) return;
      e.stopPropagation();
      e.preventDefault();
      pin.setPointerCapture(e.pointerId);
      var rect = self.el.getBoundingClientRect();
      var start = { x: e.clientX, y: e.clientY };
      pin._moved = false;
      function move(ev) {
        if (Math.abs(ev.clientX - start.x) + Math.abs(ev.clientY - start.y) > 3) pin._moved = true;
        p._drag = { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
        self.drawPins();
      }
      function up() {
        pin.removeEventListener("pointermove", move);
        pin.removeEventListener("pointerup", up);
        pin.removeEventListener("pointercancel", up);
        var d = p._drag;
        p._drag = null;
        if (d && pin._moved && self.opts.onDrop) self.opts.onDrop(p, self.toLatLng(d.x, d.y));
        else self.drawPins();
      }
      pin.addEventListener("pointermove", move);
      pin.addEventListener("pointerup", up);
      pin.addEventListener("pointercancel", up);
    });
    this.pinLayer.appendChild(pin);
    return pin;
  };

  MapView.prototype.setItems = function (items, parcels) {
    this.items.forEach(function (p) { if (p._pin) p._pin.remove(); });
    this.items = items || [];
    if (parcels) this.parcels = parcels;
    this.invalidate();
  };

  // ---- Scale bar ------------------------------------------------------------------

  MapView.prototype.drawScale = function () {
    var c = this.toLatLng(this.w / 2, this.h / 2);
    var s = niceScale(metresPerPixel(c.lat, this.z), Math.min(110, this.w / 4));
    if (this.scaleBar._px !== Math.round(s.px)) {
      this.scaleBar._px = Math.round(s.px);
      this.scaleBar.style.width = Math.round(s.px) + "px";
    }
    if (this.scaleBar.firstChild.textContent !== s.text) this.scaleBar.firstChild.textContent = s.text;
  };

  // ---- Fitting -----------------------------------------------------------------------

  // The zoom and centre that fit points in view with some padding (pixels
  // to keep clear on each side, for panels over the map), no closer than
  // maxZ. Whole zooms, so the tiles are sharp.
  MapView.prototype.fitView = function (points, pad, maxZ) {
    if (!points.length) return null;
    pad = pad || {};
    var l = pad.left || 0, r = pad.right || 0, t = pad.top || 0, b = pad.bottom || 0;
    var lats = points.map(function (p) { return p[0]; });
    var lngs = points.map(function (p) { return p[1]; });
    var n = Math.max.apply(null, lats), so = Math.min.apply(null, lats);
    var e = Math.max.apply(null, lngs), w = Math.min.apply(null, lngs);
    var availW = Math.max(80, this.w - l - r - 48), availH = Math.max(80, this.h - t - b - 48);
    var z = maxZ || 17;
    while (z > MIN_Z) {
      var dx = (lngToTileX(e, z) - lngToTileX(w, z)) * TILE;
      var dy = (latToTileY(so, z) - latToTileY(n, z)) * TILE;
      if (dx <= availW && dy <= availH) break;
      z--;
    }
    // The middle of the box, moved so it sits in the middle of the clear area.
    var mx = ((lngToTileX(e, z) + lngToTileX(w, z)) / 2) * TILE - (l - r) / 2;
    var my = ((latToTileY(n, z) + latToTileY(so, z)) / 2) * TILE - (t - b) / 2;
    return { z: z, lat: tileYToLat(my / TILE, z), lng: tileXToLng(mx / TILE, z) };
  };
  // Fit points in view, flying there unless told not to.
  MapView.prototype.fit = function (points, opts) {
    opts = opts || {};
    var v = this.fitView(points, opts.pad, opts.maxZ || (points.length === 1 ? 16 : 17));
    if (!v) return;
    if (opts.animate === false) this.setView(v.lat, v.lng, v.z);
    else this.flyTo(v.lat, v.lng, v.z);
  };

  // ---- Pointer, wheel and keys ------------------------------------------------------

  // Drag to pan with mouse, pen or finger (let go moving and it glides);
  // two fingers pinch to zoom smoothly around the point between them.
  MapView.prototype.bindPointer = function () {
    var self = this;
    var pointers = {};
    var pinch = null;
    var samples = [];
    var downAt = null;
    var hoverAt = null;
    var hoverFrame = 0;
    function list() { return Object.keys(pointers).map(function (k) { return pointers[k]; }); }
    function local(e) {
      var r = self.el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    }
    function startPinch() {
      var l = list();
      var r = self.el.getBoundingClientRect();
      var mx = (l[0].x + l[1].x) / 2 - r.left, my = (l[0].y + l[1].y) / 2 - r.top;
      var o = self.origin();
      var W = TILE * Math.pow(2, self.z);
      pinch = { d0: Math.hypot(l[0].x - l[1].x, l[0].y - l[1].y) || 1, z0: self.z, ax: (o.x + mx) / W, ay: (o.y + my) / W };
    }
    this.dragged = false;
    this.el.addEventListener("pointerdown", function (e) {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      self.anim = null;
      self.inertia = null;
      self.wheel = null;
      if (!list().length) { downAt = { x: e.clientX, y: e.clientY }; self.dragged = false; samples = []; }
      self.el.focus({ preventScroll: true });
      try { self.el.setPointerCapture(e.pointerId); } catch (err) { /* already released */ }
      pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
      self.dragging = true;
      self.el.classList.add("is-grabbing");
      if (list().length === 2) startPinch();
    });
    this.el.addEventListener("pointermove", function (e) {
      var prev = pointers[e.pointerId];
      if (!prev) {
        // Hover, with the mouse only; checked once a frame.
        if (e.pointerType !== "mouse" || self.mode || !self.opts.onHover) {
          if (self.measure && !self.measure.done) {
            var q = local(e);
            var ll = self.toLatLng(q.x, q.y);
            self.measure.cursor = [ll.lat, ll.lng];
            self.drawEdit();
            self.measureChanged();
          }
          return;
        }
        hoverAt = local(e);
        if (!hoverFrame) {
          hoverFrame = requestAnimationFrame(function () {
            hoverFrame = 0;
            if (!hoverAt || self.isMoving()) return;
            var hit = e.target && e.target.classList && e.target.classList.contains("emap-pin") ? self.hover : self.shapeAt(hoverAt.x, hoverAt.y);
            self.setHover(hit, hoverAt.x, hoverAt.y);
          });
        }
        return;
      }
      var now = { x: e.clientX, y: e.clientY };
      pointers[e.pointerId] = now;
      // A press that moves more than a few pixels is a drag, not a click.
      if (downAt && Math.abs(now.x - downAt.x) + Math.abs(now.y - downAt.y) > 5) self.dragged = true;
      if (self.hover) self.setHover(null);
      var l = list();
      if (l.length === 2) {
        self.dragged = true;
        if (!pinch) startPinch();
        var r = self.el.getBoundingClientRect();
        var d = Math.hypot(l[0].x - l[1].x, l[0].y - l[1].y);
        var mx = (l[0].x + l[1].x) / 2 - r.left, my = (l[0].y + l[1].y) / 2 - r.top;
        // The point first between the fingers stays between them.
        self.z = clampZ(pinch.z0 + Math.log(d / pinch.d0) / Math.LN2);
        var W = TILE * Math.pow(2, self.z);
        self.cx = pinch.ax * W - mx + self.w / 2;
        self.cy = pinch.ay * W - my + self.h / 2;
        self.redraw();
        return;
      }
      if (!self.dragged) return;
      samples.push({ t: performance.now(), x: now.x, y: now.y });
      if (samples.length > 8) samples.shift();
      self.panBy(now.x - prev.x, now.y - prev.y);
    });
    function end(e) {
      if (!pointers[e.pointerId]) return;
      delete pointers[e.pointerId];
      if (list().length < 2) pinch = null;
      if (list().length) {
        samples = [];
        return;
      }
      self.dragging = false;
      self.el.classList.remove("is-grabbing");
      // Speed over the last 80 ms of the drag, in pixels a millisecond.
      var t = performance.now();
      var recent = samples.filter(function (s) { return t - s.t < 80; });
      if (self.dragged && recent.length >= 2 && !REDUCED_MOTION) {
        var a = recent[0], b = recent[recent.length - 1];
        var dt = Math.max(8, b.t - a.t);
        var vx = (b.x - a.x) / dt, vy = (b.y - a.y) / dt;
        var speed = Math.hypot(vx, vy);
        if (speed > 0.25) {
          var cap = Math.min(1, 3 / speed);
          self.inertia = { vx: vx * cap, vy: vy * cap, t: t };
        }
      }
      self.redraw();
    }
    this.el.addEventListener("pointerup", end);
    this.el.addEventListener("pointercancel", end);
    this.el.addEventListener("pointerleave", function (e) {
      if (e.pointerType === "mouse" && !pointers[e.pointerId]) { hoverAt = null; self.setHover(null); }
    });
    // A click (not a drag) adds a corner while drawing, a point while
    // measuring, otherwise selects the shape under it (or nothing).
    this.el.addEventListener("click", function (e) {
      if (self.dragged) return;
      var q = local(e);
      var pos = self.toLatLng(q.x, q.y);
      if (self.mode === "draw") {
        self.draft.rings[0].push([pos.lat, pos.lng]);
        self.drawEdit();
        if (self.opts.onDraftChange) self.opts.onDraftChange();
        return;
      }
      if (self.mode === "measure-line" || self.mode === "measure-area") {
        var m = self.measure;
        if (m.done) { m.pts = []; m.done = false; }
        m.pts.push([pos.lat, pos.lng]);
        self.drawEdit();
        self.measureChanged();
        return;
      }
      if (self.mode === "align") {
        if (self.opts.onAlignClick) self.opts.onAlignClick(q.x, q.y);
        return;
      }
      if (self.mode) return;
      if (self.opts.onSelect) self.opts.onSelect(self.shapeAt(q.x, q.y), { from: "map" });
    });
    this.el.addEventListener("dblclick", function (e) {
      // While drawing, a double-click closes the shape instead of zooming.
      if (self.mode === "draw") {
        e.preventDefault();
        if (self.opts.onFinishDraw) self.opts.onFinishDraw();
        return;
      }
      if (self.mode === "measure-line" || self.mode === "measure-area") {
        e.preventDefault();
        var m = self.measure;
        // The double-click's two clicks added the last point twice.
        if (m.pts.length > 1) m.pts.pop();
        m.done = true;
        m.cursor = null;
        self.drawEdit();
        self.measureChanged();
        return;
      }
      if (self.mode) return;
      var q = local(e);
      self.zoomBy(e.shiftKey ? -1 : 1, q.x, q.y);
    });
  };

  // The wheel and trackpad zoom smoothly around the pointer. A mouse wheel
  // notch is about half a zoom; a trackpad's many small events add up.
  // Pinching on a trackpad arrives as a wheel event with ctrlKey set.
  MapView.prototype.bindWheel = function () {
    var self = this;
    this.el.addEventListener("wheel", function (e) {
      e.preventDefault();
      var dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
      var dz = Math.max(-1, Math.min(1, -dy * (e.ctrlKey ? 0.012 : 0.0045)));
      var r = self.el.getBoundingClientRect();
      var base = self.wheel ? self.wheel.target : self.anim && self.anim.type === "zoom" ? self.anim.z1 : self.z;
      self.anim = null;
      self.inertia = null;
      self.wheel = { target: clampZ(base + dz), sx: e.clientX - r.left, sy: e.clientY - r.top, t: performance.now() };
      if (self.hover) self.setHover(null);
      self.hold(180);
      self.redraw();
    }, { passive: false });
  };

  MapView.prototype.bindKeys = function () {
    var self = this;
    this.el.addEventListener("keydown", function (e) {
      if (e.target !== self.el || e.altKey || e.ctrlKey || e.metaKey) return;
      var step = 120;
      var moves = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
      if (moves[e.key]) { e.preventDefault(); self.panSmooth(moves[e.key][0], moves[e.key][1]); }
      else if (e.key === "+" || e.key === "=") { e.preventDefault(); self.zoomBy(1); }
      else if (e.key === "-" || e.key === "_") { e.preventDefault(); self.zoomBy(-1); }
    });
  };

  // ---- A picture of the view -------------------------------------------------------
  //
  // The view drawn onto a canvas at twice the screen's pixels and saved as
  // PNG. Tiles come from another site: they are fetched again asking for
  // CORS, and if any cannot be (or the canvas ends up tainted, which would
  // stop it being saved) the picture has the land, plans and pins over a
  // plain background instead, and says so. Perspective plans are drawn with
  // the nearest flat fit, which is close at estate scale.

  MapView.prototype.exportPng = function (opts) {
    var self = this;
    opts = opts || {};
    var W = this.w, H = this.h, K = 2;
    var o = this.origin();
    var tiles = Object.keys(this.tiles).map(function (key) { return self.tiles[key]; })
      .filter(function (t) { return t._z === self.tileZ && t._ok && !t._failed && self.tileOnScreen(t, o); });

    function loadCors(t) {
      return new Promise(function (resolve) {
        var img = new Image();
        img.crossOrigin = "anonymous";
        img.referrerPolicy = "strict-origin-when-cross-origin";
        var timer = setTimeout(function () { resolve(null); }, 6000);
        img.onload = function () { clearTimeout(timer); resolve({ img: img, t: t }); };
        img.onerror = function () { clearTimeout(timer); resolve(null); };
        img.src = t.src;
      });
    }

    function hatchPattern(g) {
      var c = document.createElement("canvas");
      c.width = c.height = 8;
      var x = c.getContext("2d");
      x.fillStyle = "#ECE8E1";
      x.fillRect(0, 0, 8, 8);
      x.strokeStyle = "#8A857D";
      x.lineWidth = 1.2;
      x.beginPath();
      x.moveTo(-2, 10); x.lineTo(10, -2);
      x.moveTo(-2, 2); x.lineTo(2, -2);
      x.moveTo(6, 10); x.lineTo(10, 6);
      x.stroke();
      return g.createPattern(c, "repeat");
    }

    function render(loaded) {
      var c = document.createElement("canvas");
      c.width = Math.round(W * K);
      c.height = Math.round(H * K);
      var g = c.getContext("2d");
      g.scale(K, K);
      g.fillStyle = "#F3F0EA";
      g.fillRect(0, 0, W, H);
      if (loaded) {
        if (self.base === "muted" && "filter" in g) g.filter = MUTED_FILTER;
        loaded.forEach(function (x) {
          var r = self.tileRect(x.t, o);
          g.drawImage(x.img, r.x, r.y, TILE * r.s + 0.5, TILE * r.s + 0.5);
        });
        if ("filter" in g) g.filter = "none";
      }
      // Plans.
      if (self.plansOn()) {
        self.plans.forEach(function (plan) {
          if (!plan.shown || !plan._img || !plan._img.complete) return;
          var M = self.planMatrix(plan);
          if (!M) return;
          if (M[6] || M[7]) {
            var w = plan.imageWidth, hh = plan.imageHeight;
            M = solveAffine([[0, 0], [w, 0], [w, hh], [0, hh], [w / 2, hh / 2]].map(function (q) { var s = applyH(M, q[0], q[1]); return [q[0], q[1], s.x, s.y]; }));
            if (!M) return;
          }
          g.save();
          g.globalAlpha = plan.opacity;
          g.setTransform(K * M[0], K * M[3], K * M[1], K * M[4], K * M[2], K * M[5]);
          g.drawImage(plan._img, 0, 0, plan.imageWidth, plan.imageHeight);
          g.restore();
        });
      }
      // Land.
      var layer = self.landLayer();
      var keys = self.keys();
      var hatch = hatchPattern(g);
      var sel = self.selectedItem();
      function shape(d, fill, stroke, opts2) {
        if (!d) return;
        var path = new Path2D(d);
        if (fill) {
          g.globalAlpha = opts2.fillAlpha;
          g.fillStyle = fill === HATCH ? hatch : fill;
          g.fill(path, "evenodd");
        }
        g.globalAlpha = opts2.strokeAlpha || 0.9;
        g.strokeStyle = stroke;
        g.lineWidth = opts2.width || 1;
        g.setLineDash(opts2.dashed ? [5, 3] : []);
        g.stroke(path);
        g.setLineDash([]);
        g.globalAlpha = 1;
      }
      self.visibleParcels(0).forEach(function (p) {
        var st = layer.style(p, keys);
        if (!st) return;
        shape(self.pathData(p, p.rings), st.fill, st.stroke, { fillAlpha: st.fill === HATCH ? 0.85 : 0.34, dashed: st.dashed });
      });
      var pinLayer = self.pinColours();
      self.items.forEach(function (p) {
        if (!p.boundary || !p.boundary.length || !self.visible(p)) return;
        var col = pinLayer.colour(p);
        shape(self.pathData(p, [p.boundary]), col, col, { fillAlpha: 0.2 });
      });
      if (sel) {
        var rings = sel.rings || (sel.boundary && sel.boundary.length ? [sel.boundary] : null);
        if (rings && rings.length) shape(self.pathData(sel, rings), null, "#1E1E1C", { width: 1.6, strokeAlpha: 1 });
      }
      // Pins.
      self.items.forEach(function (p) {
        if (!p._shown) return;
        var col = pinLayer.colour(p);
        g.beginPath();
        g.arc(p._sx, p._sy, 6, 0, Math.PI * 2);
        g.fillStyle = p.locationApprox ? "rgba(253,252,250,0.9)" : col;
        g.fill();
        g.lineWidth = 1.5;
        g.strokeStyle = p.locationApprox ? col : "#FDFCFA";
        g.setLineDash(p.locationApprox ? [2, 2] : []);
        g.stroke();
        g.setLineDash([]);
      });
      // Labels as on screen.
      g.font = "500 " + LABEL_FONT + "px Inter, system-ui, sans-serif";
      g.textBaseline = "middle";
      g.lineJoin = "round";
      self.labels.forEach(function (l) {
        g.textAlign = l.anchor === "start" ? "left" : "center";
        g.lineWidth = 3;
        g.strokeStyle = "rgba(253,252,250,0.92)";
        g.strokeText(l.text, l.x, l.y);
        g.fillStyle = "#1E1E1C";
        g.fillText(l.text, l.x, l.y);
      });
      // Title, scale and credit.
      if (opts.title) {
        g.fillStyle = "rgba(253,252,250,0.94)";
        g.fillRect(12, 12, Math.min(W - 24, 360), 50);
        g.textAlign = "left";
        g.fillStyle = "#1E1E1C";
        g.font = "500 20px 'Cormorant Garamond', Georgia, serif";
        g.fillText(opts.title, 24, 32);
        g.font = "400 11px Inter, system-ui, sans-serif";
        g.fillStyle = "#77736C";
        g.fillText(opts.subtitle || "", 24, 50);
      }
      var cen = self.toLatLng(W / 2, H / 2);
      var sc = niceScale(metresPerPixel(cen.lat, self.z), Math.min(110, W / 4));
      g.fillStyle = "rgba(253,252,250,0.94)";
      g.fillRect(12, H - 34, sc.px + 60, 22);
      g.strokeStyle = "#1E1E1C";
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(20.5, H - 26); g.lineTo(20.5, H - 20.5); g.lineTo(20.5 + sc.px, H - 20.5); g.lineTo(20.5 + sc.px, H - 26);
      g.stroke();
      g.fillStyle = "#1E1E1C";
      g.font = "400 11px Inter, system-ui, sans-serif";
      g.textAlign = "left";
      g.fillText(sc.text, 26 + sc.px, H - 22);
      var src = self.source();
      var credit = loaded ? (src === OSM ? "\u00a9 OpenStreetMap contributors" : src.attribution) : "Base map left out: its tiles could not be copied into a picture";
      g.textAlign = "right";
      var cw = g.measureText(credit).width;
      g.fillStyle = "rgba(253,252,250,0.94)";
      g.fillRect(W - cw - 24, H - 22, cw + 24, 22);
      g.fillStyle = "#3A3936";
      g.fillText(credit, W - 12, H - 11);
      return c;
    }

    return Promise.all(tiles.map(loadCors)).then(function (loaded) {
      var withTiles = loaded.length > 0 && loaded.every(Boolean);
      var canvas = render(withTiles ? loaded : null);
      if (withTiles) {
        try {
          canvas.getContext("2d").getImageData(0, 0, 1, 1);
        } catch (e) {
          withTiles = false;
          canvas = render(null);
        }
      }
      return new Promise(function (resolve, reject) {
        try {
          canvas.toBlob(function (b) {
            if (b) resolve({ blob: b, tiles: withTiles });
            else reject(new Error("This browser could not make the picture."));
          }, "image/png");
        } catch (e) {
          // Tainted after all: draw it once more without tiles.
          render(null).toBlob(function (b) { resolve({ blob: b, tiles: false }); }, "image/png");
        }
      });
    });
  };

  // ------------------------------------------------------------------------
  // The page
  // ------------------------------------------------------------------------

  function ha(n) {
    return (Number(n) || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " ha";
  }
  function haShort(n) {
    var v = Number(n) || 0;
    return v.toLocaleString("en-GB", { maximumFractionDigits: v >= 100 ? 0 : v >= 10 ? 1 : 2 }) + " ha";
  }

  // A legend swatch: a filled square, a hatch, an outline, a dashed square,
  // or a round pin.
  function swatch(kind, colour) {
    var s = h("span", { class: "emap-swatch is-" + kind, "aria-hidden": "true" });
    if (kind === "fill" || kind === "pin") s.style.background = colour;
    if (kind === "dashed" || kind === "outline" || kind === "approx") s.style.borderColor = colour;
    if (kind === "dashed") s.style.background = colour;
    return s;
  }

  // Colours for holdings and grants, the largest first, so the same page
  // always gives the same tenant the same colour.
  function landKeys(parcels) {
    var ten = {}, gr = {};
    parcels.forEach(function (p) {
      if (p.tenancy) {
        var t = ten[p.tenancy] || (ten[p.tenancy] = { id: p.tenancy, name: p.tenant || p.tenancy, ha: 0, live: p.holding !== "ended", rent: p.rent, parcels: [] });
        t.ha += p.hectares || 0;
        t.parcels.push(p);
      }
      (p.grants || []).forEach(function (g) {
        var x = gr[g.id] || (gr[g.id] = { id: g.id, name: g.title, ha: 0 });
        x.ha += p.hectares || 0;
      });
    });
    function ranked(o) {
      return Object.keys(o).map(function (k) { return o[k]; }).sort(function (a, b) { return b.ha - a.ha; });
    }
    // Plan holdings not linked to a tenancy, grouped by the land module's key.
    var unl = {};
    parcels.forEach(function (p) {
      if (p.holding === "in-hand" || p.tenancy || !p.holdingColour) return;
      var k = p.holdingKey || p.holdingLabel || p.holdingColour;
      var u = unl[k] || (unl[k] = { key: k, name: p.holdingLabel || "Unnamed holding", colour: p.holdingColour, ha: 0, parcels: [] });
      u.ha += p.hectares || 0;
      u.parcels.push(p);
    });
    var keys = { tenancy: {}, grant: {}, tenancies: ranked(ten), grants: ranked(gr), byTenancy: ten, unlinked: ranked(unl) };
    keys.tenancies.forEach(function (t, i) { t.colour = keys.tenancy[t.id] = PALETTE[i % PALETTE.length]; });
    keys.grants.forEach(function (g, i) { g.colour = keys.grant[g.id] = PALETTE[i % PALETTE.length]; });
    keys.inHandHa = parcels.filter(function (p) { return p.holding === "in-hand"; }).reduce(function (s, p) { return s + (p.hectares || 0); }, 0);
    return keys;
  }

  // The legend rows of a land layer, each with the hectares in it.
  function landRows(key, parcels, keys) {
    var layer = LAND_LAYERS[key];
    if (!layer || key === "none") return [];
    var haBy = {};
    parcels.forEach(function (p) { var c = layer.cat(p, keys); haBy[c] = (haBy[c] || 0) + (p.hectares || 0); });
    var rows = [];
    function row(cat, kind, colour, label) {
      if (!(cat in haBy)) return;
      rows.push({ cat: cat, kind: kind, colour: colour, label: label, ha: haBy[cat] });
    }
    if (key === "landuse") {
      Object.keys(USE_LABELS).forEach(function (u) { row(u, "fill", USE_COLOURS[u], USE_LABELS[u]); });
      row("", "outline", OUTLINE, "Use not recorded");
    } else if (key === "holdings") {
      row("in-hand", "hatch", null, "In hand");
      keys.tenancies.forEach(function (t) { row("t:" + t.id, "fill", t.colour, t.name + (t.live ? "" : " (ended)")); });
      keys.unlinked.forEach(function (u) { row("u:" + u.key, "dashed", u.colour, u.name + " (plan, not linked)"); });
      row("none", "outline", OUTLINE, "Not recorded");
    } else if (key === "grants") {
      keys.grants.forEach(function (g) { row("g:" + g.id, "fill", g.colour, g.name); });
      row("none", "outline", OUTLINE, "Not under an agreement");
    } else if (key === "woodland") {
      Object.keys(MGMT_LABELS).forEach(function (m) { row(m, "fill", MGMT_COLOURS[m], MGMT_LABELS[m]); });
      row("unrecorded", "fill", WOOD_DEFAULT, "Management not recorded");
      row("open", "outline", "#B5B0A7", "Not woodland");
    }
    return rows;
  }

  function holdingText(p) {
    if (p.holding === "let") return "Let to " + p.tenant;
    if (p.holding === "ended") return "Linked to an ended tenancy" + (p.tenant ? " (" + p.tenant + ")" : "");
    if (p.holding === "in-hand") return "In hand";
    if (p.holdingLabel && !p.tenancy) return "On the plan as " + p.holdingLabel + ", not linked to a tenancy yet";
    return "Not recorded";
  }

  // Whole pounds for the big figures in the drawer; pence stay in the lists.
  function pounds(p) {
    return p === null || p === undefined ? "-" : "\u00a3" + Math.round(p / 100).toLocaleString("en-GB");
  }

  function dateText(iso) { return iso ? A.date(iso) : "-"; }

  // #/map, or #/map/<layer>[/<register>/<id>] from links elsewhere:
  //   #/map/holdings/tenancies/TN-..  one holding, fitted to view
  //   #/map/grants/grants/GR-..       land under one agreement
  //   #/map/landuse/parcels/LP-..     one parcel selected
  //   #/map/woodland/use/woodland     one land use
  //   #/map/holdings/holding/in-hand  let, in-hand, ended or unknown
  function mapPage(parts) {
    parts = parts || [];
    if (parts[0] && LAND_LAYERS[parts[0]]) saved.land = parts[0];
    else if (parts[0] && LAYERS[parts[0]]) { saved.layer = parts[0]; saved.pins = true; }
    var what = parts[1], id = parts[2] ? decodeURIComponent(parts[2]) : null;
    if (what && id) {
      var map = { tenancies: "tenancy:", grants: "grant:", use: "use:", holding: "holding:" };
      if (map[what]) { saved.filter = map[what] + (what === "use" && id === "none" ? "" : id); saved.select = null; }
      else if (what === "parcels" || what === "properties") { saved.filter = ""; saved.select = id; }
      saved.focus = true;
    }
    planUrls.forEach(function (u) { URL.revokeObjectURL(u); });
    planUrls = [];
    A.show(h("div", { class: "emap-page is-loading" }, h("h1", { class: "emap-sr", text: "Estate map" }), h("p", { class: "emap-loading muted", text: "Loading the map\u2026" })));
    UI.load().then(function () { return A.api("GET", "mapdata"); }).then(function (data) {
      drawPage(data);
    }).catch(function (e) {
      A.show(h("h1", { text: "Estate map" }), h("p", { class: "error", text: e.message }));
    });
  }

  function reload() { mapPage([]); }

  function filterMatch(f, p) {
    if (!f) return true;
    var i = f.indexOf(":");
    var kind = i < 0 ? f : f.slice(0, i), val = i < 0 ? "" : f.slice(i + 1);
    if (kind === "use") return (p.landUse || "") === val;
    if (kind === "holding") return p.holding === val;
    if (kind === "tenancy") return p.tenancy === val;
    if (kind === "grant") return (p.grants || []).some(function (g) { return g.id === val; });
    return true;
  }

  function filterOptions(data, keys) {
    var opts = [["", "All land"]];
    var uses = {};
    data.parcels.forEach(function (p) { uses[p.landUse || ""] = true; });
    Object.keys(USE_LABELS).forEach(function (u) { if (uses[u]) opts.push(["use:" + u, USE_LABELS[u]]); });
    if (uses[""]) opts.push(["use:", "Use not recorded"]);
    opts.push(["holding:let", "Let"], ["holding:in-hand", "In hand"], ["holding:ended", "On an ended tenancy"], ["holding:unknown", "Holding not recorded"]);
    keys.tenancies.forEach(function (t) { opts.push(["tenancy:" + t.id, "Holding: " + t.name]); });
    keys.grants.forEach(function (g) { opts.push(["grant:" + g.id, "Grant: " + g.name]); });
    if (saved.filter && !opts.some(function (o) { return o[0] === saved.filter; })) opts.push([saved.filter, "Linked record (no land)"]);
    return opts;
  }

  function median(xs) {
    var s = xs.slice().sort(function (a, b) { return a - b; });
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  }

  function isSmall() { return window.matchMedia ? window.matchMedia("(max-width: 640px)").matches : window.innerWidth <= 640; }

  function drawPage(data) {
    data.parcels = data.parcels || [];
    data.tenancies = data.tenancies || {};
    var aerial = (data.basemaps && data.basemaps.aerial) || null;
    if (saved.base === "aerial" && !aerial) saved.base = "muted";
    var selectedId = null;
    var byId = {};
    data.properties.forEach(function (p) { byId[p.id] = p; });
    data.parcels.forEach(function (p) { byId[p.id] = p; });
    data.placed = data.properties.filter(function (p) { return p.lat !== null; }).length;
    var keys = landKeys(data.parcels);
    var hasLand = Boolean(data.checks && data.checks.land);
    var small = isSmall();

    // Land that goes with each property: parcels linked to it, or let under
    // one of its live tenancies.
    var parcelsByProperty = {}, parcelsByTenancy = {};
    data.parcels.forEach(function (q) {
      if (q.property) (parcelsByProperty[q.property] = parcelsByProperty[q.property] || []).push(q);
      if (q.tenancy) (parcelsByTenancy[q.tenancy] = parcelsByTenancy[q.tenancy] || []).push(q);
    });
    function landOf(p) {
      var seen = {}, out = [];
      var all = (parcelsByProperty[p.id] || []).slice();
      (p.tenancies || []).forEach(function (t) { all = all.concat(parcelsByTenancy[t] || []); });
      all.forEach(function (q) { if (!seen[q.id]) { seen[q.id] = true; out.push(q); } });
      return out;
    }
    var propHa = {};
    data.properties.forEach(function (p) {
      var land = landOf(p);
      var sum = land.reduce(function (s, q) { return s + (q.hectares || 0); }, 0);
      propHa[p.id] = land.length && sum > 0 ? { ha: sum, parcels: land.length } : p.hectares ? { ha: p.hectares, fromAcres: true } : null;
    });

    function hiddenLand() { return saved.hiddenLand[saved.land] || (saved.hiddenLand[saved.land] = {}); }
    function hiddenPins() { return saved.hiddenPins[saved.layer] || (saved.hiddenPins[saved.layer] = {}); }
    function landCat(p) { return (LAND_LAYERS[saved.land] || LAND_LAYERS.none).cat(p, keys); }
    function parcelShown(p) { return filterMatch(saved.filter, p) && !hiddenLand()[landCat(p)]; }
    function pinShown(p) { return !hiddenPins()[LAYERS[saved.layer].colour(p)]; }

    // ---- The frame: map, floating panels and the detail drawer --------------

    var root = h("div", { class: "emap-page" });
    var panel = h("div", { class: "emap-drawer__body" });
    var drawerKind = null;
    var grip = h("button", { type: "button", class: "emap-drawer__grip", "aria-label": "Drag down to close, or tap to make taller" });
    var drawer = h("aside", { class: "emap-card emap-drawer", "aria-label": "Details" },
      grip,
      h("button", { type: "button", class: "emap-btn emap-drawer__close", "aria-label": "Close", title: "Close (Esc)", onclick: function () { closeAll(); } }, icon(ICONS.close)),
      panel);
    drawer.inert = true;

    // The layers panel folds to its heading while the drawer is open, and
    // opens again after if it was open before.
    var layersWasOpen = null;
    function openDrawer(kind) {
      if (layersWasOpen === null && typeof setLayersOpen === "function") {
        layersWasOpen = saved.layersOpen;
        setLayersOpen(false);
      }
      drawerKind = kind;
      root.classList.add("has-drawer");
      drawer.inert = false;
      panel.scrollTop = 0;
    }
    function closeDrawer() {
      if (layersWasOpen !== null) {
        setLayersOpen(layersWasOpen);
        layersWasOpen = null;
      }
      drawerKind = null;
      root.classList.remove("has-drawer");
      root.classList.remove("sheet-tall");
      drawer.inert = true;
    }
    function fillPanel(nodes, kind) {
      panel.textContent = "";
      A.append(panel, nodes);
      openDrawer(kind || "mode");
    }
    // Closing the drawer while drawing or aligning cancels that too.
    function closeAll() {
      if (view.mode && view.mode.indexOf("measure") !== 0) return cancelMode();
      selectedId = null;
      closeDrawer();
      view.redraw();
    }

    // On a phone the drawer is a sheet from the bottom: tap the grip to make
    // it taller, drag it down to close.
    (function () {
      var start = null;
      grip.addEventListener("pointerdown", function (e) { start = e.clientY; grip.setPointerCapture(e.pointerId); });
      grip.addEventListener("pointermove", function (e) {
        if (start === null) return;
        var dy = Math.max(0, e.clientY - start);
        drawer.style.transform = dy ? "translateY(" + dy + "px)" : "";
      });
      function up(e) {
        if (start === null) return;
        var dy = e.clientY - start;
        start = null;
        drawer.style.transform = "";
        if (dy > 70) closeAll();
        else if (Math.abs(dy) < 6) root.classList.toggle("sheet-tall");
      }
      grip.addEventListener("pointerup", up);
      grip.addEventListener("pointercancel", up);
    })();

    // Room kept clear of the panels when fitting something in view.
    function pad() {
      if (isSmall()) return { top: 72, bottom: root.classList.contains("has-drawer") ? Math.round(view.h * 0.5) : 24, left: 0, right: 0 };
      return { top: 24, left: 24, bottom: 24, right: root.classList.contains("has-drawer") ? 400 : 260 };
    }

    // ---- Hover card --------------------------------------------------------------

    var hv = { name: h("b"), line: h("span"), area: h("span", { class: "emap-hovercard__ha" }) };
    var hoverEl = h("div", { class: "emap-hovercard", "aria-hidden": "true", hidden: true }, hv.name, hv.line, hv.area);
    function hoverCard(item, sx, sy) {
      view.el.classList.toggle("is-pointer", Boolean(item));
      if (!item || view.mode) { hoverEl.hidden = true; return; }
      hv.name.textContent = item.name;
      if (item.rings) {
        hv.line.textContent = item.tenant || (item.holding === "in-hand" ? "In hand" : item.holdingLabel || USE_LABELS[item.landUse] || "");
        hv.area.textContent = ha(item.hectares);
      } else {
        hv.line.textContent = item.tenant || item.occupancy || "";
        var hp = propHa[item.id];
        hv.area.textContent = hp ? ha(hp.ha) : KIND_LABELS[item.kind] || "";
      }
      hoverEl.hidden = false;
      var x = Math.max(8, Math.min(sx + 16, view.w - 236));
      var y = sy + 16 > view.h - 90 ? sy - 82 : sy + 16;
      hoverEl.style.transform = "translate(" + Math.round(x) + "px," + Math.round(y) + "px)";
    }

    // ---- The map -------------------------------------------------------------------

    var view = new MapView({
      z: saved.z || data.zoom || 14,
      lat: saved.lat !== null ? saved.lat : data.centre.lat,
      lng: saved.lng !== null ? saved.lng : data.centre.lng,
      base: saved.base,
      aerial: aerial,
      controls: false,
      layer: function () { return saved.layer; },
      landLayer: function () { return hasLand ? saved.land : "none"; },
      landKeys: function () { return keys; },
      parcelShown: parcelShown,
      isShown: pinShown,
      pinsOn: function () { return saved.pins; },
      plansOn: function () { return saved.plansOn; },
      selected: function () { return selectedId; },
      onSelect: function (p) {
        // A click on empty map closes the details, not a form.
        if (!p) { if (drawerKind === "detail") closeAll(); return; }
        select(p);
      },
      onHover: hoverCard,
      onDrop: move,
      onMove: function (c) { saved.z = c.z; saved.lat = c.lat; saved.lng = c.lng; updateReadout(); },
      onDraftChange: function () { if (draftInfo) draftInfo(); },
      onFinishDraw: function () { finishDraw(); },
      onAlignClick: function (sx, sy) { alignClick(sx, sy); },
      onAlignChange: function () { renderAlign(); },
      onMeasure: renderMeasure,
    });

    function select(p, opts) {
      selectedId = p ? p.id : null;
      hoverEl.hidden = true;
      if (p) fillPanel(p.rings ? parcelDetail(p) : propertyDetail(p), "detail");
      else if (drawerKind === "detail") closeDrawer();
      view.redraw();
      if (p && opts && opts.fly) flyToItem(p);
    }

    function flyToItem(p) {
      if (p.rings && p.rings.length) return view.fit(parcelPoints([p]), { pad: pad(), maxZ: 16 });
      if (p.lat !== null && p.lat !== undefined) view.fit([[p.lat, p.lng]], { pad: pad(), maxZ: Math.max(16, Math.round(view.z)) });
    }

    // ---- Detail drawer contents ------------------------------------------------

    function figure(value, label, note) {
      return h("div", { class: "emap-fig" }, h("b", { text: value }), h("span", { text: label }), note ? h("small", { text: note }) : null);
    }
    function facts(rows) {
      return h("dl", { class: "emap-facts" }, rows.filter(Boolean).map(function (r) { return [h("dt", { text: r[0] }), h("dd", { text: r[1] })]; }));
    }
    // A row in "Needs attention": a dot coloured by how urgent, and words.
    function check(tone, text) {
      return h("li", { class: "emap-check is-" + tone }, h("i", { "aria-hidden": "true" }), h("span", { text: text }));
    }
    function countCheck(n, one, many, none, notRecorded, toneFor) {
      if (n === null || n === undefined) return check("muted", notRecorded);
      if (!n) return check("good", none);
      return check(toneFor ? toneFor(n) : "warn", n + " " + (n === 1 ? one : many));
    }
    function leaseRows(t) {
      if (!t) return [];
      return [
        ["Lease start", dateText(t.startDate)],
        ["Lease end", dateText(t.endDate)],
        t.reviewDate ? ["Rent review", dateText(t.reviewDate)] : null,
        t.breakDate ? ["Break", dateText(t.breakDate)] : null,
      ];
    }
    function linkList(items) {
      return h("ul", { class: "emap-links" }, items.filter(Boolean).map(function (x) { return h("li", null, h("a", { href: x[0], text: x[1] })); }));
    }
    function actionsRow(buttons) {
      buttons = buttons.filter(Boolean);
      return buttons.length ? h("div", { class: "emap-actions" }, buttons) : null;
    }
    function smallButton(text, fn, primary) {
      return h("button", { type: "button", class: primary ? "emap-action is-primary" : "emap-action", text: text, onclick: fn });
    }

    function propertyDetail(p) {
      var hp = propHa[p.id];
      var tens = (p.tenancies || []).map(function (id) { return data.tenancies[id]; }).filter(Boolean);
      var t = tens[0];
      var perHa = hp && hp.ha > 0 && p.annualRent ? pounds(p.annualRent / hp.ha) : "-";
      var land = landOf(p).filter(function (q) { return q.rings.length; });
      return [
        h("p", { class: "emap-eyebrow", text: [KIND_LABELS[p.kind] || p.kind, p.postcode].filter(Boolean).join(", ") }),
        h("h2", { class: "emap-title", text: p.name }),
        h("p", { class: "emap-sub", text: p.tenant ? (p.occupancy === "Family use" ? "Family use, " : "Let to ") + p.tenant : p.occupancy || "" }),
        h("div", { class: "emap-figs" },
          figure(p.annualRent ? pounds(p.annualRent) : "-", "Rent a year"),
          figure(hp ? haShort(hp.ha) : "-", "Hectares", hp ? (hp.fromAcres ? "from acres on record" : hp.parcels + " parcel" + (hp.parcels === 1 ? "" : "s")) : null),
          figure(perHa, "Rent per ha", perHa !== "-" ? "estimate" : null)),
        h("h3", { class: "emap-h", text: "Needs attention" }),
        h("ul", { class: "emap-checks" },
          countCheck(p.openCases, "open case", "open cases", "No open cases", "Cases not recorded"),
          p.openRepairs === null ? check("muted", "Repairs not recorded")
            : p.hazard ? check("bad", p.openRepairs + " open repair" + (p.openRepairs === 1 ? "" : "s") + ", one is a hazard")
              : countCheck(p.openRepairs, "open repair", "open repairs", "No open repairs"),
          countCheck(p.complianceMissing, "certificate missing", "certificates missing", "Certificates complete", "Compliance not checked", function (n) { return n >= 3 ? "bad" : "warn"; })),
        h("h3", { class: "emap-h", text: "Tenancy" }),
        t ? facts([["Tenant", t.tenant || "-"], ["Rent a year", t.rent !== null ? A.money(t.rent) : "-"]].concat(leaseRows(t)))
          : h("p", { class: "emap-muted", text: p.occupancy === "Vacant" ? "Vacant. No live tenancy." : "No live tenancy." }),
        tens.length > 1 ? h("p", { class: "emap-muted", text: "And " + (tens.length - 1) + " more live tenanc" + (tens.length === 2 ? "y" : "ies") + " here." }) : null,
        facts([["Position", p.lat === null ? "Not on the map" : p.locationApprox ? "From postcode, not checked" : "Checked"]]),
        linkList([["#/reg/properties/" + encodeURIComponent(p.id), "Open the property record"]].concat(tens.map(function (x) { return ["#/reg/tenancies/" + encodeURIComponent(x.id), "Open the tenancy, " + (x.tenant || x.id)]; }))),
        actionsRow([
          land.length ? smallButton("Show its land", function () { view.fit(parcelPoints(land), { pad: pad() }); }) : null,
          p.lat === null && data.canPosition ? smallButton("Put it at the middle of the map", function () { placeAtCentre(p); }) : null,
        ]),
      ];
    }

    function parcelDetail(p) {
      var t = p.tenancy ? data.tenancies[p.tenancy] : null;
      var hk = p.tenancy ? keys.byTenancy[p.tenancy] : null;
      var rent = t && t.rent !== null ? t.rent : p.rent;
      var perHa = rent && hk && hk.ha > 0 ? pounds(rent / hk.ha) : "-";
      var areaNote = p.areaHa !== null ? "measured" : p.hectaresStated !== null ? "stated" : null;
      var prop = t && t.property ? byId[t.property] : p.property ? byId[p.property] : null;
      var isWood = woody(p);
      return [
        h("p", { class: "emap-eyebrow", text: "Parcel" + (p.parcelId ? ", " + p.parcelId : "") }),
        h("h2", { class: "emap-title", text: p.name }),
        h("p", { class: "emap-sub", text: holdingText(p) }),
        p.toConfirm ? h("p", null, h("span", { class: "pill declined", text: "To confirm" })) : null,
        h("div", { class: "emap-figs" },
          figure(haShort(p.hectares), "Hectares", areaNote + (p.areaHa !== null && p.hectaresStated !== null ? ", " + haShort(p.hectaresStated) + " stated" : "")),
          figure(rent ? pounds(rent) : "-", rent ? "Rent a year, holding" : "Rent a year"),
          figure(perHa, "Rent per ha", perHa !== "-" ? "over " + haShort(hk.ha) : null)),
        t || prop ? h("h3", { class: "emap-h", text: "Needs attention" }) : null,
        t || prop ? h("ul", { class: "emap-checks" },
          countCheck(t ? t.openCases : prop ? prop.openCases : null, "open case", "open cases", "No open cases", "Cases not recorded"),
          countCheck(t ? t.openRepairs : prop ? prop.openRepairs : null, "open repair", "open repairs", "No open repairs", "Repairs not recorded"),
          prop ? countCheck(prop.complianceMissing, "certificate missing", "certificates missing", "Certificates complete", "Compliance not checked", function (n) { return n >= 3 ? "bad" : "warn"; }) : null) : null,
        t ? h("h3", { class: "emap-h", text: "Tenancy" }) : null,
        t ? facts([["Tenant", t.tenant || "-"], t.propertyName ? ["Property", t.propertyName] : null].concat(leaseRows(t))) : null,
        h("h3", { class: "emap-h", text: "Land" }),
        facts([
          ["Land use", USE_LABELS[p.landUse] || "Not recorded"],
          isWood ? ["Compartment", p.compartment || "-"] : null,
          isWood ? ["Management", MGMT_LABELS[p.management] || "-"] : null,
          isWood && p.species ? ["Species", p.species] : null,
          hk ? ["Holding", haShort(hk.ha) + " in " + hk.parcels.length + " parcel" + (hk.parcels.length === 1 ? "" : "s")] : null,
          ["Grants", p.grants.length ? p.grants.map(function (g) { return g.title; }).join("; ") : "None"],
          ["Designations", p.designations.length ? p.designations.join(", ") : "None recorded"],
        ]),
        !p.rings.length ? h("p", { class: "emap-muted", text: "No boundary yet, so it is not drawn on the map." }) : null,
        linkList([
          ["#/reg/parcels/" + encodeURIComponent(p.id), "Open the parcel record"],
          p.tenancy ? ["#/reg/tenancies/" + encodeURIComponent(p.tenancy), "Open the tenancy"] : null,
          prop ? ["#/reg/properties/" + encodeURIComponent(prop.id), "Open " + prop.name] : null,
        ].concat(p.grants.map(function (g) { return ["#/reg/grants/" + encodeURIComponent(g.id), g.title]; }))),
        actionsRow([
          p.tenancy ? smallButton("Show only this holding", function () { setFilter("tenancy:" + p.tenancy); fitParcels(data.parcels.filter(parcelShown)); }) : null,
          p.rings.length ? smallButton("Edit shape", function () { startEdit(p); }) : smallButton("Draw its boundary", function () { startDraw(p); }),
        ]),
      ];
    }

    // ---- Readout and legend ------------------------------------------------------

    var readout = h("p", { class: "emap-readout", "aria-live": "polite" });
    // "Shown" is every parcel the filter and legend let through; "in view"
    // is those whose boundary box touches the map as it is now.
    function updateReadout() {
      if (!hasLand || saved.land === "none") { readout.textContent = ""; return; }
      var shown = data.parcels.filter(parcelShown);
      var total = shown.reduce(function (s, p) { return s + (p.hectares || 0); }, 0);
      var box = view.viewBox(0);
      var inView = shown.filter(function (p) { return p.rings.length && overlaps(bboxCached(p), box); })
        .reduce(function (s, p) { return s + (p.hectares || 0); }, 0);
      var noShape = shown.filter(function (p) { return !p.rings.length; }).length;
      readout.textContent = haShort(total) + " shown in " + shown.length + " parcel" + (shown.length === 1 ? "" : "s") + ", " + haShort(inView) + " in view." +
        (noShape ? " " + noShape + " without a boundary are counted, not drawn." : "");
    }

    var legendBody = h("div", { class: "emap-legend__body" });
    var legendTotal = h("span", { class: "emap-legend__total" });
    var legendToggle = h("button", { type: "button", class: "emap-legend__toggle", "aria-expanded": "true" }, h("span", { class: "emap-legend__title", text: "Legend" }), legendTotal);
    var legendBox = h("section", { class: "emap-card emap-legend", "aria-label": "Legend" }, legendToggle, legendBody);
    if (saved.legendOpen === null) saved.legendOpen = !small;
    function setLegendOpen(open) {
      saved.legendOpen = open;
      legendBox.classList.toggle("is-collapsed", !open);
      legendToggle.setAttribute("aria-expanded", String(open));
    }
    legendToggle.addEventListener("click", function () { setLegendOpen(!saved.legendOpen); });
    setLegendOpen(saved.legendOpen);

    // A legend row: click to hide or show its land (or pins); point at it
    // to pick its land out on the map.
    function legendRow(row, hidden, onToggle, emph, valueText) {
      var b = h("button", { type: "button", class: "emap-legend__item", "aria-pressed": String(!hidden), title: hidden ? "Show" : "Hide" },
        swatch(row.kind, row.colour), h("span", { class: "emap-legend__label", text: row.label }), h("span", { class: "emap-legend__ha", text: valueText }));
      b.addEventListener("click", onToggle);
      if (emph) {
        b.addEventListener("pointerenter", function () { view.setEmphasis(emph); });
        b.addEventListener("pointerleave", function () { view.setEmphasis(null); });
        b.addEventListener("focus", function () { view.setEmphasis(emph); });
        b.addEventListener("blur", function () { view.setEmphasis(null); });
      }
      return b;
    }

    function drawLegend() {
      var scroll = legendBody.scrollTop;
      legendBody.textContent = "";
      var land = hasLand ? landRows(saved.land, data.parcels, keys) : [];
      var hid = hiddenLand();
      var shownHa = 0;
      if (land.length) {
        land.forEach(function (r) { if (!hid[r.cat]) shownHa += r.ha; });
        legendTotal.textContent = haShort(shownHa);
        var list = h("div", { class: "emap-legend__list" }, land.map(function (r) {
          return legendRow(r, hid[r.cat], function () {
            if (hid[r.cat]) delete hid[r.cat]; else hid[r.cat] = true;
            view.setEmphasis(null);
            afterFilter();
          }, function (p) { return landCat(p) === r.cat; }, haShort(r.ha));
        }));
        A.append(legendBody, [h("h3", { class: "emap-h", text: LAND_LAYERS[saved.land].label }), list]);
        if (Object.keys(hid).length) legendBody.appendChild(h("button", { type: "button", class: "emap-linkbtn", text: "Show all", onclick: function () { saved.hiddenLand[saved.land] = {}; afterFilter(); } }));
      } else legendTotal.textContent = "";
      if (saved.pins) {
        var pl = LAYERS[saved.layer];
        var ph = hiddenPins();
        var counts = {};
        data.properties.forEach(function (p) { if (p.lat !== null) { var c = pl.colour(p); counts[c] = (counts[c] || 0) + 1; } });
        A.append(legendBody, [
          h("h3", { class: "emap-h", text: "Pins by " + pl.label.toLowerCase() }),
          h("div", { class: "emap-legend__list" }, pl.legend.filter(function (r) { return counts[r[0]]; }).map(function (r) {
            return legendRow({ kind: "pin", colour: r[0], label: r[1] }, ph[r[0]], function () {
              if (ph[r[0]]) delete ph[r[0]]; else ph[r[0]] = true;
              drawLegend();
              view.invalidate();
            }, null, String(counts[r[0]]));
          })),
          h("p", { class: "emap-legend__note" }, swatch("approx", GREY), "Position from postcode, not checked"),
        ]);
      }
      legendBody.appendChild(readout);
      legendBody.scrollTop = scroll;
      updateReadout();
    }

    // The land shown changed: redraw, recount, re-list.
    function afterFilter() {
      drawLegend();
      renderChip();
      view.invalidate();
    }

    // ---- Layers panel ---------------------------------------------------------------

    function segmented(label, options, value, onChange) {
      var buttons = [];
      var wrap = h("div", { class: "emap-seg", role: "radiogroup", "aria-label": label });
      options.forEach(function (o) {
        var b = h("button", { type: "button", class: "emap-seg__btn", role: "radio", "aria-checked": String(o[0] === value), text: o[1] });
        b._v = o[0];
        b.addEventListener("click", function () { wrap.set(o[0]); onChange(o[0]); });
        buttons.push(b);
        wrap.appendChild(b);
      });
      wrap.set = function (v) { buttons.forEach(function (b) { b.setAttribute("aria-checked", String(b._v === v)); }); };
      return wrap;
    }

    function setLand(v) {
      saved.land = v;
      landSeg.set(v);
      view.setEmphasis(null);
      afterFilter();
    }
    var landSeg = segmented("Land layer", [["holdings", "Holdings"], ["landuse", "Land use"], ["woodland", "Woodland"], ["grants", "Grants"], ["none", "Off"]], saved.land, setLand);

    var pinsBox = h("input", { type: "checkbox", checked: saved.pins });
    var pinLayerSelect = A.select("pinlayer", Object.keys(LAYERS).map(function (k) { return [k, LAYERS[k].label]; }), saved.layer);
    pinLayerSelect.setAttribute("aria-label", "Colour pins by");
    pinLayerSelect.disabled = !saved.pins;
    pinsBox.addEventListener("change", function () {
      saved.pins = pinsBox.checked;
      pinLayerSelect.disabled = !saved.pins;
      drawLegend();
      view.invalidate();
    });
    pinLayerSelect.addEventListener("change", function () {
      saved.layer = pinLayerSelect.value;
      drawLegend();
      view.invalidate();
    });

    var filterSelect = A.select("landfilter", filterOptions(data, keys), saved.filter);
    filterSelect.setAttribute("aria-label", "Show land");
    function setFilter(v) {
      saved.filter = v;
      filterSelect.value = v;
      afterFilter();
    }
    filterSelect.addEventListener("change", function () {
      setFilter(filterSelect.value);
      fitParcels(data.parcels.filter(parcelShown));
    });

    var baseSeg = segmented("Base map", [["map", "Map"], ["muted", "Muted"]].concat(aerial ? [["aerial", "Aerial"]] : []), saved.base, function (v) {
      saved.base = v;
      view.setBase(v);
    });

    // Plans: a master switch, and a list to turn each on, fade or align.
    var plansReg = UI.reg ? UI.reg("plans") : null;
    var plansState = { list: [], canEdit: false, loaded: false };
    var plansBox = h("div", { class: "emap-plans-list", hidden: true });
    var plansOnBox = h("input", { type: "checkbox", checked: saved.plansOn });
    plansOnBox.addEventListener("change", function () { saved.plansOn = plansOnBox.checked; view.redraw(); });
    var plansCount = h("span", { class: "emap-count" });
    var plansBtn = h("button", { type: "button", class: "emap-linkbtn", "aria-expanded": "false", text: "Manage", onclick: function () {
      plansBox.hidden = !plansBox.hidden;
      plansBtn.setAttribute("aria-expanded", String(!plansBox.hidden));
    } });

    var editing = false;
    function menuButton(text, fn) { return h("button", { type: "button", class: "emap-menu__item", text: text, onclick: fn }); }
    var editBtn = menuButton("Edit positions", toggleEdit);
    editBtn.setAttribute("aria-pressed", "false");
    var editNote = h("p", { class: "emap-muted", hidden: true, text: "Drag a pin to where the property is. Each move is saved and recorded in the property's history." });
    function toggleEdit() {
      if (!editing && view.mode) endMode();
      editing = !editing;
      view.editing = editing;
      editBtn.textContent = editing ? "Done editing" : "Edit positions";
      editBtn.setAttribute("aria-pressed", String(editing));
      editNote.hidden = !editing;
      view.redraw();
    }
    var missingPostcodes = data.properties.filter(function (p) { return p.lat === null && p.postcode; }).length;
    var geoBtn = menuButton("Find positions from postcodes", function () {
      geoBtn.disabled = true;
      geoBtn.textContent = "Looking up postcodes\u2026";
      A.api("POST", "geocode", null, {}).then(function (r) {
        if (r.error) A.toast(r.error);
        else A.toast(r.updated + " placed from postcodes" + (r.notFound.length ? ", " + r.notFound.length + " postcodes not found" : "") + ".");
        reload();
      }).catch(function (e) {
        A.toast(e.message);
        geoBtn.disabled = false;
        geoBtn.textContent = "Find positions from postcodes";
      });
    });
    geoBtn.disabled = !missingPostcodes;
    var drawBtn = menuButton("Draw a parcel", function () { startDraw(null); });

    var unplaced = data.properties.length - data.placed;
    var layersBody = h("div", { class: "emap-layers__body", id: "emap-layers-body" },
      hasLand ? [h("h3", { class: "emap-h", text: "Land" }), landSeg, h("label", { class: "emap-field" }, h("span", { text: "Show" }), filterSelect)] : null,
      h("h3", { class: "emap-h", text: "On top" }),
      h("div", { class: "emap-toggle-row" }, h("label", { class: "check" }, pinsBox, "Pins"), pinLayerSelect),
      plansReg ? h("div", { class: "emap-toggle-row" }, h("label", { class: "check" }, plansOnBox, "Plans", plansCount), plansBtn) : null,
      plansReg ? plansBox : null,
      h("h3", { class: "emap-h", text: "Base map" }),
      baseSeg,
      data.canPosition || hasLand ? [
        h("h3", { class: "emap-h", text: "Edit" }),
        h("div", { class: "emap-menu" },
          hasLand ? drawBtn : null,
          data.canPosition ? editBtn : null,
          data.canPosition && missingPostcodes ? geoBtn : null),
        editNote,
      ] : null,
      !data.canPosition ? h("p", { class: "emap-muted", text: "The properties register has no position fields yet, so pins can't be placed." }) : null,
      h("p", { class: "emap-muted" }, data.placed + " of " + data.properties.length + " properties on the map." +
        (unplaced && data.canPosition ? " Search for one by name to put it in place." : "") + " ",
      hasLand ? h("a", { href: "#/land", text: "Land and woodland" }) : null));
    var layersToggle = h("button", { type: "button", class: "emap-layers__toggle", "aria-expanded": "true", "aria-controls": "emap-layers-body" }, icon(ICONS.layers), h("span", { text: "Layers" }));
    var layersBox = h("section", { class: "emap-card emap-layers", "aria-label": "Layers" }, layersToggle, layersBody);
    if (saved.layersOpen === null) saved.layersOpen = !small;
    function setLayersOpen(open) {
      saved.layersOpen = open;
      layersBox.classList.toggle("is-collapsed", !open);
      layersToggle.setAttribute("aria-expanded", String(open));
    }
    layersToggle.addEventListener("click", function () { setLayersOpen(!saved.layersOpen); });
    setLayersOpen(saved.layersOpen);

    // ---- Search ------------------------------------------------------------------------

    var searchInput = h("input", {
      type: "search", class: "emap-search__input", placeholder: "Search properties, tenants, parcels", autocomplete: "off", spellcheck: "false",
      role: "combobox", "aria-label": "Search the map", "aria-expanded": "false", "aria-controls": "emap-results", "aria-autocomplete": "list",
    });
    var results = h("ul", { id: "emap-results", class: "emap-results", role: "listbox", hidden: true });
    var chip = h("div", { class: "emap-chip", hidden: true });
    var searchBox = h("div", { class: "emap-card emap-search", role: "search" },
      h("div", { class: "emap-search__row" }, icon(ICONS.search), searchInput, h("kbd", { class: "emap-kbd", text: "/" })),
      results, chip);

    function renderChip() {
      chip.textContent = "";
      chip.hidden = !saved.filter;
      if (!saved.filter) return;
      var opt = filterOptions(data, keys).filter(function (o) { return o[0] === saved.filter; })[0];
      A.append(chip, [h("span", { text: "Showing " + (opt ? opt[1] : saved.filter) }), h("button", { type: "button", class: "emap-chip__x", "aria-label": "Show all land", onclick: function () { setFilter(""); } }, icon(ICONS.close))]);
    }

    function norm(s) { return String(s || "").toLowerCase(); }
    function squash(s) { return norm(s).replace(/\s+/g, ""); }
    // Make sure something found is drawn: its land layer on, its legend row
    // and filter not hiding it.
    function reveal(p) {
      if (p.rings) {
        if (saved.land === "none") setLand("holdings");
        if (!filterMatch(saved.filter, p)) setFilter("");
        var hid = hiddenLand(), c = landCat(p);
        if (hid[c]) { delete hid[c]; afterFilter(); }
      } else {
        if (!saved.pins) { saved.pins = true; pinsBox.checked = true; pinLayerSelect.disabled = false; drawLegend(); }
        var ph = hiddenPins(), col = LAYERS[saved.layer].colour(p);
        if (ph[col]) { delete ph[col]; drawLegend(); }
      }
    }
    var index = [];
    data.properties.forEach(function (p) {
      index.push({ type: "Property", label: p.name, sub: [p.tenant, p.postcode].filter(Boolean).join(", ") || KIND_LABELS[p.kind], hay: norm([p.name, p.tenant, p.postcode].join(" ")), exact: [squash(p.postcode)],
        go: function () { reveal(p); select(p, { fly: true }); } });
    });
    data.parcels.forEach(function (p) {
      index.push({ type: "Parcel", label: p.name, sub: [p.parcelId, p.tenant || p.holdingLabel, haShort(p.hectares)].filter(Boolean).join(", "), hay: norm([p.name, p.parcelId, p.tenant, p.holdingLabel, p.compartment ? "cpt " + p.compartment : ""].join(" ")), exact: [squash(p.parcelId)],
        go: function () { reveal(p); select(p, { fly: true }); } });
    });
    function holdingGo(list, land) {
      return function () {
        if (saved.land !== land) setLand(land);
        var biggest = list.slice().sort(function (a, b) { return (b.hectares || 0) - (a.hectares || 0); })[0];
        if (biggest) { reveal(biggest); select(biggest); }
        fitParcels(list);
      };
    }
    keys.tenancies.forEach(function (t) {
      index.push({ type: "Holding", label: t.name, sub: haShort(t.ha) + " in " + t.parcels.length + " parcel" + (t.parcels.length === 1 ? "" : "s") + (t.live ? "" : ", ended"), hay: norm(t.name), exact: [], go: holdingGo(t.parcels, "holdings") });
    });
    keys.unlinked.forEach(function (u) {
      index.push({ type: "Holding", label: u.name, sub: haShort(u.ha) + ", from the plan", hay: norm(u.name), exact: [], go: holdingGo(u.parcels, "holdings") });
    });
    Object.keys(data.tenancies).forEach(function (id) {
      var t = data.tenancies[id];
      if (keys.byTenancy[id] || !t.tenant || !t.property || !byId[t.property]) return;
      var prop = byId[t.property];
      index.push({ type: "Tenant", label: t.tenant, sub: t.propertyName || "", hay: norm(t.tenant + " " + (t.propertyName || "")), exact: [], go: function () { reveal(prop); select(prop, { fly: true }); } });
    });
    keys.grants.forEach(function (g) {
      index.push({ type: "Grant", label: g.name, sub: haShort(g.ha), hay: norm(g.name), exact: [], go: function () {
        if (saved.land !== "grants") setLand("grants");
        setFilter("grant:" + g.id);
        fitParcels(data.parcels.filter(parcelShown));
      } });
    });

    var found = [], active = -1;
    function rank(q) {
      var sq = q.replace(/\s+/g, "");
      var out = [];
      index.forEach(function (e) {
        var l = norm(e.label), score = -1;
        if (e.exact.indexOf(sq) >= 0 && sq) score = 0;
        else if (l.indexOf(q) === 0) score = 1;
        else if (l.indexOf(" " + q) >= 0) score = 2;
        else if (e.hay.indexOf(q) >= 0) score = 3;
        if (score >= 0) out.push({ e: e, s: score });
      });
      out.sort(function (a, b) { return a.s - b.s || a.e.label.length - b.e.label.length || a.e.label.localeCompare(b.e.label); });
      return out.slice(0, 8).map(function (x) { return x.e; });
    }
    function showResults() {
      var q = norm(searchInput.value).trim();
      found = q ? rank(q) : [];
      active = found.length ? 0 : -1;
      results.textContent = "";
      if (q && !found.length) results.appendChild(h("li", { class: "emap-results__none", text: "Nothing matches." }));
      found.forEach(function (e, i) {
        var li = h("li", { id: "emap-opt-" + i, class: "emap-results__item", role: "option", "aria-selected": String(i === active) },
          h("span", { class: "emap-results__type", text: e.type }),
          h("span", { class: "emap-results__label", text: e.label }),
          e.sub ? h("span", { class: "emap-results__sub", text: e.sub }) : null);
        li.addEventListener("mousedown", function (ev) { ev.preventDefault(); choose(i); });
        li.addEventListener("pointermove", function () { if (active !== i) { active = i; markActive(); } });
        results.appendChild(li);
      });
      results.hidden = !q;
      searchInput.setAttribute("aria-expanded", String(!results.hidden));
      markActive();
    }
    function markActive() {
      [].forEach.call(results.children, function (li, i) { if (li.id) li.setAttribute("aria-selected", String(i === active)); });
      if (active >= 0) searchInput.setAttribute("aria-activedescendant", "emap-opt-" + active);
      else searchInput.removeAttribute("aria-activedescendant");
    }
    function closeResults() {
      results.hidden = true;
      searchInput.setAttribute("aria-expanded", "false");
    }
    function choose(i) {
      var e = found[i];
      if (!e) return;
      searchInput.value = e.label;
      closeResults();
      if (isSmall()) searchInput.blur();
      e.go();
    }
    searchInput.addEventListener("input", showResults);
    searchInput.addEventListener("focus", function () { if (searchInput.value) showResults(); });
    searchInput.addEventListener("blur", function () { setTimeout(closeResults, 120); });
    searchInput.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown" && found.length) { e.preventDefault(); active = (active + 1) % found.length; markActive(); }
      else if (e.key === "ArrowUp" && found.length) { e.preventDefault(); active = (active - 1 + found.length) % found.length; markActive(); }
      else if (e.key === "Enter") {
        e.preventDefault();
        if (!found.length) showResults();
        if (found.length) choose(Math.max(0, active));
        else if (searchInput.value.trim()) A.toast("Nothing matches \u201c" + searchInput.value.trim() + "\u201d.");
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!results.hidden) closeResults();
        else { searchInput.value = ""; searchInput.blur(); view.el.focus({ preventScroll: true }); }
      }
    });

    // ---- Tools ----------------------------------------------------------------------------

    function toolButton(name, ic, fn, pressed) {
      var b = h("button", { type: "button", class: "emap-btn", "aria-label": name, title: name, onclick: fn }, icon(ic));
      if (pressed !== undefined) b.setAttribute("aria-pressed", String(pressed));
      return b;
    }
    var measureLineBtn = toolButton("Measure distance", ICONS.ruler, function () { toggleMeasure("line"); }, false);
    var measureAreaBtn = toolButton("Measure area", ICONS.area, function () { toggleMeasure("area"); }, false);
    var fullBtn = toolButton("Full screen", ICONS.full, toggleFull);
    var exportBtn = toolButton("Save a picture of this view (PNG)", ICONS.picture, exportPicture);
    // Zoom and fit down the right; the other tools in a small dock along
    // the bottom.
    var tools = h("div", { class: "emap-tools" },
      h("div", { class: "emap-tools__group" },
        toolButton("Zoom in (+)", ICONS.plus, function () { view.zoomBy(1); }),
        toolButton("Zoom out (\u2212)", ICONS.minus, function () { view.zoomBy(-1); })),
      h("div", { class: "emap-tools__group" },
        toolButton("Fit the estate", ICONS.fit, function () { fitEstate(true); })));
    var dock = h("div", { class: "emap-dock", role: "toolbar", "aria-label": "Map tools" },
      measureLineBtn, measureAreaBtn,
      h("span", { class: "emap-dock__rule", "aria-hidden": "true" }),
      fullBtn, exportBtn,
      toolButton("Print", ICONS.print, function () { printMap(); }));

    // Measuring.
    var measureText = h("b", { class: "emap-measure__value" });
    var measureHelp = h("span", { class: "emap-measure__help" });
    var measureCard = h("div", { class: "emap-card emap-measure", hidden: true, role: "status" },
      measureText, measureHelp,
      h("button", { type: "button", class: "emap-linkbtn", text: "Clear", onclick: function () { if (view.measure) { view.measure.pts = []; view.measure.done = false; view.redraw(); view.measureChanged(); } } }),
      h("button", { type: "button", class: "emap-linkbtn", text: "Done", onclick: function () { toggleMeasure(null); } }));
    function toggleMeasure(kind) {
      var cur = view.mode === "measure-line" ? "line" : view.mode === "measure-area" ? "area" : null;
      if (view.mode && !cur) return A.toast("Finish or cancel what you are doing first.");
      if (cur) view.endMeasure();
      if (kind && kind !== cur) view.startMeasure(kind);
      measureLineBtn.setAttribute("aria-pressed", String(view.mode === "measure-line"));
      measureAreaBtn.setAttribute("aria-pressed", String(view.mode === "measure-area"));
      if (view.mode) view.el.focus({ preventScroll: true });
    }
    function renderMeasure(r) {
      measureCard.hidden = !r;
      if (!r) return;
      if (r.kind === "area") measureText.textContent = r.hectares ? ha(r.hectares) + ", " + distanceText(r.metres) + " round" : "Area";
      else measureText.textContent = r.metres ? distanceText(r.metres) : "Distance";
      measureHelp.textContent = r.done ? "Click the map to start again." : r.points ? "Click to add a point. Double-click to finish." : "Click the map to start measuring.";
    }

    // Full screen: the whole map page, or failing that, a fixed layer.
    function toggleFull() {
      if (document.fullscreenElement) return document.exitFullscreen();
      if (root.requestFullscreen) {
        root.requestFullscreen().catch(function () { root.classList.toggle("is-full"); syncFull(); });
      } else {
        root.classList.toggle("is-full");
        syncFull();
      }
    }
    function syncFull() {
      var on = Boolean(document.fullscreenElement) || root.classList.contains("is-full");
      fullBtn.textContent = "";
      fullBtn.appendChild(icon(on ? ICONS.unfull : ICONS.full));
      fullBtn.setAttribute("aria-label", on ? "Leave full screen" : "Full screen");
      fullBtn.title = fullBtn.getAttribute("aria-label");
    }
    function onFullChange() {
      if (!document.body.contains(root)) return document.removeEventListener("fullscreenchange", onFullChange);
      syncFull();
    }
    document.addEventListener("fullscreenchange", onFullChange);

    function exportPicture() {
      exportBtn.disabled = true;
      A.toast("Making the picture\u2026");
      var today = A.todayIso ? A.todayIso() : new Date().toISOString().slice(0, 10);
      view.exportPng({ title: "Witherslack Hall Estate", subtitle: (hasLand && saved.land !== "none" ? LAND_LAYERS[saved.land].label : "Estate") + " map, " + A.date(today) }).then(function (r) {
        var url = URL.createObjectURL(r.blob);
        var a = h("a", { href: url, download: "estate-map-" + today + ".png" });
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
        A.toast(r.tiles ? "Picture saved." : "Picture saved without the base map: its tiles could not be copied. The land, plans and pins are in it.");
      }).catch(function (e) { A.toast(e.message); }).then(function () { exportBtn.disabled = false; });
    }

    function printMap() {
      // The admin CSP blocks inline style elements, so the header is hidden
      // directly for the print and put back afterwards; map.css hides the
      // map's own panels when printing.
      var top = document.querySelector("header.top");
      var was = top ? top.style.display : "";
      if (top) top.style.display = "none";
      root.classList.add("is-printing");
      function restore() {
        if (top) top.style.display = was;
        root.classList.remove("is-printing");
        window.removeEventListener("afterprint", restore);
      }
      window.addEventListener("afterprint", restore);
      window.print();
      // Some browsers block in print(); others return at once and fire afterprint later.
      setTimeout(restore, 1000);
    }

    // ---- Moving pins --------------------------------------------------------------------

    var placedIds = {};
    data.properties.forEach(function (p) { if (p.lat !== null) placedIds[p.id] = true; });
    function move(p, pos) {
      A.api("POST", "mapmove", null, { id: p.id, lat: pos.lat, lng: pos.lng }).then(function (r) {
        p.lat = r.lat;
        p.lng = r.lng;
        p.locationApprox = r.locationApprox;
        if (p.lat !== null && !(p.id in placedIds)) { placedIds[p.id] = true; data.placed++; }
        A.toast("Moved " + p.name + ".");
        if (selectedId === p.id) select(p);
        else view.redraw();
      }).catch(function (e) {
        A.toast(e.message);
        view.redraw();
      });
    }
    function placeAtCentre(p) {
      var c = view.centre();
      move(p, { lat: c.lat, lng: c.lng });
      if (!editing) toggleEdit();
    }

    // ---- Drawing a new parcel, or reshaping one -----------------------------

    var draftInfo = null;

    function endMode() {
      view.mode = null;
      view.draft = null;
      view.align = null;
      draftInfo = null;
      view.el.classList.remove("is-crosshair");
      drawBtn.disabled = false;
      view.invalidate();
    }
    function cancelMode() {
      endMode();
      var p = selectedId ? byId[selectedId] : null;
      if (p) select(p); else closeDrawer();
    }

    // Corners closer than 3 pixels (the two clicks of a double-click) are one.
    function tidyRing(ring) {
      var out = [];
      ring.forEach(function (pt) {
        var last = out[out.length - 1];
        if (last) {
          var a = view.toScreen(last[0], last[1]), b = view.toScreen(pt[0], pt[1]);
          if (Math.abs(a.x - b.x) + Math.abs(a.y - b.y) < 3) return;
        }
        out.push(pt);
      });
      return out;
    }

    function draftHectares() {
      var d = view.draft, k = 0, total = 0;
      (d.ringsPerPolygon || [d.rings.length]).forEach(function (n) {
        for (var i = 0; i < n; i++, k++) total += (i === 0 ? 1 : -1) * ringHectares(d.rings[k] || []);
      });
      return Math.max(0, total);
    }

    function modePanel(title, help, buttons) {
      var info = h("p", { class: "emap-figline" });
      draftInfo = function () {
        var n = view.draft ? view.draft.rings.reduce(function (s, r) { return s + r.length; }, 0) : 0;
        info.textContent = n + " corner" + (n === 1 ? "" : "s") + (n >= 3 ? ", about " + ha(draftHectares()) : "") + ".";
      };
      draftInfo();
      fillPanel([h("p", { class: "emap-eyebrow", text: "Drawing" }), h("h2", { class: "emap-title", text: title }), h("p", { class: "emap-muted", text: help }), info, h("div", { class: "emap-actions" }, buttons)], "mode");
    }

    function startDraw(target) {
      if (view.mode) endMode();
      if (editing) toggleEdit();
      view.mode = "draw";
      view.draft = { rings: [[]], ringsPerPolygon: [1], target: target ? target.id : null };
      view.el.classList.add("is-crosshair");
      drawBtn.disabled = true;
      modePanel(target ? "Draw the boundary of " + target.name : "Draw a parcel",
        "Click on the map at each corner. Double-click, click the first corner, or press Finish to close the shape. Drag to move the map as usual. Escape cancels.",
        [
          smallButton("Finish", finishDraw, true),
          smallButton("Undo last corner", function () { view.draft.rings[0].pop(); view.drawEdit(); draftInfo(); }),
          smallButton("Cancel", cancelMode),
        ]);
      if (isSmall()) setLayersOpen(false);
      view.redraw();
    }

    function finishDraw() {
      if (!view.draft || view.mode !== "draw") return;
      var ring = tidyRing(view.draft.rings[0]);
      if (ring.length < 3) return A.toast("Add at least three corners first.");
      view.draft.rings[0] = ring;
      view.drawEdit();
      var geometry = JSON.stringify(ringsToGeometry([ring], [1]));
      if (view.draft.target) {
        var id = view.draft.target;
        return A.api("PATCH", "item", { reg: "parcels", id: id }, { geometry: geometry }).then(function (r) {
          A.toast("Boundary saved, " + ha(r.record.areaHa) + ".");
          saved.select = id;
          endMode();
          reload();
        }).catch(function (e) { A.toast(e.message); });
      }
      newParcelForm(geometry, draftHectares());
    }

    function newParcelForm(geometry, area) {
      var err = A.errorLine();
      var tenancy = h("select", { name: "tenancy" }, h("option", { value: "", text: "-" }));
      A.api("GET", "list", { reg: "tenancies" }).then(function (r) {
        r.records.forEach(function (t) { tenancy.appendChild(h("option", { value: t.id, text: t._title + (t._property ? ", " + t._property : "") + (t.status === "ended" ? " (ended)" : "") })); });
      }).catch(function () {});
      var f = h("form", { class: "emap-form" },
        A.field("Name *", h("input", { name: "name", required: true, placeholder: "Low Meadow" })),
        A.field("Land use", A.select("landUse", [["", "-"]].concat(Object.keys(USE_LABELS).map(function (u) { return [u, USE_LABELS[u]]; })), "")),
        A.field("Let under", tenancy),
        A.field("Compartment", h("input", { name: "compartment", placeholder: "Woodland only, e.g. 18" })),
        h("label", { class: "check" }, h("input", { type: "checkbox", name: "inHand" }), "In hand"),
        h("div", { class: "emap-actions" },
          h("button", { type: "submit", class: "emap-action is-primary", text: "Save parcel" }),
          smallButton("Cancel", cancelMode)),
        err);
      A.submitter(f, err, function () {
        var body = {
          name: f.elements.name.value,
          landUse: f.elements.landUse.value,
          tenancy: f.elements.tenancy.value,
          compartment: f.elements.compartment.value,
          inHand: f.elements.inHand.checked,
          geometry: geometry,
          remarks: shownPlanNote(),
        };
        return A.api("POST", "item", { reg: "parcels" }, body).then(function (r) {
          A.toast("Saved " + r.record.name + ", " + ha(r.record.areaHa) + ".");
          saved.select = r.record.id;
          endMode();
          reload();
        });
      });
      draftInfo = null;
      fillPanel([h("p", { class: "emap-eyebrow", text: "New parcel" }), h("h2", { class: "emap-title", text: "About " + ha(area) }), h("p", { class: "emap-muted", text: "Add the RPA parcel id, grants and woodland details on the record afterwards." }), f], "mode");
      f.elements.name.focus();
    }

    function startEdit(p) {
      if (view.mode) endMode();
      if (editing) toggleEdit();
      view.mode = "edit";
      view.draft = { id: p.id, rings: p.rings.map(function (r) { return r.map(function (pt) { return pt.slice(); }); }), ringsPerPolygon: p.ringsPerPolygon.slice() };
      drawBtn.disabled = true;
      modePanel("Edit the shape of " + p.name,
        "Drag a corner to move it. Drag the small handle on an edge to add a corner. Double-click a corner to remove it. Escape cancels.",
        [
          smallButton("Save shape", function () {
            var d = view.draft;
            var geometry = JSON.stringify(ringsToGeometry(d.rings, d.ringsPerPolygon));
            A.api("PATCH", "item", { reg: "parcels", id: p.id }, { geometry: geometry }).then(function (r) {
              A.toast("Shape saved, " + ha(r.record.areaHa) + ".");
              saved.select = p.id;
              endMode();
              reload();
            }).catch(function (e) { A.toast(e.message); });
          }, true),
          smallButton("Cancel", cancelMode),
        ]);
      view.invalidate();
    }

    // Escape steps back: the search list, then a drawing or alignment, then
    // a measurement, then the drawer. "/" jumps to the search box.
    function onKey(e) {
      if (!document.body.contains(root)) { document.removeEventListener("keydown", onKey); return; }
      var t = e.target;
      var typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
      if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        searchInput.focus();
        searchInput.select();
        return;
      }
      // Escape in a form field still cancels a drawing; otherwise the field keeps it.
      if (e.key !== "Escape" || (typing && t !== searchInput && !view.mode)) return;
      if (view.mode === "measure-line" || view.mode === "measure-area") { e.preventDefault(); toggleMeasure(null); return; }
      if (view.mode) { e.preventDefault(); cancelMode(); return; }
      if (drawerKind) { e.preventDefault(); closeAll(); view.el.focus({ preventScroll: true }); return; }
      if (root.classList.contains("is-full")) { root.classList.remove("is-full"); syncFull(); }
    }
    document.addEventListener("keydown", onKey);
    // ---- Plan overlays ------------------------------------------------------


    function planPrefs(plan) {
      return saved.plans[plan.id] || (saved.plans[plan.id] = { shown: plan.visible, opacity: plan.opacity });
    }

    function setPlans(list) {
      // Keep images already fetched.
      var old = {}, keep = {};
      plansState.list.forEach(function (p) { old[p.id] = p; });
      list.forEach(function (p) { keep[p.id] = true; });
      // Plans gone (archived elsewhere) take their image with them.
      plansState.list.forEach(function (p) { if (!keep[p.id] && p._img) p._img.remove(); });
      list.forEach(function (p) {
        var o = old[p.id];
        if (o && o._img && o.document === p.document) { p._img = o._img; p._loading = true; }
        else if (o && o._img) o._img.remove();
        var pref = planPrefs(p);
        p.shown = pref.shown;
        p.opacity = pref.opacity;
        if (p.shown) loadPlanImage(p);
      });
      plansState.list = list;
      view.plans = list;
      plansCount.textContent = list.length ? " (" + list.length + ")" : "";
      renderPlans();
      view.redraw();
    }

    function loadPlans() {
      if (!plansReg) return Promise.resolve();
      return A.api("GET", "mapplans").then(function (r) {
        plansState.canEdit = r.canEdit;
        plansState.loaded = true;
        setPlans(r.plans || []);
      }).catch(function (e) {
        plansBox.textContent = "";
        plansBox.appendChild(h("p", { class: "error", text: e.message }));
      });
    }

    // The image comes through the documents route, which checks access, as
    // a Blob shown through an object URL (revoked when the page is left).
    function loadPlanImage(plan) {
      if (plan._loading || plan._img || !plan.document) return;
      plan._loading = true;
      fetch(A.exportUrl("docdownload", { id: plan.document, inline: "1" }), { credentials: "same-origin" }).then(function (r) {
        if (!r.ok) throw new Error("The image for " + plan.title + " could not be loaded (" + r.status + ").");
        return r.blob();
      }).then(function (blob) {
        var url = URL.createObjectURL(blob);
        planUrls.push(url);
        view.addPlanImage(plan, url);
      }).catch(function (e) {
        plan._loading = false;
        plan._error = e.message;
        renderPlans();
      });
    }

    // Opacity and on or off are kept for this tab, and saved on the plan
    // for people who may change it, so the next visit opens the same way.
    var prefTimers = {};
    function keepPrefs(plan) {
      saved.plans[plan.id] = { shown: plan.shown, opacity: plan.opacity };
      if (!plansState.canEdit) return;
      clearTimeout(prefTimers[plan.id]);
      prefTimers[plan.id] = setTimeout(function () {
        A.api("PATCH", "item", { reg: "plans", id: plan.id }, { opacity: plan.opacity, visible: plan.shown }).catch(function (e) { A.toast(e.message); });
      }, 800);
    }

    function fitText(plan) {
      if (plan.rmsMetres === null || plan.rmsMetres === undefined) return plan.controlPoints.length + " pins, no spare pin to check the fit yet.";
      return plan.controlPoints.length + " pins, agreeing to " + plan.rmsMetres.toFixed(1) + " m on average.";
    }

    function renderPlans() {
      plansBox.textContent = "";
      var rows = plansState.list.map(function (plan) {
        var box = h("input", { type: "checkbox", checked: plan.shown, onchange: function () {
          plan.shown = box.checked;
          if (plan.shown) loadPlanImage(plan);
          keepPrefs(plan);
          view.redraw();
        } });
        var range = h("input", { type: "range", min: "0", max: "1", step: "0.05", value: String(plan.opacity), "aria-label": "Opacity of " + plan.title });
        range.addEventListener("input", function () {
          plan.opacity = Number(range.value);
          view.drawPlans();
        });
        range.addEventListener("change", function () { keepPrefs(plan); });
        var warn = plan.rmsMetres !== null && plan.rmsMetres > 15;
        return h("div", { class: "emap-plan-row" },
          h("label", { class: "check" }, box, h("span", null, h("b", { text: plan.title }), plan.drawing ? h("span", { class: "emap-muted", text: " " + plan.drawing }) : null)),
          h("label", { class: "emap-range" }, h("span", { text: "Opacity" }), range),
          h("button", { type: "button", class: "link", text: "Show it", onclick: function () {
            plan.shown = true; box.checked = true; loadPlanImage(plan); keepPrefs(plan);
            if (!saved.plansOn) { saved.plansOn = true; plansOnBox.checked = true; }
            view.fit(plan.corners.map(function (c) { return [c.lat, c.lng]; }), { pad: pad() });
          } }), " ",
          plansState.canEdit && plan.document ? h("button", { type: "button", class: "link", text: "Align plan", onclick: function () { box.checked = true; startAlign(plan); } }) : null, " ",
          h("a", { class: "small", href: "#/reg/plans/" + encodeURIComponent(plan.id), text: "Record" }),
          h("div", { class: "emap-muted" + (warn ? " error" : ""), text: plan.document ? fitText(plan) + (warn ? " Check the pins." : "") : "No image attached yet." }),
          plan._error ? h("div", { class: "small error", text: plan._error }) : null);
      });
      A.append(plansBox, [
        rows.length ? rows : h("p", { class: "emap-muted", text: "No plans yet. Add a scanned or photographed estate plan to see it over the map and trace parcels from it." }),
        plansState.canEdit ? h("div", { class: "emap-actions" }, smallButton("Add plan", addPlanForm)) : null,
      ]);
    }

    // The plan the parcel was traced over, for the parcel's notes.
    function shownPlanNote() {
      var shown = plansState.list.filter(function (p) { return p.shown && p._img; });
      if (!shown.length) return "";
      return "Traced over " + shown.map(function (p) { return p.title + (p.drawing ? " (" + p.drawing + ")" : ""); }).join(", ") + ".";
    }

    // ---- Aligning a plan's pins ---------------------------------------------

    function startAlign(plan) {
      if (view.mode) endMode();
      if (editing) toggleEdit();
      plan.shown = true;
      saved.plans[plan.id] = { shown: true, opacity: plan.opacity };
      loadPlanImage(plan);
      view.mode = "align";
      view.align = { plan: plan, points: plan.controlPoints.map(function (p) { return { px: p.px, py: p.py, lat: p.lat, lng: p.lng }; }), pending: null };
      view.el.classList.add("is-crosshair");
      drawBtn.disabled = true;
      renderAlign();
      view.redraw();
    }

    function alignClick(sx, sy) {
      var a = view.align;
      if (!a) return;
      if (!a.pending) {
        // A spot on the plan: back from the screen to image pixels.
        var M = view.planMatrix(a.plan);
        var inv = M && invert3(M);
        if (!inv) return A.toast("The plan is not placed well enough to pick a spot on it.");
        var q = applyH(inv, sx, sy);
        if (!(q.x >= 0 && q.y >= 0 && q.x <= a.plan.imageWidth && q.y <= a.plan.imageHeight)) return A.toast("That is outside the plan image. Click a spot on the plan.");
        a.pending = { px: Math.round(q.x * 100) / 100, py: Math.round(q.y * 100) / 100 };
      } else {
        var pos = view.toLatLng(sx, sy);
        a.points.push({ px: a.pending.px, py: a.pending.py, lat: pos.lat, lng: pos.lng });
        a.pending = null;
      }
      renderAlign();
      view.redraw();
    }

    function renderAlign() {
      var a = view.align;
      if (!a) return;
      var fit = fitPlan(a.points);
      draftInfo = null;
      var step = a.pending
        ? "Now click the same spot on the map underneath."
        : "Click a spot on the plan you can also find on the map, such as a building corner, a wall junction or a gate. Then click where it really is on the map.";
      var summary;
      if (!fit) summary = h("p", { class: "small error", text: "These pins do not fix the plan in place. Move one so no three are in a line." });
      else {
        var how = fit.kind === "affine" ? "Three pins: the plan is moved, turned and scaled to fit." : "Four or more pins: a perspective fit, which also takes out the slant of a photo.";
        var check = fit.check
          ? "The pins agree to " + fit.rms.toFixed(1) + " m on average (root mean square)."
          : "Add " + (fit.kind === "affine" ? "two more pins" : "one more pin") + " to check the fit.";
        summary = h("p", { class: "small" + (fit.check && fit.rms > 15 ? " error" : "") }, how + " " + check + (fit.check && fit.rms > 15 ? " Look for the pin with the biggest error." : ""));
      }
      var list = h("ol", { class: "small" }, a.points.map(function (p, i) {
        var res = fit && fit.check ? fit.residuals[i].toFixed(1) + " m" : "";
        return h("li", null, res ? "Out by " + res + " " : "Pinned ",
          a.points.length > 3 ? h("button", { type: "button", class: "link", text: "Remove", onclick: function () { a.points.splice(i, 1); renderAlign(); view.redraw(); } }) : null);
      }));
      fillPanel([
        h("p", { class: "emap-eyebrow", text: "Aligning a plan" }),
        h("h2", { class: "emap-title", text: a.plan.title }),
        h("p", { class: "emap-muted", text: "Each numbered circle is a pin on the map; the square is the same spot on the plan. Drag a circle to move it, double-click it to remove it. Drag the map to move around as usual. Escape cancels." }),
        h("p", { class: "small" }, h("b", { text: step })),
        summary,
        list,
        h("div", { class: "emap-actions" },
          h("button", { type: "button", class: "emap-action is-primary", text: "Save pins", disabled: !fit || null, onclick: saveAlign }),
          a.pending ? smallButton("Drop this pin", function () { a.pending = null; renderAlign(); view.redraw(); }) : null,
          smallButton("Cancel", cancelMode)),
      ], "mode");
    }

    function saveAlign() {
      var a = view.align;
      if (!a) return;
      A.api("POST", "planpoints", null, { id: a.plan.id, controlPoints: a.points }).then(function (r) {
        var plan = a.plan;
        ["controlPoints", "kind", "rmsMetres", "residuals", "corners", "metresPerPixel"].forEach(function (k) { plan[k] = r.plan[k]; });
        A.toast("Pins saved for " + plan.title + ".");
        endMode();
        renderPlans();
        cancelMode();
      }).catch(function (e) { A.toast(e.message); });
    }

    // ---- Adding a plan ------------------------------------------------------

    var PLAN_MAX_BYTES = 3.2 * 1000 * 1000;
    var PLAN_MAX_SIDE = 4000;

    function loadImage(blob) {
      return new Promise(function (resolve, reject) {
        var url = URL.createObjectURL(blob);
        var img = new Image();
        img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("That file could not be read as an image.")); };
        img.src = url;
      });
    }

    // A JPEG or PNG within 3.2 MB (what one upload carries) and 4000 pixels
    // a side, made smaller with a canvas when it is not.
    function prepareImage(file) {
      if (!/^image\/(jpeg|png)$/.test(file.type)) return Promise.reject(new Error("Choose a JPEG or PNG image."));
      return loadImage(file).then(function (img) {
        var w = img.naturalWidth, hgt = img.naturalHeight;
        if (file.size <= PLAN_MAX_BYTES && Math.max(w, hgt) <= PLAN_MAX_SIDE) return { blob: file, width: w, height: hgt, name: file.name, type: file.type };
        var scale = Math.min(1, PLAN_MAX_SIDE / Math.max(w, hgt));
        function attempt(tries) {
          var canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(w * scale));
          canvas.height = Math.max(1, Math.round(hgt * scale));
          var g = canvas.getContext("2d");
          g.fillStyle = "#fff";
          g.fillRect(0, 0, canvas.width, canvas.height);
          g.drawImage(img, 0, 0, canvas.width, canvas.height);
          return new Promise(function (resolve) { canvas.toBlob(resolve, "image/jpeg", 0.85); }).then(function (blob) {
            if (!blob) throw new Error("This browser could not shrink the image. Save it smaller than 3.2 MB and try again.");
            if (blob.size > PLAN_MAX_BYTES && tries < 6) { scale *= 0.8; return attempt(tries + 1); }
            if (blob.size > PLAN_MAX_BYTES) throw new Error("The image is still over 3.2 MB when made smaller.");
            return { blob: blob, width: canvas.width, height: canvas.height, name: file.name.replace(/\.[^.]+$/, "") + ".jpg", type: "image/jpeg" };
          });
        }
        return attempt(0);
      });
    }

    function readDataUrl(blob) {
      return new Promise(function (resolve, reject) {
        var r = new FileReader();
        r.onload = function () { resolve(String(r.result)); };
        r.onerror = function () { reject(new Error("Could not read the image.")); };
        r.readAsDataURL(blob);
      });
    }

    function addPlanForm() {
      if (view.mode) endMode();
      if (editing) toggleEdit();
      var err = A.errorLine();
      var img = null; // the prepared image
      var marks = { centre: null, bar: [] };
      var clickMode = null;
      var file = h("input", { type: "file", name: "file", accept: "image/jpeg,image/png", required: true });
      var how = A.select("how", [["grid", "Printed map centre and scale"], ["view", "Fit to the map as it is now"]], "grid");
      var preview = css(h("div", { class: "emap-preview" }), { display: "none" });
      var previewImg = h("img", { alt: "The plan", class: "emap-preview__img" });
      preview.appendChild(previewImg);
      var markLayer = h("div", { class: "emap-preview__marks" });
      preview.appendChild(markLayer);
      var clickHelp = h("p", { class: "small muted" });
      var mpp = h("input", { name: "mpp", inputmode: "decimal", placeholder: "0.5" });
      var barMetres = h("input", { name: "barMetres", inputmode: "decimal", placeholder: "225" });
      var gridBox = h("div", null,
        A.field("Map centre, easting", h("input", { name: "easting", inputmode: "numeric", placeholder: "345860" })),
        A.field("Map centre, northing", h("input", { name: "northing", inputmode: "numeric", placeholder: "484758" })),
        h("div", { class: "emap-actions" },
          smallButton("Mark the centre on the image", function () { setClick("centre"); }),
          smallButton("Measure the scale bar", function () { marks.bar = []; setClick("bar"); })),
        A.field("Scale bar length, metres", barMetres),
        A.field("Metres per image pixel", mpp),
        h("p", { class: "small muted", text: "Use the grid reference printed as the map centre, and either the scale bar (click both ends of a known length) or metres per pixel. North is taken as up the image. Pins can be added to correct it afterwards." }));
      how.addEventListener("change", function () { gridBox.hidden = how.value !== "grid"; });

      function natural(e) {
        var r = previewImg.getBoundingClientRect();
        return [((e.clientX - r.left) / r.width) * img.width, ((e.clientY - r.top) / r.height) * img.height];
      }
      function dot(pt, colour) {
        return css(h("span", { class: "emap-preview__dot" }), {
          left: (pt[0] / img.width) * 100 + "%", top: (pt[1] / img.height) * 100 + "%", background: colour,
        });
      }
      function drawMarks() {
        markLayer.textContent = "";
        if (!img) return;
        if (marks.centre) markLayer.appendChild(dot(marks.centre, "#9A4A3E"));
        marks.bar.forEach(function (b) { markLayer.appendChild(dot(b, "#4C5F73")); });
      }
      function setClick(m) {
        if (!img) return A.toast("Choose the image first.");
        clickMode = m;
        clickHelp.textContent = m === "centre" ? "Click the map centre on the image." : "Click one end of the scale bar, then the other.";
        drawMarks();
      }
      function updateScale() {
        var len = Number(barMetres.value);
        if (marks.bar.length === 2 && len > 0) {
          var px = Math.hypot(marks.bar[1][0] - marks.bar[0][0], marks.bar[1][1] - marks.bar[0][1]);
          if (px > 0) mpp.value = String(Math.round((len / px) * 10000) / 10000);
        }
      }
      barMetres.addEventListener("input", updateScale);
      preview.addEventListener("click", function (e) {
        if (!img || !clickMode) return;
        var pt = natural(e);
        if (clickMode === "centre") { marks.centre = pt; clickMode = null; clickHelp.textContent = "Centre marked."; }
        else {
          marks.bar.push(pt);
          if (marks.bar.length === 2) { clickMode = null; clickHelp.textContent = "Scale bar measured."; updateScale(); }
        }
        drawMarks();
      });
      file.addEventListener("change", function () {
        var f0 = file.files && file.files[0];
        img = null;
        preview.style.display = "none";
        A.setError(err, "");
        if (!f0) return;
        prepareImage(f0).then(function (p) {
          img = p;
          marks = { centre: null, bar: [] };
          if (previewImg._url) URL.revokeObjectURL(previewImg._url);
          previewImg._url = URL.createObjectURL(p.blob);
          planUrls.push(previewImg._url);
          previewImg.src = previewImg._url;
          preview.style.display = "block";
          clickHelp.textContent = p.width + " by " + p.height + " pixels" + (p.blob === f0 ? "." : ", made smaller to upload.");
          if (!f.elements.title.value) f.elements.title.value = f0.name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ");
          drawMarks();
        }).catch(function (e) { A.setError(err, e.message); });
      });

      // Three pins from the printed grid reference and scale, north up.
      function gridPins() {
        var E0 = Number(f.elements.easting.value.replace(/[,\s]/g, "")), N0 = Number(f.elements.northing.value.replace(/[,\s]/g, ""));
        var m = Number(mpp.value);
        if (!(E0 > 0 && E0 < 700000) || !(N0 > 0 && N0 < 1300000)) throw new Error("Enter the map centre as British National Grid eastings and northings, such as 345860 and 484758.");
        if (!(m > 0)) throw new Error("Enter the metres per image pixel, or measure the scale bar.");
        var c = marks.centre || [img.width / 2, img.height / 2];
        return [[0.2, 0.2], [0.8, 0.2], [0.5, 0.8]].map(function (k) {
          var px = img.width * k[0], py = img.height * k[1];
          var ll = bngToWgs84(E0 + (px - c[0]) * m, N0 - (py - c[1]) * m);
          return { px: px, py: py, lat: ll.lat, lng: ll.lng };
        });
      }
      // Three pins that lay the image over most of the map as it is now.
      function viewPins() {
        var sz = view.size();
        var k = Math.min((0.8 * sz.w) / img.width, (0.8 * sz.h) / img.height);
        return [[0.2, 0.2], [0.8, 0.2], [0.5, 0.8]].map(function (q) {
          var px = img.width * q[0], py = img.height * q[1];
          var ll = view.toLatLng(sz.w / 2 + (px - img.width / 2) * k, sz.h / 2 + (py - img.height / 2) * k);
          return { px: px, py: py, lat: ll.lat, lng: ll.lng };
        });
      }

      var f = h("form", { class: "emap-form" },
        A.field("Image (JPEG or PNG) *", file),
        preview, clickHelp,
        A.field("Title *", h("input", { name: "title", required: true, placeholder: "Tenancy plan" })),
        A.field("Drawing number", h("input", { name: "drawing", placeholder: "AB12-34-01" })),
        A.field("Plan date", h("input", { name: "planDate", type: "date" })),
        A.field("Place it by", how),
        gridBox,
        h("div", { class: "emap-actions" },
          h("button", { type: "submit", class: "emap-action is-primary", text: "Add plan" }),
          smallButton("Cancel", function () { cancelMode(); })),
        err);

      A.submitter(f, err, function () {
        if (!img) throw new Error("Choose the image first.");
        var pins = how.value === "grid" ? gridPins() : viewPins();
        var title = f.elements.title.value.trim();
        var id = null;
        return A.api("POST", "item", { reg: "plans" }, {
          title: title, drawing: f.elements.drawing.value, planDate: f.elements.planDate.value,
          imageWidth: img.width, imageHeight: img.height, controlPoints: JSON.stringify(pins), opacity: 0.6, visible: true,
        }).then(function (r) {
          id = r.record.id;
          return readDataUrl(img.blob);
        }).then(function (data) {
          return A.api("POST", "docupload", null, { filename: img.name, contentType: img.type, dataBase64: data, title: title + " (plan image)", docType: "plan-map", links: ["plans:" + id] });
        }).catch(function (e) {
          if (id) { loadPlans(); throw new Error("The plan was saved but its image did not upload: " + e.message); }
          throw e;
        }).then(function (u) {
          return A.api("PATCH", "item", { reg: "plans", id: id }, { document: u.record.id });
        }).then(function () {
          saved.plans[id] = { shown: true, opacity: 0.6 };
          return loadPlans();
        }).then(function () {
          var plan = plansState.list.filter(function (p) { return p.id === id; })[0];
          if (!plan) return;
          // The image is already here; no need to fetch it back.
          if (!plan._img) {
            var url = URL.createObjectURL(img.blob);
            planUrls.push(url);
            plan._loading = true;
            view.addPlanImage(plan, url);
          }
          plansBox.hidden = false;
          plansBtn.setAttribute("aria-expanded", "true");
          if (!saved.plansOn) { saved.plansOn = true; plansOnBox.checked = true; }
          if (how.value === "grid") view.fit(plan.corners.map(function (c) { return [c.lat, c.lng]; }), { pad: pad() });
          A.toast("Plan added. Now pin it: click a spot on the plan, then the same spot on the map.");
          startAlign(plan);
        });
      });
      draftInfo = null;
      fillPanel([h("p", { class: "emap-eyebrow", text: "Plans" }), h("h2", { class: "emap-title", text: "Add a plan" }), h("p", { class: "emap-muted", text: "A scanned or photographed estate plan, laid over the map so parcels can be traced from it." }), f], "mode");
    }


    // ---- Putting it together ----------------------------------------------------

    function parcelPoints(list) {
      var pts = [];
      list.forEach(function (p) { (p.rings || []).forEach(function (r) { r.forEach(function (pt) { pts.push(pt); }); }); });
      return pts;
    }
    function fitParcels(list, animate) {
      var pts = parcelPoints(list);
      if (pts.length) view.fit(pts, { pad: pad(), animate: animate });
    }
    // The estate, not every pin: a house let elsewhere (miles away) would
    // otherwise zoom the map out to half of Lancashire. Keep points within
    // about 10 km of the middle (median) position; search still finds the rest.
    function fitEstate(animate) {
      var pts = data.properties.filter(function (p) { return p.lat !== null; }).map(function (p) { return [p.lat, p.lng]; });
      data.properties.forEach(function (p) { (p.boundary || []).forEach(function (b) { pts.push(b); }); });
      pts = pts.concat(parcelPoints(data.parcels));
      if (!pts.length) return view.flyTo(data.centre.lat, data.centre.lng, data.zoom || 14);
      var mid = [median(pts.map(function (q) { return q[0]; })), median(pts.map(function (q) { return q[1]; }))];
      var near = pts.filter(function (q) { return Math.abs(q[0] - mid[0]) < 0.09 && Math.abs(q[1] - mid[1]) < 0.15; });
      if (near.length) view.fit(near, { pad: pad(), animate: animate, maxZ: 16 });
    }

    var hoverLayer = h("div", { class: "emap-overlay" }, hoverEl);
    A.append(root, [
      h("h1", { class: "emap-sr", text: "Estate map" }),
      view.el,
      hoverLayer,
      h("div", { class: "emap-tl" }, searchBox),
      measureCard,
      layersBox,
      tools,
      dock,
      legendBox,
      drawer,
    ]);
    // The panels must not start a drag on the map below them.
    [searchBox, layersBox, tools, dock, legendBox, drawer, measureCard].forEach(function (c) {
      c.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
      c.addEventListener("wheel", function (e) { e.stopPropagation(); }, { passive: true });
    });
    A.show(root);
    view.measureSize();

    view.setItems(data.properties, data.parcels);
    drawLegend();
    renderChip();
    var focus = saved.focus;
    saved.focus = false;
    var want = saved.select ? byId[saved.select] : null;
    saved.select = null;
    if (want) select(want);
    if (focus && want) flyToItem(want);
    else if (focus && saved.filter) fitParcels(data.parcels.filter(parcelShown), false);
    else if (saved.z === null || saved.lat === null) fitEstate(false);
    view.redraw();
    renderPlans();
    loadPlans();
  }

  window.EstateMapView = MapView;
  MapView.maths = P;
  A.page("map", mapPage);
  UI.extraTabs.push(["#/map", "Map", "map"]);
})();
