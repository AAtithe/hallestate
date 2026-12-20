// Estate map: /admin/#/map
//
// A small slippy map drawn from OpenStreetMap raster tiles, with no map
// library. The page's security policy allows images from tile.openstreetmap.org
// and styles set on elements from script, which is all this needs.
//
// Layers, from the bottom: tiles (img), land parcels (one SVG), property
// boundaries (one SVG), pins (div per property), the drawing layer (one SVG:
// a parcel being drawn or reshaped), then the controls and the attribution.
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

  var P = {
    TILE: TILE, lngToTileX: lngToTileX, latToTileY: latToTileY, tileXToLng: tileXToLng, tileYToLat: tileYToLat,
    pointInRings: pointInRings, ringHectares: ringHectares, ringsToGeometry: ringsToGeometry, bboxOf: bboxOf,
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
        return { fill: null, stroke: OUTLINE };
      },
      text: function (p) { return p.tenant || p.name; },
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
  var saved = { layer: "occupancy", land: "landuse", filter: "", kinds: null, z: null, lat: null, lng: null, select: null, focus: false };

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
    this.mode = null; // null, "draw" or "edit"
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
      if (!list().length) self.el.style.cursor = self.mode === "draw" ? "crosshair" : "grab";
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
    var keys = { tenancy: {}, grant: {}, tenancies: ranked(ten), grants: ranked(gr), byTenancy: ten };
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
        hasLand ? [drawBtn, " ", h("a", { class: "button secondary", href: "#/land", text: "Land and woodland" }), " "] : null), { margin: "8px 0" }),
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
  }

  function median(xs) {
    var s = xs.slice().sort(function (a, b) { return a - b; });
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  }

  A.page("map", mapPage);
  UI.extraTabs.push(["#/map", "Map", "map"]);
})();
