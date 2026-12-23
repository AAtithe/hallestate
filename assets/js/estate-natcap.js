// Natural capital screens: the overview card (also the board pack section),
// the natural capital page (#/natcap) with the ten-year income table, cliff
// edges, replacement planning and parcels per scheme, the rates page
// (#/natcaprates) where every planning rate is set with its source and date,
// and panels on the carbon, BNG, scheme option, timber, grant and parcel
// record pages.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var LINES = [["carbon", "Carbon", "#4E6B51"], ["bng", "BNG", "#4F7A7A"], ["schemes", "Schemes", "#B39A4E"], ["timber", "Timber", "#6E5A48"]];
  var KIND_LABELS = { carbon: "Carbon", bng: "Biodiversity net gain", schemes: "Scheme agreement", timber: "Timber" };
  var ESTIMATE_NOTE = "Estimate. Planning figures at the rates on the rates page, to be confirmed. They are not market prices.";

  function link(reg, id, text) {
    return h("a", { href: "#/reg/" + reg + "/" + encodeURIComponent(id), text: text || id });
  }
  function ha(n) {
    return (Math.round((n || 0) * 100) / 100) + " ha";
  }
  function plural(n, one, many) {
    return n + " " + (n === 1 ? one : many || one + "s");
  }
  function table(heads, rows, numeric) {
    numeric = numeric || [];
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, heads.map(function (t, i) { return h("th", { class: numeric.indexOf(i) >= 0 ? "num" : null, text: t }); }))),
      h("tbody", null, rows)));
  }
  function td(text, num) {
    return h("td", { class: num ? "num" : null, text: text === null || text === undefined || text === "" ? "-" : String(text) });
  }
  function estimatePill() {
    return h("span", { class: "pill requested", text: "Estimate" });
  }
  function ratesLine(confirmed, total) {
    return h("p", { class: "small" + (confirmed < total ? "" : " muted") },
      confirmed + " of " + total + " planning rates confirmed with a source and date. ",
      h("a", { href: "#/natcaprates", text: "Rates and sources" }));
  }

  // ------------------------------------------------------------------------
  // Overview card and board pack section
  // ------------------------------------------------------------------------

  UI.cards.natcap = function (s) {
    var edges = s.cliffEdges || [];
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/natcap", text: "Natural capital" }), " ", estimatePill()),
      h("div", { class: "stats" },
        A.stat(A.money(s.thisYear), "in " + s.year),
        A.stat(A.money(s.tenYears), "over ten years"),
        A.stat(s.reconciliationProblems, "agreements not adding up", true),
        A.stat(s.comingOutParcels, "parcels coming out of agreement", true)),
      h("p", { class: "small" }, LINES.map(function (l) { return l[1] + " " + A.money(s.byLine[l[0]]); }).join(". ") + "."),
      edges.length ? [h("p", { class: "small", text: "Ending in the next two years:" }), h("ul", { class: "small" }, edges.map(function (e) {
        return h("li", null, link("grants", e.grant, e.title), ", " + A.date(e.date) + ", " + A.money(e.annual) + " a year" + (e.followedOn ? ", followed on." : ". Nothing follows on yet."));
      }))] : null,
      s.missingRates && s.missingRates.length ? h("p", { class: "small error", text: "Rates not set: " + s.missingRates.join(", ") + "." }) : null,
      h("p", { class: "small muted", text: s.ratesConfirmed + " of " + s.ratesTotal + " rates confirmed. Planning figures, not market prices." }));
  };

  // ------------------------------------------------------------------------
  // The natural capital page
  // ------------------------------------------------------------------------

  function incomeBar(y, max) {
    var wrap = h("div", { title: A.money(y.total) });
    wrap.style.display = "flex";
    wrap.style.height = "1.1em";
    wrap.style.minWidth = "12em";
    wrap.style.borderRadius = "3px";
    wrap.style.overflow = "hidden";
    LINES.forEach(function (l) {
      if (!y[l[0]] || y[l[0]] < 0) return;
      var seg = h("div", { title: l[1] + ": " + A.money(y[l[0]]) });
      seg.style.width = (100 * y[l[0]] / max).toFixed(2) + "%";
      seg.style.background = l[2];
      wrap.appendChild(seg);
    });
    return wrap;
  }

  function key() {
    return h("p", { class: "small muted" }, LINES.map(function (l) {
      var sw = h("span", { text: " " });
      sw.style.display = "inline-block";
      sw.style.width = "0.8em";
      sw.style.height = "0.8em";
      sw.style.background = l[2];
      sw.style.marginRight = "0.3em";
      return h("span", null, sw, l[1] + "   ");
    }), "Click a year for the items behind it.");
  }

  function incomeTable(years) {
    var max = years.reduce(function (m, y) { return Math.max(m, y.total); }, 0) || 1;
    var heads = ["Year"].concat(LINES.map(function (l) { return l[1]; }), ["Total", "of which estimate", ""]);
    var rows = years.map(function (y) {
      var detail = h("tr", { hidden: true }, h("td", { colspan: String(heads.length) }, y.items.length ? h("ul", { class: "small" }, y.items.map(function (i) {
        return h("li", null, link(i.reg, i.id, i.title), ": " + A.money(i.amount) + ", " + i.note + (i.estimate ? " (estimate)" : " (recorded)"));
      })) : h("p", { class: "small muted", text: "Nothing this year." })));
      var row = h("tr", { class: "click", onclick: function () { detail.hidden = !detail.hidden; } },
        td(y.year),
        LINES.map(function (l) { return td(A.money(y[l[0]]), true); }),
        h("td", { class: "num" }, h("b", { text: A.money(y.total) })),
        td(A.money(y.estimate), true),
        h("td", null, incomeBar(y, max)));
      return [row, detail];
    });
    var totals = { year: "Ten years", total: 0, estimate: 0 };
    LINES.forEach(function (l) { totals[l[0]] = years.reduce(function (s, y) { return s + y[l[0]]; }, 0); });
    totals.total = years.reduce(function (s, y) { return s + y.total; }, 0);
    totals.estimate = years.reduce(function (s, y) { return s + y.estimate; }, 0);
    rows.push(h("tr", null, h("td", null, h("b", { text: totals.year })),
      LINES.map(function (l) { return td(A.money(totals[l[0]]), true); }),
      h("td", { class: "num" }, h("b", { text: A.money(totals.total) })),
      td(A.money(totals.estimate), true), h("td")));
    return table(heads, rows, [1, 2, 3, 4, 5, 6]);
  }

  function reconciliationPanel(list) {
    if (!list.length) return h("p", { class: "small muted", text: "No scheme options recorded yet. Add the options from each agreement's schedule to check them against what it pays." });
    return table(["Agreement", "Options", "Options a year", "Agreement pays", "Difference", ""], list.map(function (r) {
      return h("tr", null,
        h("td", null, link("grants", r.grant, r.title)),
        td(r.running + " of " + r.options + " running"),
        td(A.money(r.optionsTotal), true),
        td(r.annualPayment === null ? "-" : A.money(r.annualPayment), true),
        td(r.variance === null ? "-" : A.money(r.variance), true),
        h("td", null, r.variance === null ? h("span", { class: "small muted", text: "Nothing to compare" }) : r.ok ? h("span", { class: "pill confirmed", text: "Agrees" }) : h("span", { class: "pill declined", text: "Check", title: r.warning })));
    }), [2, 3, 4]);
  }

  function cliffPanel(edges, months) {
    if (!edges.length) return h("p", { class: "small muted", text: "Nothing ends in the next " + months + " months." });
    return table(["Ends", "Agreement", "Options", "Parcels", "Area", "A year", ""], edges.map(function (e) {
      return h("tr", null,
        td(A.date(e.date)),
        h("td", null, link("grants", e.grant, e.title), e.agreementNumber ? h("span", { class: "small muted", text: " " + e.agreementNumber }) : null),
        td(e.options.length ? e.options.join(", ") : (e.wholeAgreement ? "Whole agreement" : "-")),
        td(e.parcels, true),
        td(ha(e.hectares), true),
        td(A.money(e.annual), true),
        h("td", null, e.wholeAgreement ? (e.followedOn ? h("span", { class: "pill confirmed", text: "Follow-on recorded" }) : h("span", { class: "pill declined", text: "Nothing follows" })) : h("span", { class: "small muted", text: "Option only" })));
    }), [3, 4, 5]);
  }

  function replacementPanel(rep) {
    var out = [];
    if (!rep.parcels.length) out.push(h("p", { class: "small muted", text: "No parcels come out of agreement before " + A.date(rep.until) + "." }));
    else {
      out.push(h("p", null, h("b", { text: ha(rep.hectares) }), " in " + plural(rep.parcels.length, "parcel") + " with nothing carrying on past " + A.date(rep.until) + ". Each needs a replacement option, a new agreement, or a decision to let it go."));
      out.push(table(["Parcel", "RPA id", "Use", "Area", "Out of agreement", "Options ending", "Agreement", ""], rep.parcels.map(function (p) {
        return h("tr", null,
          h("td", null, link("parcels", p.id, p.name)),
          td(p.parcelId),
          td(p.landUse ? A.cap(p.landUse.replace(/-/g, " ")) : ""),
          td(ha(p.hectares), true),
          td(A.date(p.ends)),
          td(p.options.join(", ")),
          td(p.grants.join(", ")),
          h("td", null, h("a", { href: "#/map/landuse/parcels/" + encodeURIComponent(p.id), text: "Map" })));
      }), [3]));
    }
    if (rep.unmatched.length) out.push(h("p", { class: "small error", text: "Not on the parcel register, so not counted: " + rep.unmatched.join(", ") + ". Add the parcels or correct the references." }));
    return out;
  }

  function parcelsPanel(list) {
    if (!list.length) return h("p", { class: "small muted", text: "No parcels linked to any scheme yet." });
    return list.map(function (s) {
      return h("details", null,
        h("summary", null, h("b", { text: s.title }), " ", h("span", { class: "small muted", text: KIND_LABELS[s.kind] + ", " + plural(s.parcels.length, "parcel") + ", " + ha(s.hectares) })),
        h("p", { class: "small" }, link(s.reg, s.id, "Open the record"), s.reg === "grants" ? [". ", h("a", { href: "#/map/grants/grants/" + encodeURIComponent(s.id), text: "Show the agreement on the map" })] : null),
        h("ul", { class: "small" }, s.parcels.map(function (p) {
          return h("li", null, link("parcels", p.id, p.name), (p.parcelId ? " (" + p.parcelId + ")" : "") + ", " + ha(p.hectares) + " ",
            h("a", { href: "#/map/landuse/parcels/" + encodeURIComponent(p.id), text: "map" }));
        })),
        s.unmatched.length ? h("p", { class: "small error", text: "Not on the parcel register: " + s.unmatched.join(", ") }) : null);
    });
  }

  function registersPanel() {
    var regs = [["carbonProjects", "Carbon projects", "Add a carbon project"], ["bngSites", "BNG sites", "Add a BNG site"], ["schemeOptions", "Scheme options", "Add a scheme option"], ["timberInventory", "Timber inventory", "Add a compartment"]];
    return h("div", { class: "cards" }, regs.map(function (r) {
      return h("section", { class: "card" }, h("h3", null, h("a", { href: "#/reg/" + r[0], text: r[1] })),
        UI.canKey && !UI.canKey(r[0], "edit") ? null : UI.addLink(r[0], r[2], {}));
    }));
  }

  function natcapPage(parts) {
    var months = Number(parts && parts[0]) || 24;
    A.show(h("h1", { text: "Natural capital" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "natcap", { months: months }); }).then(function (res) {
      var pick = A.select("months", [["12", "12 months"], ["24", "24 months"], ["36", "36 months"], ["60", "5 years"]], String(res.months));
      pick.onchange = function () { location.hash = "#/natcap/" + pick.value; };
      A.show(
        h("div", { class: "bar" }, h("h1", null, "Natural capital ", estimatePill()), h("span", { class: "muted", text: A.date(res.today) })),
        UI.tabs("natcap"),
        h("div", { class: "info-box" }, h("p", { text: ESTIMATE_NOTE }), ratesLine(res.rates.confirmed, res.rates.total)),
        res.missingRates.length ? h("div", { class: "alert-box" }, h("p", null, "These rates are not set, so their income counts as nothing: " + res.missingRates.map(function (m) { return m.label; }).join(", ") + ". ", h("a", { href: "#/natcaprates", text: "Set them" }))) : null,

        h("section", { class: "panel" }, h("h2", { text: "Income by year" }),
          h("p", { class: "small muted", text: "Carbon: units sold, then units from each verification still to come less those sold forward. BNG: allocations, then unallocated units in the site's expected sale year. Schemes: each agreement's options by the days of the year they run, or its annual payment where no options are recorded. Timber: thinnings and fellings from the plan at the standing prices." }),
          incomeTable(res.years), key(),
          res.notCounted.length ? h("ul", { class: "small muted" }, res.notCounted.map(function (n) { return h("li", null, link("carbonProjects", n.id, n.title), ": " + n.note); })) : null),

        h("section", { class: "panel" }, h("h2", { text: "Options against each agreement" }), reconciliationPanel(res.reconciliation)),

        h("section", { class: "panel" },
          h("div", { class: "bar" }, h("h2", { text: "What ends when" }), A.field("Look ahead ", pick)),
          cliffPanel(res.cliffEdges, res.months)),

        h("section", { class: "panel" }, h("h2", { text: "Replacement planning" }), replacementPanel(res.replacement)),

        h("section", { class: "panel" }, h("h2", { text: "Parcels by scheme" }), parcelsPanel(res.parcelsByScheme)),

        h("section", { class: "panel" }, h("h2", { text: "Registers" }), registersPanel()));
    }).catch(function (e) { A.show(h("h1", { text: "Natural capital" }), h("p", { class: "error", text: e.message })); });
  }

  // ------------------------------------------------------------------------
  // Rates page
  // ------------------------------------------------------------------------

  function statusPill(r) {
    if (r.confirmed) return h("span", { class: "pill confirmed", text: "Confirmed" });
    if (r.value === null) return h("span", { class: "pill declined", text: "Not set" });
    return h("span", { class: "pill requested", text: "Placeholder" });
  }
  function shown(r) {
    if (r.value === null || r.value === undefined) return "Not set";
    if (r.type === "money") return A.money(r.value);
    return String(r.value);
  }

  function rateForm(r, canEdit, done) {
    if (!canEdit) return null;
    var err = A.errorLine();
    var input = h("input", { type: "text", name: "value", value: r.value === null ? "" : r.type === "money" ? (r.value / 100).toFixed(2) : String(r.value), inputmode: r.type === "text" ? null : "decimal", placeholder: r.type === "money" ? "£" : "" });
    var f = h("form", { hidden: true },
      h("div", { class: "row" },
        A.field("Value", input),
        A.field("Source", h("input", { type: "text", name: "source", value: r.isDefault ? "" : r.source || "", placeholder: "Quote from, sale, adviser, table", required: true })),
        A.field("As at", h("input", { type: "date", name: "asOf", value: r.asOf || A.todayIso(), required: true }))),
      h("button", { type: "submit", text: "Save" }), " ",
      r.isDefault ? null : h("button", { type: "button", class: "link", text: "Back to the default", onclick: function () {
        A.api("POST", "natcaprates", null, { key: r.key, reset: true }).then(function () { A.toast("Back to the default."); done(); }).catch(function (e) { A.setError(err, e.message); });
      } }), err);
    A.submitter(f, err, function () {
      var v = f.elements.value.value;
      if (r.type === "money") {
        v = A.toPence(v);
        if (v !== null && isNaN(v)) throw new Error("Enter an amount in pounds.");
      }
      return A.api("POST", "natcaprates", null, { key: r.key, value: v, source: f.elements.source.value, asOf: f.elements.asOf.value }).then(function () { A.toast("Saved."); done(); });
    });
    return f;
  }

  function seqPanel(sq, canEdit, done) {
    var heads = ["Species group"].concat(sq.bands);
    var rows = sq.groups.map(function (g) {
      return h("tr", null, td(g[1]), sq.rows[g[0]].map(function (v, i) {
        return h("td", { class: "num" }, canEdit ? h("input", { type: "text", inputmode: "decimal", name: g[0] + "_" + i, value: String(v), size: "4" }) : String(v));
      }));
    });
    var err = A.errorLine();
    var f = h("form", null,
      table(heads, rows, [1, 2, 3, 4, 5]),
      h("p", { class: "small muted", text: "Tonnes of CO2e a hectare a year, by years since planting. Before the buffer." }),
      h("p", { class: "small" }, h("b", { text: "Source: " }), sq.source, sq.asOf ? ". As at " + A.date(sq.asOf) + (sq.by ? ", " + sq.by : "") + "." : ". No date."),
      canEdit ? [h("div", { class: "row" },
        A.field("Source", h("input", { type: "text", name: "source", value: sq.isDefault ? "" : sq.source, placeholder: "e.g. WCC carbon lookup table, version and page", required: true })),
        A.field("As at", h("input", { type: "date", name: "asOf", value: sq.asOf || A.todayIso(), required: true }))),
        h("button", { type: "submit", text: "Save the table" }), " ",
        sq.isDefault ? null : h("button", { type: "button", class: "link", text: "Back to the placeholders", onclick: function () {
          A.api("POST", "natcaprates", null, { key: "sequestration", reset: true }).then(done).catch(function (e) { A.setError(err, e.message); });
        } })] : null,
      err);
    A.submitter(f, err, function () {
      var out = {};
      sq.groups.forEach(function (g) { out[g[0]] = sq.bands.map(function (_, i) { return Number(f.elements[g[0] + "_" + i].value); }); });
      return A.api("POST", "natcaprates", null, { key: "sequestration", rows: out, source: f.elements.source.value, asOf: f.elements.asOf.value }).then(function () { A.toast("Saved."); done(); });
    });
    return h("section", { class: "panel" }, h("h2", null, "Sequestration table ", statusPill({ confirmed: sq.confirmed, value: 1 })), f);
  }

  function ratesPage() {
    A.show(h("h1", { text: "Natural capital rates" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "natcaprates"); }).then(function (res) {
      var canEdit = !A.can || A.can("grants", "edit");
      A.show(
        h("p", { class: "small" }, h("a", { href: "#/natcap", text: "Back to natural capital" })),
        h("h1", { text: "Natural capital rates" }),
        UI.tabs("natcaprates"),
        h("div", { class: "info-box" },
          h("p", { text: "Every forecast on the natural capital page uses these rates. They are planning estimates, not market prices. Give each one where it came from and the date, so anyone reading the figures can judge them. Prices start blank on purpose." }),
          h("p", { class: "small", text: res.confirmed + " of " + res.total + " confirmed." })),
        res.groups.map(function (g) {
          var list = res.rates.filter(function (r) { return r.group === g[0]; });
          return h("section", { class: "panel" }, h("h2", { text: g[1] }),
            table(["Rate", "Value", "Unit", "Source", "As at", "", ""], list.map(function (r) {
              var form = rateForm(r, canEdit, ratesPage);
              var row = h("tr", null,
                td(r.label), h("td", { class: "num" }, h("b", { text: shown(r) })), td(r.unit),
                h("td", { class: "small" + (r.isDefault ? " muted" : "") , text: r.source || "None given" }),
                td(r.asOf ? A.date(r.asOf) + (r.by ? ", " + r.by : "") : "No date"),
                h("td", null, statusPill(r)),
                h("td", null, form ? h("button", { type: "button", class: "secondary", text: "Change", onclick: function () { formRow.hidden = !formRow.hidden; form.hidden = formRow.hidden; } }) : null));
              var formRow = h("tr", { hidden: true }, h("td", { colspan: "7" }, form));
              return [row, formRow];
            }), [1]));
        }),
        seqPanel(res.sequestration, canEdit, ratesPage));
    }).catch(function (e) { A.show(h("h1", { text: "Natural capital rates" }), h("p", { class: "error", text: e.message })); });
  }

  // ------------------------------------------------------------------------
  // Record pages
  // ------------------------------------------------------------------------

  function parcelList(rel) {
    if (!rel) return null;
    var out = [];
    if ((rel.parcels || []).length) {
      out.push(h("ul", { class: "small" }, rel.parcels.map(function (p) {
        return h("li", null, link("parcels", p.id, p.name), (p.parcelId ? " (" + p.parcelId + ")" : "") + ", " + ha(p.hectares) + " ", h("a", { href: "#/map/landuse/parcels/" + encodeURIComponent(p.id), text: "map" }));
      })));
    } else out.push(h("p", { class: "small muted", text: "No parcels linked." }));
    if ((rel.unmatched || []).length) out.push(h("p", { class: "small error", text: "Not on the parcel register: " + rel.unmatched.join(", ") }));
    return h("section", { class: "panel" }, h("h3", { text: "Parcels" }), out);
  }

  function ratesUsed(list) {
    if (!list || !list.length) return null;
    var unconfirmed = list.filter(function (r) { return !r.confirmed; });
    return h("p", { class: "small muted" }, unconfirmed.length ? unconfirmed.length + " of the rates behind these figures are not confirmed. " : "Rates confirmed. ", h("a", { href: "#/natcaprates", text: "Rates and sources" }));
  }

  UI.detail.carbonProjects = function (rec, rel) {
    rel = rel || {};
    var t = rel.totals || {};
    var units = rel.units || [];
    return h("div", null,
      h("section", { class: "panel" }, h("h3", { text: "Units" }),
        h("div", { class: "stats" }, A.stat(t.issued || 0, "issued"), A.stat(t.sold || 0, "sold"), A.stat(t.held || 0, "held"), A.stat(A.money(t.soldValue || 0), "from sales")),
        units.length ? table(["Vintage", "Type", "Issued", "Sold", "Price", "Buyer", "Sold on"], units.map(function (u) {
          return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/carbonUnits/" + u.id; } },
            td(u.vintage), td(u.unitType ? u.unitType.toUpperCase() : ""), td(u.quantity, true), td(u.sold || 0, true), td(u.pricePerUnit === null || u.pricePerUnit === undefined ? "" : A.money(u.pricePerUnit), true), td(u.buyer), td(u.saleDate ? A.date(u.saleDate) : ""));
        }), [2, 3, 4]) : h("p", { class: "small muted", text: "No units recorded yet." }),
        h("p", null, UI.addLink("carbonUnits", "Add units", { project: rec.id }))),
      h("section", { class: "panel" }, h("h3", null, "Forecast issuance ", estimatePill()),
        (rel.cycles || []).length ? table(["Years", "Verified in", "Tonnes", "Units after buffer", "Sold forward", "To sell"], rel.cycles.map(function (c) {
          return h("tr", null, td(c.from + " to " + c.to), td(c.verificationYear), td(c.grossTonnes, true), td(c.units, true), td(c.forwardSold === undefined ? "" : c.forwardSold, true), td(c.toSell === undefined ? "Past" : c.toSell, true));
        }), [2, 3, 4, 5]) : h("p", { class: "small muted", text: "Needs an area and a start date or planting year." }),
        h("p", { class: "small muted", text: "From " + ha(rel.hectares) + " and the sequestration table. Units sold as PIUs are taken from the next verifications first, as they convert for their buyer." }),
        ratesUsed(rel.rates)),
      parcelList(rel));
  };

  UI.detail.carbonUnits = function (rec, rel) {
    return rel && rel.project ? h("section", { class: "panel" }, h("p", null, "Units on ", link("carbonProjects", rel.project.id, rel.project._title), ".")) : null;
  };

  UI.detail.bngSites = function (rec, rel) {
    rel = rel || {};
    var pos = rel.position || { uplift: {}, allocated: {}, available: {} };
    var types = [["area", "Area"], ["hedgerow", "Hedgerow"], ["watercourse", "Watercourse"]];
    var allocs = rel.allocations || [];
    return h("div", null,
      h("section", { class: "panel" }, h("h3", { text: "Units" }),
        table(["", "Uplift", "Allocated", "Left"], types.map(function (t) {
          var left = pos.available[t[0]];
          return h("tr", null, td(t[1]), td(pos.uplift[t[0]], true), td(pos.allocated[t[0]], true), h("td", { class: "num" + (left < 0 ? " error" : ""), text: String(left) }));
        }), [1, 2, 3]),
        allocs.length ? table(["Developer", "Type", "Units", "Price", "Status", "Date"], allocs.map(function (a) {
          return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/bngAllocations/" + a.id; } },
            td(a.developer), td(A.cap(a.unitType || "")), td(a.units, true), td(a.pricePerUnit === null || a.pricePerUnit === undefined ? "" : A.money(a.pricePerUnit), true), td(A.cap(a.status || "")), td(a.date ? A.date(a.date) : ""));
        }), [2, 3]) : h("p", { class: "small muted", text: "No units allocated yet." }),
        h("p", null, UI.addLink("bngAllocations", "Allocate units", { site: rec.id, status: "reserved" })),
        ratesUsed(rel.rates)),
      h("section", { class: "panel" }, h("h3", { text: "Monitoring reports" }),
        (rel.monitoring || []).length ? h("ul", { class: "small" }, rel.monitoring.map(function (m) {
          return h("li", null, "Year " + m.year + ": " + A.date(m.date) + " ", m.done ? h("span", { class: "pill confirmed", text: "Sent" }) : UI.pill(m.date < A.todayIso() ? "overdue" : "upcoming"));
        })) : h("p", { class: "small muted", text: "Add the management start date to see when reports are due." })),
      parcelList(rel));
  };

  UI.detail.bngAllocations = function (rec, rel) {
    return rel && rel.site ? h("section", { class: "panel" }, h("p", null, "Units from ", link("bngSites", rel.site.id, rel.site._title), ".")) : null;
  };

  function reconBox(r) {
    if (!r) return null;
    return h("section", { class: "panel" }, h("h3", { text: "Against the agreement" }),
      h("div", { class: "stats" }, A.stat(A.money(r.optionsTotal), "options a year"), A.stat(r.annualPayment === null ? "-" : A.money(r.annualPayment), "agreement pays"), A.stat(r.variance === null ? "-" : A.money(r.variance), "difference", !r.ok)),
      r.warning ? h("p", { class: "small error", text: r.warning }) : h("p", { class: "small muted", text: r.variance === null ? "No options running today to compare." : "The options agree with the agreement's annual payment." }));
  }

  UI.detail.schemeOptions = function (rec, rel) {
    rel = rel || {};
    return h("div", null, reconBox(rel.reconciliation), parcelList(rel));
  };

  UI.detail.timberInventory = function (rec, rel) {
    rel = rel || {};
    var f = rel.forecast || { events: [], price: {} };
    var p = f.price || {};
    return h("div", null,
      h("section", { class: "panel" }, h("h3", null, "Thinning and felling ", estimatePill()),
        f.events.length ? table(["Year", "Work", "Volume m3", "Value"], f.events.map(function (e) {
          return h("tr", null, td(e.year), td(A.cap(e.kind)), td(e.volume, true), td(A.money(e.value), true));
        }), [2, 3]) : h("p", { class: "small muted", text: "No thinning or felling planned in the next ten years." }),
        h("p", { class: "small muted", text: "Volume grows by the yield class over the area each year from the survey. Valued at " + A.money(Math.round(p.perM3 || 0)) + " a m3 standing: " + p.sawlogPct + "% sawlog, " + p.firewoodPct + "% firewood, " + p.roundwoodPct + "% small roundwood." }),
        (p.missing || []).length ? h("p", { class: "small error", text: "Prices not set for some products, so they count as nothing." }) : null,
        ratesUsed(rel.rates)),
      parcelList(rel));
  };

  // Grant pages: the options and whether they add up. Parcel pages: what
  // natural capital sits on the parcel.
  UI.recordPanels.push(function (r, rec) {
    if (r.name !== "grants" && r.name !== "parcels") return null;
    if (UI.canKey && !UI.canKey("natcap")) return null;
    var section = h("section", { class: "panel", hidden: true }, h("h3", { text: r.name === "grants" ? "Scheme options" : "Natural capital" }));
    A.api("GET", "natcapfor", { reg: r.name, id: rec.id }).then(function (res) {
      if (r.name === "grants") {
        section.hidden = false;
        if (!res.options.length) {
          A.append(section, h("p", { class: "small muted", text: "No options recorded. Add them from the agreement schedule to check the payment and see which parcels come out when." }), UI.addLink("schemeOptions", "Add an option", { grant: rec.id }));
          return;
        }
        var rc = res.reconciliation;
        A.append(section,
          h("ul", { class: "small" }, res.options.map(function (o) {
            return h("li", null, link("schemeOptions", o.id, o.optionCode), " " + (o.description || "") + ": " + o.quantity + " " + o.unit + " at " + A.money(o.annualRate) + ", " + A.money(o.annual) + " a year" + (o.ends ? ", to " + A.date(o.ends) : ""));
          })),
          rc && rc.warning ? h("p", { class: "small error", text: rc.warning }) : rc && rc.variance !== null ? h("p", { class: "small muted", text: "The options agree with the annual payment." }) : null,
          UI.addLink("schemeOptions", "Add an option", { grant: rec.id }));
        return;
      }
      var any = res.carbon.length + res.bng.length + res.options.length + res.timber.length;
      if (!any) return;
      section.hidden = false;
      A.append(section, h("ul", { class: "small" },
        res.carbon.map(function (c) { return h("li", null, "Carbon: ", link("carbonProjects", c.id, c.title), " (" + (c.status || "status not set") + ")"); }),
        res.bng.map(function (b) { return h("li", null, "BNG: ", link("bngSites", b.id, b.title)); }),
        res.options.map(function (o) { return h("li", null, "Option ", link("schemeOptions", o.id, o.optionCode), " in ", link("grants", o.grant, o.grantTitle), ", " + A.money(o.annual) + " a year" + (o.ends ? ", ends " + A.date(o.ends) : "")); }),
        res.timber.map(function (t) { return h("li", null, "Timber: ", link("timberInventory", t.id, t.title), t.fellingYear ? ", felling " + t.fellingYear : t.thinningYear ? ", thinning " + t.thinningYear : ""); })),
        h("p", { class: "small" }, h("a", { href: "#/natcap", text: "Natural capital" })));
    }).catch(function () { /* no access or not wired in: show nothing */ });
    return section;
  });

  UI.listFilters.carbonProjects = [
    { key: "scheme", label: "Code", options: [["wcc", "Woodland Carbon Code"], ["peatland", "Peatland Code"]] },
    { key: "status", label: "Status", options: [["feasibility", "Feasibility"], ["registered", "Registered"], ["validated", "Validated"], ["verified", "Verified"]] },
  ];
  UI.listFilters.bngSites = [
    { key: "legalStatus", label: "Agreement", options: [["not-started", "Not started"], ["drafting", "Drafting"], ["signed", "Signed"]] },
  ];
  UI.listFilters.schemeOptions = [
    { key: "unit", label: "Unit", options: [["ha", "Hectares"], ["m", "Metres"], ["item", "Items"]] },
  ];
  UI.listFilters.timberInventory = [
    { key: "speciesGroup", label: "Species group", options: [["broadleaf", "Broadleaf"], ["conifer", "Conifer"], ["mixed", "Mixed"]] },
  ];

  A.page("natcap", natcapPage);
  A.page("natcaprates", ratesPage);
  UI.extraTabs.push(["#/natcap", "Natural capital", "natcap"], ["#/natcaprates", "Natural capital rates", "natcaprates"]);
})();
