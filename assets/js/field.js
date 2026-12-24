// The field app: /field/
//
// A phone-first app for the woodland team out on the estate. It shows where
// you are on the estate map, which parcel you are standing in, and records
// what you find (grant evidence, tree safety, felling, hazards, notes) with a
// photo, the time and the place. Records are kept on the phone first, in
// IndexedDB, and sent to the estate backend when there is signal, so a day in
// a wood with no reception loses nothing.
//
// This file has two halves:
//   1. Geo maths with no DOM: tile maths, which parcel a point is in, line
//      simplifying, WGS84 to Ordnance Survey grid references. The server
//      (api/_lib/estate/field.js) requires this half, so the phone and the
//      backend always agree on which parcel a point is in.
//   2. The app itself, which only runs in a browser.
//
// The backend routes are in api/_lib/estate/field.js: GET fielddata (parcels,
// grants and options, what this person may record) and POST fieldsync (one
// record, sent once, with an idempotency key so a retry never makes two).
//
// The map follows the OpenStreetMap tile usage policy: attribution always on
// screen, only tiles in view (plus a small margin) are requested, nothing is
// fetched in bulk ahead of time, and the service worker (/field/sw.js) keeps
// only tiles the person has already looked at, capped at 2,000.
(function () {
  "use strict";

  // ------------------------------------------------------------------------
  // 1. Geo maths
  // ------------------------------------------------------------------------

  // Web Mercator tile maths, the same formulas as api/_lib/estate/map.js and
  // assets/js/estate-map.js. Fractional tile coordinates; times 256 gives
  // world pixels at that zoom.
  var TILE = 256;
  var MAX_LAT = 85.0511287798;
  var EARTH_CIRCUMFERENCE = 40075016.686;
  var METRES_PER_DEGREE_LAT = 111320;

  function lngToTileX(lng, z) {
    return ((lng + 180) / 360) * Math.pow(2, z);
  }
  function latToTileY(lat, z) {
    var c = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
    var r = (c * Math.PI) / 180;
    return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * Math.pow(2, z);
  }
  function tileXToLng(x, z) {
    return (x / Math.pow(2, z)) * 360 - 180;
  }
  function tileYToLat(y, z) {
    var m = Math.PI * (1 - (2 * y) / Math.pow(2, z));
    return (Math.atan(Math.sinh(m)) * 180) / Math.PI;
  }
  // Ground metres one screen pixel covers at this latitude and zoom.
  function metresPerPixel(lat, z) {
    return (EARTH_CIRCUMFERENCE * Math.cos((lat * Math.PI) / 180)) / (TILE * Math.pow(2, z));
  }

  // Local flat metres around a reference latitude. Over a few kilometres the
  // error is far smaller than a GPS fix, so this is all distance checks need.
  function toLocal(lat, lng, lat0) {
    return [lng * METRES_PER_DEGREE_LAT * Math.cos((lat0 * Math.PI) / 180), lat * METRES_PER_DEGREE_LAT];
  }

  function distanceMetres(a, b) {
    var p = toLocal(a[0], a[1], a[0]);
    var q = toLocal(b[0], b[1], a[0]);
    return Math.hypot(p[0] - q[0], p[1] - q[1]);
  }

  // Rings are [lat, lng] points, as the land module's mapParcels gives them
  // (closing point not repeated). Even-odd rule with x = lng, y = lat.
  function pointInRing(lat, lng, ring) {
    var inside = false;
    for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      var yi = ring[i][0], xi = ring[i][1];
      var yj = ring[j][0], xj = ring[j][1];
      if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  // A parcel's rings grouped into polygons: [outer, hole, hole], [outer]...
  function polygonsOf(p) {
    var rings = p.rings || [];
    var per = p.ringsPerPolygon && p.ringsPerPolygon.length ? p.ringsPerPolygon : rings.map(function () { return 1; });
    var out = [];
    var k = 0;
    for (var i = 0; i < per.length; i++) {
      out.push(rings.slice(k, k + per[i]));
      k += per[i];
    }
    return out.filter(function (poly) { return poly.length && poly[0].length >= 3; });
  }

  function inParcel(p, lat, lng) {
    return polygonsOf(p).some(function (poly) {
      if (!pointInRing(lat, lng, poly[0])) return false;
      for (var h = 1; h < poly.length; h++) if (pointInRing(lat, lng, poly[h])) return false;
      return true;
    });
  }

  // Square metres of a ring in local metres (shoelace), for choosing the
  // smaller of two overlapping parcels.
  function ringAreaM2(ring) {
    if (!ring.length) return 0;
    var lat0 = ring[0][0];
    var s = 0;
    for (var i = 0; i < ring.length; i++) {
      var a = toLocal(ring[i][0], ring[i][1], lat0);
      var b = toLocal(ring[(i + 1) % ring.length][0], ring[(i + 1) % ring.length][1], lat0);
      s += a[0] * b[1] - b[0] * a[1];
    }
    return Math.abs(s) / 2;
  }

  function parcelAreaM2(p) {
    return polygonsOf(p).reduce(function (s, poly) { return s + ringAreaM2(poly[0]); }, 0);
  }

  // Shortest distance in metres from a point to a ring's edges.
  function distanceToRing(lat, lng, ring) {
    var best = Infinity;
    var pt = toLocal(lat, lng, lat);
    for (var i = 0; i < ring.length; i++) {
      var a = toLocal(ring[i][0], ring[i][1], lat);
      var b = toLocal(ring[(i + 1) % ring.length][0], ring[(i + 1) % ring.length][1], lat);
      var dx = b[0] - a[0], dy = b[1] - a[1];
      var len2 = dx * dx + dy * dy;
      var t = len2 ? Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / len2)) : 0;
      best = Math.min(best, Math.hypot(pt[0] - (a[0] + t * dx), pt[1] - (a[1] + t * dy)));
    }
    return best;
  }

  // Which parcel a point is in. Where parcels overlap (a compartment drawn
  // inside a larger wood, say) the smallest wins, as it is the more exact.
  // Outside every parcel, the nearest within nearMetres is returned with
  // inside false, so a GPS fix a few metres off a boundary still names it.
  // Returns { parcel, inside, metres } or null.
  function parcelAt(parcels, lat, lng, nearMetres) {
    if (!isFinite(lat) || !isFinite(lng)) return null;
    var near = nearMetres === undefined ? 25 : nearMetres;
    var hits = (parcels || []).filter(function (p) { return inParcel(p, lat, lng); });
    if (hits.length) {
      hits.sort(function (a, b) { return parcelAreaM2(a) - parcelAreaM2(b); });
      return { parcel: hits[0], inside: true, metres: 0 };
    }
    var best = null;
    (parcels || []).forEach(function (p) {
      polygonsOf(p).forEach(function (poly) {
        var d = distanceToRing(lat, lng, poly[0]);
        if (d <= near && (!best || d < best.metres)) best = { parcel: p, inside: false, metres: Math.round(d) };
      });
    });
    return best;
  }

  // Douglas-Peucker on a closed [lat, lng] ring, tolerance in metres. Keeps
  // at least three corners so a small parcel never vanishes.
  function simplifyRing(ring, tolerance) {
    if (!ring || ring.length <= 4) return ring ? ring.slice() : [];
    var lat0 = ring[0][0];
    var pts = ring.map(function (p) { return toLocal(p[0], p[1], lat0); });
    var keep = new Array(ring.length);
    keep[0] = true;
    keep[ring.length - 1] = true;
    // The ring is closed, so split it at the point furthest from the first.
    var far = 0, farD = -1;
    for (var i = 1; i < pts.length; i++) {
      var d0 = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]);
      if (d0 > farD) { farD = d0; far = i; }
    }
    keep[far] = true;
    var stack = [[0, far], [far, ring.length - 1]];
    while (stack.length) {
      var seg = stack.pop();
      var s = seg[0], e = seg[1];
      var ax = pts[s][0], ay = pts[s][1], bx = pts[e][0], by = pts[e][1];
      var dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
      var maxD = -1, idx = -1;
      for (var k = s + 1; k < e; k++) {
        var d = len ? Math.abs(dy * pts[k][0] - dx * pts[k][1] + bx * ay - by * ax) / len : Math.hypot(pts[k][0] - ax, pts[k][1] - ay);
        if (d > maxD) { maxD = d; idx = k; }
      }
      if (idx > 0 && maxD > tolerance) {
        keep[idx] = true;
        stack.push([s, idx], [idx, e]);
      }
    }
    var out = ring.filter(function (_, n) { return keep[n]; });
    return out.length >= 3 ? out : ring.slice();
  }

  // ------------------------------------------------------------------------
  // WGS84 latitude and longitude to an Ordnance Survey grid reference
  // ------------------------------------------------------------------------
  //
  // The reverse of land.js bngToWgs84, from the same Ordnance Survey guide
  // ("A guide to coordinate systems in Great Britain", annex B and C): a
  // seven-parameter Helmert from WGS84 to OSGB36, then the transverse
  // Mercator projection on the Airy 1830 ellipsoid. Good to 3 to 5 metres,
  // the same as a phone's GPS, so an eight-figure reference (10 m squares) is
  // honest.

  var AIRY = { a: 6377563.396, b: 6356256.909 };
  var GRS80 = { a: 6378137, b: 6356752.314245 };
  var F0 = 0.9996012717, LAT0 = rad(49), LNG0 = rad(-2), E0 = 400000, N0 = -100000;
  var TO_OSGB = { tx: -446.448, ty: 125.157, tz: -542.06, s: 20.4894, rx: -0.1502, ry: -0.247, rz: -0.8421 };

  function rad(d) {
    return (d * Math.PI) / 180;
  }

  function cartesian(latDeg, lngDeg, ell) {
    var e2 = 1 - (ell.b * ell.b) / (ell.a * ell.a);
    var la = rad(latDeg), lo = rad(lngDeg);
    var nu = ell.a / Math.sqrt(1 - e2 * Math.pow(Math.sin(la), 2));
    return { x: nu * Math.cos(la) * Math.cos(lo), y: nu * Math.cos(la) * Math.sin(lo), z: (1 - e2) * nu * Math.sin(la) };
  }

  function geodetic(c, ell) {
    var e2 = 1 - (ell.b * ell.b) / (ell.a * ell.a);
    var p = Math.hypot(c.x, c.y);
    var la = Math.atan2(c.z, p * (1 - e2));
    for (var i = 0; i < 10; i++) {
      var nu = ell.a / Math.sqrt(1 - e2 * Math.pow(Math.sin(la), 2));
      la = Math.atan2(c.z + e2 * nu * Math.sin(la), p);
    }
    return { lat: la, lng: Math.atan2(c.y, c.x) };
  }

  function helmert(c, h) {
    var s = h.s / 1e6;
    var rx = rad(h.rx / 3600), ry = rad(h.ry / 3600), rz = rad(h.rz / 3600);
    return {
      x: h.tx + (1 + s) * c.x - rz * c.y + ry * c.z,
      y: h.ty + rz * c.x + (1 + s) * c.y - rx * c.z,
      z: h.tz - ry * c.x + rx * c.y + (1 + s) * c.z,
    };
  }

  function meridionalArc(la, b, n) {
    var d = la - LAT0, s = la + LAT0;
    return b * F0 * (
      (1 + n + 1.25 * n * n + 1.25 * n * n * n) * d -
      (3 * n + 3 * n * n + (21 / 8) * n * n * n) * Math.sin(d) * Math.cos(s) +
      ((15 / 8) * n * n + (15 / 8) * n * n * n) * Math.sin(2 * d) * Math.cos(2 * s) -
      (35 / 24) * n * n * n * Math.sin(3 * d) * Math.cos(3 * s)
    );
  }

  // Returns { e, n } in metres, or null outside the grid.
  function wgs84ToBng(lat, lng) {
    if (!isFinite(lat) || !isFinite(lng)) return null;
    var o = geodetic(helmert(cartesian(lat, lng, GRS80), TO_OSGB), AIRY);
    var a = AIRY.a, b = AIRY.b;
    var e2 = 1 - (b * b) / (a * a);
    var n = (a - b) / (a + b);
    var sin = Math.sin(o.lat), cos = Math.cos(o.lat), tan = Math.tan(o.lat);
    var t2 = tan * tan, t4 = t2 * t2;
    var nu = (a * F0) / Math.sqrt(1 - e2 * sin * sin);
    var rho = (a * F0 * (1 - e2)) / Math.pow(1 - e2 * sin * sin, 1.5);
    var eta2 = nu / rho - 1;
    var M = meridionalArc(o.lat, b, n);
    var I = M + N0;
    var II = (nu / 2) * sin * cos;
    var III = (nu / 24) * sin * Math.pow(cos, 3) * (5 - t2 + 9 * eta2);
    var IIIA = (nu / 720) * sin * Math.pow(cos, 5) * (61 - 58 * t2 + t4);
    var IV = nu * cos;
    var V = (nu / 6) * Math.pow(cos, 3) * (nu / rho - t2);
    var VI = (nu / 120) * Math.pow(cos, 5) * (5 - 18 * t2 + t4 + 14 * eta2 - 58 * t2 * eta2);
    var dl = o.lng - LNG0;
    var N = I + II * dl * dl + III * Math.pow(dl, 4) + IIIA * Math.pow(dl, 6);
    var E = E0 + IV * dl + V * Math.pow(dl, 3) + VI * Math.pow(dl, 5);
    if (E < 0 || E >= 700000 || N < 0 || N >= 1300000) return null;
    return { e: E, n: N };
  }

  // "SD 4382 8512" (digits 8) from eastings and northings. The two letters
  // name the 100 km square; I is not used.
  function gridRef(e, n, digits) {
    if (!isFinite(e) || !isFinite(n)) return null;
    var d = digits || 8;
    var e100 = Math.floor(e / 100000), n100 = Math.floor(n / 100000);
    if (e100 < 0 || e100 > 6 || n100 < 0 || n100 > 12) return null;
    var l1 = 19 - n100 - ((19 - n100) % 5) + Math.floor((e100 + 10) / 5);
    var l2 = (((19 - n100) * 5) % 25) + (e100 % 5);
    if (l1 > 7) l1++;
    if (l2 > 7) l2++;
    var letters = String.fromCharCode(65 + l1) + String.fromCharCode(65 + l2);
    var half = d / 2;
    var scale = Math.pow(10, 5 - half);
    var pad = function (v) { return String(Math.floor((v % 100000) / scale)).padStart(half, "0"); };
    return letters + " " + pad(e) + " " + pad(n);
  }

  function gridRefFor(lat, lng, digits) {
    var g = wgs84ToBng(lat, lng);
    return g ? gridRef(g.e, g.n, digits) : null;
  }

  var Geo = {
    TILE: TILE,
    lngToTileX: lngToTileX,
    latToTileY: latToTileY,
    tileXToLng: tileXToLng,
    tileYToLat: tileYToLat,
    metresPerPixel: metresPerPixel,
    distanceMetres: distanceMetres,
    pointInRing: pointInRing,
    polygonsOf: polygonsOf,
    inParcel: inParcel,
    parcelAt: parcelAt,
    parcelAreaM2: parcelAreaM2,
    simplifyRing: simplifyRing,
    wgs84ToBng: wgs84ToBng,
    gridRef: gridRef,
    gridRefFor: gridRefFor,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = Geo;
  if (typeof document === "undefined" || typeof window === "undefined") return;

  // ------------------------------------------------------------------------
  // 2. The app
  // ------------------------------------------------------------------------
  var WCA = window.EstateWCA; // assets/js/wca-rules.js, loaded before this file
  var API = "/api/estate/?r=";
  var DB_NAME = "estate-field";
  var CENTRE = { lat: 54.2565, lng: -2.874 };
  var REF_Z = 20; // shapes are kept in world pixels at this zoom
  var MIN_Z = 8, MAX_Z = 20, MAX_TILE_Z = 19;
  var TILE_URL = "https://tile.openstreetmap.org/";
  var PHOTO_MAX_PX = 1600;
  var PHOTO_QUALITY = 0.82;
  var MAX_PHOTOS = 4;
  var KEEP_SENT_DAYS = 30;

  var TYPE_LABELS = { evidence: "Grant evidence", "tree-safety": "Tree safety", felling: "Felling", hazard: "Hazard", note: "Note", "woodland-plot": "Woodland plot" };
  var TYPE_HELP = {
    "woodland-plot": "10 metre plot for a condition assessment",
    evidence: "Proof for a stewardship option",
    "tree-safety": "Inspect a tree, rate the risk",
    felling: "Trees felled and volume",
    hazard: "Something dangerous or broken",
    note: "Anything else worth keeping",
  };
  var TYPE_ORDER = ["evidence", "woodland-plot", "tree-safety", "felling", "hazard", "note"];
  var LAND_USE = {
    woodland: "Woodland", pasture: "Pasture", meadow: "Meadow", arable: "Arable", "moss-wetland": "Moss and wetland", scrub: "Scrub",
    orchard: "Orchard", "yard-buildings": "Yard and buildings", water: "Water", track: "Track", other: "Other",
  };
  var SPECIES = ["Oak", "Ash", "Beech", "Sycamore", "Birch", "Alder", "Hazel", "Sweet chestnut", "Horse chestnut", "Lime", "Wild cherry", "Rowan", "Hawthorn", "Holly", "Yew", "Willow", "Field maple", "Larch", "Scots pine", "Sitka spruce", "Norway spruce", "Douglas fir", "Western red cedar", "Western hemlock"];
  var DEFECTS = ["Deadwood", "Ash dieback", "Decay or fungi", "Cavity", "Split or crack", "Hanging branch", "Leaning", "Root damage", "Dead tree", "Storm damage", "Ivy cover", "Weak fork"];

  var S = {
    data: null,
    dataFromCache: false,
    signedOut: false,
    fix: null,
    geoError: null,
    compass: null,
    follow: true,
    view: { lat: CENTRE.lat, lng: CENTRE.lng, z: 15 },
    here: null,
    queue: [],
    syncing: false,
    picking: false,
    draft: null,
    installPrompt: null,
  };

  // ------------------------------------------------------------------------
  // Small DOM helpers (text only, never innerHTML)
  // ------------------------------------------------------------------------

  function h(tag, attrs) {
    var el = document.createElement(tag);
    var a = attrs || {};
    Object.keys(a).forEach(function (k) {
      var v = a[k];
      if (v === undefined || v === null || v === false) return;
      if (k === "text") el.textContent = v;
      else if (k === "class") el.className = v;
      else if (k.slice(0, 2) === "on" && typeof v === "function") el.addEventListener(k.slice(2), v);
      else if (k in el && typeof v !== "string") el[k] = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    });
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, c) {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) c.forEach(function (x) { add(el, x); });
    else el.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
  var SVGNS = "http://www.w3.org/2000/svg";
  function s(tag, attrs) {
    var el = document.createElementNS(SVGNS, tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    return el;
  }
  function clear(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
    return el;
  }
  // Icons as SVG paths on a 24 grid, drawn with currentColor.
  var ICONS = {
    plus: "M12 5v14M5 12h14",
    minus: "M5 12h14",
    locate: "M12 2v3M12 19v3M2 12h3M19 12h3M12 7a5 5 0 1 0 0 10a5 5 0 1 0 0-10",
    sun: "M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4L7 17M17 7l1.4-1.4M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8",
    menu: "M4 7h16M4 12h16M4 17h16",
    close: "M6 6l12 12M18 6L6 18",
    camera: "M4 8h3l2-3h6l2 3h3v11H4zM12 10a3.5 3.5 0 1 0 0 7a3.5 3.5 0 1 0 0-7",
    leaf: "M5 19C5 9 11 5 19 5c0 8-4 14-14 14zM5 19l8-8",
    tree: "M12 3l6 8h-3l4 5H5l4-5H6zM12 16v5",
    axe: "M14 4l6 6-3 3-6-6zM11 7L4 20",
    warn: "M12 3l10 18H2zM12 10v5M12 18v.5",
    note: "M5 4h10l4 4v12H5zM15 4v4h4M8 12h8M8 16h6",
    pin: "M12 21s-7-6.5-7-12a7 7 0 0 1 14 0c0 5.5-7 12-7 12zM12 6.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5",
    check: "M5 12l5 5L19 7",
    cloud: "M7 18h10a4 4 0 0 0 .5-8A6 6 0 0 0 6 9a4.5 4.5 0 0 0 1 9z",
    up: "M12 19V5M6 11l6-6 6 6",
    trash: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13",
    back: "M15 5l-7 7 7 7",
  };
  var TYPE_ICONS = { evidence: "leaf", "tree-safety": "tree", felling: "axe", hazard: "warn", note: "note", "woodland-plot": "tree" };
  function icon(name, cls) {
    var el = s("svg", { viewBox: "0 0 24 24", class: "icon" + (cls ? " " + cls : ""), "aria-hidden": "true" });
    el.appendChild(s("path", { d: ICONS[name] || "" }));
    return el;
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }
  function localDate(d) {
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }
  function localTime(d) {
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function niceDate(iso) {
    if (!iso) return "";
    var p = iso.split("-");
    return Number(p[2]) + " " + MONTHS[Number(p[1]) - 1] + " " + p[0];
  }
  function ago(ms) {
    var m = Math.round((Date.now() - ms) / 60000);
    if (m < 1) return "just now";
    if (m < 60) return m + " min ago";
    var hrs = Math.round(m / 60);
    if (hrs < 36) return hrs + " h ago";
    return Math.round(hrs / 24) + " days ago";
  }
  function addDays(iso, n) {
    var d = new Date(iso + "T12:00:00");
    d.setDate(d.getDate() + n);
    return localDate(d);
  }
  function newKey() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = new Uint8Array(16);
    crypto.getRandomValues(b);
    return Array.prototype.map.call(b, function (x) { return pad2(x.toString(16)); }).join("");
  }

  var toastTimer = null;
  function toast(text, kind) {
    var el = document.querySelector("[data-toast]");
    el.textContent = text;
    el.className = "toast" + (kind ? " toast--" + kind : "");
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 3800);
  }

  function vibrate(ms) {
    if (navigator.vibrate) try { navigator.vibrate(ms); } catch (e) { /* not allowed */ }
  }

  // ------------------------------------------------------------------------
  // The backend. Same origin, the session cookie, and the X-Estate-Admin
  // header on writes: a header a form on another site cannot send, so a
  // write can only come from these pages.
  // ------------------------------------------------------------------------

  function api(method, route, body) {
    var opts = { method: method, credentials: "same-origin", headers: { Accept: "application/json" } };
    if (method !== "GET") {
      opts.headers["Content-Type"] = "application/json";
      opts.headers["X-Estate-Admin"] = "1";
      opts.body = JSON.stringify(body || {});
    }
    return fetch(API + route, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (b) {
        return { status: res.status, body: b, cached: res.headers.get("X-Field-Cache") === "1" };
      });
    });
  }

  // ------------------------------------------------------------------------
  // IndexedDB: the queue of records made on this phone
  // ------------------------------------------------------------------------

  var dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise(function (resolve, reject) {
        var req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = function () {
          if (!req.result.objectStoreNames.contains("queue")) req.result.createObjectStore("queue", { keyPath: "key" });
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
    }
    return dbPromise;
  }
  function store(mode, fn) {
    return db().then(function (d) {
      return new Promise(function (resolve, reject) {
        var t = d.transaction("queue", mode);
        var req = fn(t.objectStore("queue"));
        t.oncomplete = function () { resolve(req ? req.result : undefined); };
        t.onerror = function () { reject(t.error); };
        t.onabort = function () { reject(t.error || new Error("Saving on this phone failed.")); };
      });
    });
  }
  function qAll() {
    return store("readonly", function (st) { return st.getAll(); }).then(function (list) {
      return (list || []).sort(function (a, b) { return b.createdAt - a.createdAt; });
    });
  }
  function qPut(item) {
    return store("readwrite", function (st) { return st.put(item); });
  }
  function qDel(key) {
    return store("readwrite", function (st) { return st.delete(key); });
  }
  function refreshQueue() {
    return qAll().then(function (list) {
      S.queue = list;
      renderStatus();
      if (sheets.queue && !sheets.queue.hidden) renderQueue();
      return list;
    });
  }

  // ------------------------------------------------------------------------
  // The map
  // ------------------------------------------------------------------------

  var map = {};

  function worldRef(lat, lng) {
    return [Geo.lngToTileX(lng, REF_Z) * Geo.TILE - map.ox, Geo.latToTileY(lat, REF_Z) * Geo.TILE - map.oy];
  }

  function setupMap() {
    var el = document.querySelector("[data-map]");
    map.el = el;
    map.ox = Geo.lngToTileX(CENTRE.lng, REF_Z) * Geo.TILE;
    map.oy = Geo.latToTileY(CENTRE.lat, REF_Z) * Geo.TILE;
    map.tiles = h("div", { class: "map__tiles", "aria-hidden": "true" });
    map.svg = s("svg", { class: "map__shapes", "aria-hidden": "true" });
    map.shapes = s("g", {});
    map.me = s("g", { class: "me" });
    map.meAcc = s("circle", { class: "me__acc", r: "0" });
    map.meCone = s("path", { class: "me__cone", d: "M0 0 L-16 -44 A47 47 0 0 1 16 -44 Z" });
    map.meDot = s("circle", { class: "me__dot", r: "8" });
    map.me.appendChild(map.meAcc);
    map.me.appendChild(map.meCone);
    map.me.appendChild(map.meDot);
    map.svg.appendChild(map.shapes);
    // The position dot gets its own layer above the labels, so a parcel's
    // name never hides where you are.
    map.meSvg = s("svg", { class: "map__me", "aria-hidden": "true" });
    map.meSvg.appendChild(map.me);
    map.labels = h("div", { class: "map__labels", "aria-hidden": "true" });
    map.cross = h("div", { class: "map__cross", hidden: true, "aria-hidden": "true" });
    map.tileEls = {};
    map.labelEls = {};
    map.paths = {};
    el.appendChild(map.tiles);
    el.appendChild(map.svg);
    el.appendChild(map.labels);
    el.appendChild(map.meSvg);
    el.appendChild(map.cross);
    gestures(el);
    window.addEventListener("resize", schedule);
  }

  var frame = 0;
  function schedule() {
    if (!frame) frame = requestAnimationFrame(function () { frame = 0; render(); });
  }

  function size() {
    return { w: map.el.clientWidth, h: map.el.clientHeight };
  }

  // Screen pixel to latitude and longitude, and back.
  function unproject(px, py) {
    var v = S.view, sz = size();
    var wx = Geo.lngToTileX(v.lng, v.z) * Geo.TILE + (px - sz.w / 2);
    var wy = Geo.latToTileY(v.lat, v.z) * Geo.TILE + (py - sz.h / 2);
    return { lat: Geo.tileYToLat(wy / Geo.TILE, v.z), lng: Geo.tileXToLng(wx / Geo.TILE, v.z) };
  }
  function project(lat, lng) {
    var v = S.view, sz = size();
    return {
      x: (Geo.lngToTileX(lng, v.z) - Geo.lngToTileX(v.lng, v.z)) * Geo.TILE + sz.w / 2,
      y: (Geo.latToTileY(lat, v.z) - Geo.latToTileY(v.lat, v.z)) * Geo.TILE + sz.h / 2,
    };
  }

  function clampZ(z) {
    return Math.max(MIN_Z, Math.min(MAX_Z, z));
  }

  // Zoom so the point under (px, py) stays under the finger.
  function zoomAbout(px, py, z) {
    var nz = clampZ(z);
    var at = unproject(px, py);
    S.view.z = nz;
    var p = project(at.lat, at.lng);
    pan(p.x - px, p.y - py);
  }

  function pan(dx, dy) {
    var v = S.view;
    var wx = Geo.lngToTileX(v.lng, v.z) * Geo.TILE + dx;
    var wy = Geo.latToTileY(v.lat, v.z) * Geo.TILE + dy;
    v.lng = Geo.tileXToLng(wx / Geo.TILE, v.z);
    v.lat = Geo.tileYToLat(wy / Geo.TILE, v.z);
    schedule();
  }

  var flight = null;
  function flyTo(lat, lng, z) {
    var from = { lat: S.view.lat, lng: S.view.lng, z: S.view.z };
    var to = { lat: lat, lng: lng, z: z === undefined ? from.z : clampZ(z) };
    var reduce = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (flight) cancelAnimationFrame(flight);
    var start = performance.now(), ms = reduce ? 0 : 450;
    function step(now) {
      var t = ms ? Math.min(1, (now - start) / ms) : 1;
      var e = 1 - Math.pow(1 - t, 3);
      S.view.lat = from.lat + (to.lat - from.lat) * e;
      S.view.lng = from.lng + (to.lng - from.lng) * e;
      S.view.z = from.z + (to.z - from.z) * e;
      render();
      flight = t < 1 ? requestAnimationFrame(step) : null;
    }
    flight = requestAnimationFrame(step);
  }

  function setFollow(on) {
    S.follow = on;
    var b = document.querySelector("[data-follow]");
    if (b) {
      b.classList.toggle("is-on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    }
    if (on && S.fix) flyTo(S.fix.lat, S.fix.lng, Math.max(S.view.z, 16));
  }

  function gestures(el) {
    var pts = {};
    var start = null, pinch = null, lastTap = 0, tapTimer = null;
    function count() { return Object.keys(pts).length; }
    function two() { var k = Object.keys(pts); return [pts[k[0]], pts[k[1]]]; }
    function local(e) { var r = el.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
    el.addEventListener("pointerdown", function (e) {
      if (e.target.closest && e.target.closest("button, a, input, select, label")) return;
      el.setPointerCapture(e.pointerId);
      pts[e.pointerId] = local(e);
      if (flight) { cancelAnimationFrame(flight); flight = null; }
      if (count() === 1) start = { x: pts[e.pointerId].x, y: pts[e.pointerId].y, t: Date.now(), moved: false, last: pts[e.pointerId] };
      if (count() === 2) {
        var p = two();
        pinch = { d: Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) || 1, z: S.view.z, mid: { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 } };
        if (start) start.moved = true;
      }
    });
    el.addEventListener("pointermove", function (e) {
      if (!pts[e.pointerId]) return;
      var prev = pts[e.pointerId];
      var now = local(e);
      pts[e.pointerId] = now;
      if (count() === 1 && start) {
        if (Math.hypot(now.x - start.x, now.y - start.y) > 8) {
          if (!start.moved && S.follow && !S.picking) setFollow(false);
          start.moved = true;
        }
        if (start.moved) pan(prev.x - now.x, prev.y - now.y);
      } else if (count() === 2 && pinch) {
        var p = two();
        var d = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) || 1;
        var mid = { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 };
        if (S.follow && !S.picking) setFollow(false);
        pan(pinch.mid.x - mid.x, pinch.mid.y - mid.y);
        pinch.mid = mid;
        zoomAbout(mid.x, mid.y, pinch.z + Math.log2(d / pinch.d));
      }
    });
    function up(e) {
      if (!pts[e.pointerId]) return;
      var at = pts[e.pointerId];
      delete pts[e.pointerId];
      if (count() < 2) pinch = null;
      if (count() === 0 && start && !start.moved && Date.now() - start.t < 400) {
        var now = Date.now();
        if (now - lastTap < 320) {
          clearTimeout(tapTimer);
          lastTap = 0;
          zoomAbout(at.x, at.y, Math.round(S.view.z) + 1);
          if (S.follow && !S.picking) setFollow(false);
        } else {
          lastTap = now;
          tapTimer = setTimeout(function () { tapAt(at.x, at.y); }, 330);
        }
      }
      if (count() === 0) start = null;
    }
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("wheel", function (e) {
      e.preventDefault();
      var p = local(e);
      if (S.follow && !S.picking) setFollow(false);
      zoomAbout(p.x, p.y, S.view.z - e.deltaY * 0.0025);
    }, { passive: false });
  }

  function tapAt(px, py) {
    if (S.picking || !S.data) return;
    var at = unproject(px, py);
    var hit = Geo.parcelAt(S.data.parcels, at.lat, at.lng, 0);
    if (hit) showParcel(hit.parcel);
  }

  function tileUrl(z, x, y) {
    return TILE_URL + z + "/" + x + "/" + y + ".png";
  }

  // Tiles in view plus a one-tile margin, never more: see the OSM note at
  // the top. Tiles of the zoom being left stay until the new ones load, so
  // zooming never flashes blank.
  function renderTiles(sz) {
    var v = S.view;
    var tz = Math.max(0, Math.min(MAX_TILE_Z, Math.round(v.z)));
    var n = Math.pow(2, tz);
    var scale = Math.pow(2, v.z - tz);
    var cx = Geo.lngToTileX(v.lng, tz) * Geo.TILE, cy = Geo.latToTileY(v.lat, tz) * Geo.TILE;
    var left = cx - sz.w / 2 / scale, top = cy - sz.h / 2 / scale;
    var x0 = Math.floor(left / Geo.TILE) - 1, x1 = Math.floor((left + sz.w / scale) / Geo.TILE) + 1;
    var y0 = Math.max(0, Math.floor(top / Geo.TILE) - 1), y1 = Math.min(n - 1, Math.floor((top + sz.h / scale) / Geo.TILE) + 1);
    var want = {};
    var allLoaded = true;
    for (var x = x0; x <= x1; x++) {
      for (var y = y0; y <= y1; y++) {
        var wx = ((x % n) + n) % n;
        var key = tz + "/" + x + "/" + y;
        want[key] = true;
        var img = map.tileEls[key];
        if (!img) {
          img = h("img", { class: "tile", alt: "", draggable: false });
          img.decoding = "async";
          img.draggable = false;
          // CORS mode lets the service worker keep a readable copy instead of
          // an opaque one, which browsers count as megabytes against storage.
          img.crossOrigin = "anonymous";
          img.referrerPolicy = "strict-origin-when-cross-origin";
          img.addEventListener("load", function () { this.classList.add("is-loaded"); schedule(); });
          img.addEventListener("error", function () { this.classList.add("is-missing"); });
          img.dataset.z = tz;
          img.dataset.x = x;
          img.dataset.y = y;
          img.src = tileUrl(tz, wx, y);
          map.tiles.appendChild(img);
          map.tileEls[key] = img;
        }
        if (!img.classList.contains("is-loaded") && !img.classList.contains("is-missing")) allLoaded = false;
      }
    }
    Object.keys(map.tileEls).forEach(function (key) {
      var el = map.tileEls[key];
      var z = Number(el.dataset.z);
      if (!want[key] && (z === tz || allLoaded || Math.abs(z - tz) > 2)) {
        el.remove();
        delete map.tileEls[key];
        return;
      }
      var sc = Math.pow(2, v.z - z);
      var px = (Number(el.dataset.x) * Geo.TILE - Geo.lngToTileX(v.lng, z) * Geo.TILE) * sc + sz.w / 2;
      var py = (Number(el.dataset.y) * Geo.TILE - Geo.latToTileY(v.lat, z) * Geo.TILE) * sc + sz.h / 2;
      el.style.transform = "translate3d(" + px.toFixed(1) + "px," + py.toFixed(1) + "px,0) scale(" + (sc * 1.002).toFixed(5) + ")";
      el.style.zIndex = z === tz ? "2" : "1";
    });
  }

  function landClass(p) {
    return "parcel parcel--" + (p.landUse || "other");
  }

  function drawParcels() {
    clear(map.shapes);
    map.paths = {};
    if (!S.data) return;
    S.data.parcels.forEach(function (p) {
      var d = "";
      (p.rings || []).forEach(function (ring) {
        ring.forEach(function (pt, i) {
          var w = worldRef(pt[0], pt[1]);
          d += (i ? "L" : "M") + w[0].toFixed(1) + " " + w[1].toFixed(1);
        });
        d += "Z";
      });
      if (!d) return;
      var path = s("path", { d: d, class: landClass(p), "fill-rule": "evenodd", "vector-effect": "non-scaling-stroke" });
      map.shapes.appendChild(path);
      map.paths[p.id] = path;
    });
    markHere();
  }

  function markHere() {
    Object.keys(map.paths).forEach(function (id) {
      map.paths[id].classList.toggle("is-here", Boolean(S.here && S.here.parcel.id === id));
    });
    var p = S.here && map.paths[S.here.parcel.id];
    if (p) map.shapes.appendChild(p); // on top
  }

  function renderShapes(sz) {
    var v = S.view;
    var k = Math.pow(2, v.z - REF_Z);
    var c = worldRef(v.lat, v.lng);
    map.shapes.setAttribute("transform", "translate(" + (sz.w / 2 - c[0] * k).toFixed(2) + " " + (sz.h / 2 - c[1] * k).toFixed(2) + ") scale(" + k + ")");
  }

  function renderLabels(sz) {
    var show = S.data && S.view.z >= 15;
    var seen = {};
    if (show) {
      var shown = 0;
      S.data.parcels.forEach(function (p) {
        if (!p.centroid || shown >= 80) return;
        var pt = project(p.centroid[0], p.centroid[1]);
        if (pt.x < -60 || pt.y < -20 || pt.x > sz.w + 60 || pt.y > sz.h + 20) return;
        shown++;
        seen[p.id] = true;
        var el = map.labelEls[p.id];
        if (!el) {
          el = h("div", { class: "label", text: p.compartment ? "Cpt " + p.compartment : p.name });
          map.labels.appendChild(el);
          map.labelEls[p.id] = el;
        }
        el.classList.toggle("is-here", Boolean(S.here && S.here.parcel.id === p.id));
        el.style.transform = "translate3d(" + pt.x.toFixed(0) + "px," + pt.y.toFixed(0) + "px,0) translate(-50%,-50%)";
      });
    }
    Object.keys(map.labelEls).forEach(function (id) {
      if (!seen[id]) {
        map.labelEls[id].remove();
        delete map.labelEls[id];
      }
    });
  }

  function heading() {
    if (S.compass !== null) return S.compass;
    if (S.fix && S.fix.heading !== null && isFinite(S.fix.heading)) return S.fix.heading;
    return null;
  }

  function renderMe() {
    if (!S.fix) {
      map.me.setAttribute("visibility", "hidden");
      return;
    }
    var p = project(S.fix.lat, S.fix.lng);
    var r = S.fix.accuracy / Geo.metresPerPixel(S.fix.lat, S.view.z);
    map.me.setAttribute("visibility", "visible");
    map.me.setAttribute("transform", "translate(" + p.x.toFixed(1) + " " + p.y.toFixed(1) + ")");
    map.meAcc.setAttribute("r", Math.max(0, Math.min(r, 4000)).toFixed(1));
    var hd = heading();
    if (hd === null) map.meCone.setAttribute("visibility", "hidden");
    else {
      map.meCone.setAttribute("visibility", "visible");
      map.meCone.setAttribute("transform", "rotate(" + hd.toFixed(0) + ")");
    }
    map.me.classList.toggle("is-stale", Date.now() - S.fix.at > 60000);
  }

  function render() {
    if (!map.el) return;
    var sz = size();
    if (!sz.w || !sz.h) return;
    renderTiles(sz);
    renderShapes(sz);
    renderLabels(sz);
    renderMe();
    var zt = document.querySelector("[data-scale]");
    if (zt) zt.textContent = scaleText();
  }

  // A round distance for the scale bar about 80 px long.
  function scaleText() {
    var m = Geo.metresPerPixel(S.view.lat, S.view.z) * 80;
    var steps = [5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
    var best = steps[0];
    steps.forEach(function (st) { if (st <= m) best = st; });
    var bar = document.querySelector("[data-scalebar]");
    if (bar) bar.style.width = (best / Geo.metresPerPixel(S.view.lat, S.view.z)).toFixed(0) + "px";
    return best >= 1000 ? best / 1000 + " km" : best + " m";
  }

  // ------------------------------------------------------------------------
  // Position and compass
  // ------------------------------------------------------------------------

  function startGps() {
    if (!navigator.geolocation) {
      S.geoError = "This phone's browser has no location.";
      renderBanner();
      return;
    }
    navigator.geolocation.watchPosition(onFix, function (err) {
      S.geoError = err.code === 1
        ? "Location is off for this site. Allow it in the browser's settings to see where you are."
        : "Waiting for a GPS fix. Under trees it can take a minute.";
      renderBanner();
    }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
  }

  function onFix(pos) {
    var c = pos.coords;
    var first = !S.fix;
    S.geoError = null;
    S.fix = { lat: c.latitude, lng: c.longitude, accuracy: c.accuracy || 0, heading: typeof c.heading === "number" && isFinite(c.heading) && c.speed > 0.5 ? c.heading : null, at: pos.timestamp || Date.now() };
    updateHere();
    if (S.follow && !S.picking) {
      if (first) flyTo(S.fix.lat, S.fix.lng, Math.max(S.view.z, 16));
      else {
        S.view.lat = S.fix.lat;
        S.view.lng = S.fix.lng;
        schedule();
      }
    } else schedule();
  }

  function updateHere() {
    var before = S.here && S.here.parcel.id;
    S.here = S.fix && S.data ? Geo.parcelAt(S.data.parcels, S.fix.lat, S.fix.lng) : null;
    var after = S.here && S.here.parcel.id;
    if (before !== after) {
      markHere();
      if (after && before !== undefined) vibrate(15);
    }
    renderBanner();
  }

  var compassStarted = false;
  function startCompass(fromGesture) {
    if (compassStarted) return;
    function onTurn(e) {
      var hd = null;
      if (typeof e.webkitCompassHeading === "number") hd = e.webkitCompassHeading;
      else if (e.absolute && typeof e.alpha === "number") hd = 360 - e.alpha;
      if (hd === null) return;
      var turn = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
      S.compass = (((hd + turn) % 360) + 360) % 360;
      schedule();
    }
    var DOE = window.DeviceOrientationEvent;
    if (!DOE) return;
    if (typeof DOE.requestPermission === "function") {
      // iPhone: only from a tap, and only once asked.
      if (!fromGesture) return;
      compassStarted = true;
      DOE.requestPermission().then(function (st) { if (st === "granted") window.addEventListener("deviceorientation", onTurn); }).catch(function () {});
      return;
    }
    compassStarted = true;
    if ("ondeviceorientationabsolute" in window) window.addEventListener("deviceorientationabsolute", onTurn);
    else window.addEventListener("deviceorientation", onTurn);
  }

  // ------------------------------------------------------------------------
  // The banner: where am I
  // ------------------------------------------------------------------------

  function optionCodes(p) {
    if (!S.data || !p) return [];
    var out = [];
    S.data.grants.forEach(function (g) {
      if (p.grants.indexOf(g.id) < 0 && !(p.parcelId && g.parcels.some(function (x) { return x.replace(/\s+/g, "").toLowerCase() === p.parcelId.replace(/\s+/g, "").toLowerCase(); }))) return;
      g.options.forEach(function (o) {
        var code = o.split(/\s+/)[0];
        if (out.indexOf(code) < 0) out.push(code);
      });
    });
    return out;
  }

  function parcelLine(p) {
    var bits = [];
    if (p.landUse) bits.push(LAND_USE[p.landUse] || p.landUse);
    if (p.compartment) bits.push("Cpt " + p.compartment);
    if (p.hectares) bits.push(p.hectares + " ha");
    var codes = optionCodes(p);
    if (codes.length) bits.push(codes.join(", "));
    return bits.join("  ·  ");
  }

  function renderBanner() {
    var el = document.querySelector("[data-banner]");
    if (!el) return;
    clear(el);
    el.className = "banner";
    var main, sub, side = null;
    if (S.picking) {
      main = "Move the map to the spot";
      sub = "Then tap Use this spot.";
      el.classList.add("banner--pick");
    } else if (!S.fix) {
      main = S.geoError ? "No position yet" : "Finding your position";
      sub = S.geoError || "Stand still for a moment.";
      el.classList.add("banner--wait");
    } else if (S.here && S.here.inside) {
      main = S.here.parcel.name;
      sub = parcelLine(S.here.parcel);
      el.classList.add("banner--in");
    } else if (S.here) {
      main = "Near " + S.here.parcel.name;
      sub = S.here.metres + " m outside the boundary";
      el.classList.add("banner--near");
    } else {
      main = S.data ? "Not on a mapped parcel" : "Estate map not loaded";
      sub = S.data ? "Records will be saved with the grid reference." : "Connect once to load the parcels.";
      el.classList.add("banner--out");
    }
    if (S.fix && !S.picking) {
      side = h("div", { class: "banner__fix" },
        h("span", { class: "banner__grid", text: Geo.gridRefFor(S.fix.lat, S.fix.lng, 8) || "" }),
        h("span", { class: "banner__acc" + (S.fix.accuracy > 30 ? " is-poor" : ""), text: "±" + Math.round(S.fix.accuracy) + " m" }));
    }
    add(el, h("div", { class: "banner__text" }, h("strong", { class: "banner__main", text: main }), h("span", { class: "banner__sub", text: sub })));
    add(el, side);
  }

  function showParcel(p) {
    var grants = S.data.grants.filter(function (g) { return p.grants.indexOf(g.id) >= 0; });
    var body = h("div", { class: "card" },
      h("p", { class: "muted", text: parcelLine(p) || "No details yet." }),
      p.parcelId ? h("p", { text: "RPA parcel " + p.parcelId }) : null,
      p.species ? h("p", { text: "Species: " + p.species }) : null,
      p.designations && p.designations.length ? h("p", { text: "Designations: " + p.designations.join(", ") }) : null,
      p.fellingLicence ? h("p", { text: "Felling licence " + p.fellingLicence + (p.fellingLicenceExpires ? ", expires " + niceDate(p.fellingLicenceExpires) : "") }) : null,
      grants.map(function (g) {
        return h("div", { class: "card__grant" }, h("strong", { text: g.title }), h("ul", {}, g.options.map(function (o) { return h("li", { text: o }); })));
      }));
    openSheet("parcel", p.name, body);
  }

  // ------------------------------------------------------------------------
  // Sheets
  // ------------------------------------------------------------------------

  var sheets = {};

  function openSheet(name, title, content, foot) {
    var el = sheets[name];
    if (!el) {
      el = h("section", { class: "sheet sheet--" + name, role: "dialog", "aria-modal": "true", hidden: true });
      document.body.appendChild(el);
      sheets[name] = el;
    }
    clear(el);
    var head = h("header", { class: "sheet__head" },
      h("h2", { class: "sheet__title", text: title }),
      h("button", { class: "iconbtn", type: "button", "aria-label": "Close", onclick: function () { closeSheet(name); } }, icon("close")));
    el.appendChild(head);
    var body = h("div", { class: "sheet__body" }, content);
    el.appendChild(body);
    if (foot) el.appendChild(h("footer", { class: "sheet__foot" }, foot));
    el.hidden = false;
    document.body.classList.add("has-sheet");
    requestAnimationFrame(function () { el.classList.add("is-open"); });
    return el;
  }

  function closeSheet(name) {
    var el = sheets[name];
    if (!el) return;
    el.classList.remove("is-open");
    setTimeout(function () {
      el.hidden = true;
      if (!Object.keys(sheets).some(function (k) { return !sheets[k].hidden; })) document.body.classList.remove("has-sheet");
    }, 220);
  }

  // ------------------------------------------------------------------------
  // Photos: shrunk on the phone to about 1600 px, stamped with when and where
  // ------------------------------------------------------------------------

  function loadImage(file) {
    if (window.createImageBitmap) {
      return createImageBitmap(file, { imageOrientation: "from-image" }).catch(function () { return createImageBitmap(file); }).catch(function () { return viaImg(file); });
    }
    return viaImg(file);
  }
  function viaImg(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { resolve(img); setTimeout(function () { URL.revokeObjectURL(url); }, 1000); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("That photo could not be read.")); };
      img.src = url;
    });
  }

  function canvasBlob(canvas, q) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (b) { if (b) resolve(b); else reject(new Error("The photo could not be saved.")); }, "image/jpeg", q);
    });
  }

  function stampText(d) {
    var bits = [niceDate(d.date) + " " + d.time];
    if (d.lat !== null) bits.push(Geo.gridRefFor(d.lat, d.lng, 10));
    var p = parcelById(d.parcel);
    if (p) bits.push(p.name);
    bits.push("Witherslack Hall Estate");
    return bits.join("  ·  ");
  }

  function shrinkPhoto(file, caption) {
    return loadImage(file).then(function (img) {
      var w = img.width, hgt = img.height;
      var r = Math.min(1, PHOTO_MAX_PX / Math.max(w, hgt));
      var cw = Math.round(w * r), ch = Math.round(hgt * r);
      var c = document.createElement("canvas");
      c.width = cw;
      c.height = ch;
      var g = c.getContext("2d");
      g.drawImage(img, 0, 0, cw, ch);
      if (img.close) img.close();
      // A dated caption burnt into the picture: an inspector may only ever
      // see the photo, not the record it came from.
      var fs = Math.max(14, Math.round(cw / 60));
      g.font = "600 " + fs + "px -apple-system, 'Segoe UI', Roboto, Arial, sans-serif";
      var band = Math.round(fs * 1.9);
      g.fillStyle = "rgba(0,0,0,0.62)";
      g.fillRect(0, ch - band, cw, band);
      g.fillStyle = "#fff";
      g.textBaseline = "middle";
      g.fillText(caption, Math.round(fs * 0.7), ch - band / 2, cw - fs * 1.4);
      return canvasBlob(c, PHOTO_QUALITY);
    });
  }

  function thumbOf(blob) {
    return loadImage(blob).then(function (img) {
      var r = 160 / Math.max(img.width, img.height);
      var c = document.createElement("canvas");
      c.width = Math.round(img.width * r);
      c.height = Math.round(img.height * r);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      if (img.close) img.close();
      return c.toDataURL("image/jpeg", 0.7);
    }).catch(function () { return null; });
  }

  function blobBase64(blob) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(String(fr.result).split(",")[1] || ""); };
      fr.onerror = function () { reject(fr.error); };
      fr.readAsDataURL(blob);
    });
  }

  // ------------------------------------------------------------------------
  // Capture
  // ------------------------------------------------------------------------

  function parcelById(id) {
    return (S.data && id && S.data.parcels.find(function (p) { return p.id === id; })) || null;
  }

  function newDraft(type) {
    var now = new Date();
    var d = {
      type: type,
      capturedAt: now.toISOString(),
      date: localDate(now),
      time: localTime(now),
      lat: null, lng: null, accuracy: null, heading: null, locSource: "none",
      parcel: null,
      photos: [],
      fields: {},
      error: null,
    };
    useFix(d);
    if (type === "tree-safety") d.fields = { defects: [], risk: "", action: "" };
    if (type === "felling" && d.parcel) {
      var p = parcelById(d.parcel);
      if (p && p.fellingLicence) d.fields.licenceRef = p.fellingLicence;
    }
    if (type === "woodland-plot") {
      d.fields = { survey: surveyFor(d.parcel), nativeSpecies: [], invasives: [] };
    }
    if (type === "evidence") {
      var gs = grantsFor(d.parcel);
      if (gs.length === 1) d.fields.grant = gs[0].id;
    }
    return d;
  }

  function useFix(d) {
    if (!S.fix) return;
    d.lat = S.fix.lat;
    d.lng = S.fix.lng;
    d.accuracy = Math.round(S.fix.accuracy);
    d.heading = heading();
    d.locSource = "gps";
    var hit = S.data ? Geo.parcelAt(S.data.parcels, d.lat, d.lng) : null;
    d.parcel = hit ? hit.parcel.id : null;
  }

  function openSurveys() { return (S.data && S.data.woodlandSurveys) || []; }

  // The assessment for the wood you are standing in, or the only one open.
  function surveyFor(parcelId) {
    var list = openSurveys();
    var hit = list.find(function (x) { return x.parcel && x.parcel === parcelId; }) || (list.length === 1 ? list[0] : null);
    return hit ? hit.id : "";
  }

  // Plots on this phone that the office has not counted yet.
  function waitingPlots(surveyId) {
    return S.queue.filter(function (i) { return i.type === "woodland-plot" && i.state !== "sent" && i.fields.survey === surveyId; }).length;
  }

  function grantsFor(parcelId) {
    if (!S.data) return [];
    var p = parcelById(parcelId);
    var mine = [], rest = [];
    S.data.grants.forEach(function (g) {
      var on = p && (p.grants.indexOf(g.id) >= 0 || (p.parcelId && g.parcels.some(function (x) { return x.replace(/\s+/g, "").toLowerCase() === p.parcelId.replace(/\s+/g, "").toLowerCase(); })));
      (on ? mine : rest).push(g);
    });
    return mine.length ? mine.concat(rest.map(function (g) { return Object.assign({ other: true }, g); })) : rest;
  }

  function startRecord() {
    startCompass(true);
    if (!S.data) {
      toast("The estate map has not loaded yet. Records can still be made, but without parcels.");
    }
    var can = (S.data && S.data.can) || null;
    var types = TYPE_ORDER.filter(function (t) { return !can || can[t]; });
    if (can && !types.length) {
      toast("Your account can't add field records. Ask the owner for access.", "bad");
      return;
    }
    var grid = h("div", { class: "types" }, types.map(function (t) {
      return h("button", { type: "button", class: "type type--" + t, onclick: function () { S.draft = newDraft(t); renderCapture(); } },
        icon(TYPE_ICONS[t], "type__icon"),
        h("span", { class: "type__label", text: TYPE_LABELS[t] }),
        h("span", { class: "type__help", text: TYPE_HELP[t] }));
    }));
    openSheet("capture", "What are you recording?", grid);
  }

  function field(labelText, input, hint) {
    return h("label", { class: "field" }, h("span", { class: "field__label", text: labelText }), input, hint ? h("span", { class: "field__hint", text: hint }) : null);
  }

  function select(options, value, onchange, blank) {
    var el = h("select", { onchange: function () { onchange(el.value); } });
    if (blank !== undefined) el.appendChild(h("option", { value: "", text: blank }));
    options.forEach(function (o) {
      var opt = h("option", { value: o[0], text: o[1] });
      if (o[0] === value) opt.selected = true;
      el.appendChild(opt);
    });
    if (value === "" || value === undefined || value === null) el.value = "";
    return el;
  }

  function input(type, value, oninput, extra) {
    var el = h("input", Object.assign({ type: type, value: value === undefined || value === null ? "" : String(value) }, extra || {}));
    el.addEventListener("input", function () { oninput(el.value); });
    return el;
  }

  function textarea(value, oninput, placeholder) {
    var el = h("textarea", { rows: "3", placeholder: placeholder || "" });
    el.value = value || "";
    el.addEventListener("input", function () { oninput(el.value); });
    return el;
  }

  // One choice from a few, as big buttons.
  function segmented(options, value, onpick, cls) {
    var wrap = h("div", { class: "seg" + (cls ? " " + cls : ""), role: "radiogroup" });
    options.forEach(function (o) {
      var b = h("button", { type: "button", role: "radio", class: "seg__btn seg__btn--" + o[0] + (o[0] === value ? " is-on" : ""), "aria-checked": o[0] === value ? "true" : "false", text: o[1] });
      b.addEventListener("click", function () {
        Array.prototype.forEach.call(wrap.children, function (c) { c.classList.remove("is-on"); c.setAttribute("aria-checked", "false"); });
        b.classList.add("is-on");
        b.setAttribute("aria-checked", "true");
        onpick(o[0]);
      });
      wrap.appendChild(b);
    });
    return wrap;
  }

  // Several choices, as chips.
  function chips(options, values, onchange) {
    var wrap = h("div", { class: "chips" });
    options.forEach(function (o) {
      var on = values.indexOf(o) >= 0;
      var b = h("button", { type: "button", class: "chip" + (on ? " is-on" : ""), "aria-pressed": on ? "true" : "false", text: o });
      b.addEventListener("click", function () {
        var i = values.indexOf(o);
        if (i >= 0) values.splice(i, 1);
        else values.push(o);
        b.classList.toggle("is-on", i < 0);
        b.setAttribute("aria-pressed", i < 0 ? "true" : "false");
        onchange(values);
      });
      wrap.appendChild(b);
    });
    return wrap;
  }

  function speciesList() {
    var id = "species-list";
    if (!document.getElementById(id)) document.body.appendChild(h("datalist", { id: id }, SPECIES.map(function (sp) { return h("option", { value: sp }); })));
    return id;
  }

  function choices(name) {
    return (S.data && S.data.choices && S.data.choices[name]) || [];
  }

  function photoBlock(d) {
    var wrap = h("div", { class: "photos" });
    d.photos.forEach(function (ph, i) {
      wrap.appendChild(h("figure", { class: "photo" },
        h("img", { src: ph.url, alt: "Photo " + (i + 1) }),
        h("button", { type: "button", class: "photo__remove", "aria-label": "Remove photo " + (i + 1), onclick: function () { URL.revokeObjectURL(ph.url); d.photos.splice(i, 1); renderCapture(); } }, icon("close"))));
    });
    if (d.photos.length < MAX_PHOTOS) {
      var file = h("input", { type: "file", accept: "image/*", capture: "environment", class: "visually-hidden" });
      file.addEventListener("change", function () {
        var f = file.files && file.files[0];
        if (!f) return;
        var busy = h("div", { class: "photo photo--busy", text: "Preparing" });
        wrap.insertBefore(busy, tile);
        // The place at the moment the photo is taken, if a fix has come in.
        if (d.locSource !== "map") useFix(d);
        shrinkPhoto(f, stampText(d)).then(function (blob) {
          d.photos.push({ blob: blob, url: URL.createObjectURL(blob) });
          renderCapture();
        }).catch(function (err) {
          busy.remove();
          toast(err.message || "That photo could not be used.", "bad");
        });
      });
      var tile = h("label", { class: "photo photo--add" }, icon("camera"), h("span", { text: d.photos.length ? "Add another" : "Take photo" }), file);
      wrap.appendChild(tile);
    }
    return wrap;
  }

  function whereBlock(d) {
    var p = parcelById(d.parcel);
    var grid = d.lat !== null ? Geo.gridRefFor(d.lat, d.lng, 10) : null;
    var src = d.locSource === "gps" ? "GPS ±" + d.accuracy + " m" : d.locSource === "map" ? "Placed on the map" : "No position";
    var parcels = S.data ? S.data.parcels.slice().sort(function (a, b) { return a.name.localeCompare(b.name, "en", { numeric: true }); }) : [];
    return h("div", { class: "where" },
      h("div", { class: "where__row" },
        icon("pin", "where__icon"),
        h("div", { class: "where__text" },
          h("strong", { text: p ? p.name : d.lat !== null ? "Not on a mapped parcel" : "Where is this?" }),
          h("span", { text: [grid, src].filter(Boolean).join("  ·  ") }))),
      h("div", { class: "where__btns" },
        h("button", { type: "button", class: "btn btn--quiet", onclick: function () {
          if (!S.fix) { toast("No GPS fix yet."); return; }
          useFix(d);
          renderCapture();
        } }, "Use my position"),
        h("button", { type: "button", class: "btn btn--quiet", onclick: function () { pickOnMap(d); } }, "Place on map")),
      parcels.length ? field("Parcel", select(parcels.map(function (x) { return [x.id, x.name + (x.compartment ? " (Cpt " + x.compartment + ")" : "")]; }), d.parcel, function (v) { d.parcel = v || null; }, "None")) : null,
      h("div", { class: "row2" },
        field("Date", input("date", d.date, function (v) { d.date = v; }, { max: localDate(new Date()) })),
        field("Time", input("time", d.time, function (v) { d.time = v; }))));
  }

  function evidenceFields(d) {
    var f = d.fields;
    var gs = grantsFor(d.parcel);
    if (!gs.length) return h("p", { class: "warnbox", text: "No active grants are on the estate register, so there is nothing to log evidence against yet." });
    var g = gs.find(function (x) { return x.id === f.grant; });
    var opts = g ? g.options.map(function (o) { return [o, o]; }) : [];
    var codes = optionCodes(parcelById(d.parcel));
    if (g && codes.length) opts.sort(function (a, b) { return (codes.indexOf(b[0].split(/\s+/)[0]) >= 0) - (codes.indexOf(a[0].split(/\s+/)[0]) >= 0); });
    return [
      field("Grant", select(gs.map(function (x) { return [x.id, x.title + (x.other ? " (not on this parcel)" : "")]; }), f.grant, function (v) { f.grant = v; f.option = ""; f.commitment = ""; renderCapture(); }, "Choose")),
      g && opts.length ? field("Option", select(opts, f.option, function (v) { f.option = v; }, "Choose")) : null,
      g && g.commitments.length ? field("Commitment", select(g.commitments.map(function (c) { return [c, c]; }), f.commitment, function (v) { f.commitment = v; }, "Choose if it fits"), "Inspectors check evidence against the agreement's wording.") : null,
      field("What was done", textarea(f.activity, function (v) { f.activity = v; }, "e.g. Squirrel traps checked and reset")),
      field("How much", input("text", f.quantity, function (v) { f.quantity = v; }, { placeholder: "e.g. 6 traps, 120 m of ride" })),
    ];
  }

  function treeFields(d) {
    var f = d.fields;
    var dueHint = function () {
      var days = (choices("actWithinDays") || {})[f.risk];
      return f.risk && days ? "Left blank: by " + niceDate(addDays(d.date, days)) + "." : "Left blank, set by the risk rating.";
    };
    var hint = h("span", { class: "field__hint", text: dueHint() });
    return [
      h("div", { class: "row2" },
        field("Species", input("text", f.species, function (v) { f.species = v; }, { list: speciesList(), autocomplete: "off" })),
        field("Tree tag", input("text", f.treeTag, function (v) { f.treeTag = v; }, { placeholder: "e.g. T41" }))),
      field("Stem diameter (cm)", input("number", f.dbhCm, function (v) { f.dbhCm = v; }, { inputmode: "decimal", min: "1", max: "1000" }), "At chest height, 1.3 m."),
      h("div", { class: "field" }, h("span", { class: "field__label", text: "Defects" }), chips(DEFECTS, f.defects, function () {})),
      field("Could fall on", select(choices("targets"), f.target, function (v) { f.target = v; }, "Choose")),
      h("div", { class: "field" }, h("span", { class: "field__label", text: "Risk" }), segmented(choices("risks"), f.risk, function (v) { f.risk = v; hint.textContent = dueHint(); }, "seg--risk")),
      field("Action", select(choices("treeActions"), f.action, function (v) { f.action = v; }, "Choose")),
      h("label", { class: "field" }, h("span", { class: "field__label", text: "Action by" }), input("date", f.actionBy, function (v) { f.actionBy = v; }), hint),
      field("Notes", textarea(f.notes, function (v) { f.notes = v; })),
    ];
  }

  function fellingFields(d) {
    var f = d.fields;
    var p = parcelById(d.parcel);
    var expired = p && p.fellingLicenceExpires && p.fellingLicenceExpires < d.date;
    return [
      field("Species", input("text", f.species, function (v) { f.species = v; }, { list: speciesList(), autocomplete: "off" })),
      h("div", { class: "field" }, h("span", { class: "field__label", text: "Felling type" }), segmented(choices("fellingTypes"), f.fellingType, function (v) { f.fellingType = v; }, "seg--wrap")),
      h("div", { class: "row2" },
        field("Stems", input("number", f.stems, function (v) { f.stems = v; }, { inputmode: "numeric", min: "0" })),
        field("Volume (m³)", input("number", f.volumeM3, function (v) { f.volumeM3 = v; }, { inputmode: "decimal", min: "0", step: "0.1" }))),
      h("p", { class: "field__hint", text: "Volume is an estimate. Without a felling licence the law allows 5 m³ a quarter, no more than 2 m³ of it sold." }),
      field("Felling licence", input("text", f.licenceRef, function (v) { f.licenceRef = v; }), expired ? "The licence on this parcel expired on " + niceDate(p.fellingLicenceExpires) + "." : null),
      field("Notes", textarea(f.notes, function (v) { f.notes = v; })),
    ];
  }

  function hazardFields(d) {
    var f = d.fields;
    return [
      h("div", { class: "field" }, h("span", { class: "field__label", text: "What is it?" }), segmented(choices("hazardTypes"), f.hazardType, function (v) { f.hazardType = v; }, "seg--wrap")),
      h("div", { class: "field" }, h("span", { class: "field__label", text: "How bad" }), segmented(choices("risks"), f.severity, function (v) { f.severity = v; }, "seg--risk")),
      field("Notes", textarea(f.notes, function (v) { f.notes = v; }, "What, exactly where, anything done already")),
    ];
  }

  function noteFields(d) {
    var f = d.fields;
    return [field("Note", textarea(f.notes, function (v) { f.notes = v; }, "What you saw"))];
  }

  // The Woodland Condition Assessment's plot questions, in Sylva's order.
  // Nothing is pre-filled: an answer nobody gave must not reach the score.
  function plotFields(d) {
    var f = d.fields;
    var list = openSurveys();
    if (!list.length) return h("p", { class: "warnbox", text: "No woodland assessments are open. Plan them in the estate office, on the Woodland condition page, then open this app with signal." });
    var s = list.find(function (x) { return x.id === f.survey; });
    var waiting = s ? waitingPlots(s.id) : 0;
    function head(text) { return h("h4", { class: "plot__head", text: text }); }
    function ask(label, key, options, hint, redraw) {
      return h("div", { class: "field" }, h("span", { class: "field__label", text: label }),
        segmented(options, f[key], function (v) { f[key] = v; if (redraw) redrawCapture(); }, options.length > 2 ? "seg--wrap" : ""), hint ? h("span", { class: "field__hint", text: hint }) : null);
    }
    function pct(label, key, hint) {
      return field(label, input("number", f[key], function (v) { f[key] = v === "" ? "" : Number(v); }, { inputmode: "numeric", min: "0", max: "100", step: "1", placeholder: "0 to 100" }), hint);
    }
    // Tick boxes as chips. "None of these" has to be tapped, so a skipped
    // question is not mistaken for a wood with nothing in it.
    function ticks(label, noneKey, items, hint) {
      var names = items.map(function (i) { return i[1]; });
      var on = items.filter(function (i) { return f[i[0]]; }).map(function (i) { return i[1]; });
      if (f[noneKey]) on.push("None of these");
      return h("div", { class: "field" }, h("span", { class: "field__label", text: label }), chips(names.concat("None of these"), on, function (vals) {
        var none = vals.indexOf("None of these") >= 0 && !f[noneKey];
        items.forEach(function (i) { f[i[0]] = !none && vals.indexOf(i[1]) >= 0; });
        f[noneKey] = none;
        redrawCapture();
      }), hint ? h("span", { class: "field__hint", text: hint }) : null);
    }
    return [
      field("Wood being assessed", select(list.map(function (x) { return [x.id, x.name]; }), f.survey, function (v) { f.survey = v; redrawCapture(); }, "Choose"),
        s ? s.plotsDone + " of " + s.plotsNeeded + " plots in the office" + (waiting ? ", " + waiting + " more on this phone" : "") + "." : null),
      field("Plot number", input("text", f.plot, function (v) { f.plot = v; }, { placeholder: "e.g. 3", autocomplete: "off" }), "Mark the centre, then stay within 10 metres of it."),
      ask("Woodland type", "woodType", WCA.WOOD_TYPES, "Conifer means 80% or more conifer."),
      head("Damage"),
      ask("Browsing on over 20% of the plants you can see?", "browsing", WCA.YES_NO, "Browse line, stripped bark, bitten shoots."),
      ask("Squirrel damage?", "squirrelDamage", WCA.YES_NO, "Not scored. For the squirrel assessment."),
      ask("Signs of deer?", "deerSigns", WCA.YES_NO, "Not scored. For the deer assessment."),
      head("Invasive plants"),
      ask("Any in the plot?", "invasivesSeen", WCA.YES_NO, null, true),
      f.invasivesSeen === "yes" ? [
        h("div", { class: "field" }, chips(["Rhododendron or cherry laurel"], f.laurelRhododendron ? ["Rhododendron or cherry laurel"] : [], function (v) { f.laurelRhododendron = v.length > 0; })),
        h("div", { class: "field" }, h("span", { class: "field__label", text: "Others seen" }), chips(WCA.INVASIVES, f.invasives, function () {})),
        pct("Cover of the others, added together (%)", "otherInvasivePct"),
      ] : null,
      head("Trees and shrubs"),
      h("div", { class: "field" }, h("span", { class: "field__label", text: "Native species" }), chips(WCA.NATIVE_SPECIES, f.nativeSpecies, function () {})),
      field("Non-native trees", input("text", f.otherSpecies, function (v) { f.otherSpecies = v; }, { placeholder: "e.g. Sycamore, larch", autocomplete: "off" })),
      pct("Native share of the canopy, over 5 m (%)", "nativeCanopyPct"),
      ask("Understorey under 5 m?", "understorey", WCA.YES_NO, null, true),
      f.understorey === "yes" ? pct("Native share of the understorey (%)", "nativeUnderstoreyPct") : null,
      ticks("Regeneration", "regenNone", [["regenYoung", "Young trees, 4 to 7 cm"], ["regenSaplings", "Saplings"], ["regenSeedlings", "Seedlings or coppice regrowth"]]),
      head("Tree health"),
      h("div", { class: "row2" }, pct("Dead trees (%)", "deadTreesPct"), pct("Crown dieback (%)", "diebackPct")),
      ask("Pests and diseases", "pests", WCA.PESTS, "Ash dieback is high risk."),
      head("Ground flora"),
      WCA.inSeason(d.date) ? null : h("p", { class: "warnbox", text: "Ground flora can only be judged from April to October. This plot may have to be done again." }),
      ask("Strongly ancient woodland plants?", "ancientFlora", WCA.YES_NO, "Several specialist species, seen often."),
      ask("A recognisable woodland plant community?", "nvcCommunity", WCA.YES_NO),
      head("Structure and deadwood"),
      ticks("Storeys present", "storeyNone", [["storeyUpper", "Upper, 35 cm or more"], ["storeyMiddle", "Middle, 7 cm or more"], ["storeyLower", "Lower, under 7 cm"], ["storeyShrub", "Shrubs, under 1.3 m"], ["storeyComplex", "Complex, many heights"]]),
      ask("Standing or fallen deadwood?", "deadwood", WCA.YES_NO, "Fallen: 20 cm thick and 50 cm long or more."),
      ask("Large dead branches, stumps or many cavities?", "deadBranches", WCA.YES_NO),
      field("Notes", textarea(f.notes, function (v) { f.notes = v; })),
    ];
  }

  // Redraws the open form without losing the place in it.
  function redrawCapture() {
    var body = document.querySelector(".sheet.is-open .sheet__body");
    var top = body ? body.scrollTop : 0;
    renderCapture();
    body = document.querySelector(".sheet.is-open .sheet__body");
    if (body) body.scrollTop = top;
  }

  var TYPE_FIELDS = { "woodland-plot": plotFields, evidence: evidenceFields, "tree-safety": treeFields, felling: fellingFields, hazard: hazardFields, note: noteFields };

  function renderCapture() {
    var d = S.draft;
    if (!d) return;
    var form = h("div", { class: "form" },
      h("section", { class: "block" }, h("h3", { class: "block__title", text: "Photos" }), photoBlock(d)),
      h("section", { class: "block" }, h("h3", { class: "block__title", text: "Where and when" }), whereBlock(d)),
      h("section", { class: "block" }, h("h3", { class: "block__title", text: TYPE_LABELS[d.type] }), TYPE_FIELDS[d.type](d)),
      d.error ? h("p", { class: "errbox", role: "alert", text: d.error }) : null);
    var foot = [
      h("button", { type: "button", class: "btn btn--quiet", onclick: function () { if (confirmDiscard()) { S.draft = null; closeSheet("capture"); } } }, "Discard"),
      h("button", { type: "button", class: "btn btn--primary", onclick: saveDraft }, icon("check"), "Save record"),
    ];
    var el = openSheet("capture", TYPE_LABELS[d.type], form, foot);
    var back = h("button", { class: "iconbtn", type: "button", "aria-label": "Back to the kinds of record", onclick: function () { if (confirmDiscard()) { S.draft = null; startRecord(); } } }, icon("back"));
    el.querySelector(".sheet__head").insertBefore(back, el.querySelector(".sheet__title"));
  }

  function confirmDiscard() {
    var d = S.draft;
    if (!d) return true;
    var f = d.fields || {};
    var touched = d.photos.length || Object.keys(f).some(function (k) { var v = f[k]; return Array.isArray(v) ? v.length : v; });
    return !touched || window.confirm("Throw this record away?");
  }

  // The same checks as the backend makes, so a record is right before it
  // leaves the wood rather than failing later.
  function checkDraft(d) {
    var f = d.fields;
    if (!d.date) return "Give the date.";
    if (d.date > localDate(new Date())) return "The date is in the future.";
    if (d.type === "evidence") {
      if (!f.grant) return "Choose the grant.";
      var g = S.data.grants.find(function (x) { return x.id === f.grant; });
      if (g && g.options.length && !f.option) return "Choose the option.";
      if (!f.activity && !d.photos.length) return "Say what was done, or add a photo.";
    }
    if (d.type === "tree-safety") {
      if (!f.risk) return "Give the risk rating.";
      if (!f.action) return "Choose the action, or No action.";
    }
    if (d.type === "felling") {
      if (!f.species) return "Give the species felled.";
      if (f.volumeM3 === undefined || f.volumeM3 === "") return "Estimate the volume in cubic metres.";
    }
    if (d.type === "woodland-plot") {
      if (!f.survey) return "Choose the wood being assessed.";
      var gaps = WCA.plotMissing(f);
      if (!f.nativeSpecies.length && !f.otherSpecies) gaps.push("the trees and shrubs");
      if (!(f.regenNone || f.regenYoung || f.regenSaplings || f.regenSeedlings)) gaps.push("regeneration");
      if (!(f.storeyNone || f.storeyUpper || f.storeyMiddle || f.storeyLower || f.storeyShrub || f.storeyComplex)) gaps.push("storeys");
      if (gaps.length) return "Still needed: " + gaps.join("; ") + ".";
    }
    if (d.type === "hazard" && !f.hazardType) return "Say what the hazard is.";
    if (d.type === "note" && !f.notes && !d.photos.length) return "Write the note or add a photo.";
    return null;
  }

  function summaryOf(d) {
    var f = d.fields;
    var p = parcelById(d.parcel);
    var place = p ? p.name : d.lat !== null ? Geo.gridRefFor(d.lat, d.lng, 8) : "";
    var what = "";
    if (d.type === "evidence") what = (f.option || "").split(/\s+/)[0] + " " + (f.activity || "");
    if (d.type === "tree-safety") what = (f.species || "Tree") + ", " + (f.risk || "").replace("-", " ") + " risk";
    if (d.type === "felling") what = (f.species || "") + ", " + (f.volumeM3 || "?") + " m³";
    if (d.type === "hazard") what = (choices("hazardTypes").find(function (o) { return o[0] === f.hazardType; }) || ["", ""])[1];
    if (d.type === "woodland-plot") {
      var sv = openSurveys().find(function (x) { return x.id === f.survey; });
      return ("Plot " + (f.plot || "") + ", " + (sv ? sv.name : place)).slice(0, 100);
    }
    if (d.type === "note") what = (f.notes || "Photo").split("\n")[0];
    return [what.trim(), place].filter(Boolean).join(", ").slice(0, 100);
  }

  function saveDraft() {
    var d = S.draft;
    d.error = checkDraft(d);
    if (d.error) {
      renderCapture();
      var e = document.querySelector(".errbox");
      if (e) e.scrollIntoView({ block: "center", behavior: "smooth" });
      vibrate([30, 40, 30]);
      return;
    }
    var item = {
      key: newKey(),
      type: d.type,
      createdAt: Date.now(),
      capturedAt: d.capturedAt,
      date: d.date,
      time: d.time,
      lat: d.lat, lng: d.lng, accuracy: d.accuracy, heading: d.heading, locSource: d.locSource,
      parcel: d.parcel,
      fields: JSON.parse(JSON.stringify(d.fields)),
      photos: d.photos.map(function (p) { return p.blob; }),
      summary: summaryOf(d),
      state: "waiting",
      attempts: 0,
      nextTry: 0,
    };
    (item.photos[0] ? thumbOf(item.photos[0]) : Promise.resolve(null)).then(function (thumb) {
      item.thumb = thumb;
      return qPut(item);
    }).then(function () {
      d.photos.forEach(function (p) { URL.revokeObjectURL(p.url); });
      S.draft = null;
      closeSheet("capture");
      vibrate(25);
      toast(navigator.onLine ? "Saved on this phone. Sending now." : "Saved on this phone. It will send when there is signal.", "good");
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
      return refreshQueue();
    }).then(function () { sync(); }).catch(function (err) {
      d.error = "Could not save on this phone: " + (err && err.message ? err.message : "storage is full or blocked.");
      renderCapture();
    });
  }

  function pickOnMap(d) {
    S.picking = true;
    closeSheet("capture");
    setFollow(false);
    if (d.lat !== null) flyTo(d.lat, d.lng, Math.max(S.view.z, 17));
    map.cross.hidden = false;
    var bar = document.querySelector("[data-pickbar]");
    bar.hidden = false;
    document.body.classList.add("is-picking");
    renderBanner();
    function done(use) {
      S.picking = false;
      map.cross.hidden = true;
      bar.hidden = true;
      document.body.classList.remove("is-picking");
      if (use) {
        d.lat = S.view.lat;
        d.lng = S.view.lng;
        d.accuracy = null;
        d.locSource = "map";
        var hit = S.data ? Geo.parcelAt(S.data.parcels, d.lat, d.lng, 0) : null;
        d.parcel = hit ? hit.parcel.id : null;
      }
      renderBanner();
      renderCapture();
    }
    clear(bar);
    add(bar, [
      h("button", { type: "button", class: "btn btn--quiet", onclick: function () { done(false); } }, "Cancel"),
      h("button", { type: "button", class: "btn btn--primary", onclick: function () { done(true); } }, icon("pin"), "Use this spot"),
    ]);
  }

  // ------------------------------------------------------------------------
  // Sending
  // ------------------------------------------------------------------------

  function backoff(n) {
    return Math.min(15 * 60000, 20000 * Math.pow(2, Math.max(0, n - 1)));
  }

  function sendOne(item) {
    return Promise.all((item.photos || []).map(blobBase64)).then(function (b64s) {
      return api("POST", "fieldsync", {
        key: item.key,
        type: item.type,
        capturedAt: item.capturedAt,
        date: item.date,
        time: item.time,
        lat: item.lat,
        lng: item.lng,
        accuracy: item.accuracy,
        heading: item.heading,
        parcel: item.parcel,
        fields: item.fields,
        photos: b64s.map(function (x) { return { dataBase64: x }; }),
      });
    });
  }

  function sync() {
    if (S.syncing || !navigator.onLine) return Promise.resolve();
    S.syncing = true;
    renderStatus();
    var stop = false;
    return qAll().then(function (list) {
      var due = list.filter(function (i) { return i.state === "waiting" && (i.nextTry || 0) <= Date.now(); }).reverse();
      return due.reduce(function (chain, item) {
        return chain.then(function () {
          if (stop) return;
          item.attempts = (item.attempts || 0) + 1;
          return sendOne(item).then(function (res) {
            if (res.status === 200) {
              item.state = "sent";
              item.sentAt = Date.now();
              item.result = { reg: res.body.reg, id: res.body.id, title: res.body.title };
              item.photoCount = (item.photos || []).length;
              item.photos = []; // the backend has them now; free the phone's space
              item.error = null;
              S.signedOut = false;
            } else if (res.status === 401) {
              S.signedOut = true;
              stop = true;
              renderSignin();
              return;
            } else if (res.status === 400 || res.status === 403 || res.status === 413) {
              item.state = "failed";
              item.error = (res.body && res.body.error) || "The backend refused this record.";
            } else {
              item.nextTry = Date.now() + backoff(item.attempts);
              item.error = res.status === 409 ? null : (res.body && res.body.error) || "The backend did not answer properly. Trying again shortly.";
            }
            return qPut(item);
          }).catch(function () {
            // No signal after all: wait and try again.
            item.nextTry = Date.now() + backoff(item.attempts);
            stop = true;
            return qPut(item);
          }).then(function () { return refreshQueue(); });
        });
      }, Promise.resolve());
    }).then(function () {
      return pruneSent();
    }).catch(function () {}).then(function () {
      S.syncing = false;
      renderStatus();
    });
  }

  function pruneSent() {
    var cutoff = Date.now() - KEEP_SENT_DAYS * 86400000;
    var old = S.queue.filter(function (i) { return i.state === "sent" && i.sentAt < cutoff; });
    return Promise.all(old.map(function (i) { return qDel(i.key); })).then(function () { if (old.length) return refreshQueue(); });
  }

  function counts() {
    var c = { waiting: 0, failed: 0, sent: 0 };
    S.queue.forEach(function (i) { c[i.state] = (c[i.state] || 0) + 1; });
    return c;
  }

  function renderStatus() {
    var el = document.querySelector("[data-sync]");
    if (!el) return;
    var c = counts();
    var text, cls;
    if (c.failed) { text = c.failed + " need" + (c.failed === 1 ? "s" : "") + " attention"; cls = "bad"; }
    else if (S.syncing && c.waiting) { text = "Sending " + c.waiting; cls = "busy"; }
    else if (c.waiting) { text = c.waiting + " waiting" + (navigator.onLine ? "" : ", no signal"); cls = "wait"; }
    else if (!navigator.onLine) { text = "No signal"; cls = "off"; }
    else { text = "All sent"; cls = "good"; }
    el.className = "status status--" + cls;
    clear(el);
    add(el, [h("span", { class: "status__dot", "aria-hidden": "true" }), h("span", { text: text })]);
    el.setAttribute("aria-label", "Records: " + text + ". Open the list.");
  }

  function itemCard(item) {
    var place = parcelById(item.parcel);
    var stateText = { waiting: item.nextTry > Date.now() ? "Waiting, next try " + new Date(item.nextTry).toTimeString().slice(0, 5) : "Waiting to send", sent: "Sent " + ago(item.sentAt), failed: "Not sent" }[item.state];
    var actions = [];
    if (item.state === "failed") {
      actions.push(h("button", { type: "button", class: "btn btn--small", onclick: function () { item.state = "waiting"; item.nextTry = 0; item.error = null; qPut(item).then(refreshQueue).then(sync); } }, "Try again"));
      if ((item.photos || []).length) actions.push(h("button", { type: "button", class: "btn btn--small btn--quiet", onclick: function () {
        if (!window.confirm("Send this record without its photos? The photos will be deleted from this phone.")) return;
        item.photos = [];
        item.state = "waiting";
        item.nextTry = 0;
        item.error = null;
        qPut(item).then(refreshQueue).then(sync);
      } }, "Send without photos"));
    }
    if (item.state !== "sent") actions.push(h("button", { type: "button", class: "btn btn--small btn--danger", "aria-label": "Delete this record from the phone", onclick: function () {
      if (window.confirm("Delete this record from the phone? It has not been sent.")) qDel(item.key).then(refreshQueue);
    } }, icon("trash"), "Delete"));
    if (item.state === "sent" && item.result) actions.push(h("a", { class: "btn btn--small btn--quiet", href: "/admin/#/reg/" + encodeURIComponent(item.result.reg) + "/" + encodeURIComponent(item.result.id) }, "Open in the estate office"));
    var n = item.state === "sent" ? item.photoCount || 0 : (item.photos || []).length;
    return h("article", { class: "item item--" + item.state },
      item.thumb ? h("img", { class: "item__thumb", src: item.thumb, alt: "" }) : h("div", { class: "item__thumb item__thumb--none" }, icon(TYPE_ICONS[item.type])),
      h("div", { class: "item__body" },
        h("div", { class: "item__top" }, h("strong", { text: TYPE_LABELS[item.type] }), h("span", { class: "pill pill--" + item.state, text: stateText })),
        h("p", { class: "item__summary", text: item.summary || "" }),
        h("p", { class: "item__meta", text: [niceDate(item.date) + " " + item.time, place ? place.name : null, n ? n + " photo" + (n > 1 ? "s" : "") : null, item.result ? item.result.id : null].filter(Boolean).join("  ·  ") }),
        item.error ? h("p", { class: "item__error", text: item.error }) : null,
        actions.length ? h("div", { class: "item__actions" }, actions) : null));
  }

  function renderQueue() {
    var c = counts();
    var pending = S.queue.filter(function (i) { return i.state !== "sent"; });
    var sent = S.queue.filter(function (i) { return i.state === "sent"; });
    var body = h("div", { class: "queue" },
      h("div", { class: "queue__summary" },
        h("p", { text: pending.length ? pending.length + " on this phone not yet sent." : "Everything made on this phone has been sent." }),
        navigator.onLine ? h("button", { type: "button", class: "btn btn--small", disabled: S.syncing || !c.waiting, onclick: function () { S.queue.forEach(function (i) { if (i.state === "waiting") i.nextTry = 0; }); Promise.all(S.queue.filter(function (i) { return i.state === "waiting"; }).map(qPut)).then(sync); } }, icon("up"), "Send now") : h("span", { class: "muted", text: "No signal. They will send by themselves." })),
      pending.map(itemCard),
      sent.length ? h("h3", { class: "block__title", text: "Sent in the last " + KEEP_SENT_DAYS + " days" }) : null,
      sent.map(itemCard));
    var el = sheets.queue;
    if (el && !el.hidden) {
      var b = el.querySelector(".sheet__body");
      clear(b);
      b.appendChild(body);
    } else openSheet("queue", "Records on this phone", body);
  }

  // ------------------------------------------------------------------------
  // Signed out, menu, install
  // ------------------------------------------------------------------------

  function renderSignin() {
    var el = document.querySelector("[data-signin]");
    el.hidden = !S.signedOut;
    if (!S.signedOut) return;
    clear(el);
    add(el, [
      h("strong", { text: "Signed out" }),
      h("span", { text: "Records are kept on this phone until you sign in." }),
      h("a", { class: "btn btn--small btn--primary", href: "/admin/" }, "Sign in"),
      h("button", { type: "button", class: "btn btn--small btn--quiet", onclick: function () { loadData().then(sync); } }, "Done, try again"),
    ]);
  }

  function setBright(on) {
    document.body.classList.toggle("bright", on);
    try { localStorage.setItem("field.bright", on ? "1" : "0"); } catch (e) { /* private mode */ }
    var b = document.querySelector("[data-bright]");
    if (b) b.setAttribute("aria-pressed", on ? "true" : "false");
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", on ? "#ffffff" : "#1f2a22");
  }

  function openMenu() {
    var who = S.data && S.data.user ? S.data.user.name || S.data.user.email : null;
    var bright = document.body.classList.contains("bright");
    var body = h("div", { class: "menu" },
      who ? h("p", { class: "menu__who" }, "Signed in as ", h("strong", { text: who })) : null,
      h("button", { type: "button", class: "menu__item", onclick: function () { setBright(!document.body.classList.contains("bright")); openMenu(); } },
        icon("sun"), h("span", {}, h("strong", { text: "Bright light" }), h("small", { text: bright ? "On: black and yellow, thick lines" : "Off" }))),
      h("button", { type: "button", class: "menu__item", onclick: function () { closeSheet("menu"); loadData().then(function () { toast("Estate map data updated."); }); } },
        icon("cloud"), h("span", {}, h("strong", { text: "Update estate map data" }), h("small", { text: S.data ? "Loaded " + ago(Date.parse(S.data.generatedAt)) + (S.dataFromCache ? ", saved copy" : "") : "Not loaded" }))),
      S.installPrompt ? h("button", { type: "button", class: "menu__item", onclick: function () { S.installPrompt.prompt(); S.installPrompt = null; closeSheet("menu"); } },
        icon("up"), h("span", {}, h("strong", { text: "Install on this phone" }), h("small", { text: "Opens full screen, works without signal" }))) : null,
      isIos() && !isStandalone() ? h("p", { class: "menu__hint", text: "To install on an iPhone: tap Share, then Add to Home Screen." }) : null,
      h("a", { class: "menu__item", href: "/admin/" }, icon("note"), h("span", {}, h("strong", { text: "Estate office" }), h("small", { text: "The full backend" }))),
      h("button", { type: "button", class: "menu__item menu__item--danger", onclick: forgetPhone },
        icon("trash"), h("span", {}, h("strong", { text: "Clear this phone" }), h("small", { text: "Removes saved map tiles, estate data and sent records" }))),
      h("p", { class: "menu__small", text: "Map tiles © OpenStreetMap contributors. Only tiles you have looked at are kept, up to 2,000." }));
    openSheet("menu", "Field app", body);
  }

  function isIos() {
    return /iphone|ipad|ipod/i.test(navigator.userAgent);
  }
  function isStandalone() {
    return (window.matchMedia && matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true;
  }

  function forgetPhone() {
    var c = counts();
    if (c.waiting || c.failed) {
      toast("Records are still waiting to be sent. Send or delete them first.", "bad");
      return;
    }
    if (!window.confirm("Clear the map tiles, estate data and sent records saved on this phone?")) return;
    var jobs = [qAll().then(function (list) { return Promise.all(list.map(function (i) { return qDel(i.key); })); })];
    if (window.caches) jobs.push(caches.keys().then(function (keys) { return Promise.all(keys.filter(function (k) { return k.indexOf("field-") === 0; }).map(function (k) { return caches.delete(k); })); }));
    Promise.all(jobs).then(function () {
      closeSheet("menu");
      toast("Cleared.");
      refreshQueue();
    });
  }

  // ------------------------------------------------------------------------
  // Loading the estate data
  // ------------------------------------------------------------------------

  // A copy kept by the service worker, for when the network or the session
  // is not there: the map still works in the wood.
  function cachedData() {
    if (!window.caches) return Promise.resolve(null);
    return caches.open("field-data-v1").then(function (c) { return c.match(API + "fielddata"); }).then(function (res) {
      return res ? res.json() : null;
    }).catch(function () { return null; });
  }

  function useData(d, fromCache) {
    S.data = d;
    S.dataFromCache = fromCache;
    if (d.user) {
      var who = document.querySelector("[data-who]");
      if (who) who.textContent = d.user.name || d.user.email;
    }
    drawParcels();
    updateHere();
    schedule();
  }

  function loadData() {
    return api("GET", "fielddata").then(function (res) {
      if (res.status === 200) {
        S.signedOut = false;
        renderSignin();
        useData(res.body, res.cached);
        return;
      }
      if (res.status === 401) {
        S.signedOut = true;
        renderSignin();
      } else if (res.status === 403) {
        toast("Your account has no access to the land, grants or maintenance areas.", "bad");
      }
      return cachedData().then(function (d) { if (d && !S.data) useData(d, true); });
    }).catch(function () {
      return cachedData().then(function (d) {
        if (d && !S.data) useData(d, true);
        else if (!d) toast("No signal and no saved copy of the estate map yet.");
      });
    });
  }

  // ------------------------------------------------------------------------
  // Start
  // ------------------------------------------------------------------------

  function start() {
    try { setBright(localStorage.getItem("field.bright") === "1"); } catch (e) { setBright(false); }
    setupMap();
    document.querySelector("[data-zoomin]").addEventListener("click", function () { var sz = size(); zoomAbout(sz.w / 2, sz.h / 2, Math.round(S.view.z) + 1); });
    document.querySelector("[data-zoomout]").addEventListener("click", function () { var sz = size(); zoomAbout(sz.w / 2, sz.h / 2, Math.round(S.view.z) - 1); });
    document.querySelector("[data-follow]").addEventListener("click", function () { startCompass(true); setFollow(!S.follow || !S.fix); if (!S.fix) toast(S.geoError || "Waiting for a GPS fix."); });
    document.querySelector("[data-bright]").addEventListener("click", function () { setBright(!document.body.classList.contains("bright")); });
    document.querySelector("[data-record]").addEventListener("click", startRecord);
    document.querySelector("[data-sync]").addEventListener("click", renderQueue);
    document.querySelector("[data-menu]").addEventListener("click", openMenu);
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      Object.keys(sheets).forEach(function (k) { if (!sheets[k].hidden && k !== "capture") closeSheet(k); });
    });
    window.addEventListener("online", function () { renderStatus(); sync(); if (!S.data || S.dataFromCache) loadData(); });
    window.addEventListener("offline", renderStatus);
    document.addEventListener("visibilitychange", function () { if (!document.hidden) sync(); });
    window.addEventListener("beforeinstallprompt", function (e) { e.preventDefault(); S.installPrompt = e; });
    setFollow(true);
    renderBanner();
    render();
    startCompass(false);
    startGps();
    refreshQueue().then(function () { return loadData(); }).then(sync);
    setInterval(sync, 30000);
    setInterval(function () { renderStatus(); renderMe(); }, 15000);
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/field/sw.js", { scope: "/field/" }).catch(function (err) { console.warn("Service worker not registered", err); });
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
