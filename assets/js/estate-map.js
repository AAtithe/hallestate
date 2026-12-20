// Estate map: /admin/#/map
//
// A small slippy map drawn from OpenStreetMap raster tiles, with no map
// library. The page's security policy allows images from tile.openstreetmap.org
// and styles set on elements from script, which is all this needs.
//
// Layers, from the bottom: tiles (img), property boundaries (one SVG),
// pins (div per property), then the controls and the attribution.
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

  var P = { TILE: TILE, lngToTileX: lngToTileX, latToTileY: latToTileY, tileXToLng: tileXToLng, tileYToLat: tileYToLat };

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

  var GREEN = "#2e7d32", AMBER = "#d98c00", RED = "#c62828", GREY = "#757575";
  var KIND_COLOURS = { dwelling: "#1565c0", farm: "#8d5a00", land: "#558b2f", commercial: "#6a1b9a", sporting: "#c2185b", other: "#455a64" };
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

  // Remembered between visits to the page in this tab.
  var saved = { layer: "occupancy", kinds: null, z: null, lat: null, lng: null };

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
      border: "1px solid #ccc", borderRadius: "4px", touchAction: "none", userSelect: "none", cursor: "grab", outlineOffset: "2px",
    });
    this.tileLayer = css(h("div"), { position: "absolute", left: "0", top: "0", right: "0", bottom: "0" });
    this.svg = document.createElementNS(SVG, "svg");
    css(this.svg, { position: "absolute", left: "0", top: "0", width: "100%", height: "100%", pointerEvents: "none", overflow: "visible" });
    this.pinLayer = css(h("div"), { position: "absolute", left: "0", top: "0", right: "0", bottom: "0", pointerEvents: "none" });

    var zoomIn = css(h("button", { type: "button", class: "secondary", "aria-label": "Zoom in", text: "+", onclick: function () { self.zoomBy(1); } }), { display: "block", width: "34px", padding: "4px 0", marginBottom: "4px" });
    var zoomOut = css(h("button", { type: "button", class: "secondary", "aria-label": "Zoom out", text: "\u2212", onclick: function () { self.zoomBy(-1); } }), { display: "block", width: "34px", padding: "4px 0" });
    var controls = css(h("div", null, zoomIn, zoomOut), { position: "absolute", left: "10px", top: "10px", zIndex: "3" });

    var credit = css(h("div", { class: "small" }, "\u00a9 ", h("a", { href: "https://www.openstreetmap.org/copyright", target: "_blank", rel: "noopener", text: "OpenStreetMap contributors" })), {
      position: "absolute", right: "0", bottom: "0", zIndex: "3", background: "rgba(255,255,255,0.85)", padding: "1px 6px", fontSize: "12px",
    });
    // The controls and credit must not start a drag.
    [controls, credit].forEach(function (c) { c.addEventListener("pointerdown", function (e) { e.stopPropagation(); }); });

    this.el.appendChild(this.tileLayer);
    this.el.appendChild(this.svg);
    this.el.appendChild(this.pinLayer);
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
    this.drawBoundaries();
    this.drawPins();
    if (this.opts.onMove) this.opts.onMove(this.centre());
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
      poly.addEventListener("click", function () { self.opts.onSelect(p); });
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

  MapView.prototype.setItems = function (items) {
    this.items.forEach(function (p) { if (p._pin) p._pin.remove(); });
    this.items = items;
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
    this.el.addEventListener("pointerdown", function (e) {
      if (e.button !== undefined && e.button !== 0 && e.pointerType === "mouse") return;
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
      if (!list().length) self.el.style.cursor = "grab";
    }
    this.el.addEventListener("pointerup", end);
    this.el.addEventListener("pointercancel", end);
    this.el.addEventListener("dblclick", function (e) {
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

  function legend(layerKey) {
    var layer = LAYERS[layerKey];
    return h("div", { class: "small" },
      layer.legend.map(function (row) {
        var dot = css(h("span", { "aria-hidden": "true" }), { display: "inline-block", width: "12px", height: "12px", borderRadius: "50%", background: row[0], marginRight: "5px", verticalAlign: "middle" });
        return css(h("span", null, dot, row[1]), { marginRight: "14px", whiteSpace: "nowrap", display: "inline-block" });
      }),
      css(h("span", { class: "muted" },
        css(h("span", { "aria-hidden": "true" }), { display: "inline-block", width: "12px", height: "12px", borderRadius: "50%", border: "2px dashed " + GREY, marginRight: "5px", verticalAlign: "middle", boxSizing: "border-box" }),
        "Position from postcode, not checked"), { whiteSpace: "nowrap", display: "inline-block" }));
  }

  function panelFor(p, data, opts) {
    if (!p) {
      return h("div", null,
        h("h2", { text: "Estate map" }),
        h("p", { class: "muted", text: "Click a pin or a field boundary to see the property." }),
        h("p", { class: "small muted", text: data.placed + " of " + data.properties.length + " properties are on the map." }));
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

  function mapPage() {
    A.show(h("h1", { text: "Estate map" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "mapdata"); }).then(function (data) {
      drawPage(data);
    }).catch(function (e) {
      A.show(h("h1", { text: "Estate map" }), h("p", { class: "error", text: e.message }));
    });
  }

  function drawPage(data) {
    var kinds = saved.kinds || Object.keys(KIND_LABELS).reduce(function (o, k) { o[k] = true; return o; }, {});
    saved.kinds = kinds;
    var selectedId = null;
    var byId = {};
    data.properties.forEach(function (p) { byId[p.id] = p; });
    data.placed = data.properties.filter(function (p) { return p.lat !== null; }).length;

    var panel = css(h("aside", { class: "panel", "aria-live": "polite" }), { flex: "0 0 290px", maxWidth: "100%", margin: "0" });
    var legendBox = h("div");

    function select(p) {
      selectedId = p ? p.id : null;
      panel.textContent = "";
      panel.appendChild(panelFor(p, data, { place: placeAtCentre }));
      view.redraw();
    }

    var view = new MapView({
      z: saved.z || data.zoom || 14,
      lat: saved.lat !== null ? saved.lat : data.centre.lat,
      lng: saved.lng !== null ? saved.lng : data.centre.lng,
      layer: function () { return saved.layer; },
      selected: function () { return selectedId; },
      isShown: function (p) { return kinds[p.kind] !== false; },
      onSelect: select,
      onDrop: move,
      onMove: function (c) { saved.z = c.z; saved.lat = c.lat; saved.lng = c.lng; },
    });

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

    // Controls above the map.
    var layerSelect = A.select("layer", Object.keys(LAYERS).map(function (k) { return [k, LAYERS[k].label]; }), saved.layer);
    layerSelect.addEventListener("change", function () {
      saved.layer = layerSelect.value;
      legendBox.textContent = "";
      legendBox.appendChild(legend(saved.layer));
      view.redraw();
    });
    legendBox.appendChild(legend(saved.layer));

    var kindInputs = {};
    var kindBoxes = Object.keys(KIND_LABELS).map(function (k) {
      var box = kindInputs[k] = h("input", { type: "checkbox", checked: kinds[k] !== false, onchange: function () { kinds[k] = box.checked; view.redraw(); } });
      return css(h("label", { class: "small" }, box, " " + KIND_LABELS[k]), { marginRight: "14px", whiteSpace: "nowrap", display: "inline-flex", gap: "4px", alignItems: "center" });
    });

    var listId = "estate-map-names";
    var search = h("input", { type: "search", placeholder: "Find a property or postcode", list: listId, "aria-label": "Find a property" });
    var names = h("datalist", { id: listId }, data.properties.map(function (p) { return h("option", { value: p.name }); }));
    function find() {
      var q = search.value.trim().toLowerCase();
      if (!q) return;
      var hit = data.properties.filter(function (p) { return p.name.toLowerCase() === q; })[0] ||
        data.properties.filter(function (p) { return p.name.toLowerCase().indexOf(q) >= 0 || String(p.postcode || "").toLowerCase().replace(/\s/g, "") === q.replace(/\s/g, ""); })[0];
      if (!hit) return A.toast("No property matches \u201c" + search.value.trim() + "\u201d.");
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
        mapPage();
      }).catch(function (e) {
        A.toast(e.message);
        geoBtn.disabled = false;
        geoBtn.textContent = "Find positions from postcodes";
      });
    } });

    var unplaced = data.properties.length - data.placed;
    A.show(
      h("div", { class: "bar" }, h("h1", { text: "Estate map" }), h("span", { class: "muted", text: data.placed + " of " + data.properties.length + " on the map" })),
      UI.tabs("map"),
      css(h("div", { class: "row" },
        A.field("Colour by", layerSelect),
        A.field("Find", h("span", null, search, names)),
        data.canPosition ? h("span", null, editBtn, " ", geoBtn) : null), { alignItems: "flex-end", gap: "12px", flexWrap: "wrap" }),
      h("div", null, kindBoxes),
      legendBox,
      editNote,
      !data.canPosition ? h("p", { class: "info-box", text: "The properties register has no position fields yet, so pins can't be placed." }) : null,
      unplaced && data.canPosition
        ? h("p", { class: "small muted", text: unplaced + " not on the map yet. " + (missingPostcodes ? "Use \u201cFind positions from postcodes\u201d, or find one by name and put it in place." : "Find one by name and put it in place.") })
        : null,
      css(h("div", null, css(h("div", null, view.el), { flex: "1 1 420px", minWidth: "0" }), panel), { display: "flex", gap: "16px", flexWrap: "wrap", alignItems: "flex-start", marginTop: "10px" }));

    select(null);
    view.setItems(data.properties);
    // First visit: fit the pins. Later visits keep where you were.
    if (saved.z === null || saved.lat === null) {
      var pts = data.properties.filter(function (p) { return p.lat !== null; }).map(function (p) { return [p.lat, p.lng]; });
      data.properties.forEach(function (p) { (p.boundary || []).forEach(function (b) { pts.push(b); }); });
      // Fit the estate, not every pin: a house let elsewhere (miles away) would
      // otherwise zoom the map out to half of Lancashire. Keep points within
      // 10 km of the middle (median) position; search still finds the rest.
      var mid = [median(pts.map(function (q) { return q[0]; })), median(pts.map(function (q) { return q[1]; }))];
      var near = pts.filter(function (q) { return Math.abs(q[0] - mid[0]) < 0.09 && Math.abs(q[1] - mid[1]) < 0.15; });
      if (near.length) view.fit(near);
    }
    view.redraw();
  }

  function median(xs) {
    var s = xs.slice().sort(function (a, b) { return a - b; });
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  }

  A.page("map", mapPage);
  UI.extraTabs.push(["#/map", "Map", "map"]);
})();
