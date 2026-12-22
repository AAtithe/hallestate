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

  var P = {
    TILE: TILE, lngToTileX: lngToTileX, latToTileY: latToTileY, tileXToLng: tileXToLng, tileYToLat: tileYToLat,
    pointInRings: pointInRings, ringHectares: ringHectares, ringsToGeometry: ringsToGeometry, bboxOf: bboxOf,
    applyH: applyH, invert3: invert3, solveAffine: solveAffine, solveHomography: solveHomography, solvePairs: solvePairs,
    residuals: residuals, fitPlan: fitPlan, cssMatrix: cssMatrix, bngToWgs84: bngToWgs84,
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

  var MIN_Z = 10;
  var MAX_Z = 18;
  var TILE_URL = "https://tile.openstreetmap.org/";

  // ------------------------------------------------------------------------
  // Layers: what colours a pin
  // ------------------------------------------------------------------------

  var GREEN = "#4E6B51", AMBER = "#B08A3E", RED = "#9A4A3E", GREY = "#8A857D";
  var KIND_COLOURS = { dwelling: "#4C5F73", farm: "#8A6D35", land: "#5E7A52", commercial: "#6A4A65", sporting: "#8B4A43", other: "#6E6A64" };
  var KIND_LABELS = { dwelling: "Dwelling", farm: "Farm", land: "Land", commercial: "Commercial", sporting: "Sporting", other: "Other" };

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
  var OUTLINE = "#616161";
  var HATCH = "url(#estate-map-hatch)";

  // Each returns { fill, stroke } for a parcel; fill null draws outline only.
  // keys is filled per page (tenancy and grant colours by size).
  var LAND_LAYERS = {
    landuse: {
      label: "Land use",
      style: function (p) { var c = USE_COLOURS[p.landUse]; return c ? { fill: c, stroke: c } : { fill: null, stroke: OUTLINE }; },
      text: function (p) { return p.name; },
    },
    holdings: {
      label: "Holdings",
      style: function (p, keys) {
        if (p.holding === "in-hand") return { fill: HATCH, stroke: "#616161" };
        if (p.tenancy && keys.tenancy[p.tenancy]) return { fill: keys.tenancy[p.tenancy], stroke: keys.tenancy[p.tenancy], dashed: p.holding === "ended" };
        // A holding named on an imported plan but not yet linked to a
        // tenancy: the plan's colour, dashed until someone links it.
        if (p.holdingColour) return { fill: p.holdingColour, stroke: p.holdingColour, dashed: true };
        return { fill: null, stroke: OUTLINE };
      },
      text: function (p) { return p.holdingLabel || p.tenant || p.name; },
    },
    grants: {
      label: "Grants",
      style: function (p, keys) {
        var g = (p.grants || [])[0];
        return g && keys.grant[g.id] ? { fill: keys.grant[g.id], stroke: keys.grant[g.id] } : { fill: null, stroke: OUTLINE };
      },
      text: function (p) { return p.name; },
    },
    woodland: {
      label: "Woodland",
      style: function (p) {
        if (p.landUse !== "woodland" && !p.management && !p.compartment) return { fill: null, stroke: "#9e9e9e" };
        var c = MGMT_COLOURS[p.management] || "#6F8A62";
        return { fill: c, stroke: c };
      },
      // Compartment numbers, the way the forestry team refer to them.
      text: function (p) { return p.compartment ? "Cpt " + p.compartment : p.landUse === "woodland" ? p.name : ""; },
      labelZoom: 13,
    },
    none: { label: "Hide land", style: function () { return null; }, text: function () { return ""; } },
  };

  // Remembered between visits to the page in this tab.
  var saved = { layer: "occupancy", land: "landuse", filter: "", kinds: null, z: null, lat: null, lng: null, select: null, focus: false, plans: {} };
  // Object URLs of plan images on the page, revoked when the map is drawn again.
  var planUrls = [];

  function css(el, styles) {
    Object.keys(styles).forEach(function (k) { el.style[k] = styles[k]; });
    return el;
  }

  // ------------------------------------------------------------------------
  // The map view
  // ------------------------------------------------------------------------
  //
  // State is a zoom z (whole numbers only, so tiles stay sharp) and the
  // centre in world pixels at that zoom (cx, cy). Everything on screen is
  // placed relative to the top-left corner: world - (centre - size / 2).
  // World pixels reach 67 million at zoom 18, beyond what CSS lays out
  // precisely, so elements are positioned in screen pixels, never world ones.

  function MapView(opts) {
    var self = this;
    this.opts = opts;
    this.z = opts.z;
    this.cx = lngToTileX(opts.lng, this.z) * TILE;
    this.cy = latToTileY(opts.lat, this.z) * TILE;
    this.tiles = {}; // "z/x/y" -> img on screen
    this.items = []; // properties
    this.editing = false;
    this.frame = 0;

    this.el = css(h("div", { class: "estate-map", tabindex: "0", role: "application", "aria-label": "Estate map. Arrow keys move, plus and minus zoom." }), {
      position: "relative", overflow: "hidden", height: "70vh", minHeight: "380px", background: "#e9e5dc",
      border: "1px solid #E7E3DD", borderRadius: "0", touchAction: "none", userSelect: "none", cursor: "grab", outlineOffset: "2px",
    });
    this.tileLayer = css(h("div"), { position: "absolute", left: "0", top: "0", right: "0", bottom: "0" });
    // Plan images, above the tiles and below everything else.
    this.plans = [];
    this.align = null; // { plan, points: [{px, py, lat, lng}], pending: {px, py} or null }
    this.planLayer = css(h("div"), { position: "absolute", left: "0", top: "0", right: "0", bottom: "0", overflow: "hidden", pointerEvents: "none" });
    this.svg = document.createElementNS(SVG, "svg");
    css(this.svg, { position: "absolute", left: "0", top: "0", width: "100%", height: "100%", pointerEvents: "none", overflow: "visible" });
    this.pinLayer = css(h("div"), { position: "absolute", left: "0", top: "0", right: "0", bottom: "0", pointerEvents: "none" });

    // Land parcels, under the property boundaries. Not clickable itself: a
    // click on the map is hit-tested against the parcels (see bindPointer).
    this.parcels = [];
    this.landSvg = document.createElementNS(SVG, "svg");
    css(this.landSvg, { position: "absolute", left: "0", top: "0", width: "100%", height: "100%", pointerEvents: "none", overflow: "visible" });
    this.landSvg.appendChild(hatchDefs());
    this.landGroup = document.createElementNS(SVG, "g");
    this.landSvg.appendChild(this.landGroup);

    // A parcel being drawn or reshaped, above the pins. Only the corner
    // handles take the pointer.
    this.mode = null; // null, "draw", "edit" or "align"
    this.draft = null; // { rings: [[[lat, lng], ...]], ringsPerPolygon: [n] }
    this.editSvg = document.createElementNS(SVG, "svg");
    css(this.editSvg, { position: "absolute", left: "0", top: "0", width: "100%", height: "100%", pointerEvents: "none", overflow: "visible", zIndex: "2" });

    var zoomIn = css(h("button", { type: "button", class: "secondary", "aria-label": "Zoom in", text: "+", onclick: function () { self.zoomBy(1); } }), { display: "block", width: "34px", padding: "4px 0", marginBottom: "4px" });
    var zoomOut = css(h("button", { type: "button", class: "secondary", "aria-label": "Zoom out", text: "\u2212", onclick: function () { self.zoomBy(-1); } }), { display: "block", width: "34px", padding: "4px 0" });
    var controls = css(h("div", null, zoomIn, zoomOut), { position: "absolute", left: "10px", top: "10px", zIndex: "3" });

    var credit = css(h("div", { class: "small" }, "\u00a9 ", h("a", { href: "https://www.openstreetmap.org/copyright", target: "_blank", rel: "noopener", text: "OpenStreetMap contributors" })), {
      position: "absolute", right: "0", bottom: "0", zIndex: "3", background: "rgba(255,255,255,0.85)", padding: "1px 6px", fontSize: "12px",
    });
    // The controls and credit must not start a drag.
    [controls, credit].forEach(function (c) { c.addEventListener("pointerdown", function (e) { e.stopPropagation(); }); });

    this.el.appendChild(this.tileLayer);
    this.el.appendChild(this.planLayer);
    this.el.appendChild(this.landSvg);
    this.el.appendChild(this.svg);
    this.el.appendChild(this.pinLayer);
    this.el.appendChild(this.editSvg);
    this.el.appendChild(controls);
    this.el.appendChild(credit);
    this.bindPointer();
    this.bindWheel();
    this.bindKeys();
    if (window.ResizeObserver) new ResizeObserver(function () { self.redraw(); }).observe(this.el);
  }

  MapView.prototype.size = function () {
    return { w: this.el.clientWidth || 600, h: this.el.clientHeight || 400 };
  };

  // Top-left corner of the view in world pixels.
  MapView.prototype.origin = function () {
    var s = this.size();
    return { x: this.cx - s.w / 2, y: this.cy - s.h / 2 };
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

  MapView.prototype.setView = function (lat, lng, z) {
    this.z = Math.max(MIN_Z, Math.min(MAX_Z, Math.round(z)));
    this.cx = lngToTileX(lng, this.z) * TILE;
    this.cy = latToTileY(lat, this.z) * TILE;
    this.redraw();
  };

  // Zoom by whole steps, keeping the point under (sx, sy) where it is.
  // In world pixels a zoom step multiplies everything by 2^dz. The anchor
  // a = origin + s must land back at the same screen point s afterwards:
  // a * k = cx' - w/2 + s, so cx' = a * k - s + w/2.
  MapView.prototype.zoomBy = function (dz, sx, sy) {
    var nz = Math.max(MIN_Z, Math.min(MAX_Z, this.z + dz));
    if (nz === this.z) return;
    var s = this.size();
    if (sx === undefined) { sx = s.w / 2; sy = s.h / 2; }
    var o = this.origin();
    var k = Math.pow(2, nz - this.z);
    this.cx = (o.x + sx) * k - sx + s.w / 2;
    this.cy = (o.y + sy) * k - sy + s.h / 2;
    this.z = nz;
    this.redraw();
  };

  MapView.prototype.panBy = function (dx, dy) {
    this.cx -= dx;
    this.cy -= dy;
    this.redraw();
  };

  // Several moves in one frame draw once.
  MapView.prototype.redraw = function () {
    var self = this;
    if (this.frame) return;
    this.frame = requestAnimationFrame(function () {
      self.frame = 0;
      self.draw();
    });
  };

  MapView.prototype.draw = function () {
    this.clamp();
    this.drawTiles();
    this.drawPlans();
    this.drawParcels();
    this.drawBoundaries();
    this.drawPins();
    this.drawEdit();
    if (this.opts.onMove) this.opts.onMove(this.centre());
  };

  // The diagonal hatch used for land in hand. A pattern needs an id in the
  // document; there is only ever one map on the page.
  function hatchDefs() {
    var defs = document.createElementNS(SVG, "defs");
    var pat = document.createElementNS(SVG, "pattern");
    pat.setAttribute("id", "estate-map-hatch");
    pat.setAttribute("patternUnits", "userSpaceOnUse");
    pat.setAttribute("width", "8");
    pat.setAttribute("height", "8");
    pat.setAttribute("patternTransform", "rotate(45)");
    var bg = document.createElementNS(SVG, "rect");
    bg.setAttribute("width", "8");
    bg.setAttribute("height", "8");
    bg.setAttribute("fill", "#e0e0e0");
    var line = document.createElementNS(SVG, "rect");
    line.setAttribute("width", "3");
    line.setAttribute("height", "8");
    line.setAttribute("fill", "#616161");
    pat.appendChild(bg);
    pat.appendChild(line);
    defs.appendChild(pat);
    return defs;
  }

  // The screen box of the view in lat/lng, to skip parcels off screen.
  MapView.prototype.viewBox = function () {
    var s = this.size();
    var nw = this.toLatLng(0, 0), se = this.toLatLng(s.w, s.h);
    return [se.lat, nw.lng, nw.lat, se.lng];
  };

  function overlaps(a, b) {
    return a && b && a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
  }

  MapView.prototype.parcelShown = function (p) {
    return this.opts.parcelShown ? this.opts.parcelShown(p) : true;
  };

  // Each parcel is one path (outer ring and holes, even-odd fill), filled at
  // about a third opacity so the tiles show through. Names (or compartment
  // numbers) are drawn at the centroid once zoomed in far enough to read.
  MapView.prototype.drawParcels = function () {
    var self = this;
    var g = this.landGroup;
    while (g.firstChild) g.removeChild(g.firstChild);
    var key = this.opts.landLayer ? this.opts.landLayer() : "none";
    var layer = LAND_LAYERS[key] || LAND_LAYERS.none;
    var keys = this.opts.landKeys ? this.opts.landKeys() : { tenancy: {}, grant: {} };
    var view = this.viewBox();
    var selected = this.opts.selected();
    var labels = [];
    var editingId = this.mode === "edit" && this.draft ? this.draft.id : null;
    this.parcels.forEach(function (p) {
      if (!p.rings || !p.rings.length || !self.parcelShown(p) || p.id === editingId) return;
      if (!p._bbox) p._bbox = bboxOf(p.rings);
      if (!overlaps(p._bbox, view)) return;
      var st = layer.style(p, keys);
      if (!st) return;
      var d = p.rings.map(function (ring) {
        return "M" + ring.map(function (pt) {
          var sc = self.toScreen(pt[0], pt[1]);
          return sc.x.toFixed(1) + "," + sc.y.toFixed(1);
        }).join("L") + "Z";
      }).join("");
      var path = document.createElementNS(SVG, "path");
      path.setAttribute("d", d);
      path.setAttribute("fill-rule", "evenodd");
      path.setAttribute("fill", st.fill || "none");
      path.setAttribute("fill-opacity", st.fill === HATCH ? "0.6" : selected === p.id ? "0.5" : "0.35");
      path.setAttribute("stroke", selected === p.id ? "#111" : st.stroke);
      path.setAttribute("stroke-width", selected === p.id ? "3" : "1.5");
      if (st.dashed) path.setAttribute("stroke-dasharray", "6 4");
      g.appendChild(path);
      var text = layer.text(p);
      if (text && p.centroid && self.z >= (layer.labelZoom || 15)) labels.push([p.centroid, text]);
    });
    // Labels last, so no parcel covers another's name.
    labels.forEach(function (l) {
      var sc = self.toScreen(l[0][0], l[0][1]);
      var t = document.createElementNS(SVG, "text");
      t.setAttribute("x", sc.x.toFixed(1));
      t.setAttribute("y", sc.y.toFixed(1));
      t.setAttribute("text-anchor", "middle");
      t.setAttribute("dominant-baseline", "middle");
      t.setAttribute("font-size", "12");
      t.setAttribute("font-weight", "600");
      t.setAttribute("fill", "#111");
      t.setAttribute("stroke", "#fff");
      t.setAttribute("stroke-width", "3");
      t.setAttribute("paint-order", "stroke");
      t.textContent = l[1];
      g.appendChild(t);
    });
  };

  // The smallest shown parcel under a screen point, or null.
  MapView.prototype.parcelAt = function (sx, sy) {
    var self = this;
    var pos = this.toLatLng(sx, sy);
    var key = this.opts.landLayer ? this.opts.landLayer() : "none";
    if (key === "none") return null;
    var hits = this.parcels.filter(function (p) {
      if (!p.rings || !p.rings.length || !self.parcelShown(p)) return false;
      if (!p._bbox) p._bbox = bboxOf(p.rings);
      var b = p._bbox;
      if (pos.lat < b[0] || pos.lat > b[2] || pos.lng < b[1] || pos.lng > b[3]) return false;
      return pointInRings(pos.lat, pos.lng, p.rings);
    });
    hits.sort(function (a, b) { return (a.hectares || 0) - (b.hectares || 0); });
    return hits[0] || null;
  };

  // The shape being drawn or reshaped, with a handle on each corner. While
  // reshaping, a smaller handle on each edge adds a corner when dragged.
  MapView.prototype.drawEdit = function () {
    var self = this;
    var svg = this.editSvg;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    if (this.mode === "align") return this.drawAlign();
    if (!this.mode || !this.draft) return;
    this.draft.rings.forEach(function (ring, ri) {
      var pts = ring.map(function (pt) { return self.toScreen(pt[0], pt[1]); });
      if (pts.length >= 2) {
        var shape = document.createElementNS(SVG, self.mode === "draw" ? "polyline" : "polygon");
        shape.setAttribute("points", pts.map(function (q) { return q.x.toFixed(1) + "," + q.y.toFixed(1); }).join(" "));
        shape.setAttribute("fill", self.mode === "draw" ? "none" : "#D9C98F");
        shape.setAttribute("fill-opacity", "0.3");
        shape.setAttribute("stroke", "#111");
        shape.setAttribute("stroke-width", "2");
        shape.setAttribute("stroke-dasharray", "6 3");
        svg.appendChild(shape);
        if (self.mode === "draw" && pts.length >= 3) {
          var closing = document.createElementNS(SVG, "line");
          closing.setAttribute("x1", pts[pts.length - 1].x);
          closing.setAttribute("y1", pts[pts.length - 1].y);
          closing.setAttribute("x2", pts[0].x);
          closing.setAttribute("y2", pts[0].y);
          closing.setAttribute("stroke", "#111");
          closing.setAttribute("stroke-opacity", "0.4");
          closing.setAttribute("stroke-dasharray", "2 4");
          svg.appendChild(closing);
        }
      }
      if (self.mode === "edit") {
        pts.forEach(function (q, i) {
          var next = pts[(i + 1) % pts.length];
          svg.appendChild(self.handle((q.x + next.x) / 2, (q.y + next.y) / 2, 4, ri, i + 1, true));
        });
      }
      pts.forEach(function (q, i) { svg.appendChild(self.handle(q.x, q.y, 6, ri, i, false)); });
    });
  };

  // A corner handle. Dragging moves the corner (a midpoint handle first
  // inserts one). Double-clicking a corner removes it, keeping at least three.
  // Clicking the first corner while drawing closes the shape.
  MapView.prototype.handle = function (x, y, r, ri, index, isMid) {
    var self = this;
    var c = document.createElementNS(SVG, "circle");
    c.setAttribute("cx", x.toFixed(1));
    c.setAttribute("cy", y.toFixed(1));
    c.setAttribute("r", String(r));
    c.setAttribute("fill", isMid ? "rgba(255,255,255,0.7)" : "#fff");
    c.setAttribute("stroke", "#111");
    c.setAttribute("stroke-width", "2");
    c.style.pointerEvents = "auto";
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
      if (isMid) {
        ring.splice(i, 0, ring[i - 1].slice());
      }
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
    css(img, {
      position: "absolute", left: "0", top: "0", width: plan.imageWidth + "px", height: plan.imageHeight + "px",
      maxWidth: "none", maxHeight: "none", transformOrigin: "0 0", pointerEvents: "none", display: "none",
    });
    img.src = url;
    if (plan._img) plan._img.remove();
    plan._img = img;
    this.planLayer.appendChild(img);
    this.redraw();
  };

  MapView.prototype.drawPlans = function () {
    var self = this;
    this.plans.forEach(function (plan) {
      var img = plan._img;
      if (!img) return;
      var M = plan.shown ? self.planMatrix(plan) : null;
      if (!M) { img.style.display = "none"; return; }
      img.style.display = "block";
      img.style.opacity = String(plan.opacity);
      img.style.transform = cssMatrix(M);
    });
  };

  function svgEl(name, attrs) {
    var el = document.createElementNS(SVG, name);
    Object.keys(attrs).forEach(function (k) { el.setAttribute(k, String(attrs[k])); });
    return el;
  }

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
      svg.appendChild(svgEl("line", { x1: q.x.toFixed(1), y1: q.y.toFixed(1), x2: m.x.toFixed(1), y2: m.y.toFixed(1), stroke: "#9A4A3E", "stroke-width": 2 }));
      svg.appendChild(svgEl("rect", { x: (q.x - 4).toFixed(1), y: (q.y - 4).toFixed(1), width: 8, height: 8, fill: "#fff", stroke: "#9A4A3E", "stroke-width": 2 }));
      var c = svgEl("circle", { cx: m.x.toFixed(1), cy: m.y.toFixed(1), r: 9, fill: "#111", stroke: "#fff", "stroke-width": 2 });
      c.style.pointerEvents = "auto";
      c.style.cursor = "move";
      var label = svgEl("text", { x: m.x.toFixed(1), y: m.y.toFixed(1), "text-anchor": "middle", "dominant-baseline": "central", "font-size": 11, "font-weight": 700, fill: "#fff" });
      label.textContent = String(i + 1);
      label.style.pointerEvents = "none";
      self.bindAlignHandle(c, label, p);
      svg.appendChild(c);
      svg.appendChild(label);
    });
    if (a.pending && M) {
      var q = applyH(M, a.pending.px, a.pending.py);
      svg.appendChild(svgEl("circle", { cx: q.x.toFixed(1), cy: q.y.toFixed(1), r: 10, fill: "none", stroke: "#9A4A3E", "stroke-width": 2, "stroke-dasharray": "3 2" }));
      svg.appendChild(svgEl("line", { x1: (q.x - 14).toFixed(1), y1: q.y.toFixed(1), x2: (q.x + 14).toFixed(1), y2: q.y.toFixed(1), stroke: "#9A4A3E", "stroke-width": 1.5 }));
      svg.appendChild(svgEl("line", { x1: q.x.toFixed(1), y1: (q.y - 14).toFixed(1), x2: q.x.toFixed(1), y2: (q.y + 14).toFixed(1), stroke: "#9A4A3E", "stroke-width": 1.5 }));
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

  // Only the tiles that cover the view, plus one tile all round so a short
  // drag doesn't show gaps. Tiles already on screen are kept; any no longer
  // wanted (off screen or another zoom) are removed so the browser can drop
  // them, and their requests are cancelled if still loading.
  MapView.prototype.drawTiles = function () {
    var s = this.size();
    var o = this.origin();
    var n = Math.pow(2, this.z);
    var x0 = Math.max(0, Math.floor(o.x / TILE) - 1);
    var x1 = Math.min(n - 1, Math.floor((o.x + s.w) / TILE) + 1);
    var y0 = Math.max(0, Math.floor(o.y / TILE) - 1);
    var y1 = Math.min(n - 1, Math.floor((o.y + s.h) / TILE) + 1);
    var wanted = {};
    for (var x = x0; x <= x1; x++) {
      for (var y = y0; y <= y1; y++) {
        var key = this.z + "/" + x + "/" + y;
        wanted[key] = true;
        var img = this.tiles[key];
        if (!img) {
          img = document.createElement("img");
          img.alt = "";
          img.draggable = false;
          img.decoding = "async";
          // Send our origin as Referer, as the OSM tile policy asks.
          img.referrerPolicy = "strict-origin-when-cross-origin";
          css(img, { position: "absolute", width: TILE + "px", height: TILE + "px", maxWidth: "none", pointerEvents: "none" });
          img.src = TILE_URL + key + ".png";
          this.tileLayer.appendChild(img);
          this.tiles[key] = img;
        }
        img.style.left = Math.round(x * TILE - o.x) + "px";
        img.style.top = Math.round(y * TILE - o.y) + "px";
      }
    }
    for (var k in this.tiles) {
      if (!wanted[k]) {
        this.tiles[k].removeAttribute("src");
        this.tiles[k].remove();
        delete this.tiles[k];
      }
    }
  };

  MapView.prototype.visible = function (p) {
    return this.opts.isShown ? this.opts.isShown(p) : true;
  };

  // Boundaries are reprojected on every draw: cheap for a few dozen fields.
  MapView.prototype.drawBoundaries = function () {
    var self = this;
    var layer = LAYERS[this.opts.layer()];
    while (this.svg.firstChild) this.svg.removeChild(this.svg.firstChild);
    this.items.forEach(function (p) {
      if (!p.boundary || !p.boundary.length || !self.visible(p)) return;
      var colour = layer.colour(p);
      var poly = document.createElementNS(SVG, "polygon");
      poly.setAttribute("points", p.boundary.map(function (pt) {
        var s = self.toScreen(pt[0], pt[1]);
        return s.x.toFixed(1) + "," + s.y.toFixed(1);
      }).join(" "));
      poly.setAttribute("fill", colour);
      poly.setAttribute("fill-opacity", self.opts.selected() === p.id ? "0.35" : "0.18");
      poly.setAttribute("stroke", colour);
      poly.setAttribute("stroke-width", self.opts.selected() === p.id ? "3" : "2");
      poly.style.pointerEvents = "visiblePainted";
      poly.style.cursor = "pointer";
      var t = document.createElementNS(SVG, "title");
      t.textContent = p.name;
      poly.appendChild(t);
      poly.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
      poly.addEventListener("click", function (e) { e.stopPropagation(); self.opts.onSelect(p); });
      self.svg.appendChild(poly);
    });
  };

  MapView.prototype.drawPins = function () {
    var self = this;
    var layer = LAYERS[this.opts.layer()];
    var s = this.size();
    this.items.forEach(function (p) {
      var pin = p._pin;
      if (p.lat === null || p.lng === null || !self.visible(p)) {
        if (pin) pin.style.display = "none";
        return;
      }
      if (!pin) pin = p._pin = self.makePin(p);
      var pt = p._drag || self.toScreen(p.lat, p.lng);
      // Off screen pins are hidden rather than laid out far away.
      if (pt.x < -20 || pt.y < -20 || pt.x > s.w + 20 || pt.y > s.h + 20) {
        pin.style.display = "none";
        return;
      }
      var colour = layer.colour(p);
      var selected = self.opts.selected() === p.id;
      css(pin, {
        display: "block",
        left: pt.x + "px",
        top: pt.y + "px",
        // Approximate positions (from a postcode) are hollow and dashed.
        background: p.locationApprox ? "rgba(255,255,255,0.7)" : colour,
        border: p.locationApprox ? "3px dashed " + colour : "2px solid #fff",
        boxShadow: selected ? "0 0 0 3px #111" : "0 1px 3px rgba(0,0,0,0.5)",
        zIndex: selected ? "2" : "1",
        cursor: self.editing ? "move" : "pointer",
      });
    });
  };

  MapView.prototype.makePin = function (p) {
    var self = this;
    var pin = css(h("div", { role: "button", tabindex: "0", title: p.name, "aria-label": p.name }), {
      position: "absolute", width: "18px", height: "18px", borderRadius: "50%", boxSizing: "border-box",
      transform: "translate(-50%, -50%)", pointerEvents: "auto", touchAction: "none",
    });
    pin.addEventListener("click", function (e) {
      e.stopPropagation();
      if (!pin._moved) self.opts.onSelect(p);
      pin._moved = false;
    });
    pin.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); self.opts.onSelect(p); }
    });
    // Dragging a pin, only while editing positions.
    pin.addEventListener("pointerdown", function (e) {
      e.stopPropagation();
      if (!self.editing) return;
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
        if (d && pin._moved) self.opts.onDrop(p, self.toLatLng(d.x, d.y));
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
    this.items = items;
    if (parcels) this.parcels = parcels;
    this.redraw();
  };

  // Fit all placed pins in view, no closer than zoom 16.
  MapView.prototype.fit = function (points) {
    if (!points.length) return;
    if (points.length === 1) return this.setView(points[0][0], points[0][1], 15);
    var s = this.size();
    var lats = points.map(function (p) { return p[0]; });
    var lngs = points.map(function (p) { return p[1]; });
    var n = Math.max.apply(null, lats), so = Math.min.apply(null, lats);
    var e = Math.max.apply(null, lngs), w = Math.min.apply(null, lngs);
    var z = 16;
    // Each zoom step out halves the pixel span; stop when it fits with a margin.
    while (z > MIN_Z) {
      var dx = (lngToTileX(e, z) - lngToTileX(w, z)) * TILE;
      var dy = (latToTileY(so, z) - latToTileY(n, z)) * TILE;
      if (dx <= s.w - 60 && dy <= s.h - 60) break;
      z--;
    }
    this.z = z;
    this.cx = ((lngToTileX(e, z) + lngToTileX(w, z)) / 2) * TILE;
    this.cy = ((latToTileY(n, z) + latToTileY(so, z)) / 2) * TILE;
    this.redraw();
  };

  // Drag to pan with mouse, pen or finger; two fingers pinch to zoom.
  MapView.prototype.bindPointer = function () {
    var self = this;
    var pointers = {};
    var pinch = null;
    function list() { return Object.keys(pointers).map(function (k) { return pointers[k]; }); }
    function spread() {
      var l = list();
      return Math.hypot(l[0].x - l[1].x, l[0].y - l[1].y);
    }
    var downAt = null;
    this.dragged = false;
    this.el.addEventListener("pointerdown", function (e) {
      if (e.button !== undefined && e.button !== 0 && e.pointerType === "mouse") return;
      if (!list().length) { downAt = { x: e.clientX, y: e.clientY }; self.dragged = false; }
      self.el.focus({ preventScroll: true });
      self.el.setPointerCapture(e.pointerId);
      pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
      self.el.style.cursor = "grabbing";
      if (list().length === 2) pinch = { d: spread() };
    });
    this.el.addEventListener("pointermove", function (e) {
      var prev = pointers[e.pointerId];
      if (!prev) return;
      var now = { x: e.clientX, y: e.clientY };
      pointers[e.pointerId] = now;
      // A press that moves more than a few pixels is a drag, not a click.
      if (downAt && Math.abs(now.x - downAt.x) + Math.abs(now.y - downAt.y) > 5) self.dragged = true;
      if (list().length === 2) self.dragged = true;
      if (pinch && list().length === 2) {
        // A pinch zooms a whole step each time the fingers double or halve
        // their distance, around the point between them.
        var d = spread();
        var l = list();
        var rect = self.el.getBoundingClientRect();
        var mx = (l[0].x + l[1].x) / 2 - rect.left, my = (l[0].y + l[1].y) / 2 - rect.top;
        if (d > pinch.d * 1.6) { self.zoomBy(1, mx, my); pinch.d = d; }
        else if (d < pinch.d / 1.6) { self.zoomBy(-1, mx, my); pinch.d = d; }
        return;
      }
      self.panBy((now.x - prev.x) / list().length, (now.y - prev.y) / list().length);
    });
    function end(e) {
      delete pointers[e.pointerId];
      if (list().length < 2) pinch = null;
      if (!list().length) self.el.style.cursor = self.mode === "draw" || self.mode === "align" ? "crosshair" : "grab";
    }
    this.el.addEventListener("pointerup", end);
    this.el.addEventListener("pointercancel", end);
    // A click (not a drag) adds a corner while drawing, otherwise selects the
    // parcel under it. Pins and boundaries stop their own clicks.
    this.el.addEventListener("click", function (e) {
      if (self.dragged) return;
      var rect = self.el.getBoundingClientRect();
      var sx = e.clientX - rect.left, sy = e.clientY - rect.top;
      if (self.mode === "draw") {
        var pos = self.toLatLng(sx, sy);
        self.draft.rings[0].push([pos.lat, pos.lng]);
        self.drawEdit();
        if (self.opts.onDraftChange) self.opts.onDraftChange();
        return;
      }
      if (self.mode === "align") {
        if (self.opts.onAlignClick) self.opts.onAlignClick(sx, sy);
        return;
      }
      if (self.mode) return;
      var hit = self.parcelAt(sx, sy);
      if (hit) self.opts.onSelect(hit);
    });
    this.el.addEventListener("dblclick", function (e) {
      // While drawing, a double-click closes the shape instead of zooming.
      if (self.mode === "draw") {
        e.preventDefault();
        if (self.opts.onFinishDraw) self.opts.onFinishDraw();
        return;
      }
      if (self.mode) return;
      var rect = self.el.getBoundingClientRect();
      self.zoomBy(e.shiftKey ? -1 : 1, e.clientX - rect.left, e.clientY - rect.top);
    });
  };

  // The wheel zooms one step at a time around the cursor. Trackpads send
  // many small events, so they are added up and a step taken per 100 units,
  // at most one step every 200 ms.
  MapView.prototype.bindWheel = function () {
    var self = this;
    var sum = 0, last = 0;
    this.el.addEventListener("wheel", function (e) {
      e.preventDefault();
      sum += e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
      var now = Date.now();
      if (Math.abs(sum) < 100 || now - last < 200) return;
      var rect = self.el.getBoundingClientRect();
      self.zoomBy(sum < 0 ? 1 : -1, e.clientX - rect.left, e.clientY - rect.top);
      sum = 0;
      last = now;
    }, { passive: false });
  };

  MapView.prototype.bindKeys = function () {
    var self = this;
    this.el.addEventListener("keydown", function (e) {
      if (e.target !== self.el) return;
      var step = 80;
      var moves = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
      if (moves[e.key]) { e.preventDefault(); self.panBy(moves[e.key][0], moves[e.key][1]); }
      else if (e.key === "+" || e.key === "=") { e.preventDefault(); self.zoomBy(1); }
      else if (e.key === "-" || e.key === "_") { e.preventDefault(); self.zoomBy(-1); }
    });
  };

  // ------------------------------------------------------------------------
  // The page
  // ------------------------------------------------------------------------

  function ha(n) {
    return (Number(n) || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " ha";
  }

  function chip(colour, round) {
    return css(h("span", { "aria-hidden": "true" }), { display: "inline-block", width: "12px", height: "12px", borderRadius: round ? "50%" : "2px", background: colour, marginRight: "5px", verticalAlign: "middle" });
  }
  function legendItem(swatchEl, text) {
    return css(h("span", null, swatchEl, text), { marginRight: "14px", whiteSpace: "nowrap", display: "inline-block" });
  }
  function hatchChip() {
    // The same look as the SVG hatch, as a CSS gradient (set from script,
    // which the page's security policy allows).
    var c = chip("#e0e0e0");
    c.style.background = "repeating-linear-gradient(45deg, #616161 0 2px, #e0e0e0 2px 5px)";
    return c;
  }
  function outlineChip(colour) {
    return css(chip("transparent"), { border: "2px solid " + colour, boxSizing: "border-box" });
  }

  function legend(layerKey) {
    var layer = LAYERS[layerKey];
    return h("div", { class: "small" },
      h("b", { text: "Pins: " }),
      layer.legend.map(function (row) { return legendItem(chip(row[0], true), row[1]); }),
      css(h("span", { class: "muted" },
        css(h("span", { "aria-hidden": "true" }), { display: "inline-block", width: "12px", height: "12px", borderRadius: "50%", border: "2px dashed " + GREY, marginRight: "5px", verticalAlign: "middle", boxSizing: "border-box" }),
        "Position from postcode, not checked"), { whiteSpace: "nowrap", display: "inline-block" }));
  }

  // Colours for holdings and grants, the largest first, so the same page
  // always gives the same tenant the same colour.
  function landKeys(parcels) {
    var ten = {}, gr = {};
    parcels.forEach(function (p) {
      if (p.tenancy) {
        var t = ten[p.tenancy] || (ten[p.tenancy] = { id: p.tenancy, name: p.tenant || p.tenancy, ha: 0, live: p.holding !== "ended", rent: p.rent });
        t.ha += p.hectares || 0;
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
      var u = unl[k] || (unl[k] = { key: k, name: p.holdingLabel || "Unnamed holding", colour: p.holdingColour, ha: 0 });
      u.ha += p.hectares || 0;
    });
    var keys = { tenancy: {}, grant: {}, tenancies: ranked(ten), grants: ranked(gr), byTenancy: ten, unlinked: ranked(unl) };
    keys.tenancies.forEach(function (t, i) { t.colour = keys.tenancy[t.id] = PALETTE[i % PALETTE.length]; });
    keys.grants.forEach(function (g, i) { g.colour = keys.grant[g.id] = PALETTE[i % PALETTE.length]; });
    keys.inHandHa = parcels.filter(function (p) { return p.holding === "in-hand"; }).reduce(function (s, p) { return s + (p.hectares || 0); }, 0);
    return keys;
  }

  function landLegend(key, data, keys) {
    if (key === "none" || !data.parcels.length) return null;
    var items = [];
    if (key === "landuse") {
      var present = {};
      data.parcels.forEach(function (p) { present[p.landUse || ""] = true; });
      Object.keys(USE_LABELS).forEach(function (u) { if (present[u]) items.push(legendItem(chip(USE_COLOURS[u]), USE_LABELS[u])); });
      if (present[""]) items.push(legendItem(outlineChip(OUTLINE), "Use not recorded"));
    } else if (key === "holdings") {
      items.push(legendItem(hatchChip(), "In hand, " + ha(keys.inHandHa)));
      keys.tenancies.forEach(function (t) { items.push(legendItem(chip(t.colour), t.name + ", " + ha(t.ha) + (t.live ? "" : " (ended)"))); });
      keys.unlinked.forEach(function (u) { items.push(legendItem(css(chip(u.colour), { border: "2px dashed " + u.colour, boxSizing: "border-box", opacity: "0.8" }), u.name + ", " + ha(u.ha) + " (from the plan, not linked)")); });
      items.push(legendItem(outlineChip(OUTLINE), "Not recorded"));
    } else if (key === "grants") {
      keys.grants.forEach(function (g) { items.push(legendItem(chip(g.colour), g.name + ", " + ha(g.ha))); });
      items.push(legendItem(outlineChip(OUTLINE), "Not under an agreement"));
      if (!keys.grants.length) items.unshift(h("span", { class: "muted", text: "No parcels are linked to a grant yet. " }));
    } else if (key === "woodland") {
      Object.keys(MGMT_LABELS).forEach(function (m) { items.push(legendItem(chip(MGMT_COLOURS[m]), MGMT_LABELS[m])); });
      items.push(legendItem(chip("#6F8A62"), "Management not recorded"));
    }
    return h("div", { class: "small" }, h("b", { text: "Land: " }), items);
  }

  function panelFor(p, data, opts) {
    if (!p) {
      return h("div", null,
        h("h2", { text: "Estate map" }),
        h("p", { class: "muted", text: "Click a pin, a property boundary or a parcel of land to see it here." }),
        h("p", { class: "small muted", text: data.placed + " of " + data.properties.length + " properties are on the map." }),
        data.checks && data.checks.land ? h("p", { class: "small muted", text: data.parcels.filter(function (x) { return x.rings.length; }).length + " of " + data.parcels.length + " land parcels have a boundary." }) : null);
    }
    var rows = [
      ["Kind", KIND_LABELS[p.kind] || p.kind],
      ["Postcode", p.postcode || "-"],
      ["Occupancy", p.occupancy || "-"],
      ["Tenant", p.tenant || "-"],
      ["Rent a year", p.annualRent ? A.money(p.annualRent) : "-"],
      ["Certificates missing", p.complianceMissing === null ? "Not checked" : String(p.complianceMissing)],
      ["Open repairs", p.openRepairs === null ? "Not recorded" : String(p.openRepairs) + (p.hazard ? ", one is a hazard" : "")],
      ["Position", p.lat === null ? "Not on the map" : p.locationApprox ? "From postcode, not checked" : "Checked"],
    ];
    return h("div", null,
      h("h2", { text: p.name }),
      h("dl", { class: "facts" }, rows.map(function (r) { return [h("dt", { text: r[0] }), h("dd", { text: r[1] })]; })),
      h("p", null, h("a", { href: "#/reg/properties/" + encodeURIComponent(p.id), text: "Open the property record" })),
      p.lat === null && data.canPosition
        ? h("button", { type: "button", class: "secondary", text: "Put it at the middle of the map", onclick: function () { opts.place(p); } })
        : null);
  }

  function holdingText(p) {
    if (p.holding === "let") return "Let to " + p.tenant;
    if (p.holding === "ended") return "Linked to an ended tenancy" + (p.tenant ? " (" + p.tenant + ")" : "");
    if (p.holding === "in-hand") return "In hand";
    if (p.holdingLabel && !p.tenancy) return "On the plan as " + p.holdingLabel + ", not linked to a tenancy yet";
    return "Not recorded";
  }

  function parcelPanel(p, keys, opts) {
    var areaText = ha(p.hectares) + (p.areaHa !== null ? " measured" : p.hectaresStated !== null ? " stated" : "");
    if (p.areaHa !== null && p.hectaresStated !== null) areaText += ", " + ha(p.hectaresStated) + " stated";
    var t = p.tenancy ? keys.byTenancy[p.tenancy] : null;
    var rentText = p.rent ? A.money(p.rent) + (t && t.ha > 0 ? ", about " + A.money(Math.round(p.rent / t.ha)) + " a hectare over " + ha(t.ha) : "") : "-";
    var woody = p.landUse === "woodland" || p.compartment || p.management;
    var rows = [
      ["RPA parcel id", p.parcelId || "-"],
      ["Area", areaText],
      ["Land use", USE_LABELS[p.landUse] || "Not recorded"],
      woody ? ["Compartment", p.compartment || "-"] : null,
      woody ? ["Management", MGMT_LABELS[p.management] || "-"] : null,
      woody && p.species ? ["Species", p.species] : null,
      ["Holding", holdingText(p)],
      p.tenancy ? ["Rent a year", rentText] : null,
      ["Grants", p.grants.length ? p.grants.map(function (g) { return g.title; }).join("; ") : "None"],
      ["Designations", p.designations.length ? p.designations.join(", ") : "None recorded"],
    ].filter(Boolean);
    return h("div", null,
      h("h2", { text: p.name }),
      p.toConfirm ? h("p", null, h("span", { class: "pill declined", text: "To confirm" })) : null,
      h("dl", { class: "facts" }, rows.map(function (r) { return [h("dt", { text: r[0] }), h("dd", { text: r[1] })]; })),
      h("p", null, h("a", { href: "#/reg/parcels/" + encodeURIComponent(p.id), text: "Open the parcel record" })),
      p.tenancy ? h("p", null, h("a", { href: "#/reg/tenancies/" + encodeURIComponent(p.tenancy), text: "Open the tenancy" })) : null,
      p.grants.map(function (g) { return h("p", { class: "small" }, h("a", { href: "#/reg/grants/" + encodeURIComponent(g.id), text: g.title })); }),
      h("p", null,
        p.tenancy ? h("button", { type: "button", class: "secondary", text: "Show only this holding", onclick: function () { opts.filter("tenancy:" + p.tenancy); } }) : null, " ",
        p.rings.length
          ? h("button", { type: "button", class: "secondary", text: "Edit shape", onclick: function () { opts.edit(p); } })
          : h("button", { type: "button", class: "secondary", text: "Draw its boundary", onclick: function () { opts.draw(p); } })),
      !p.rings.length ? h("p", { class: "small muted", text: "No boundary yet, so it is not drawn on the map." }) : null);
  }

  // #/map, or #/map/<layer>[/<register>/<id>] from links elsewhere:
  //   #/map/holdings/tenancies/TN-..  one holding, fitted to view
  //   #/map/grants/grants/GR-..       land under one agreement
  //   #/map/landuse/parcels/LP-..     one parcel selected
  //   #/map/woodland/use/woodland     one land use
  //   #/map/holdings/holding/in-hand  let, in-hand, ended or unknown
  function mapPage(parts) {
    parts = parts || [];
    if (parts[0] && LAND_LAYERS[parts[0]]) saved.land = parts[0];
    else if (parts[0] && LAYERS[parts[0]]) saved.layer = parts[0];
    var what = parts[1], id = parts[2] ? decodeURIComponent(parts[2]) : null;
    if (what && id) {
      var map = { tenancies: "tenancy:", grants: "grant:", use: "use:", holding: "holding:" };
      if (map[what]) { saved.filter = map[what] + (what === "use" && id === "none" ? "" : id); saved.select = null; }
      else if (what === "parcels" || what === "properties") { saved.filter = ""; saved.select = id; }
      saved.focus = true;
    }
    planUrls.forEach(function (u) { URL.revokeObjectURL(u); });
    planUrls = [];
    A.show(h("h1", { text: "Estate map" }), h("p", { class: "muted", text: "Loading…" }));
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

  function printMap(hide) {
    // The admin CSP blocks inline style elements, so hide the header and the
    // controls directly for the print and put them back afterwards.
    var els = [document.querySelector("header.top")].concat(hide).filter(Boolean);
    var was = els.map(function (el) { return el.style.display; });
    els.forEach(function (el) { el.style.display = "none"; });
    function restore() {
      els.forEach(function (el, i) { el.style.display = was[i]; });
      window.removeEventListener("afterprint", restore);
    }
    window.addEventListener("afterprint", restore);
    window.print();
    // Some browsers block in print(); others return at once and fire afterprint later.
    setTimeout(restore, 1000);
  }

  function drawPage(data) {
    var kinds = saved.kinds || Object.keys(KIND_LABELS).reduce(function (o, k) { o[k] = true; return o; }, {});
    saved.kinds = kinds;
    data.parcels = data.parcels || [];
    var selectedId = null;
    var byId = {};
    data.properties.forEach(function (p) { byId[p.id] = p; });
    data.parcels.forEach(function (p) { byId[p.id] = p; });
    data.placed = data.properties.filter(function (p) { return p.lat !== null; }).length;
    var keys = landKeys(data.parcels);
    var hasLand = Boolean(data.checks && data.checks.land);

    var panel = css(h("aside", { class: "panel", "aria-live": "polite" }), { flex: "0 0 290px", maxWidth: "100%", margin: "0" });
    var legendBox = h("div");
    var readout = h("p", { class: "small", "aria-live": "polite" });

    function select(p) {
      selectedId = p ? p.id : null;
      panel.textContent = "";
      if (p && p.rings) panel.appendChild(parcelPanel(p, keys, { edit: startEdit, draw: startDraw, filter: setFilter }));
      else panel.appendChild(panelFor(p, data, { place: placeAtCentre }));
      view.redraw();
    }

    function parcelShown(p) { return filterMatch(saved.filter, p); }

    var view = new MapView({
      z: saved.z || data.zoom || 14,
      lat: saved.lat !== null ? saved.lat : data.centre.lat,
      lng: saved.lng !== null ? saved.lng : data.centre.lng,
      layer: function () { return saved.layer; },
      landLayer: function () { return saved.land; },
      landKeys: function () { return keys; },
      parcelShown: parcelShown,
      selected: function () { return selectedId; },
      isShown: function (p) { return kinds[p.kind] !== false; },
      onSelect: select,
      onDrop: move,
      onMove: function (c) { saved.z = c.z; saved.lat = c.lat; saved.lng = c.lng; updateReadout(); },
      onDraftChange: function () { if (draftInfo) draftInfo(); },
      onFinishDraw: function () { finishDraw(); },
      onAlignClick: function (sx, sy) { alignClick(sx, sy); },
      onAlignChange: function () { renderAlign(); },
    });

    // "Land shown" is every parcel the filter lets through; "in view" is
    // those whose boundary box touches the map as it is now.
    function updateReadout() {
      if (!hasLand) return;
      var shown = data.parcels.filter(parcelShown);
      var total = shown.reduce(function (s, p) { return s + (p.hectares || 0); }, 0);
      var box = view.viewBox();
      var inView = shown.filter(function (p) {
        if (!p.rings.length) return false;
        if (!p._bbox) p._bbox = bboxOf(p.rings);
        return overlaps(p._bbox, box);
      }).reduce(function (s, p) { return s + (p.hectares || 0); }, 0);
      var noShape = shown.filter(function (p) { return !p.rings.length; }).length;
      readout.textContent = "Hectares: " + ha(total) + " in " + shown.length + " parcel" + (shown.length === 1 ? "" : "s") + " shown, " + ha(inView) + " in view." +
        (noShape ? " " + noShape + " without a boundary are counted but not drawn." : "");
    }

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
    var placedIds = {};
    data.properties.forEach(function (p) { if (p.lat !== null) placedIds[p.id] = true; });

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
      view.el.style.cursor = "grab";
      drawBtn.disabled = false;
      view.redraw();
    }
    function cancelMode() {
      endMode();
      select(selectedId ? byId[selectedId] : null);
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
      var info = h("p", { class: "small" });
      draftInfo = function () {
        var n = view.draft ? view.draft.rings.reduce(function (s, r) { return s + r.length; }, 0) : 0;
        info.textContent = n + " corner" + (n === 1 ? "" : "s") + (n >= 3 ? ", about " + ha(draftHectares()) : "") + ".";
      };
      draftInfo();
      panel.textContent = "";
      A.append(panel, [h("h2", { text: title }), h("p", { class: "small muted", text: help }), info, h("p", null, buttons)]);
    }

    function startDraw(target) {
      if (view.mode) endMode();
      if (editing) toggleEdit();
      view.mode = "draw";
      view.draft = { rings: [[]], ringsPerPolygon: [1], target: target ? target.id : null };
      view.el.style.cursor = "crosshair";
      drawBtn.disabled = true;
      modePanel(target ? "Draw the boundary of " + target.name : "Draw a parcel",
        "Click on the map at each corner. Double-click, click the first corner, or press Finish to close the shape. Drag to move the map as usual. Escape cancels.",
        [
          h("button", { type: "button", text: "Finish", onclick: finishDraw }), " ",
          h("button", { type: "button", class: "secondary", text: "Undo last corner", onclick: function () { view.draft.rings[0].pop(); view.drawEdit(); draftInfo(); } }), " ",
          h("button", { type: "button", class: "secondary", text: "Cancel", onclick: cancelMode }),
        ]);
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
      var f = h("form", null,
        A.field("Name *", h("input", { name: "name", required: true, placeholder: "Low Meadow" })),
        A.field("Land use", A.select("landUse", [["", "-"]].concat(Object.keys(USE_LABELS).map(function (u) { return [u, USE_LABELS[u]]; })), "")),
        A.field("Let under", tenancy),
        A.field("Compartment", h("input", { name: "compartment", placeholder: "Woodland only, e.g. 18" })),
        h("label", { class: "check" }, h("input", { type: "checkbox", name: "inHand" }), "In hand"),
        h("br"),
        h("button", { type: "submit", text: "Save parcel" }), " ",
        h("button", { type: "button", class: "secondary", text: "Cancel", onclick: cancelMode }),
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
      panel.textContent = "";
      A.append(panel, [h("h2", { text: "New parcel" }), h("p", { class: "small", text: "About " + ha(area) + ". Add the RPA parcel id, grants and woodland details on the record afterwards." }), f]);
      f.elements.name.focus();
    }

    function startEdit(p) {
      if (view.mode) endMode();
      if (editing) toggleEdit();
      view.mode = "edit";
      view.draft = { id: p.id, rings: p.rings.map(function (r) { return r.map(function (pt) { return pt.slice(); }); }), ringsPerPolygon: p.ringsPerPolygon.slice() };
      view.el.style.cursor = "grab";
      drawBtn.disabled = true;
      modePanel("Edit the shape of " + p.name,
        "Drag a corner to move it. Drag the small handle on an edge to add a corner. Double-click a corner to remove it. Escape cancels.",
        [
          h("button", { type: "button", text: "Save shape", onclick: function () {
            var d = view.draft;
            var geometry = JSON.stringify(ringsToGeometry(d.rings, d.ringsPerPolygon));
            A.api("PATCH", "item", { reg: "parcels", id: p.id }, { geometry: geometry }).then(function (r) {
              A.toast("Shape saved, " + ha(r.record.areaHa) + ".");
              saved.select = p.id;
              endMode();
              reload();
            }).catch(function (e) { A.toast(e.message); });
          } }), " ",
          h("button", { type: "button", class: "secondary", text: "Cancel", onclick: cancelMode }),
        ]);
      view.redraw();
    }

    function onKey(e) {
      if (!document.body.contains(view.el)) { document.removeEventListener("keydown", onKey); return; }
      if (e.key === "Escape" && view.mode) { e.preventDefault(); cancelMode(); }
    }
    document.addEventListener("keydown", onKey);

    // ---- Controls above the map ---------------------------------------------

    function drawLegend() {
      legendBox.textContent = "";
      A.append(legendBox, [legend(saved.layer), hasLand ? landLegend(saved.land, data, keys) : null]);
    }

    var layerSelect = A.select("layer", Object.keys(LAYERS).map(function (k) { return [k, LAYERS[k].label]; }), saved.layer);
    layerSelect.addEventListener("change", function () {
      saved.layer = layerSelect.value;
      drawLegend();
      view.redraw();
    });
    var landSelect = A.select("land", Object.keys(LAND_LAYERS).map(function (k) { return [k, LAND_LAYERS[k].label]; }), saved.land);
    landSelect.addEventListener("change", function () {
      saved.land = landSelect.value;
      drawLegend();
      view.redraw();
    });
    var filterSelect = A.select("landfilter", filterOptions(data, keys), saved.filter);
    function setFilter(v) {
      saved.filter = v;
      filterSelect.value = v;
      updateReadout();
      view.redraw();
    }
    filterSelect.addEventListener("change", function () {
      setFilter(filterSelect.value);
      fitParcels(data.parcels.filter(parcelShown));
    });
    drawLegend();

    var kindInputs = {};
    var kindBoxes = Object.keys(KIND_LABELS).map(function (k) {
      var box = kindInputs[k] = h("input", { type: "checkbox", checked: kinds[k] !== false, onchange: function () { kinds[k] = box.checked; view.redraw(); } });
      return css(h("label", { class: "small" }, box, " " + KIND_LABELS[k]), { marginRight: "14px", whiteSpace: "nowrap", display: "inline-flex", gap: "4px", alignItems: "center" });
    });

    var listId = "estate-map-names";
    var search = h("input", { type: "search", placeholder: "Find a property, parcel or postcode", list: listId, "aria-label": "Find a property or parcel" });
    var names = h("datalist", { id: listId }, data.properties.concat(data.parcels).map(function (p) { return h("option", { value: p.name }); }));
    function find() {
      var q = search.value.trim().toLowerCase();
      if (!q) return;
      var all = data.properties.concat(data.parcels);
      var hit = all.filter(function (p) { return p.name.toLowerCase() === q; })[0] ||
        all.filter(function (p) {
          return p.name.toLowerCase().indexOf(q) >= 0 ||
            String(p.postcode || "").toLowerCase().replace(/\s/g, "") === q.replace(/\s/g, "") ||
            String(p.parcelId || "").toLowerCase().replace(/\s/g, "") === q.replace(/\s/g, "");
        })[0];
      if (!hit) return A.toast("Nothing matches \u201c" + search.value.trim() + "\u201d.");
      if (hit.rings) {
        // A parcel hidden by the land filter or layer is shown again when found.
        if (!parcelShown(hit)) setFilter("");
        if (saved.land === "none") { saved.land = "landuse"; landSelect.value = "landuse"; drawLegend(); }
        if (hit.rings.length) fitParcels([hit]);
        return select(hit);
      }
      // A property hidden by the kind filters is shown again when found.
      if (kinds[hit.kind] === false) { kinds[hit.kind] = true; if (kindInputs[hit.kind]) kindInputs[hit.kind].checked = true; }
      if (hit.lat !== null) view.setView(hit.lat, hit.lng, Math.max(view.z, 16));
      select(hit);
    }
    search.addEventListener("change", find);
    search.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); find(); } });

    var editing = false;
    var editBtn = h("button", { type: "button", class: "secondary", "aria-pressed": "false", text: "Edit positions", onclick: toggleEdit });
    var editNote = h("p", { class: "small muted", hidden: true, text: "Drag a pin to where the property is. Each move is saved and recorded in the property's history." });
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
    var geoBtn = h("button", { type: "button", class: "secondary", text: "Find positions from postcodes", disabled: !missingPostcodes || null, onclick: function () {
      geoBtn.disabled = true;
      geoBtn.textContent = "Looking up postcodes…";
      A.api("POST", "geocode", null, {}).then(function (r) {
        if (r.error) A.toast(r.error);
        else A.toast(r.updated + " placed from postcodes" + (r.notFound.length ? ", " + r.notFound.length + " postcodes not found" : "") + ".");
        reload();
      }).catch(function (e) {
        A.toast(e.message);
        geoBtn.disabled = false;
        geoBtn.textContent = "Find positions from postcodes";
      });
    } });

    var drawBtn = h("button", { type: "button", class: "secondary", text: "Draw a parcel", onclick: function () { startDraw(null); } });

    // ---- Plan overlays ------------------------------------------------------

    var plansReg = UI.reg ? UI.reg("plans") : null;
    var plansState = { list: [], canEdit: false, loaded: false };
    var plansBox = css(h("div", { class: "panel", hidden: true }), { margin: "8px 0", padding: "12px 14px" });
    var plansBtn = h("button", { type: "button", class: "secondary", "aria-expanded": "false", text: "Plans", onclick: function () {
      plansBox.hidden = !plansBox.hidden;
      plansBtn.setAttribute("aria-expanded", String(!plansBox.hidden));
    } });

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
      plansBtn.textContent = "Plans" + (list.length ? " (" + list.length + ")" : "");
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
        css(range, { width: "140px", verticalAlign: "middle" });
        range.addEventListener("input", function () {
          plan.opacity = Number(range.value);
          view.drawPlans();
        });
        range.addEventListener("change", function () { keepPrefs(plan); });
        var warn = plan.rmsMetres !== null && plan.rmsMetres > 15;
        return css(h("div", null,
          css(h("label", { class: "check" }, box, " ", h("b", { text: plan.title }), plan.drawing ? h("span", { class: "muted", text: " " + plan.drawing }) : null), { marginRight: "12px" }),
          css(h("label", { class: "small" }, "Opacity ", range), { marginRight: "12px", whiteSpace: "nowrap" }),
          h("button", { type: "button", class: "link", text: "Show it", onclick: function () {
            plan.shown = true; box.checked = true; loadPlanImage(plan); keepPrefs(plan);
            view.fit(plan.corners.map(function (c) { return [c.lat, c.lng]; }));
          } }), " ",
          plansState.canEdit && plan.document ? h("button", { type: "button", class: "link", text: "Align plan", onclick: function () { box.checked = true; startAlign(plan); } }) : null, " ",
          h("a", { class: "small", href: "#/reg/plans/" + encodeURIComponent(plan.id), text: "Record" }),
          h("div", { class: "small " + (warn ? "error" : "muted"), text: plan.document ? fitText(plan) + (warn ? " Check the pins." : "") : "No image attached yet." }),
          plan._error ? h("div", { class: "small error", text: plan._error }) : null),
        { padding: "6px 0", borderBottom: "1px solid #E7E3DD" });
      });
      A.append(plansBox, [
        h("h3", { text: "Plans on the map" }),
        rows.length ? rows : h("p", { class: "small muted", text: "No plans yet. Add a scanned or photographed estate plan to see it over the map and trace parcels from it." }),
        plansState.canEdit ? css(h("p", null, h("button", { type: "button", class: "secondary", text: "Add plan", onclick: addPlanForm })), { margin: "10px 0 0" }) : null,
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
      view.el.style.cursor = "crosshair";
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
      panel.textContent = "";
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
      A.append(panel, [
        h("h2", { text: "Align " + a.plan.title }),
        h("p", { class: "small muted", text: "Each numbered circle is a pin on the map; the square is the same spot on the plan. Drag a circle to move it, double-click it to remove it. Drag the map to move around as usual. Escape cancels." }),
        h("p", { class: "small" }, h("b", { text: step })),
        summary,
        list,
        h("p", null,
          h("button", { type: "button", text: "Save pins", disabled: !fit || null, onclick: saveAlign }), " ",
          a.pending ? [h("button", { type: "button", class: "secondary", text: "Drop this pin", onclick: function () { a.pending = null; renderAlign(); view.redraw(); } }), " "] : null,
          h("button", { type: "button", class: "secondary", text: "Cancel", onclick: cancelMode })),
      ]);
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
        select(selectedId ? byId[selectedId] : null);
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
      var preview = css(h("div"), { position: "relative", margin: "8px 0", cursor: "crosshair", display: "none" });
      var previewImg = css(h("img", { alt: "The plan" }), { display: "block", width: "100%", height: "auto" });
      preview.appendChild(previewImg);
      var markLayer = css(h("div"), { position: "absolute", left: "0", top: "0", right: "0", bottom: "0", pointerEvents: "none" });
      preview.appendChild(markLayer);
      var clickHelp = h("p", { class: "small muted" });
      var mpp = h("input", { name: "mpp", inputmode: "decimal", placeholder: "0.5" });
      var barMetres = h("input", { name: "barMetres", inputmode: "decimal", placeholder: "225" });
      var gridBox = h("div", null,
        A.field("Map centre, easting", h("input", { name: "easting", inputmode: "numeric", placeholder: "345860" })),
        A.field("Map centre, northing", h("input", { name: "northing", inputmode: "numeric", placeholder: "484758" })),
        h("p", null,
          h("button", { type: "button", class: "secondary", text: "Mark the centre on the image", onclick: function () { setClick("centre"); } }), " ",
          h("button", { type: "button", class: "secondary", text: "Measure the scale bar", onclick: function () { marks.bar = []; setClick("bar"); } })),
        A.field("Scale bar length, metres", barMetres),
        A.field("Metres per image pixel", mpp),
        h("p", { class: "small muted", text: "Use the grid reference printed as the map centre, and either the scale bar (click both ends of a known length) or metres per pixel. North is taken as up the image. Pins can be added to correct it afterwards." }));
      how.addEventListener("change", function () { gridBox.hidden = how.value !== "grid"; });

      function natural(e) {
        var r = previewImg.getBoundingClientRect();
        return [((e.clientX - r.left) / r.width) * img.width, ((e.clientY - r.top) / r.height) * img.height];
      }
      function dot(pt, colour) {
        return css(h("span"), {
          position: "absolute", left: (pt[0] / img.width) * 100 + "%", top: (pt[1] / img.height) * 100 + "%",
          width: "10px", height: "10px", marginLeft: "-5px", marginTop: "-5px", borderRadius: "50%", background: colour, border: "2px solid #fff", boxShadow: "0 0 0 1px #111",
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

      var f = h("form", null,
        A.field("Image (JPEG or PNG) *", file),
        preview, clickHelp,
        A.field("Title *", h("input", { name: "title", required: true, placeholder: "Tenancy plan" })),
        A.field("Drawing number", h("input", { name: "drawing", placeholder: "KE84-19-01" })),
        A.field("Plan date", h("input", { name: "planDate", type: "date" })),
        A.field("Place it by", how),
        gridBox,
        h("button", { type: "submit", text: "Add plan" }), " ",
        h("button", { type: "button", class: "secondary", text: "Cancel", onclick: function () { select(selectedId ? byId[selectedId] : null); } }),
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
          if (how.value === "grid") view.fit(plan.corners.map(function (c) { return [c.lat, c.lng]; }));
          A.toast("Plan added. Now pin it: click a spot on the plan, then the same spot on the map.");
          startAlign(plan);
        });
      });
      draftInfo = null;
      panel.textContent = "";
      A.append(panel, [h("h2", { text: "Add a plan" }), h("p", { class: "small muted", text: "A scanned or photographed estate plan, laid over the map so parcels can be traced from it." }), f]);
    }

    var unplaced = data.properties.length - data.placed;
    var tools = h("div", null,
      UI.tabs("map"),
      css(h("div", { class: "row" },
        A.field("Colour pins by", layerSelect),
        hasLand ? A.field("Colour land by", landSelect) : null,
        hasLand ? A.field("Show land", filterSelect) : null,
        A.field("Find", h("span", null, search, names))), { alignItems: "flex-end", gap: "12px", flexWrap: "wrap" }),
      css(h("p", null,
        data.canPosition ? [editBtn, " ", geoBtn, " "] : null,
        hasLand ? [drawBtn, " ", h("a", { class: "button secondary", href: "#/land", text: "Land and woodland" }), " "] : null,
        plansReg ? plansBtn : null), { margin: "8px 0" }),
      plansReg ? plansBox : null,
      h("div", null, kindBoxes),
      editNote,
      !data.canPosition ? h("p", { class: "info-box", text: "The properties register has no position fields yet, so pins can't be placed." }) : null,
      unplaced && data.canPosition
        ? h("p", { class: "small muted", text: unplaced + " not on the map yet. " + (missingPostcodes ? "Use \u201cFind positions from postcodes\u201d, or find one by name and put it in place." : "Find one by name and put it in place.") })
        : null);
    var printBtn = h("button", { type: "button", class: "secondary", text: "Print", onclick: function () { printMap([tools, printBtn]); } });

    A.show(
      h("div", { class: "bar" }, h("h1", { text: "Estate map" }),
        h("span", null, h("span", { class: "muted", text: data.placed + " of " + data.properties.length + " on the map " }), printBtn)),
      tools,
      legendBox,
      hasLand ? readout : null,
      css(h("div", null, css(h("div", null, view.el), { flex: "1 1 420px", minWidth: "0" }), panel), { display: "flex", gap: "16px", flexWrap: "wrap", alignItems: "flex-start", marginTop: "10px" }));

    function parcelPoints(list) {
      var pts = [];
      list.forEach(function (p) { (p.rings || []).forEach(function (r) { r.forEach(function (pt) { pts.push(pt); }); }); });
      return pts;
    }
    function fitParcels(list) {
      var pts = parcelPoints(list);
      if (pts.length) view.fit(pts);
    }

    select(null);
    view.setItems(data.properties, data.parcels);
    var focus = saved.focus;
    saved.focus = false;
    var want = saved.select ? byId[saved.select] : null;
    saved.select = null;
    if (want) select(want);
    if (focus && want) {
      if (want.rings && want.rings.length) fitParcels([want]);
      else if (want.lat !== null && want.lat !== undefined) view.setView(want.lat, want.lng, 16);
    } else if (focus && saved.filter) {
      fitParcels(data.parcels.filter(parcelShown));
    } else if (saved.z === null || saved.lat === null) {
      // First visit: fit the pins and the land. Later visits keep where you were.
      var pts = data.properties.filter(function (p) { return p.lat !== null; }).map(function (p) { return [p.lat, p.lng]; });
      data.properties.forEach(function (p) { (p.boundary || []).forEach(function (b) { pts.push(b); }); });
      pts = pts.concat(parcelPoints(data.parcels));
      // Fit the estate, not every pin: a house let elsewhere (miles away) would
      // otherwise zoom the map out to half of Lancashire. Keep points within
      // 10 km of the middle (median) position; search still finds the rest.
      var mid = [median(pts.map(function (q) { return q[0]; })), median(pts.map(function (q) { return q[1]; }))];
      var near = pts.filter(function (q) { return Math.abs(q[0] - mid[0]) < 0.09 && Math.abs(q[1] - mid[1]) < 0.15; });
      if (near.length) view.fit(near);
    }
    updateReadout();
    view.redraw();
    renderPlans();
    loadPlans();
  }

  function median(xs) {
    var s = xs.slice().sort(function (a, b) { return a - b; });
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  }

  A.page("map", mapPage);
  UI.extraTabs.push(["#/map", "Map", "map"]);
})();
