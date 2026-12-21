// Estate compliance screens: the overview card, the compliance gaps page,
// certificate rules on certificate pages and "Mark done" for obligations.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var CERT_TYPES = [
    ["gas", "Gas safety"], ["eicr", "EICR"], ["epc", "EPC"], ["deposit", "Deposit protection"], ["smoke-co", "Smoke and CO alarms"],
    ["legionella", "Legionella"], ["right-to-rent", "Right to rent"], ["fire-risk", "Fire risk assessment"], ["pat", "PAT"],
    ["asbestos", "Asbestos survey"], ["oil-tank", "Oil tank"], ["other", "Other"],
  ];

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.compliance = function (s) {
    var gaps = (s.dwellingsWithGaps || 0) + (s.unitsWithGaps || 0);
    return h("section", { class: "card" },
      h("h3", { text: "Compliance" }),
      h("div", { class: "stats" },
        A.stat(gaps, "let properties with gaps", true),
        A.stat(s.certificatesExpired || 0, "certificates expired", true),
        A.stat(s.certificatesDue || 0, "expire within 30 days", true),
        A.stat(s.obligationsOverdue || 0, "obligations overdue", true)),
      s.inDispute ? h("p", { class: "error", text: s.inDispute + " property in dispute has missing records." }) : null,
      h("p", { class: "small muted", text: (s.checked || 0) + " let dwellings and commercial units checked, " + (s.gaps || 0) + " missing or expired items. " + (s.obligationsDue || 0) + " obligations due within 30 days." }),
      h("p", null, h("a", { href: "#/gaps", text: "See the gaps" }), " · ", h("a", { href: "#/reg/certificates", text: "Certificates" }), " · ", h("a", { href: "#/reg/obligations", text: "Obligations" })));
  };

  // ------------------------------------------------------------------------
  // Compliance gaps page
  // ------------------------------------------------------------------------

  function gapRow(p, m, rules) {
    var rule = rules[m.certType] || {};
    return h("tr", null,
      h("td", null, m.label, rule.law ? h("div", { class: "small muted", text: rule.law }) : null),
      h("td", { text: m.tenant || "Whole property" }),
      h("td", null, m.problem === "expired"
        ? h("span", { class: "pill declined owed", text: "Expired " + A.date(m.expires) })
        : h("span", { class: "pill declined", text: "Missing" })),
      h("td", null,
        m.cert ? [h("a", { href: "#/reg/certificates/" + m.cert, text: "Old certificate" }), " "] : null,
        UI.addLink("certificates", "Add certificate", (function () {
          var preset = { property: p.property, certType: m.certType };
          if (m.tenancy) preset.tenancy = m.tenancy;
          return preset;
        })())));
  }

  function propertyPanel(p, rules) {
    return h("section", { class: "panel" },
      h("div", { class: "bar" },
        h("h3", null, h("a", { href: "#/reg/properties/" + p.property, text: p.name }), " ",
          h("span", { class: "muted small", text: A.cap(p.kind || "") + (p.tenants.length ? ", let to " + p.tenants.join(", ") : "") })),
        h("div", null,
          p.inDispute ? h("span", { class: "pill declined owed", text: "In dispute" }) : null, " ",
          h("span", { class: "pill declined", text: p.count + (p.count === 1 ? " item" : " items") }))),
      h("div", { class: "table-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Needed", "For", "State", ""].map(function (t) { return h("th", { text: t }); }))),
        h("tbody", null, p.missing.map(function (m) { return gapRow(p, m, rules); })))));
  }

  function rulesPanel(rules) {
    var keys = ["gas", "eicr", "epc", "deposit", "smoke-co", "right-to-rent", "fire-risk", "asbestos", "legionella", "pat", "oil-tank"];
    return h("section", { class: "panel" },
      h("h2", { text: "What the law asks for" }),
      h("dl", { class: "facts" }, keys.filter(function (k) { return rules[k]; }).map(function (k) {
        var r = rules[k];
        return [h("dt", { text: r.label + (r.months ? ", every " + (r.months % 12 ? r.months + " months" : r.months / 12 === 1 ? "year" : r.months / 12 + " years") : "") }),
          h("dd", null, r.explain, r.law ? h("div", { class: "small muted", text: r.law }) : null)];
      })));
  }

  function gapsPage() {
    A.show(h("h1", { text: "Compliance gaps" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "gaps"); }).then(function (g) {
      var dwellings = g.properties.filter(function (p) { return p.kind === "dwelling"; }).length;
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Compliance gaps" }), h("span", { class: "muted", text: A.date(g.today) })),
        UI.tabs("gaps"),
        h("div", { class: g.total ? "alert-box" : "info-box" },
          h("p", null, h("strong", { text: g.total
            ? g.total + " missing or expired items across " + g.properties.length + " of " + g.checked + " let dwellings and commercial units."
            : "Every let dwelling and commercial unit checked (" + g.checked + ") has its certificates on file." })),
          g.total ? h("p", { text: "Without a valid gas certificate, EPC or protected deposit a section 21 notice can't be served, and an unprotected deposit can cost up to three times its value. Fix the dwellings at the top first. A property in dispute comes first." }) : null),
        h("div", { class: "stats" },
          A.stat(dwellings, "dwellings with gaps", true),
          A.stat(g.properties.length - dwellings, "commercial units with gaps", true),
          A.stat(g.total, "items to fix", true)),
        h("p", { class: "small muted", text: "Checks every dwelling with a current tenancy for gas (unless heating is electric, oil, biomass or none), EICR, EPC, smoke and CO alarms, and for assured shorthold or periodic tenancies, deposit protection and right to rent. Commercial units are checked for fire risk, EICR and asbestos. A tenancy with no type is treated as assured shorthold, and one with no deposit amount as having taken a deposit." }),
        g.properties.map(function (p) { return propertyPanel(p, g.rules || {}); }),
        rulesPanel(g.rules || {}));
    }).catch(function (e) { A.show(h("h1", { text: "Compliance gaps" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("gaps", gapsPage);
  UI.extraTabs.push(["#/gaps", "Gaps", "gaps"]);

  // ------------------------------------------------------------------------
  // Record pages
  // ------------------------------------------------------------------------

  UI.detail.certificates = function (rec, related) {
    var earlier = related && related.earlier;
    return h("div", null,
      rec._rule ? h("section", { class: "panel" }, h("h3", { text: "The rule" }), h("p", { text: rec._rule })) : null,
      earlier && earlier.length ? h("section", { class: "panel" }, h("h3", { text: "Other certificates of this type" }),
        h("div", { class: "table-wrap" }, UI.relatedTable("certificates", earlier, ["issued", "expiresOn", "reference"]))) : null);
  };

  UI.detail.obligations = function (rec, related) {
    var chain = related && related.chain;
    if (!chain || !chain.length) return null;
    return h("section", { class: "panel" }, h("h3", { text: "Earlier and next occurrences" }),
      h("div", { class: "table-wrap" }, UI.relatedTable("obligations", chain, ["due", "status", "doneOn"])));
  };

  UI.actions.obligations = function (rec, reload) {
    if (rec.archived) return null;
    if (rec.status === "done") {
      return h("section", { class: "panel" }, h("h3", { text: "Done" }),
        h("p", { class: "small muted", text: "Marked done" + (rec.doneOn ? " on " + A.date(rec.doneOn) : "") + "." }),
        rec.next ? h("p", null, h("a", { href: "#/reg/obligations/" + rec.next, text: "The next one" })) : null);
    }
    var repeats = rec.recurs && rec.recurs !== "none";
    var btn = h("button", { type: "button", text: "Mark done", onclick: function () {
      btn.disabled = true;
      A.api("POST", "obligationdone", null, { id: rec.id }).then(function (res) {
        A.toast(res.next ? "Done. Next one due " + A.date(res.next.due) + "." : "Done.");
        if (res.next) location.hash = "#/reg/obligations/" + res.next.id;
        else reload();
      }).catch(function (e) { btn.disabled = false; A.toast(e.message); });
    } });
    return h("section", { class: "panel" }, h("h3", { text: "Status" }),
      h("p", { class: "small muted", text: repeats ? "Marking it done adds the next one, " + rec.recurs.replace(/-/g, " ") + " on." : "Does not repeat." }),
      btn);
  };

  // ------------------------------------------------------------------------
  // List filters
  // ------------------------------------------------------------------------

  UI.listFilters.certificates = [{ key: "certType", label: "Type", options: CERT_TYPES }];
  UI.listFilters.obligations = [
    { key: "category", label: "Category", options: ["tax", "insurance", "finance", "legal", "planning", "grant", "heritage", "health-safety", "lettings", "governance", "other"].map(function (k) { return [k, A.cap(k.replace(/-/g, " "))]; }) },
    { key: "status", label: "Status", options: [["open", "Open"], ["done", "Done"]] },
  ];
})();
