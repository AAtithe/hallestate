// Estate lease schedule screens: the schedule of commercial, agricultural and
// sporting lettings with their review cycles, a ten year timeline, income by
// year, the overview card and a lease events panel on tenancy pages. Data
// comes from api/_lib/estate/leases.js.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var SCOPES = [["commercial", "Commercial"], ["agricultural", "Agricultural"], ["sporting", "Sporting and licences"], ["all", "All"]];
  var NON_RESIDENTIAL = ["business-1954-out", "business-1954-protected", "fbt", "ahah-1986", "licence", "long-lease", "other"];
  var SCOPE_COLOURS = { commercial: "#9dbbd8", agricultural: "#a9cda0", sporting: "#e3c98f" };
  var RED_FLAGS = { "holding-over": 1, "review-overdue": 1, "s25-open": 1, "no-lease": 1 };
  var REPAIRING = { fri: "FRI", iri: "IRI", internal: "Internal", landlord: "Landlord", other: "Other" };
  var BASIS = { "open-market-upward-only": "OMV upward only", "open-market": "OMV", rpi: "RPI", cpi: "CPI", "fixed-steps": "Fixed steps", turnover: "Turnover", statutory: "Statutory", none: "None" };

  function years(v) { return v === null || v === undefined ? "-" : v.toFixed(1) + " yrs"; }
  function d(v) { return v ? A.date(v) : "-"; }
  function money(v) { return v ? A.money(v) : "-"; }

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.leases = function (s) {
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/leases", text: "Lease schedule" })),
      h("div", { class: "stats" },
        A.stat(A.money(s.passingRent), "passing rent"),
        A.stat(years(s.wault), "WAULT to expiry"),
        A.stat(s.reviewsIn12, "reviews in 12 months"),
        A.stat(s.holdingOver, "holding over", true)),
      h("p", { class: "small muted", text: s.lets + " commercial, farm and sporting lettings (" + s.commercial + " commercial). " +
        s.expiriesIn12 + " expiring in the next 12 months. WAULT to break " + years(s.waultToBreak) + "." }));
  };

  // ------------------------------------------------------------------------
  // Schedule table
  // ------------------------------------------------------------------------

  var COLUMNS = [
    ["propertyName", "Property", function (r) { return h("td", null, r.propertyName, h("div", { class: "small muted", text: r.kind || "" })); }],
    ["tenant", "Tenant", function (r) { return h("td", null, r.tenant, r.permittedUse ? h("div", { class: "small muted", text: r.permittedUse }) : null); }],
    ["typeLabel", "Type", function (r) { return h("td", null, r.typeLabel, r.status1954 ? h("div", { class: "small muted", text: r.status1954 }) : null); }],
    ["start", "Start", function (r) { return h("td", { text: d(r.start) }); }],
    ["end", "Expiry", function (r) { return h("td", { title: r.endFromTerm ? "From the start date and term" : null, text: d(r.end) + (r.endFromTerm ? "*" : "") }); }],
    ["unexpired", "Unexpired", function (r) { return h("td", { class: "num", text: years(r.unexpired) }); }],
    ["unexpiredToBreak", "To break", function (r) { return h("td", { class: "num", text: years(r.unexpiredToBreak) }); }],
    ["rent", "Rent a year", function (r) { return h("td", { class: "num" }, A.money(r.rent), r.rentPerAcre ? h("div", { class: "small muted", text: A.money(r.rentPerAcre) + " an acre" }) : null); }],
    ["reviewCycleYears", "Reviews", function (r) {
      return h("td", { text: (r.reviewCycleYears ? "Every " + r.reviewCycleYears + " yrs" : "-") + (r.reviewBasis ? ", " + BASIS[r.reviewBasis] : "") + (r.upwardOnly && r.reviewBasis !== "open-market-upward-only" ? ", upward only" : "") });
    }],
    ["lastReview", "Last review", function (r) { return h("td", { text: d(r.lastReview) }); }],
    ["nextReview", "Next review", function (r) { return h("td", { text: d(r.nextReview) }); }],
    ["nextBreakDate", "Next break", function (r) {
      return h("td", null, r.nextBreak ? d(r.nextBreak.date) : "-", r.nextBreak && r.nextBreak.noticeBy ? h("div", { class: "small muted", text: "Notice by " + A.date(r.nextBreak.noticeBy) }) : null);
    }],
    ["repairing", "Repairs", function (r) { return h("td", { text: REPAIRING[r.repairing] || "-" }); }],
    ["serviceCharge", "Service charge", function (r) { return h("td", { class: "num", text: money(r.serviceCharge) }); }],
    ["rentDeposit", "Deposit", function (r) { return h("td", { class: "num", text: money(r.rentDeposit) }); }],
    ["flagCount", "Flags", function (r) {
      return h("td", null, r.flags.map(function (f) { return h("span", { class: "pill " + (RED_FLAGS[f.key] ? "requested" : "declined"), style: "margin:0 2px 2px 0", text: f.label }); }));
    }],
  ];

  function sortValue(r, key) {
    if (key === "nextBreakDate") return r.nextBreak ? r.nextBreak.date : null;
    if (key === "flagCount") return r.flags.length;
    return r[key];
  }

  function scheduleTable(rows) {
    var state = { key: "propertyName", dir: 1 };
    var body = h("tbody");
    var heads = COLUMNS.map(function (c) {
      var num = ["unexpired", "unexpiredToBreak", "rent", "serviceCharge", "rentDeposit"].indexOf(c[0]) >= 0;
      return h("th", { class: num ? "num" : null, style: "cursor:pointer", title: "Sort by " + c[1].toLowerCase(), text: c[1], onclick: function () {
        state.dir = state.key === c[0] ? -state.dir : 1;
        state.key = c[0];
        draw();
      } });
    });
    function draw() {
      var sorted = rows.slice().sort(function (a, b) {
        var x = sortValue(a, state.key), y = sortValue(b, state.key);
        // Blanks always go last, whichever way the column is sorted.
        if (x === null || x === undefined || x === "") return y === null || y === undefined || y === "" ? 0 : 1;
        if (y === null || y === undefined || y === "") return -1;
        return (typeof x === "number" ? x - y : String(x).localeCompare(String(y), "en", { numeric: true })) * state.dir;
      });
      heads.forEach(function (th, i) { th.textContent = COLUMNS[i][1] + (COLUMNS[i][0] === state.key ? (state.dir > 0 ? " ^" : " v") : ""); });
      body.textContent = "";
      sorted.forEach(function (r) {
        A.append(body, h("tr", { class: "click", onclick: function () { location.hash = "#/reg/tenancies/" + r.id; } }, COLUMNS.map(function (c) { return c[2](r); })));
      });
    }
    draw();
    return h("div", { class: "table-wrap" }, h("table", null, h("thead", null, h("tr", null, heads)), body));
  }

  function groupTable(title, groups) {
    return h("div", null, h("h3", { text: title }), h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, h("th", { text: "" }), h("th", { class: "num", text: "Lettings" }), h("th", { class: "num", text: "Rent a year" }))),
      h("tbody", null, groups.map(function (g) { return h("tr", null, h("td", { text: g.label }), h("td", { class: "num", text: String(g.count) }), h("td", { class: "num", text: A.money(g.rent) })); })))));
  }

  // ------------------------------------------------------------------------
  // Income by year: one bar per calendar year
  // ------------------------------------------------------------------------

  function incomeChart(income) {
    var max = income.years.reduce(function (m, y) { return Math.max(m, y.rent); }, 0) || 1;
    var bars = income.years.map(function (y) {
      var pct = Math.round((y.rent / max) * 100);
      var ending = y.ending.length ? y.ending.length + " ending: " + y.ending.map(function (e) { return e.tenant + " " + A.date(e.date) + (e.protected ? " (1954 Act, may stay)" : ""); }).join("; ") : "";
      return h("div", { style: "flex:1;display:flex;flex-direction:column;align-items:center;min-width:44px", title: y.year + ": " + A.money(y.rent) + (ending ? ". " + ending : "") },
        h("div", { class: "small", style: "white-space:nowrap", text: "£" + Math.round(y.rent / 100000) + "k" }),
        h("div", { style: "height:160px;width:70%;display:flex;align-items:flex-end" },
          h("div", { style: "width:100%;height:" + pct + "%;background:#4a7aa8;border-radius:2px 2px 0 0" })),
        h("div", { class: "small", text: String(y.year) }),
        h("div", { class: "small muted", text: y.ending.length ? y.ending.length + " end" : "" }));
    });
    return h("div", null,
      h("div", { style: "display:flex;gap:4px;align-items:flex-end;padding:8px 0" }, bars),
      h("p", { class: "small muted", text: income.note + " Hover a bar for the leases ending that year." }),
      income.fixedSteps.length ? h("p", { class: "small muted", text: "Fixed steps not modelled, review dates only: " + income.fixedSteps.map(function (f) { return f.tenant; }).join(", ") + "." }) : null);
  }

  // ------------------------------------------------------------------------
  // Timeline: one row per lease across the window
  // ------------------------------------------------------------------------

  function timelineChart(tl) {
    var t0 = Date.parse(tl.from), t1 = Date.parse(tl.to), span = t1 - t0;
    function pos(iso) { return Math.max(0, Math.min(100, ((Date.parse(iso) - t0) / span) * 100)); }
    function abs(left, extra) { return "position:absolute;left:" + left.toFixed(2) + "%;" + (extra || ""); }
    var todayPct = pos(tl.today);

    var axis = h("div", { style: "position:relative;height:18px;margin-left:220px" });
    for (var y = 0; y <= tl.years; y++) {
      var iso = (Number(tl.from.slice(0, 4)) + y) + "-01-01";
      A.append(axis, h("div", { class: "small muted", style: abs(pos(iso), "top:0;border-left:1px solid #ccc;padding-left:2px;height:18px"), text: y < tl.years ? iso.slice(0, 4) : "" }));
    }

    var rows = tl.rows.map(function (r) {
      var track = h("div", { style: "position:relative;flex:1;height:22px;background:#faf8f3;border-bottom:1px solid #eee" });
      var start = r.start && r.start > tl.from ? r.start : tl.from;
      var end = r.end && r.end < tl.to ? r.end : tl.to;
      if (!(r.end && r.end < tl.from) && !(r.start && r.start > tl.to)) {
        A.append(track, h("div", { title: r.tenant + ": " + (r.start ? A.date(r.start) : "start not recorded") + " to " + (r.end ? A.date(r.end) : "no end date"),
          style: abs(pos(start), "top:5px;height:12px;width:" + Math.max(0.3, pos(end) - pos(start)).toFixed(2) + "%;background:" + (SCOPE_COLOURS[r.scope] || "#ccc") + ";border-radius:2px" + (r.end ? "" : ";background-image:linear-gradient(90deg,transparent 85%,#faf8f3)")) }));
      }
      if (r.s25Window) {
        A.append(track, h("div", { title: "Section 25 window " + A.date(r.s25Window.from) + " to " + A.date(r.s25Window.to),
          style: abs(pos(r.s25Window.from), "top:0;height:22px;width:" + Math.max(0.3, pos(r.s25Window.to) - pos(r.s25Window.from)).toFixed(2) + "%;background:rgba(176,58,46,.18)") }));
      }
      r.events.forEach(function (e) {
        var p = pos(e.date), tip = A.date(e.date) + ": " + e.note;
        if (e.type === "review") A.append(track, h("div", { title: tip, style: abs(p, "top:6px;width:9px;height:9px;margin-left:-5px;background:#1f4e79;transform:rotate(45deg)") }));
        else if (e.type === "break") A.append(track, h("div", { title: tip, style: abs(p, "top:1px;width:2px;height:20px;background:#b03a2e") }));
        else if (e.type === "break-notice" || e.type === "review-notice-deadline") A.append(track, h("div", { title: tip, style: abs(p, "top:15px;width:6px;height:6px;margin-left:-3px;border-radius:50%;background:#b07a1e") }));
        else if (e.type === "expiry") A.append(track, h("div", { title: tip, style: abs(p, "top:2px;width:4px;height:18px;margin-left:-4px;background:#333") }));
      });
      A.append(track, h("div", { style: abs(todayPct, "top:0;height:22px;border-left:2px dashed #d4a017") }));
      return h("div", { style: "display:flex;align-items:center" },
        h("div", { class: "small", style: "width:220px;flex:none;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;padding-right:6px", title: r.tenant + ", " + r.propertyName + ", " + r.typeLabel },
          h("a", { href: "#/reg/tenancies/" + r.id, text: r.tenant }), h("span", { class: "muted", text: ", " + r.propertyName })),
        track);
    });

    function key(style, text) { return h("span", { class: "small", style: "margin-right:14px;white-space:nowrap" }, h("span", { style: "display:inline-block;vertical-align:middle;margin-right:4px;" + style }), text); }
    var legend = h("div", { style: "margin:8px 0" },
      key("width:18px;height:10px;background:" + SCOPE_COLOURS.commercial, "Commercial"),
      key("width:18px;height:10px;background:" + SCOPE_COLOURS.agricultural, "Agricultural"),
      key("width:18px;height:10px;background:" + SCOPE_COLOURS.sporting, "Sporting and licences"),
      key("width:8px;height:8px;background:#1f4e79;transform:rotate(45deg)", "Rent review"),
      key("width:2px;height:14px;background:#b03a2e", "Break"),
      key("width:6px;height:6px;border-radius:50%;background:#b07a1e", "Notice deadline"),
      key("width:4px;height:14px;background:#333", "Expiry"),
      key("width:18px;height:10px;background:rgba(176,58,46,.18)", "Section 25 window"),
      key("width:0;height:14px;border-left:2px dashed #d4a017", "Today"));

    return h("div", null, legend,
      tl.rows.length ? h("div", { style: "overflow-x:auto" }, h("div", { style: "min-width:760px" }, axis, rows)) : h("p", { class: "muted", text: "No lettings to show." }));
  }

  // ------------------------------------------------------------------------
  // The page
  // ------------------------------------------------------------------------

  function leasesPage(parts) {
    var scope = parts && parts[0] && SCOPES.some(function (s) { return s[0] === parts[0]; }) ? parts[0] : "commercial";
    var csv = h("a", { class: "button secondary", href: A.exportUrl("leasecsv", { scope: scope }), text: "Download CSV" });
    var holder = h("div", null, h("p", { class: "muted", text: "Loading…" }));
    var scopeTabs = h("nav", { class: "tabs" }, SCOPES.map(function (s) {
      return h("a", { href: "#/leases/" + s[0], "aria-current": s[0] === scope ? "page" : null, text: s[1] });
    }));

    UI.load().then(function () {
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Lease schedule" }), csv),
        UI.tabs("leases"),
        h("p", { class: "muted", text: "Every current commercial, farm and sporting letting with its review cycle, breaks and expiry. WAULT is the average unexpired term weighted by passing rent; lettings with no end date are left out of it and counted apart. Expiry marked * is worked out from the start date and term." }),
        scopeTabs, h("br"), holder);
      return Promise.all([A.api("GET", "leaseschedule", { scope: scope }), A.api("GET", "leasetimeline", { scope: scope, years: 10 })]);
    }).then(function (res) {
      var s = res[0], tl = res[1], t = s.totals;
      holder.textContent = "";
      A.append(holder,
        h("div", { class: "stats" },
          A.stat(t.count, "lettings"),
          A.stat(A.money(t.rent), "passing rent a year"),
          A.stat(years(t.wault.years), "WAULT to expiry"),
          A.stat(years(t.waultToBreak.years), "WAULT to break"),
          A.stat(t.reviewsIn12, "reviews in 12 months"),
          A.stat(t.expiriesIn12, "expiries in 12 months"),
          A.stat(t.holdingOver, "holding over", true)),
        t.wault.noEnd.count ? h("p", { class: "small muted", text: t.wault.noEnd.count + " letting(s) with no end date, " + A.money(t.wault.noEnd.rent) + " a year, are not in the WAULT." }) : null,
        h("h2", { text: "Schedule" }),
        s.rows.length ? scheduleTable(s.rows) : h("p", { class: "muted", text: "No current lettings in this group." }),
        h("p", { class: "small muted", text: "Click a column heading to sort. Click a row to open the tenancy." }),
        h("h2", { text: "Ten year timeline" }),
        timelineChart(tl),
        h("h2", { text: "Passing rent by year" }),
        incomeChart(s.income),
        h("div", { class: "grid" }, groupTable("By type", s.byType), groupTable("By kind of property", s.byKind)));
    }).catch(function (e) { holder.textContent = e.message; });
  }

  A.page("leases", leasesPage);
  UI.extraTabs.push(["#/leases", "Lease schedule", "leases"]);

  // ------------------------------------------------------------------------
  // Lease events panel on tenancy pages
  // ------------------------------------------------------------------------

  UI.recordPanels.push(function (register, rec) {
    if (!register || register.name !== "tenancies" || NON_RESIDENTIAL.indexOf(rec.tenancyType) < 0) return null;
    var body = h("div", null, h("p", { class: "small muted", text: "Working out…" }));
    A.api("GET", "leaseevents", { tenancy: rec.id }).then(function (res) {
      body.textContent = "";
      A.append(body,
        h("p", { class: "small muted", text: (res.unexpired === null ? "No end date." : years(res.unexpired) + " unexpired.") + (res.nextReview ? " Next review " + A.date(res.nextReview) + "." : "") }),
        res.events.length ? h("ul", { class: "small" }, res.events.map(function (e) {
          return h("li", { title: e.note }, h("b", { text: A.date(e.date) }), " ", e.label, h("div", { class: "muted", text: e.note }));
        })) : h("p", { class: "small muted", text: "No lease events ahead. Add the term, review cycle and break dates under Lease terms." }));
    }).catch(function (e) { body.textContent = e.message; });
    return h("section", { class: "panel" }, h("div", { class: "bar" }, h("h3", { text: "Lease events" }), h("a", { href: "#/leases/all", class: "small", text: "Lease schedule" })), body);
  });
})();
