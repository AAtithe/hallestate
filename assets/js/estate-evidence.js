// Estate grant evidence screens: the overview card, the coverage page
// (#/evidence, or #/evidence/<grant id> for one grant) with a quick form to
// log evidence, an evidence panel on each grant's record page, and the
// evidence record page.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  // Cell colours: green covered, amber at risk, red gap.
  var COLOURS = {
    covered: { bg: "#EEF2EC", fg: "#4E6B51", label: "Covered" },
    "at-risk": { bg: "#F6F0E2", fg: "#8A6D35", label: "At risk" },
    gap: { bg: "#F6EAE6", fg: "#9A4A3E", label: "Gap" },
    waiting: { bg: "", fg: "", label: "None yet" },
    future: { bg: "", fg: "#A8A39B", label: "Not started" },
  };

  function grantLink(id, text) {
    return h("a", { href: "#/reg/grants/" + id, text: text });
  }

  // ------------------------------------------------------------------------
  // List filter by grant. The options come from the grants register, so they
  // are fetched the first time the filter is drawn; the list page is drawn
  // again once they arrive.
  // ------------------------------------------------------------------------

  var grantOptions = null;
  var fetching = false;
  function fetchGrantOptions() {
    if (fetching) return;
    fetching = true;
    A.api("GET", "list", { reg: "grants" }).then(function (res) {
      grantOptions = res.records.map(function (g) { return [g.id, g._title]; });
      if (/^#\/reg\/evidence\/?$/.test(location.hash)) A.render();
    }).catch(function () { grantOptions = []; });
  }
  var grantFilter = { key: "grant", label: "Grant" };
  Object.defineProperty(grantFilter, "options", {
    enumerable: true,
    get: function () {
      if (!grantOptions) fetchGrantOptions();
      return grantOptions || [];
    },
  });
  UI.listFilters.evidence = [grantFilter];

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.evidence = function (s) {
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/evidence", text: "Grant evidence" })),
      h("div", { class: "stats" },
        A.stat(s.commitmentsCovered + " of " + s.commitmentsTotal, "commitments with evidence this agreement year"),
        A.stat(s.atRisk, "at risk", true),
        A.stat(s.gaps, "gaps in past years", true)),
      h("p", { class: "small", text: s.recordsThisYear + " evidence records dated this calendar year." }),
      s.atRiskList && s.atRiskList.length ? h("ul", { class: "small" }, s.atRiskList.map(function (m) {
        return h("li", null, m.commitment + ", ", h("a", { href: "#/evidence/" + m.grant, text: m.grantTitle }));
      })) : null,
      h("p", { class: "small" }, h("a", { href: "#/evidence", text: "Evidence by commitment and year" })));
  };

  // ------------------------------------------------------------------------
  // Coverage grid
  // ------------------------------------------------------------------------

  function cell(x, onPick) {
    var c = COLOURS[x.status] || COLOURS.waiting;
    var td = h("td", { class: "num click", title: c.label + (x.last ? ". Latest " + A.date(x.last) : ""), onclick: onPick },
      x.status === "future" ? "-" : String(x.count));
    if (c.bg) td.style.background = c.bg;
    if (c.fg) td.style.color = c.fg;
    td.style.textAlign = "center";
    return td;
  }

  function grid(g, pick) {
    if (!g.commitments.length) {
      return h("p", { class: "small muted" }, "No commitments recorded on the grant. ", grantLink(g.id, "Add them to the grant"), " so evidence can be checked against them.");
    }
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, h("th", { text: "Commitment" }), g.years.map(function (y) {
        return h("th", { class: "num", title: A.date(y.from) + " to " + A.date(y.to), text: "Year " + y.year + (y.state === "current" ? " (now)" : "") });
      }))),
      h("tbody", null, g.commitments.map(function (c) {
        return h("tr", null, h("td", { text: c.commitment }), c.years.map(function (x) {
          return cell(x, function () { pick(g, c.commitment); });
        }));
      })),
      g.other.count ? h("tfoot", null, h("tr", null, h("td", { colspan: String(g.years.length + 1), class: "small muted",
        text: g.other.count + " record" + (g.other.count > 1 ? "s" : "") + " not matched to a commitment. Check the wording." }))) : null));
  }

  function legend() {
    return h("p", { class: "small" }, ["covered", "at-risk", "gap"].map(function (k) {
      var s = h("span", { class: "pill", text: COLOURS[k].label });
      s.style.background = COLOURS[k].bg;
      s.style.color = COLOURS[k].fg;
      return [s, " "];
    }), h("span", { class: "muted", text: " Numbers are records in each agreement year. Click a cell to log evidence for that commitment." }));
  }

  function grantPanel(g, pick) {
    var warn = [];
    if (g.gaps.length) warn.push(g.gaps.length + " gap" + (g.gaps.length > 1 ? "s" : "") + " in past years");
    if (g.atRisk) warn.push(g.atRisk + " at risk this year");
    return h("section", { class: "panel" },
      h("div", { class: "bar" }, h("h2", null, grantLink(g.id, g.title)),
        h("span", { class: "small muted", text: (g.starts ? A.date(g.starts) : "?") + " to " + (g.ends ? A.date(g.ends) : "no end date") })),
      warn.length ? h("p", { class: "small" }, h("span", { class: "pill declined", text: warn.join(", ") })) : null,
      grid(g, pick),
      h("p", { class: "small" },
        h("a", { href: "#", text: "Log evidence for this grant", onclick: function (e) { e.preventDefault(); pick(g, ""); } }), " | ",
        h("a", { href: "#/reg/evidence", text: "All evidence records" })));
  }

  // ------------------------------------------------------------------------
  // Quick log form
  // ------------------------------------------------------------------------

  function datalist(id, values) {
    return h("datalist", { id: id }, (values || []).map(function (v) { return h("option", { value: v }); }));
  }

  function logForm(grants, onSaved) {
    var err = A.errorLine();
    var grantSel = A.select("grant", grants.map(function (g) { return [g.id, g.title]; }), grants[0] ? grants[0].id : "");
    var commitSel = h("select", { name: "commitment" });
    var lists = h("span");
    function refresh(preset) {
      var g = grants.filter(function (x) { return x.id === grantSel.value; })[0];
      commitSel.textContent = "";
      var opts = g && g.commitments.length ? g.commitments.map(function (c) { return c.commitment; }) : [];
      if (!opts.length) A.append(commitSel, h("option", { value: "", text: "No commitments on this grant" }));
      opts.forEach(function (c) { A.append(commitSel, h("option", { value: c, text: c })); });
      if (preset) commitSel.value = preset;
      lists.textContent = "";
      A.append(lists, datalist("ev-parcels", g && g.parcels), datalist("ev-options", g && g.options));
    }
    grantSel.addEventListener("change", function () { refresh(""); });
    var f = h("form", null,
      h("div", { class: "row" },
        A.field("Grant", grantSel),
        A.field("Commitment", commitSel),
        A.field("Date", h("input", { type: "date", name: "date", required: true, value: A.todayIso(), max: A.todayIso() }))),
      h("div", { class: "row" },
        A.field("Land parcel", h("input", { type: "text", name: "parcel", list: "ev-parcels" })),
        A.field("Option", h("input", { type: "text", name: "option", list: "ev-options" })),
        A.field("How much", h("input", { type: "text", name: "quantity", placeholder: "e.g. 14 grey squirrels" })),
        A.field("Who did it", h("input", { type: "text", name: "who" }))),
      A.field("What was done", h("textarea", { name: "activity", rows: "2" })),
      h("div", { class: "row" },
        A.field("Photo links, one per line", h("textarea", { name: "photos", rows: "2" })),
        A.field("Document link", h("input", { type: "url", name: "documentUrl", placeholder: "Invoice or report" })),
        A.field("Grid reference", h("input", { type: "text", name: "gridRef" }))),
      lists,
      h("br"), h("button", { type: "submit", text: "Log evidence" }), err);
    A.submitter(f, err, function () {
      var e = f.elements;
      var payload = { grant: grantSel.value, commitment: commitSel.value, date: e.date.value, parcel: e.parcel.value, option: e.option.value,
        quantity: e.quantity.value, who: e.who.value, activity: e.activity.value, photos: e.photos.value, documentUrl: e.documentUrl.value, gridRef: e.gridRef.value };
      return A.api("POST", "evidencelog", null, payload).then(function () { A.toast("Evidence logged."); onSaved(); });
    });
    refresh("");
    return {
      el: f,
      preset: function (grantId, commitment) {
        grantSel.value = grantId;
        refresh(commitment);
        f.scrollIntoView({ behavior: "smooth", block: "start" });
        commitSel.focus();
      },
    };
  }

  // ------------------------------------------------------------------------
  // The page
  // ------------------------------------------------------------------------

  function evidencePage(parts) {
    var grantId = parts && parts[0] ? decodeURIComponent(parts[0]) : "";
    A.show(h("h1", { text: "Grant evidence" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "evidencecoverage", grantId ? { grant: grantId } : null); }).then(function (res) {
      var form = res.grants.length ? logForm(res.grants, function () { evidencePage(parts); }) : null;
      var pick = function (g, c) { if (form) form.preset(g.id, c); };
      var atRisk = res.missingThisYear.filter(function (m) { return m.atRisk; });
      var gaps = res.grants.reduce(function (n, g) { return n + g.gaps.length; }, 0);
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Grant evidence" }), h("span", { class: "muted", text: A.date(res.today) })),
        UI.tabs("evidence"),
        h("p", { class: "muted", text: "Stewardship pays for work done. At an inspection we must show, for each commitment and each agreement year, that it was done: dated photos, invoices, what and where. A commitment with nothing logged " + res.atRiskMonths + " months into the agreement year is at risk; nothing in a finished year is a gap, and the payment for it can be recovered." }),
        grantId ? h("p", { class: "small" }, h("a", { href: "#/evidence", text: "Show every active grant" })) : null,
        gaps || atRisk.length ? h("div", { class: "alert-box" }, h("p", { text: gaps + " gap" + (gaps === 1 ? "" : "s") + " in past years, " + atRisk.length + " commitment" + (atRisk.length === 1 ? "" : "s") + " at risk this year." })) : null,
        res.grants.length ? null : h("p", { class: "info-box", text: grantId ? "That grant is not active, or has no start date." : "No active grants with a start date." }),
        legend(),
        res.grants.map(function (g) { return grantPanel(g, pick); }),
        form ? h("section", { class: "panel" }, h("h2", { text: "Log evidence" }), form.el) : null);
    }).catch(function (e) { A.show(h("h1", { text: "Grant evidence" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("evidence", evidencePage);
  UI.extraTabs.push(["#/evidence", "Evidence", "evidence"]);

  // ------------------------------------------------------------------------
  // Record pages
  // ------------------------------------------------------------------------

  // On a grant's page: how its evidence stands, and a way in.
  UI.actions.grants = function (rec) {
    var box = h("div", null, h("p", { class: "small muted", text: "Loading…" }));
    var panel = h("section", { class: "panel" }, h("h3", { text: "Evidence" }), box);
    if (rec.status !== "active") {
      box.textContent = "";
      A.append(box, h("p", { class: "small muted", text: "Evidence is checked for active agreements." }), h("p", null, UI.addLink("evidence", "Add evidence", { grant: rec.id })));
      return panel;
    }
    A.api("GET", "evidencecoverage", { grant: rec.id }).then(function (res) {
      box.textContent = "";
      var g = res.grants[0];
      if (!g) return A.append(box, h("p", { class: "small muted", text: "Add a start date to check evidence by agreement year." }));
      var covered = g.commitments.length - g.missingThisYear.length;
      A.append(box,
        h("div", { class: "stats" },
          A.stat(covered + " of " + g.commitments.length, "covered this year"),
          A.stat(g.atRisk, "at risk", true),
          A.stat(g.gaps.length, "gaps", true)),
        h("p", null, h("a", { class: "button secondary", href: "#/evidence/" + rec.id, text: "Evidence by year" })));
    }).catch(function (e) { box.textContent = e.message; });
    return panel;
  };

  UI.detail.evidence = function (rec, rel) {
    var photos = rec.photos || [];
    return h("section", { class: "panel" },
      rel && rel.grant ? h("p", null, "Evidence for ", grantLink(rel.grant.id, rel.grant._title),
        rec.agreementYear ? ", agreement year " + rec.agreementYear + ". " : ". ",
        h("a", { href: "#/evidence/" + rel.grant.id, text: "See the grant's evidence by year" })) : null,
      photos.length ? [h("h3", { text: "Photos" }), h("ul", null, photos.map(function (p, i) {
        return h("li", null, /^https?:\/\//.test(p) ? h("a", { href: p, target: "_blank", rel: "noopener", text: "Photo " + (i + 1) }) : p);
      }))] : null,
      rec.lat != null && rec.lng != null ? h("p", { class: "small", text: "Location " + rec.lat + ", " + rec.lng + (rec.gridRef ? " (" + rec.gridRef + ")" : "") }) : null);
  };
})();
