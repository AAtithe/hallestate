// Land and woodland screens: the #/land overview (hectares by use, holding,
// woodland compartment, grant and designation, with links to the map), the
// boundary import, the parcel record page (an outline of the boundary and an
// area check), a Land panel on tenancy, property and grant pages, and the
// overview card. The map itself is in estate-map.js.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;
  var SVG = "http://www.w3.org/2000/svg";

  var USE_LABELS = {
    woodland: "Woodland", pasture: "Pasture", meadow: "Meadow", arable: "Arable", "moss-wetland": "Moss and wetland",
    scrub: "Scrub", orchard: "Orchard", "yard-buildings": "Yard and buildings", water: "Water", track: "Track", other: "Other",
  };
  var MGMT_LABELS = {
    "high-forest": "High forest", coppice: "Coppice", "coppice-with-standards": "Coppice with standards", "wood-pasture": "Wood pasture",
    "minimum-intervention": "Minimum intervention", plantation: "Plantation", other: "Other",
  };

  function css(el, styles) {
    Object.keys(styles).forEach(function (k) { el.style[k] = styles[k]; });
    return el;
  }
  function ha(n) {
    return (Number(n) || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " ha";
  }
  function link(reg, id, text) {
    return h("a", { href: "#/reg/" + reg + "/" + encodeURIComponent(id), text: text });
  }
  function mapLink(path, text) {
    return h("a", { href: "#/map/" + path, text: text || "Map" });
  }
  function table(head, rows, numeric) {
    if (!rows.length) return h("p", { class: "small muted", text: "None recorded yet." });
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, head.map(function (t, i) { return h("th", { class: numeric && numeric.indexOf(i) >= 0 ? "num" : null, text: t }); }))),
      h("tbody", null, rows.map(function (r) {
        return h("tr", null, r.map(function (c, i) { return h("td", { class: numeric && numeric.indexOf(i) >= 0 ? "num" : null }, c); }));
      }))));
  }

  // ------------------------------------------------------------------------
  // The #/land page
  // ------------------------------------------------------------------------

  function landPage() {
    A.show(h("h1", { text: "Land and woodland" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "landsummary"); }).then(draw).catch(function (e) {
      A.show(h("h1", { text: "Land and woodland" }), h("p", { class: "error", text: e.message }));
    });
  }

  function draw(s) {
    var total = s.hectares || 0;
    var share = function (x) { return total ? Math.round((x / total) * 100) + "%" : "-"; };
    var hold = s.holding;
    A.show(
      h("div", { class: "bar" }, h("h1", { text: "Land and woodland" }), h("div", null,
        h("a", { class: "button", href: "#/map/landuse", text: "Open the map" }), " ",
        h("a", { class: "button secondary", href: "#/reg/parcels", text: "All parcels" }), " ",
        h("a", { class: "button secondary", href: "#/reg/parcels/new", text: "Add a parcel" }))),
      UI.tabs("land"),
      h("p", { class: "muted", text: "Every field, wood, moss and yard on the estate: who farms it, what it is, what grants pay on it and what protects it. Areas are measured from the boundaries where there is one, otherwise the stated figure." }),
      h("div", { class: "stats" },
        A.stat(ha(total), s.parcels + " parcels"),
        A.stat(ha(s.woodland.hectares), "woodland"),
        A.stat(ha(hold.let.hectares), "let"),
        A.stat(ha(hold.inHand.hectares), "in hand"),
        A.stat(hold.notRecorded.parcels, "parcels with no holding recorded", true),
        A.stat(s.parcels - s.mapped, "without a boundary", true)),

      s.obligations.length ? h("section", { class: "panel" }, h("h2", { text: "Needs doing" }), UI.calendarTable(s.obligations)) : null,

      h("section", { class: "panel" },
        h("div", { class: "bar" }, h("h2", { text: "By land use" }), mapLink("landuse", "Land use map")),
        table(["Use", "Parcels", "Hectares", "Share", ""], s.byUse.map(function (u) {
          return [u.label, String(u.parcels), ha(u.hectares), share(u.hectares), mapLink("landuse/use/" + encodeURIComponent(u.landUse || "none"), "Map")];
        }), [1, 2, 3])),

      h("section", { class: "panel" },
        h("div", { class: "bar" }, h("h2", { text: "By holding" }), mapLink("holdings", "Holdings map")),
        h("p", { class: "small muted", text: "Rent per hectare is the whole rent over the land only, so a farm let with its house and buildings reads high. It is a guide for comparing holdings, not a valuation." }),
        table(["Tenant", "Property", "Parcels", "Hectares", "Rent a year", "Rent per ha", ""], s.byTenancy.map(function (t) {
          return [
            [link("tenancies", t.tenancy, t.tenant), t.live ? null : h("span", { class: "pill declined", text: "Ended" })],
            t.property ? link("properties", t.property, t.propertyName || t.property) : "-",
            String(t.parcels), ha(t.hectares),
            t.rent ? A.money(t.rent) : "-",
            t.rentPerHa ? A.money(t.rentPerHa) : "-",
            mapLink("holdings/tenancies/" + encodeURIComponent(t.tenancy)),
          ];
        }).concat([
          ["In hand", "", String(hold.inHand.parcels), ha(hold.inHand.hectares), "", "", mapLink("holdings/holding/in-hand")],
          ["Not recorded", "", String(hold.notRecorded.parcels), ha(hold.notRecorded.hectares), "", "", mapLink("holdings/holding/unknown")],
        ]).filter(function (r) { return r[2] !== "0"; }), [2, 3, 4, 5])),

      h("section", { class: "panel" },
        h("div", { class: "bar" }, h("h2", { text: "Woodland" }), mapLink("woodland", "Woodland map")),
        h("p", { class: "small", text: ha(s.woodland.hectares) + " of woodland, counting parcels with a compartment or management recorded." }),
        h("h3", { text: "By management" }),
        table(["Management", "Parcels", "Hectares"], s.woodland.byManagement.map(function (m) { return [m.label, String(m.parcels), ha(m.hectares)]; }), [1, 2]),
        h("h3", { text: "Compartments" }),
        table(["Compartment", "Hectares", "Management", "Species", "Planted", "Designations", ""], s.woodland.compartments.map(function (c) {
          return [c.compartment, ha(c.hectares), c.management || "-", c.species || "-", c.plantingYear || "-", c.designations.join(", ") || "-",
            mapLink("woodland/parcels/" + encodeURIComponent(c.parcels[0]))];
        }), [1])),

      h("section", { class: "panel" },
        h("div", { class: "bar" }, h("h2", { text: "Under grant agreements" }), mapLink("grants", "Grants map")),
        table(["Agreement", "Status", "Ends", "Parcels", "Hectares", ""], s.byGrant.map(function (g) {
          return [link("grants", g.grant, g.title), g.status ? A.cap(g.status) : "-", g.ends ? A.date(g.ends) : "-", String(g.parcels), ha(g.hectares),
            mapLink("grants/grants/" + encodeURIComponent(g.grant))];
        }), [3, 4])),

      h("section", { class: "panel" },
        h("h2", { text: "Designations" }),
        table(["Designation", "Parcels", "Hectares"], s.designations.map(function (d) { return [d.designation, String(d.parcels), ha(d.hectares)]; }), [1, 2])),

      importPanel());
  }

  // ------------------------------------------------------------------------
  // Boundary import
  // ------------------------------------------------------------------------

  var MAX_CHARS = 3 * 1024 * 1024;
  // Base64 grows a file by a third, and the request limit is on the encoded size.
  var MAX_SHAPE_BYTES = Math.floor((MAX_CHARS * 3) / 4) - 1024;
  var MAPPED = [["nameField", "Name from"], ["parcelIdField", "RPA parcel id from"], ["landUseField", "Land use from"], ["compartmentField", "Compartment from"], ["holdingField", "Holding from"]];
  var MATCH_LABELS = { exact: "Matched", likely: "Likely match", "in-hand": "In hand", none: "Not matched" };
  var MATCH_PILLS = { exact: "confirmed", likely: "requested", "in-hand": "confirmed", none: "declined" };

  // Bytes to base64 a slice at a time: one String.fromCharCode over a whole
  // file overflows the stack, and the slices are a multiple of three bytes
  // so their base64 joins without padding in the middle.
  function toBase64(buffer) {
    var bytes = new Uint8Array(buffer);
    var out = [];
    var CHUNK = 3 * 8192;
    for (var i = 0; i < bytes.length; i += CHUNK) {
      out.push(btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))));
    }
    return out.join("");
  }

  function readBuffer(f) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = function () { reject(new Error("The file " + f.name + " could not be read.")); };
      reader.readAsArrayBuffer(f);
    });
  }

  function matchPill(q) {
    if (!q) return h("span", { class: "muted", text: "-" });
    return h("span", { class: "pill " + (MATCH_PILLS[q] || ""), text: MATCH_LABELS[q] || q });
  }

  function importPanel() {
    var text = h("textarea", { rows: "6", placeholder: "Paste GeoJSON or KML here, or choose a file" });
    css(text, { width: "100%", fontFamily: "monospace", fontSize: "12px" });
    var file = h("input", { type: "file", multiple: true, accept: ".zip,.shp,.dbf,.prj,.cpg,.geojson,.json,.kml,application/zip,application/geo+json,application/vnd.google-earth.kml+xml" });
    var format = A.select("format", [["", "Work it out"], ["geojson", "GeoJSON"], ["kml", "KML"], ["shapefile", "Shapefile"]], "");
    var layer = A.select("layer", [["", "Largest polygon layer"]], "");
    var layerField = A.field("Layer", layer);
    layerField.hidden = true;
    var toConfirm = h("input", { type: "checkbox", name: "toConfirm" });
    var selects = {};
    var mapRow = h("div", { class: "row" }, MAPPED.map(function (m) {
      selects[m[0]] = A.select(m[0], [["auto", "Detect"]], "auto");
      return A.field(m[1], selects[m[0]]);
    }));
    var shapeNote = h("p", { class: "small", hidden: true });
    var out = h("div");
    var err = A.errorLine();
    var commitBtn = h("button", { type: "button", text: "Import", disabled: true });
    var checkBtn = h("button", { type: "button", class: "secondary", text: "Check the file" });
    // A chosen shapefile: { dataBase64 } for a zip or lone .shp, or { files }
    // for loose .shp, .dbf and .prj files chosen together.
    var shape = null;

    function clearShape() {
      shape = null;
      shapeNote.hidden = true;
      text.disabled = false;
      layer.value = "";
      layerField.hidden = true;
    }

    file.addEventListener("change", function () {
      var list = Array.prototype.slice.call(file.files || []);
      if (!list.length) return;
      A.setError(err, "");
      commitBtn.disabled = true;
      var isShape = list.some(function (f) { return /\.(zip|shp|dbf|prj|cpg)$/i.test(f.name); });
      if (!isShape) {
        clearShape();
        var f = list[0];
        if (f.size > MAX_CHARS) return A.setError(err, "That file is over 3 MB. Split it or simplify it in QGIS first.");
        var reader = new FileReader();
        reader.onload = function () {
          text.value = String(reader.result || "");
          if (/\.kml$/i.test(f.name)) format.value = "kml";
          else if (/\.(geo)?json$/i.test(f.name)) format.value = "geojson";
          run(false);
        };
        reader.readAsText(f);
        return;
      }
      var total = list.reduce(function (s, f) { return s + f.size; }, 0);
      if (total > MAX_SHAPE_BYTES) return A.setError(err, "That is over 2.2 MB, too big to send in one go. Zip only the layer you need, or simplify it in QGIS (Vector, Geometry tools, Simplify) first.");
      if (list.length > 1 && !list.some(function (f) { return /\.shp$/i.test(f.name); }) && !list.some(function (f) { return /\.zip$/i.test(f.name); })) {
        return A.setError(err, "Choose the .shp file too, with its .dbf and .prj, or a zip of them.");
      }
      Promise.all(list.map(function (f) {
        return readBuffer(f).then(function (buf) { return { name: f.name, dataBase64: toBase64(buf) }; });
      })).then(function (files) {
        shape = files.length === 1 ? { dataBase64: files[0].dataBase64 } : { files: files };
        format.value = "shapefile";
        text.value = "";
        text.disabled = true;
        shapeNote.textContent = "Shapefile chosen: " + list.map(function (f) { return f.name; }).join(", ") + ".";
        shapeNote.hidden = false;
        run(false);
      }).catch(function (e) { A.setError(err, e.message); });
    });
    text.addEventListener("input", function () { commitBtn.disabled = true; });
    [format, layer, toConfirm].concat(MAPPED.map(function (m) { return selects[m[0]]; })).forEach(function (el) {
      el.addEventListener("change", function () { commitBtn.disabled = true; });
    });

    function body(commit) {
      var b = { commit: commit };
      if (shape && format.value === "shapefile") {
        Object.keys(shape).forEach(function (k) { b[k] = shape[k]; });
        b.format = "shapefile";
        if (layer.value) b.layer = layer.value;
      } else {
        b.text = text.value;
        if (format.value && format.value !== "shapefile") b.format = format.value;
      }
      if (toConfirm.checked) b.toConfirm = true;
      MAPPED.forEach(function (m) {
        var v = selects[m[0]].value;
        if (v === "none") b[m[0]] = "";
        else if (v !== "auto") b[m[0]] = v;
      });
      return b;
    }

    // After a dry run, the attribute names in the file fill the field choices.
    function fillSelects(fields, mapping) {
      var auto = { nameField: mapping.name, parcelIdField: mapping.parcelId, landUseField: mapping.landUse, compartmentField: mapping.compartment, holdingField: mapping.holding };
      MAPPED.forEach(function (m) {
        var sel = selects[m[0]], cur = sel.value;
        sel.textContent = "";
        [["auto", "Detect" + (auto[m[0]] ? " (" + auto[m[0]] + ")" : " (none found)")], ["none", "Leave blank"]].concat(fields.map(function (f) { return [f, f]; })).forEach(function (o) {
          var opt = h("option", { value: o[0], text: o[1] });
          if (o[0] === cur) opt.selected = true;
          sel.appendChild(opt);
        });
      });
    }

    // The layers of a zipped shapefile, when it has more than one.
    function fillLayers(r) {
      if (!r.layers || r.layers.length < 2) { layerField.hidden = true; return; }
      var cur = layer.value || r.layer;
      layer.textContent = "";
      r.layers.forEach(function (l) {
        var opt = h("option", { value: l.name, text: l.name + ", " + l.shapes + " " + (l.polygons ? "shapes" : l.type) });
        if (l.name === cur) opt.selected = true;
        layer.appendChild(opt);
      });
      layerField.hidden = false;
    }

    function run(commit) {
      A.setError(err, "");
      var isShape = shape && format.value === "shapefile";
      if (!isShape && format.value === "shapefile") return A.setError(err, "Choose the zipped shapefile first.");
      if (!isShape && !text.value.trim()) return A.setError(err, "Paste or choose a file first.");
      if (!isShape && text.value.length > MAX_CHARS) return A.setError(err, "That is over 3 MB. Split it or simplify it in QGIS first.");
      checkBtn.disabled = commitBtn.disabled = true;
      out.textContent = commit ? "Importing…" : "Checking…";
      A.api("POST", "landimport", null, body(commit)).then(function (r) {
        fillSelects(r.fields || [], r.mapping || {});
        fillLayers(r);
        out.textContent = "";
        A.append(out, result(r));
        checkBtn.disabled = false;
        commitBtn.disabled = r.committed || !(r.create + r.update);
        if (r.committed) A.toast(r.saved + " parcels saved.");
      }).catch(function (e) {
        out.textContent = "";
        A.setError(err, e.message);
        checkBtn.disabled = false;
      });
    }
    checkBtn.addEventListener("click", function () { run(false); });
    commitBtn.addEventListener("click", function () { run(true); });
    format.addEventListener("change", function () { if (format.value !== "shapefile") clearShape(); });

    return h("section", { class: "panel", id: "land-import" },
      h("h2", { text: "Load boundaries" }),
      h("p", { class: "small", text: "Load many parcels at once from a GIS file. Parcels with an RPA parcel id already in the register have their boundary updated; the rest are added. Check the file first: nothing is saved until you press Import." }),
      h("ul", { class: "small" },
        h("li", { text: "Shapefile: zip the layer's .shp, .dbf and .prj files together and choose the zip (or choose the three files at once). British National Grid is converted." }),
        h("li", { text: "QGIS: right-click the layer, Export, Save Features As, format GeoJSON. WGS 84 (EPSG:4326) is best; British National Grid (EPSG:27700) is converted." }),
        h("li", { text: "Rural Payments: download the land parcels for the SBI as GeoJSON. SHEET_ID and PARCEL_ID become the parcel id, AREA_HA the stated area." }),
        h("li", { text: "Google Earth, PT Mapper or Avenza: export the shapes as KML (not KMZ). Each placemark becomes a parcel, named from its name." }),
        h("li", { text: "A tenant, holding or legend attribute links each shape to its tenancy, by tenant or property name. Fields and Woodlands mark land in hand. The label is kept on the parcel either way." })),
      A.field("File", file), shapeNote, h("br"),
      A.field("Or paste", text),
      h("div", { class: "row" }, A.field("Format", format), layerField),
      mapRow,
      h("p", null, h("label", null, toConfirm, " Mark all to confirm")),
      h("p", null, checkBtn, " ", commitBtn),
      err, out);
  }

  function result(r) {
    var head = r.committed
      ? r.saved + " parcels saved (" + r.create + " new, " + r.update + " updated)."
      : r.features + " features found: " + r.create + " to add, " + r.update + " to update" + (r.skipped ? ", " + r.skipped + " skipped" : "") + ". " + ha(r.hectares) + " in all.";
    var m = r.matched || {};
    var labelled = (m.exact || 0) + (m.likely || 0) + (m.inHand || 0) + (m.none || 0);
    var matchLine = labelled
      ? "Holdings from " + r.mapping.holding + ": " + ((m.exact || 0) + (m.likely || 0)) + " parcels matched to a tenancy (" + (m.likely || 0) + " likely), " + (m.inHand || 0) + " in hand, " + (m.none || 0) + " not matched" + (m.noLabel ? ", " + m.noLabel + " with no label" : "") + ". Unmatched labels are kept on the parcel; link them by hand."
      : "No holding attribute found, so no tenancies are linked. Choose one under Holding from if the file has it.";
    var holdings = r.holdings || [];
    return h("div", null,
      h("p", { class: r.committed ? "info-box" : null, text: head }),
      h("p", { class: "small muted", text: "Format " + (r.format === "shapefile" ? "shapefile" + (r.layer ? ", layer " + r.layer : "") : r.format.toUpperCase()) + ". Coordinates: " + r.projectionLabel + "." + (r.fields.length ? " Attributes: " + r.fields.join(", ") + "." : "") }),
      r.notes && r.notes.length ? h("ul", { class: "small" }, r.notes.map(function (n) { return h("li", { text: n }); })) : null,
      h("p", { class: "small", text: matchLine + (r.toConfirm ? " " + r.toConfirm + " marked to confirm." : "") }),
      r.errors.length ? h("div", { class: "alert-box" }, h("ul", null, r.errors.slice(0, 30).map(function (e) { return h("li", { text: e.error }); })),
        r.errors.length > 30 ? h("p", { class: "small", text: "And " + (r.errors.length - 30) + " more." }) : null) : null,
      r.committed ? h("p", null, h("a", { href: "#/map/holdings", text: "See them on the map" }), " or ", h("a", { href: "#/land", text: "refresh the land totals", onclick: function (e) { e.preventDefault(); landPage(); } }), ".") : null,
      !r.committed && holdings.length ? h("div", null,
        h("h3", { text: "Holdings in the file" }),
        table(["Label", "Parcels", "Hectares", "Match", "Tenancy"], holdings.map(function (x) {
          return [x.holding, String(x.parcels), ha(x.hectares), matchPill(x.match),
            x.tenancy ? link("tenancies", x.tenancy, x.tenant || x.tenancy) : (x.note || "-")];
        }), [1, 2])) : null,
      !r.committed && r.preview.length ? h("div", null,
        h("h3", { text: "First " + r.preview.length + " parcels" }),
        table(["", "Name", "Parcel id", "Use", "Holding", "Match", "Measured", "Stated"], r.preview.map(function (p) {
          var off = p.hectaresStated && Math.abs(p.areaHa - p.hectaresStated) / p.hectaresStated > 0.05;
          return [p.action === "update" ? "Update" : "Add", p.name, p.parcelId || "-", USE_LABELS[p.landUse] || "-",
            p.holding ? [p.holding, p.tenant ? h("span", { class: "small muted", text: " (" + p.tenant + ")" }) : null] : "-",
            matchPill(p.match),
            ha(p.areaHa), p.hectaresStated ? [ha(p.hectaresStated), off ? h("span", { class: "pill declined", text: "differs" }) : null] : "-"];
        }), [6, 7])) : null);
  }

  // ------------------------------------------------------------------------
  // Parcel record page
  // ------------------------------------------------------------------------

  function parseGeometry(text) {
    try {
      var g = JSON.parse(text);
      if (g && g.type === "Feature") g = g.geometry;
      if (!g || (g.type !== "Polygon" && g.type !== "MultiPolygon")) return null;
      return g.type === "Polygon" ? [g.coordinates] : g.coordinates;
    } catch (e) {
      return null;
    }
  }

  // A plain outline of the boundary: no tiles, so it loads at once and
  // prints. Longitude is squeezed by cos(latitude) so the shape is true.
  function outline(polys) {
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    polys.forEach(function (rings) { rings.forEach(function (ring) { ring.forEach(function (pt) {
      minX = Math.min(minX, pt[0]); maxX = Math.max(maxX, pt[0]); minY = Math.min(minY, pt[1]); maxY = Math.max(maxY, pt[1]);
    }); }); });
    var k = Math.cos((((minY + maxY) / 2) * Math.PI) / 180);
    var w = Math.max((maxX - minX) * k, 1e-6), hgt = Math.max(maxY - minY, 1e-6);
    var pad = Math.max(w, hgt) * 0.06;
    var d = "";
    polys.forEach(function (rings) { rings.forEach(function (ring) {
      d += "M" + ring.map(function (pt) { return ((pt[0] - minX) * k).toFixed(7) + "," + (maxY - pt[1]).toFixed(7); }).join("L") + "Z";
    }); });
    var svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", [-pad, -pad, w + 2 * pad, hgt + 2 * pad].join(" "));
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Outline of the parcel boundary");
    css(svg, { width: "100%", height: "220px", background: "#FAF9F7", border: "1px solid #E7E3DD", borderRadius: "0" });
    var path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", "#5E7A52");
    path.setAttribute("fill-opacity", "0.35");
    path.setAttribute("fill-rule", "evenodd");
    path.setAttribute("stroke", "#3F5A3A");
    path.setAttribute("stroke-width", "2");
    path.setAttribute("vector-effect", "non-scaling-stroke");
    svg.appendChild(path);
    var metres = Math.round(w * 111320);
    return h("div", null, svg, h("p", { class: "small muted", text: "North at the top. About " + metres.toLocaleString("en-GB") + " m across." }));
  }

  function areaCheck(rec) {
    if (rec.areaHa === null || rec.areaHa === undefined) {
      return h("p", { class: "small", text: rec.hectaresStated ? "Stated " + ha(rec.hectaresStated) + ". No boundary to measure yet." : "No boundary or stated area yet." });
    }
    if (!rec.hectaresStated) return h("p", { class: "small", text: "Measured from the boundary: " + ha(rec.areaHa) + ". Add the RPA or plan figure to compare." });
    var diff = (rec.areaHa - rec.hectaresStated) / rec.hectaresStated;
    var ok = Math.abs(diff) <= 0.05;
    return h("p", { class: "small" }, "Measured " + ha(rec.areaHa) + ", stated " + ha(rec.hectaresStated) + ": ",
      h("span", { class: "pill " + (ok ? "confirmed" : "declined"), text: (diff >= 0 ? "+" : "") + Math.round(diff * 1000) / 10 + "%" }),
      ok ? " within 5%." : " more than 5% apart. Check the boundary.");
  }

  UI.detail.parcels = function (rec, related) {
    var polys = rec.geometry ? parseGeometry(rec.geometry) : null;
    var rel = related || {};
    return h("div", null,
      h("section", { class: "panel" },
        h("div", { class: "bar" }, h("h3", { text: "Boundary" }), h("a", { href: "#/map/landuse/parcels/" + encodeURIComponent(rec.id), text: polys ? "Show on the map" : "Draw it on the map" })),
        polys ? outline(polys) : h("p", { class: "small muted", text: "No boundary yet. Draw it on the map, paste GeoJSON in Edit, or load a file on the Land page." }),
        areaCheck(rec)),
      h("section", { class: "panel" },
        h("h3", { text: "Holding" }),
        rel.tenancy
          ? h("p", null, link("tenancies", rel.tenancy.id, rel.tenancy.tenant), rel.tenancy.rent ? ", " + A.money(rel.tenancy.rent) + " a year for the whole tenancy" : "", rel.tenancy.live ? "" : ". This tenancy has ended.")
          : h("p", { class: "small", text: rec.inHand ? "In hand." : "No tenancy linked and not marked in hand." }),
        rel.property ? h("p", { class: "small" }, "Property: ", link("properties", rel.property.id, rel.property.name)) : null,
        h("h3", { text: "Grant agreements" }),
        rel.grants && rel.grants.length
          ? h("ul", null, rel.grants.map(function (g) { return h("li", null, link("grants", g.id, g.title), g.ends ? ", ends " + A.date(g.ends) : ""); }))
          : h("p", { class: "small muted", text: "None." })));
  };

  // Link a grant from a list, rather than typing its id into the form.
  UI.actions.parcels = function (rec, reload) {
    var sel = h("select", null, h("option", { value: "", text: "Choose an agreement" }));
    A.api("GET", "list", { reg: "grants" }).then(function (r) {
      r.records.forEach(function (g) {
        if ((rec.grants || []).indexOf(g.id) < 0) sel.appendChild(h("option", { value: g.id, text: g._title + (g.status ? " (" + g.status + ")" : "") }));
      });
    }).catch(function () {});
    var add = h("button", { type: "button", class: "secondary", text: "Link", onclick: function () {
      if (!sel.value) return;
      A.api("PATCH", "item", { reg: "parcels", id: rec.id }, { grants: (rec.grants || []).concat([sel.value]) }).then(function () { A.toast("Linked."); reload(); }).catch(function (e) { A.toast(e.message); });
    } });
    return h("section", { class: "panel" },
      h("h3", { text: "Land" }),
      h("p", null, h("a", { class: "button secondary", href: "#/map/landuse/parcels/" + encodeURIComponent(rec.id), text: "Show on the map" })),
      A.field("Link a grant agreement", sel), " ", add,
      rec.tenancy ? h("p", { class: "small" }, h("a", { href: "#/map/holdings/tenancies/" + encodeURIComponent(rec.tenancy), text: "Show the whole holding on the map" })) : null);
  };

  UI.listFilters.parcels = [
    { key: "landUse", label: "Land use", options: Object.keys(USE_LABELS).map(function (k) { return [k, USE_LABELS[k]]; }) },
    { key: "management", label: "Woodland management", options: Object.keys(MGMT_LABELS).map(function (k) { return [k, MGMT_LABELS[k]]; }) },
    { key: "inHand", label: "In hand", options: [["true", "In hand"], ["false", "Not in hand"]] },
  ];

  // ------------------------------------------------------------------------
  // Land panel on tenancy, property and grant pages
  // ------------------------------------------------------------------------

  var MAP_FOR = {
    tenancies: function (id) { return "holdings/tenancies/" + encodeURIComponent(id); },
    grants: function (id) { return "grants/grants/" + encodeURIComponent(id); },
    properties: function (id) { return "landuse/properties/" + encodeURIComponent(id); },
  };

  // Shown when land is linked, and always where land is expected (farm and
  // land properties, farm tenancies and licences, grants), so a gap is seen.
  function expectsLand(regName, rec) {
    if (regName === "grants") return true;
    if (regName === "properties") return ["farm", "land", "sporting"].indexOf(rec.kind) >= 0;
    return ["fbt", "ahah-1986", "licence"].indexOf(rec.tenancyType) >= 0;
  }

  UI.recordPanels.push(function (r, rec) {
    if (!MAP_FOR[r.name] || !UI.reg("parcels")) return null;
    var section = h("section", { class: "panel", hidden: true }, h("h3", { text: "Land" }));
    A.api("GET", "landfor", { reg: r.name, id: rec.id }).then(function (res) {
      if (!res.parcels.length && !expectsLand(r.name, rec)) return;
      section.hidden = false;
      var preset = r.name === "tenancies" ? { tenancy: rec.id } : r.name === "properties" ? { property: rec.id } : {};
      if (!res.parcels.length) {
        A.append(section, [h("p", { class: "small muted", text: "No land parcels linked yet." }),
          r.name === "grants" ? h("p", { class: "small", text: "Link parcels from each parcel's page." }) : UI.addLink("parcels", "Add a parcel", preset)]);
        return;
      }
      A.append(section, [
        h("p", null, h("b", { text: ha(res.hectares) }), " in " + res.parcels.length + " parcel" + (res.parcels.length === 1 ? "" : "s") + "."),
        h("ul", { class: "small" }, res.parcels.map(function (p) {
          return h("li", null, link("parcels", p.id, p.name), (p.parcelId ? " (" + p.parcelId + ")" : "") + ", " + ha(p.hectares) + (p.landUse ? ", " + (USE_LABELS[p.landUse] || p.landUse).toLowerCase() : "") + (p.mapped ? "" : ", no boundary"));
        })),
        h("p", null, h("a", { class: "button secondary", href: "#/map/" + MAP_FOR[r.name](rec.id), text: "Show on map" }), " ",
          r.name !== "grants" ? UI.addLink("parcels", "Add a parcel", preset) : null),
      ]);
    }).catch(function () {});
    return section;
  });

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.land = function (s) {
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/land", text: "Land and woodland" })),
      h("div", { class: "stats" },
        A.stat(ha(s.hectares), s.parcels + " parcels"),
        A.stat(ha(s.woodlandHa), "woodland"),
        A.stat(ha(s.letHa), "let in " + s.holdings + " holdings"),
        A.stat(ha(s.inHandHa), "in hand")),
      h("p", { class: "small" }, s.mapped + " of " + s.parcels + " parcels have a boundary. ", h("a", { href: "#/map/landuse", text: "Map" }), "."),
      s.endedTenancyParcels ? h("p", { class: "small error", text: s.endedTenancyParcels + " parcels are still linked to an ended tenancy." }) : null,
      s.due.length ? h("ul", { class: "small" }, s.due.map(function (o) {
        return h("li", null, A.date(o.date) + ": ", o.ref ? link(o.ref.reg, o.ref.id, o.title) : o.title, o.note ? ", " + o.note : "");
      })) : null,
      s.toConfirm ? h("p", { class: "small muted", text: s.toConfirm + " to confirm." }) : null);
  };

  A.page("land", landPage);
  UI.extraTabs.push(["#/land", "Land and woodland", "land"]);
})();
