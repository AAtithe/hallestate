// Estate governance screens: the overview card, the risk page with a 5 by 5
// heat map (#/risks), and the printable board pack (#/boardpack).
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var CATEGORIES = [
    ["financial", "Financial"], ["legal", "Legal"], ["compliance", "Compliance"], ["property", "Property"], ["people", "People"],
    ["environmental", "Environmental"], ["reputational", "Reputational"], ["operational", "Operational"], ["governance", "Governance"], ["succession", "Succession"],
  ];
  var RISK_STATUSES = [["open", "Open"], ["treated", "Treated"], ["accepted", "Accepted"], ["closed", "Closed"]];
  var DECISION_STATUSES = [["agreed", "Agreed"], ["in-progress", "In progress"], ["done", "Done"], ["dropped", "Dropped"]];
  var RATING_LABEL = { critical: "Critical", high: "High", medium: "Medium", low: "Low", unscored: "Not scored" };
  var RATING_COLOUR = { critical: "#A65A4C", high: "#C49272", medium: "#DCC79A", low: "#A9B89C", unscored: "#D8D3CB" };
  // Quiet tints for the rating pills: [background, text].
  var RATING_TINT = { critical: ["#F6EAE6", "#9A4A3E"], high: ["#F5EBE3", "#94603F"], medium: ["#F6F0E2", "#8A6D35"], low: ["#EEF2EC", "#4E6B51"], unscored: ["#F1EFEB", "#6E6A64"] };
  var MODULE_NAMES = { properties: "Property and tenancies", compliance: "Compliance", grants: "Grants", people: "People", repairs: "Repairs", evidence: "Grant evidence", insurance: "Insurance", governance: "Governance", xero: "Accounts", map: "Map", health: "Scorecard and data health", finance: "Finance", natcap: "Natural capital", directdebit: "Direct Debit", contractors: "Contractors", field: "Field records", portal: "Tenant portal", maillog: "Email logging" };

  function ratingOf(score) {
    if (!score) return "unscored";
    if (score >= 16) return "critical";
    if (score >= 10) return "high";
    if (score >= 5) return "medium";
    return "low";
  }
  function ratingPill(rating) {
    var el = h("span", { class: "pill", text: RATING_LABEL[rating] || rating });
    var tint = RATING_TINT[rating];
    if (tint) { el.style.background = tint[0]; el.style.color = tint[1]; }
    return el;
  }
  function label(list, v) {
    for (var i = 0; i < list.length; i++) if (list[i][0] === v) return list[i][1];
    return v ? A.cap(String(v).replace(/-/g, " ")) : "-";
  }
  function link(reg, id, text) {
    return h("a", { href: "#/reg/" + reg + "/" + id, text: text });
  }

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.governance = function (s) {
    var b = s.byRating || {};
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/risks", text: "Board and risks" })),
      h("div", { class: "stats" },
        A.stat(s.risksOpen || 0, "open risks"),
        A.stat((b.critical || 0) + (b.high || 0), "high or critical", true),
        A.stat(s.decisionsOverdue || 0, "board actions overdue", true)),
      h("p", { class: "small" }, (s.decisionsOpen || 0) + " board actions open, " + (s.decisionsDue || 0) + " due in 30 days." +
        (s.reviewsOverdue ? " " + s.reviewsOverdue + " risk reviews overdue." : "")),
      (s.topRisks || []).length ? h("ul", { class: "small" }, s.topRisks.slice(0, 3).map(function (r) {
        return h("li", null, link("risks", r.id, r.title), " ", ratingPill(r.rating));
      })) : null,
      h("p", { class: "small" }, h("a", { href: "#/boardpack", text: "Board pack" })));
  };

  UI.listFilters.risks = [{ key: "category", label: "Category", options: CATEGORIES }, { key: "status", label: "Status", options: RISK_STATUSES }];
  UI.listFilters.decisions = [{ key: "status", label: "Status", options: DECISION_STATUSES }];

  // Risk record page: the score and the live figure behind it.
  UI.detail.risks = function (rec, rel) {
    return h("section", { class: "panel" }, h("h3", { text: "Score" }),
      h("div", { class: "stats" },
        A.stat(rec.score || "-", "likelihood x impact"),
        h("div", { class: "stat" }, ratingPill(rec.rating || "unscored"), h("span", { text: "rating" })),
        rec.indicatorLabel ? A.stat(rec.indicatorValue === null || rec.indicatorValue === undefined ? "-" : rec.indicatorValue, rec.indicatorLabel.toLowerCase()) : null),
      rec.indicatorLabel && (rec.indicatorValue === null || rec.indicatorValue === undefined) ? h("p", { class: "small muted", text: "The live figure isn't available yet." }) : null,
      rel && rel.decisions ? [h("h3", { text: "Board actions" }), UI.relatedTable("decisions", rel.decisions, ["owner", "due", "status"])] : null,
      h("p", null, UI.addLink("decisions", "Add a board action", { related: rec.title })));
  };

  // ------------------------------------------------------------------------
  // Risks page: heat map and list
  // ------------------------------------------------------------------------

  function heatMap(m, picked, onPick) {
    var grid = h("div", { role: "grid", "aria-label": "Risk matrix: likelihood up, impact across" });
    grid.style.display = "grid";
    grid.style.gridTemplateColumns = "auto repeat(5, minmax(48px, 1fr))";
    grid.style.gap = "4px";
    grid.style.maxWidth = "520px";
    for (var l = 5; l >= 1; l--) {
      var side = h("div", { class: "small muted", text: l === 5 ? "Likely 5" : String(l) });
      side.style.alignSelf = "center";
      side.style.textAlign = "right";
      side.style.paddingRight = "6px";
      grid.appendChild(side);
      for (var i = 1; i <= 5; i++) {
        var n = m[l - 1][i - 1];
        var rating = ratingOf(l * i);
        var on = picked && picked[0] === l && picked[1] === i;
        var cell = h("button", { type: "button", class: "secondary", title: "Likelihood " + l + ", impact " + i + ", score " + l * i + ": " + n + (n === 1 ? " risk" : " risks"), text: n ? String(n) : "", onclick: (function (ll, ii) { return function () { onPick(ll, ii); }; })(l, i) });
        cell.style.background = RATING_COLOUR[rating];
        cell.style.opacity = n || on ? "1" : "0.45";
        cell.style.color = rating === "critical" || rating === "high" ? "#fff" : "#1E1E1C";
        cell.style.minHeight = "48px";
        cell.style.fontWeight = "500";
        cell.style.border = on ? "2px solid #1E1E1C" : "1px solid rgba(0,0,0,.05)";
        grid.appendChild(cell);
      }
    }
    grid.appendChild(h("div"));
    for (var j = 1; j <= 5; j++) {
      var foot = h("div", { class: "small muted", text: j === 5 ? "5 Severe" : String(j) });
      foot.style.textAlign = "center";
      grid.appendChild(foot);
    }
    return h("div", null, grid, h("p", { class: "small muted", text: "Up: likelihood. Across: impact. Click a square to list those risks." }));
  }

  function riskTable(list) {
    if (!list.length) return h("p", { class: "muted", text: "No risks match." });
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, ["Risk", "Category", "Owner", "L", "I", "Score", "Rating", "Status", "Review by"].map(function (t) { return h("th", { text: t }); }))),
      h("tbody", null, list.map(function (r) {
        var late = r.reviewDate && r.status !== "closed" && r.reviewDate < A.todayIso();
        return h("tr", { class: "click" + (r.status === "closed" ? " muted" : ""), onclick: function () { location.hash = "#/reg/risks/" + r.id; } },
          h("td", { text: r.title }),
          h("td", { text: label(CATEGORIES, r.category) }),
          h("td", { text: r.owner || "-" }),
          h("td", { class: "num", text: r.likelihood || "-" }),
          h("td", { class: "num", text: r.impact || "-" }),
          h("td", { class: "num", text: r.score || "-" }),
          h("td", null, ratingPill(r.rating)),
          h("td", { text: label(RISK_STATUSES, r.status) }),
          h("td", null, r.reviewDate ? A.date(r.reviewDate) : "-", late ? [" ", h("span", { class: "pill overdue", text: "Overdue" })] : null));
      }))));
  }

  function risksPage() {
    A.show(h("h1", { text: "Risks" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "riskmatrix"); }).then(function (data) {
      var picked = null;
      var category = A.select("category", [["", "All"]].concat(CATEGORIES), "");
      var status = A.select("status", [["", "Not closed"], ["all", "All"]].concat(RISK_STATUSES), "");
      var mapHolder = h("div");
      var listHolder = h("div");

      function draw() {
        mapHolder.textContent = "";
        mapHolder.appendChild(heatMap(data.matrix, picked, function (l, i) {
          picked = picked && picked[0] === l && picked[1] === i ? null : [l, i];
          draw();
        }));
        var list = data.risks.filter(function (r) {
          if (category.value && r.category !== category.value) return false;
          if (!status.value && r.status === "closed") return false;
          if (status.value && status.value !== "all" && r.status !== status.value) return false;
          if (picked && (Number(r.likelihood) !== picked[0] || Number(r.impact) !== picked[1])) return false;
          return true;
        });
        listHolder.textContent = "";
        A.append(listHolder,
          picked ? h("p", { class: "small" }, "Showing likelihood " + picked[0] + ", impact " + picked[1] + ". ",
            h("button", { type: "button", class: "link", text: "Show all", onclick: function () { picked = null; draw(); } })) : null,
          riskTable(list));
      }
      category.addEventListener("change", draw);
      status.addEventListener("change", draw);

      var b = data.byRating || {};
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Risks" }), h("a", { class: "button", href: "#/reg/risks/new", text: "Add a risk" })),
        UI.tabs("risks"),
        h("div", { class: "stats" },
          A.stat(b.critical || 0, "critical", true), A.stat(b.high || 0, "high", true), A.stat(b.medium || 0, "medium"), A.stat(b.low || 0, "low"),
          b.unscored ? A.stat(b.unscored, "not scored") : null),
        h("section", { class: "panel" }, mapHolder),
        h("div", { class: "row" }, A.field("Category", category), A.field("Status", status)),
        h("br"), listHolder,
        h("p", { class: "small muted" }, "Score is likelihood times impact. 1 to 4 low, 5 to 9 medium, 10 to 15 high, 16 to 25 critical. ",
          h("a", { href: "#/reg/risks", text: "Full register" }), ", ", h("a", { href: "#/reg/decisions", text: "board actions" }), "."));
      draw();
    }).catch(function (e) { A.show(h("h1", { text: "Risks" }), h("p", { class: "error", text: e.message })); });
  }

  // ------------------------------------------------------------------------
  // Board pack
  // ------------------------------------------------------------------------

  // Figures that are money in pence, by the names the modules use.
  var MONEY = /rent|income|arrears|amount|value|payment|premium|cost|thisyear|received|expected|spend|balance/i;

  // A module with no card of its own: its plain numbers as stats.
  function genericSection(s) {
    var stats = [];
    Object.keys(s).forEach(function (k) {
      var v = s[k];
      if (typeof v === "number") stats.push(A.stat(MONEY.test(k) && Number.isInteger(v) && v > 999 ? A.money(v) : v, A.cap(k.replace(/([A-Z])/g, " $1").toLowerCase())));
      else if (Array.isArray(v)) stats.push(A.stat(v.length, A.cap(k.replace(/([A-Z])/g, " $1").toLowerCase())));
    });
    return stats.length ? h("div", { class: "stats" }, stats) : h("p", { class: "small muted", text: "Nothing to report." });
  }

  function moduleSection(name, s) {
    var body;
    if (s && s.error) body = h("p", { class: "error", text: s.error });
    else if (UI.cards[name] && name !== "governance") {
      try { body = UI.cards[name](s); } catch (e) { body = genericSection(s); }
    } else body = genericSection(s || {});
    return h("section", { class: "panel" }, h("h2", { text: MODULE_NAMES[name] || A.cap(name) }), body);
  }

  function printPage() {
    // The admin CSP blocks inline style elements, so hide the page header
    // directly for the print and put it back afterwards.
    var hide = [document.querySelector(".top"), document.querySelector("nav.tabs"), document.getElementById("bp-print")];
    var was = hide.map(function (el) { return el ? el.style.display : null; });
    hide.forEach(function (el) { if (el) el.style.display = "none"; });
    function restore() {
      hide.forEach(function (el, i) { if (el) el.style.display = was[i]; });
      window.removeEventListener("afterprint", restore);
    }
    window.addEventListener("afterprint", restore);
    window.print();
    // Some browsers block in print(); others return at once and fire afterprint later.
    setTimeout(restore, 1000);
  }

  function boardPackPage() {
    A.show(h("h1", { text: "Board pack" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "boardpack"); }).then(function (p) {
      var b = p.risks.byRating || {};
      var names = Object.keys(p.modules || {}).filter(function (m) { return m !== "governance"; });
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Board pack" }),
          h("button", { type: "button", id: "bp-print", text: "Print", onclick: printPage })),
        UI.tabs("boardpack"),
        h("p", { class: "muted", text: "Witherslack Hall Estate. Figures as at " + A.date(p.date) + "." }),

        h("section", { class: "panel" }, h("h2", { text: "Headlines" }),
          h("div", { class: "stats" },
            A.stat(p.calendar.overdue, "obligations overdue", true),
            A.stat(p.calendar.due, "due in 30 days"),
            A.stat(p.risks.open, "open risks"),
            A.stat((b.critical || 0) + (b.high || 0), "high or critical risks", true),
            A.stat(p.decisionsDue.length, "board actions due or overdue", true))),

        h("section", { class: "panel" }, h("h2", { text: "Top risks" }),
          p.risks.top.length ? riskTable(p.risks.top) : h("p", { class: "muted", text: "No open risks recorded." })),

        h("section", { class: "panel" }, h("h2", { text: "Board actions due" }),
          p.decisionsDue.length ? h("div", { class: "table-wrap" }, h("table", null,
            h("thead", null, h("tr", null, ["Action", "Owner", "Due", "Status", ""].map(function (t) { return h("th", { text: t }); }))),
            h("tbody", null, p.decisionsDue.map(function (d) {
              return h("tr", null,
                h("td", null, link("decisions", d.id, d.title)),
                h("td", { text: d.owner || "-" }),
                h("td", { text: d.due ? A.date(d.due) : "No date" }),
                h("td", { text: label(DECISION_STATUSES, d.status) }),
                h("td", null, UI.pill(d.urgency)));
            })))) : h("p", { class: "muted", text: "No board actions due." })),

        h("section", { class: "panel" }, h("h2", { text: "Overdue obligations" }),
          UI.calendarTable(p.calendar.overdueItems || []),
          p.calendar.overdue > (p.calendar.overdueItems || []).length ? h("p", { class: "small muted", text: "Showing the first " + p.calendar.overdueItems.length + " of " + p.calendar.overdue + ". See the calendar for the rest." }) : null),

        names.map(function (m) { return moduleSection(m, p.modules[m]); }));
    }).catch(function (e) { A.show(h("h1", { text: "Board pack" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("risks", risksPage);
  A.page("boardpack", boardPackPage);
  UI.extraTabs.push(["#/risks", "Risks", "risks"], ["#/boardpack", "Board pack", "boardpack"]);
})();
