// Finance screens: one page, #/finance, with four tabs. Net yield ranks
// every property worst first with its workings; Reversion ranks ERV against
// passing rent with the date the rent can move; Budget sets budget against
// actual by business line and month; Cash shows the 13-week forecast with a
// bar for each week's closing balance. Figures that are estimates say so.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;
  var SVG = "http://www.w3.org/2000/svg";

  var TABS = [["yield", "Net yield"], ["reversion", "Reversion"], ["budget", "Budget"], ["cash", "Cash"]];
  var BASES = [["12m", "Last 12 months"], ["apr5", "Year to 5 April"], ["mar31", "Year to 31 March"]];
  var LINES = { lettings: "Lettings", woodlands: "Woodlands", orchards: "Orchards", halecat: "Halecat", grants: "Grants", sporting: "Sporting", overheads: "Estate overheads" };
  var KIND_TEXT = { rent: "Rent", grant: "Grant", claim: "Claim", repair: "Repair", maintenance: "Maintenance", insurance: "Insurance", obligation: "Obligation", manual: "Cash line" };

  function th(list) {
    return h("thead", null, h("tr", null, list.map(function (t) {
      return Array.isArray(t) ? h("th", { class: t[1], text: t[0] }) : h("th", { text: t });
    })));
  }
  function percent(n) {
    return n === null || n === undefined ? "-" : n.toFixed(2) + "%";
  }
  function signed(p) {
    return p === null || p === undefined ? "-" : (p > 0 ? "+" : "") + A.money(p);
  }
  function estimate() {
    return h("span", { class: "pill requested", text: "estimate", title: "Worked out from an estimate, not an invoice" });
  }
  function goodBad(v, favourable) {
    var td = h("td", { class: "num", text: signed(v) });
    if (v) td.style.color = favourable ? "var(--good-text)" : "var(--bad-text)";
    return td;
  }
  function errorPage(title, e) {
    A.show(h("h1", { text: title }), h("p", { class: "error", text: e.message }));
  }
  function tabBar(current) {
    return h("div", { class: "tabs" }, TABS.map(function (t) {
      return h("a", { href: "#/finance/" + t[0], "aria-current": t[0] === current ? "page" : null, text: t[1] });
    }));
  }
  function frame(tab, title, sub) {
    return [
      h("div", { class: "bar" }, h("h1", { text: "Finance" }), h("span", { class: "muted", text: sub || "" })),
      UI.tabs("finance"),
      tabBar(tab),
      title ? h("h2", { text: title }) : null,
    ];
  }
  function notes(list) {
    return list && list.length ? h("div", { class: "info-box small" }, list.map(function (n) { return h("p", { text: n }); })) : null;
  }
  function warnings(list) {
    return list && list.length ? h("div", { class: "alert-box" }, list.map(function (n) { return h("p", { text: n }); })) : null;
  }

  // ------------------------------------------------------------------------
  // Net yield
  // ------------------------------------------------------------------------

  var yieldState = { basis: "12m", year: "" };

  function workingsCell(r) {
    var list = h("ul", { class: "small" }, r.workings.map(function (w) {
      return h("li", null, w.text + ": " + A.money(w.amount), w.estimate ? [" ", estimate()] : null);
    }));
    var d = h("details", null, h("summary", { class: "small", text: r.workings.length + " lines" }), list,
      r.warnings.length ? h("ul", { class: "small" }, r.warnings.map(function (w) { return h("li", { class: "error", text: w }); })) : null);
    return h("td", null, d);
  }

  function yieldTable(rows) {
    if (!rows.length) return h("p", { class: "small muted", text: "No properties yet." });
    return h("div", { class: "table-wrap" }, h("table", null,
      th(["#", "Property", ["Value", "num"], ["Rent due", "num"], ["Received", "num"], ["Repairs", "num"], ["Jobs", "num"], ["Xero", "num"], ["Insurance", "num"], ["Net income", "num"], ["Gross", "num"], ["Net", "num"], ["£ per ha", "num"], "Workings"]),
      h("tbody", null, rows.map(function (r) {
        return h("tr", null,
          h("td", { class: "num", text: String(r.rank) }),
          h("td", null, h("a", { href: "#/reg/properties/" + r.property, text: r.name }),
            h("div", { class: "small muted", text: (r.kind || "") + ", " + (LINES[r.businessLine] || r.businessLine) + (r.toConfirm ? ", to confirm" : "") })),
          h("td", { class: "num", text: r.capitalValue ? A.money(r.capitalValue) : "No value" }),
          h("td", { class: "num", text: A.money(r.rentDue) }),
          h("td", { class: "num" }, A.money(r.rentReceived), r.collected !== null ? h("div", { class: "small muted", text: r.collected + "%" }) : null),
          h("td", { class: "num", text: A.money(r.costs.repairs) }),
          h("td", { class: "num", text: A.money(r.costs.maintenance) }),
          h("td", { class: "num", text: A.money(r.costs.xero) }),
          h("td", { class: "num" }, A.money(r.costs.insurance), r.costs.insurance ? h("div", null, estimate()) : null),
          h("td", { class: "num", text: A.money(r.netIncome) }),
          h("td", { class: "num", text: percent(r.grossYield) }),
          h("td", { class: "num" }, h("b", { text: percent(r.netYield) })),
          h("td", { class: "num", text: r.rentPerHa ? A.money(r.rentPerHa) : "-", title: r.hectares ? r.hectares + " ha" : "" }),
          workingsCell(r));
      }))));
  }

  function rollTable(groups, first) {
    return h("div", { class: "table-wrap" }, h("table", null,
      th([first, ["Properties", "num"], ["Rent due", "num"], ["Costs", "num"], ["Net income", "num"], ["Value", "num"], ["Gross", "num"], ["Net", "num"]]),
      h("tbody", null, groups.map(function (g) {
        return h("tr", null, h("td", { text: g.label }), h("td", { class: "num", text: g.count + (g.valued < g.count ? " (" + g.valued + " valued)" : "") }),
          h("td", { class: "num", text: A.money(g.rentDue) }), h("td", { class: "num", text: A.money(g.costs) }), h("td", { class: "num", text: A.money(g.netIncome) }),
          h("td", { class: "num", text: A.money(g.capitalValue) }), h("td", { class: "num", text: percent(g.grossYield) }), h("td", { class: "num", text: percent(g.netYield) }));
      }))));
  }

  function yieldPage() {
    var params = { basis: yieldState.basis, year: yieldState.basis === "12m" ? "" : yieldState.year };
    A.show.apply(null, frame("yield", null, "Loading…"));
    A.api("GET", "netyield", params).then(function (y) {
      var basis = A.select("basis", BASES, yieldState.basis);
      var year = h("input", { name: "year", inputmode: "numeric", placeholder: "Year it ends", value: yieldState.year, style: "width:7em" });
      year.disabled = basis.value === "12m";
      basis.addEventListener("change", function () { year.disabled = basis.value === "12m"; });
      var go = h("button", { type: "button", text: "Show", onclick: function () { yieldState.basis = basis.value; yieldState.year = year.value.trim(); yieldPage(); } });
      var t = y.totals;
      var u = y.uncoded;
      A.show.apply(null, frame("yield", null, A.date(y.period.from) + " to " + A.date(y.period.to) + (y.period.partYear ? ", part year" : "")).concat([
        h("div", { class: "row" }, A.field("Period", basis), A.field("Year ends in", year), go,
          h("a", { class: "button secondary", href: A.exportUrl("netyieldcsv", params), text: "Download CSV" })),
        h("div", { class: "stats" },
          A.stat(percent(t.grossYield), "gross yield"),
          A.stat(percent(t.netYield), "net yield"),
          A.stat(A.money(t.netIncome), "net income"),
          A.stat(t.valued + " of " + t.properties, "properties valued"),
          A.stat(u.count ? A.money(u.amount) : 0, "Xero spend not coded", true)),
        u.count ? h("div", { class: "alert-box" },
          h("p", null, h("b", { text: "Costs not yet coded. " }), u.count + " Xero payment" + (u.count === 1 ? "" : "s") + " in the period, " + A.money(u.amount) + ", not coded to a property, so not in any yield below."),
          h("ul", { class: "small" }, u.lines.map(function (l) { return h("li", { text: A.date(l.date) + "  " + (l.contact || "") + " " + (l.reference || "") + "  " + A.money(l.amount) }); }))) : null,
        t.insuranceUnallocated ? h("p", { class: "small muted", text: "Insurance not tied to any property: " + A.money(t.insuranceUnallocated) + " (" + y.insuranceUnallocated.map(function (p) { return p.title; }).join(", ") + "). Name the properties on the policy to share it." }) : null,
        h("section", { class: "panel" }, h("h2", { text: "By property, worst net yield first" }), yieldTable(y.rows)),
        h("section", { class: "panel" }, h("h2", { text: "By business line" }), rollTable(y.byBusinessLine, "Business line")),
        h("section", { class: "panel" }, h("h2", { text: "By kind" }), rollTable(y.byKind, "Kind")),
        notes(y.notes)]));
    }).catch(function (e) { errorPage("Finance", e); });
  }

  // ------------------------------------------------------------------------
  // Reversion
  // ------------------------------------------------------------------------

  function reversionPage() {
    A.show.apply(null, frame("reversion", null, "Loading…"));
    A.api("GET", "reversion").then(function (r) {
      var t = r.totals;
      var table = r.rows.length ? h("div", { class: "table-wrap" }, h("table", null,
        th(["Tenancy", "Property", ["Rent", "num"], ["ERV", "num"], ["Reversion", "num"], "Rent can move", "Basis", "Valued"]),
        h("tbody", null, r.rows.map(function (x) {
          return h("tr", null,
            h("td", null, h("a", { href: "#/reg/tenancies/" + x.id, text: x.tenant }), x.toConfirm ? h("div", { class: "small muted", text: "To confirm" }) : null),
            h("td", null, h("a", { href: "#/reg/properties/" + x.property, text: x.propertyName })),
            h("td", { class: "num", text: A.money(x.rent) }),
            h("td", { class: "num" }, h("a", { href: "#/reg/valuations/" + x.valuation, text: A.money(x.erv) })),
            goodBad(x.reversion, x.reversion >= 0),
            h("td", null, x.moveDate ? A.date(x.moveDate) : "Not known", h("div", { class: "small muted", text: x.moveFrom || "add a review date" })),
            h("td", { text: x.basisLabel + (x.valuer ? ", " + x.valuer : "") }),
            h("td", null, x.date ? A.date(x.date) : "-", x.stale ? h("div", { class: "small error", text: "Over 2 years old" }) : null));
        })))) : h("p", { class: "small muted", text: "No rental values yet. Add the ERV for each letting from the agent's advice or comparables." });
      A.show.apply(null, frame("reversion", null, A.date(r.today)).concat([
        h("div", { class: "stats" },
          A.stat(A.money(t.reversion), "a year above passing rents"),
          A.stat(A.money(t.within12Months), "of it can move in 12 months"),
          A.stat(A.money(t.overRented), "over-rented"),
          A.stat(t.noErv, "lettings with no ERV", true),
          A.stat(t.stale, "ERVs over 2 years old", true)),
        h("p", null, UI.addLink("valuations", "Add a rental value", {})),
        h("section", { class: "panel" }, h("h2", { text: "Rent review programme by value" }),
          h("p", { class: "small muted", text: "ERV less passing rent, largest first. The date is the earliest the rent can move: from the rent review rules for the tenancy type, then the lease review, the review date, or the end of the lease." }),
          table),
        r.missing.length ? h("section", { class: "panel" }, h("h2", { text: "No ERV recorded" }),
          h("div", { class: "table-wrap" }, h("table", null, th(["Tenancy", "Property", ["Rent", "num"], ""]),
            h("tbody", null, r.missing.map(function (m) {
              return h("tr", null, h("td", null, h("a", { href: "#/reg/tenancies/" + m.id, text: m.tenant })), h("td", { text: m.propertyName }),
                h("td", { class: "num", text: A.money(m.rent) }), h("td", null, UI.addLink("valuations", "Add ERV", { tenancy: m.id })));
            }))))) : null]));
    }).catch(function (e) { errorPage("Finance", e); });
  }

  // ------------------------------------------------------------------------
  // Budget
  // ------------------------------------------------------------------------

  var budgetYear = "";

  function budgetGroup(g, rows, labels) {
    var body = [];
    rows.forEach(function (r) {
      var name = h("td", { rowspan: "3" }, h("a", { href: "#/reg/budgets/" + r.id, text: r.category }),
        h("div", { class: "small muted", text: (r.kind === "income" ? "Income" : "Cost") + ", " + r.actualLabel.toLowerCase() }),
        r.toConfirm ? h("div", { class: "small muted", text: "To confirm" }) : null);
      body.push(h("tr", null, name, h("td", { class: "small muted", text: "Budget" }),
        r.budget.map(function (v) { return h("td", { class: "num", text: A.money(v) }); }),
        h("td", { class: "num", text: A.money(r.ytdBudget) }), h("td", { class: "num", text: A.money(r.fullYear) })));
      body.push(h("tr", null, h("td", { class: "small muted", text: "Actual" }),
        r.actual.map(function (v) { return h("td", { class: "num", text: v === null ? "" : A.money(v) }); }),
        h("td", { class: "num", text: A.money(r.ytdActual) }), h("td", { class: "num", title: "Actual to date plus budget for the months left" }, A.money(r.forecast), h("div", { class: "small muted", text: "forecast" }))));
      var fav = r.kind === "income";
      body.push(h("tr", null, h("td", { class: "small muted", text: "Variance" }),
        r.monthVariance.map(function (v) { return v === null ? h("td") : goodBad(v, fav ? v >= 0 : v <= 0); }),
        goodBad(r.variance, r.favourable), goodBad(r.forecastVariance, fav ? r.forecastVariance >= 0 : r.forecastVariance <= 0)));
    });
    body.push(h("tr", null, h("td", { colspan: "2" }, h("b", { text: g.label + " net" })),
      g.actual.map(function (v, i) { return h("td", { class: "num small", text: A.money(rows[0].actual[i] === null ? g.budget[i] : v) }); }),
      h("td", { class: "num" }, h("b", { text: A.money(g.ytdActual) })), h("td", { class: "num" }, h("b", { text: A.money(g.forecast) }))));
    return h("section", { class: "panel" }, h("h2", { text: g.label }),
      h("div", { class: "table-wrap" }, h("table", null, th(["Line", ""].concat(labels.map(function (l) { return [l, "num"]; }), [["To date", "num"], ["Year", "num"]])), h("tbody", null, body))));
  }

  function budgetPage() {
    A.show.apply(null, frame("budget", null, "Loading…"));
    A.api("GET", "budgetactual", budgetYear ? { year: budgetYear } : null).then(function (b) {
      var years = b.years.length ? b.years : [b.year];
      var sel = A.select("year", years.map(function (y) { return [String(y), String(y)]; }), String(b.year));
      sel.addEventListener("change", function () { budgetYear = sel.value; budgetPage(); });
      var t = b.totals;
      A.show.apply(null, frame("budget", null, "Budget year " + b.year).concat([
        h("div", { class: "row" }, A.field("Budget year", sel), UI.addLink("budgets", "Add a budget line", { year: b.year, startMonth: "4" }),
          h("a", { class: "button secondary", href: "#/reg/budgets", text: "All budget lines" })),
        h("div", { class: "stats" },
          A.stat(A.money(t.ytdBudget), "net budget to date"),
          A.stat(A.money(t.ytdActual), "net actual to date"),
          A.stat(signed(t.variance), t.variance >= 0 ? "ahead of budget" : "behind budget", t.variance < 0),
          A.stat(A.money(t.forecast), "forecast for the year"),
          A.stat(A.money(t.fullYear), "full-year budget")),
        warnings(b.warnings),
        b.groups.length ? b.groups.map(function (g) {
          return budgetGroup(g, b.rows.filter(function (r) { return r.businessLine === g.key; }), b.monthLabels);
        }) : h("p", { class: "small muted", text: "No budget lines for " + b.year + ". Add one line per business line and category, with the twelve months." }),
        notes(b.notes)]));
    }).catch(function (e) { errorPage("Finance", e); });
  }

  // ------------------------------------------------------------------------
  // Cash
  // ------------------------------------------------------------------------

  function svg(tag, attrs) {
    var el = document.createElementNS(SVG, tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    return el;
  }

  // One bar per week for the closing balance, from a zero line. The lowest
  // week is labelled; below nil is drawn in the warning colour and labelled
  // in words as well, so it never rests on colour alone.
  function cashChart(weeks) {
    var W = 720;
    var H = 220;
    var pad = { l: 8, r: 8, t: 22, b: 26 };
    var vals = weeks.map(function (w) { return w.closing; });
    var max = Math.max(0, Math.max.apply(null, vals));
    var min = Math.min(0, Math.min.apply(null, vals));
    var span = max - min || 1;
    var y = function (v) { return pad.t + ((max - v) / span) * (H - pad.t - pad.b); };
    var slot = (W - pad.l - pad.r) / weeks.length;
    var bw = Math.max(8, slot - 6);
    var root = svg("svg", { viewBox: "0 0 " + W + " " + H, width: "100%", role: "img", "aria-label": "Closing balance each week for 13 weeks" });
    root.style.maxWidth = W + "px";
    root.style.display = "block";
    weeks.forEach(function (w, i) {
      var x = pad.l + i * slot + (slot - bw) / 2;
      var top = y(Math.max(0, w.closing));
      var height = Math.max(1, Math.abs(y(w.closing) - y(0)));
      var bar = svg("rect", { x: x, y: top, width: bw, height: height, rx: 4 });
      bar.style.fill = w.closing < 0 ? "var(--bad)" : "var(--estate)";
      bar.style.opacity = w.lowest ? "1" : "0.75";
      var tip = svg("title");
      tip.textContent = "Week of " + A.date(w.start) + ": closing " + A.money(w.closing) + " (in " + A.money(w.receipts) + ", out " + A.money(w.payments) + ")";
      bar.appendChild(tip);
      // A wider invisible target so the tooltip is easy to reach.
      var hit = svg("rect", { x: pad.l + i * slot, y: pad.t, width: slot, height: H - pad.t - pad.b, fill: "transparent" });
      hit.appendChild(tip.cloneNode(true));
      root.appendChild(bar);
      root.appendChild(hit);
      var lab = svg("text", { x: x + bw / 2, y: H - 8, "text-anchor": "middle", "font-size": "11" });
      lab.style.fill = "var(--muted)";
      lab.textContent = w.start.slice(8, 10) + "/" + w.start.slice(5, 7);
      root.appendChild(lab);
      if (w.lowest) {
        var low = svg("text", { x: Math.min(Math.max(x + bw / 2, 60), W - 60), y: w.closing < 0 ? Math.min(y(w.closing) + 14, H - pad.b + 12) : top - 6, "text-anchor": "middle", "font-size": "12", "font-weight": "600" });
        low.style.fill = "var(--ink)";
        low.textContent = "Lowest " + A.money(w.closing) + (w.closing < 0 ? ", below nil" : "");
        root.appendChild(low);
      }
    });
    var zero = svg("line", { x1: pad.l, x2: W - pad.r, y1: y(0), y2: y(0), "stroke-width": "1" });
    zero.style.stroke = "var(--line-strong)";
    root.appendChild(zero);
    return root;
  }

  function weekItems(w) {
    if (!w.items.length) return h("span", { class: "small muted", text: "Nothing" });
    return h("details", null, h("summary", { class: "small", text: w.items.length + " items" }),
      h("ul", { class: "small" }, w.items.map(function (i) {
        return h("li", null, A.date(i.date) + "  " + (KIND_TEXT[i.kind] || i.kind) + ": " + i.text + "  " + (i.amount ? A.money(i.amount) : ""), i.estimate && i.amount ? [" ", estimate()] : null);
      })));
  }

  function cashPage() {
    A.show.apply(null, frame("cash", null, "Loading…"));
    A.api("GET", "cashforecast").then(function (c) {
      var today = A.todayIso();
      var table = h("div", { class: "table-wrap" }, h("table", null,
        th(["Week of", ["Opening", "num"], ["In", "num"], ["Out", "num"], ["Net", "num"], ["Closing", "num"], "What"]),
        h("tbody", null, c.weeks.map(function (w) {
          var tr = h("tr", null,
            h("td", null, A.date(w.start), w.lowest ? h("div", { class: "small" }, h("b", { text: "Lowest point" })) : null),
            h("td", { class: "num", text: A.money(w.opening) }),
            h("td", { class: "num", text: A.money(w.receipts) }),
            h("td", { class: "num", text: A.money(w.payments) }),
            h("td", { class: "num", text: signed(w.net) }),
            h("td", { class: "num" }, h("b", { text: A.money(w.closing) }), w.estimate ? h("div", null, estimate()) : null),
            h("td", null, weekItems(w)));
          if (w.lowest) tr.style.background = w.closing < 0 ? "var(--bad-tint)" : "var(--warn-tint)";
          return tr;
        }))));
      A.show.apply(null, frame("cash", null, A.date(c.from) + " to " + A.date(c.to)).concat([
        h("div", { class: "stats" },
          A.stat(c.opening ? A.money(c.opening.amount) : "Not entered", c.opening ? "bank balance on " + A.date(c.opening.date) : "bank balance"),
          A.stat(A.money(c.lowest.closing), "lowest, week of " + A.date(c.lowest.start), c.lowest.closing < 0),
          A.stat(A.money(c.totals.closing), "closing in week 13"),
          A.stat(A.money(c.totals.estimated), "of the movement is estimated")),
        h("div", { class: "row" },
          UI.addLink("cashLines", "Enter the bank balance", { isBalance: true, date: today, description: "Bank balance" }),
          UI.addLink("cashLines", "Add a cash line", { date: today, recurs: "none" }),
          h("a", { class: "button secondary", href: "#/reg/cashLines", text: "All cash lines" })),
        warnings(c.warnings),
        h("section", { class: "panel" }, h("h2", { text: "Closing balance by week" }), cashChart(c.weeks)),
        h("section", { class: "panel" }, h("h2", { text: "Week by week" }), table),
        notes(c.notes)]));
    }).catch(function (e) { errorPage("Finance", e); });
  }

  // ------------------------------------------------------------------------
  // Page, sidebar and overview card
  // ------------------------------------------------------------------------

  function page(parts) {
    var tab = (parts && parts[0]) || "yield";
    UI.load().then(function () {
      if (tab === "reversion") return reversionPage();
      if (tab === "budget") return budgetPage();
      if (tab === "cash") return cashPage();
      return yieldPage();
    }).catch(function (e) { errorPage("Finance", e); });
  }

  A.page("finance", page);
  UI.extraTabs.push(["#/finance", "Finance", "finance"]);

  UI.cards.finance = function (s) {
    return h("section", { class: "card" },
      h("h3", { text: "Finance" }),
      h("div", { class: "stats" },
        A.stat(percent(s.netYield), "net yield, last 12 months"),
        A.stat(A.money(s.reversion || 0), "reversion a year"),
        A.stat(s.cashLowest === null ? "-" : A.money(s.cashLowest), "lowest cash in 13 weeks", s.cashLowest !== null && s.cashLowest < 0),
        A.stat(s.budgetVariance === null ? "-" : signed(s.budgetVariance), "against budget to date", s.budgetVariance !== null && s.budgetVariance < 0)),
      s.uncodedLines ? h("p", { class: "small error", text: s.uncodedLines + " Xero payments (" + A.money(s.uncodedSpend) + ") not coded to a property." }) : null,
      h("p", null, h("a", { href: "#/finance", text: "Net yield" }), " · ", h("a", { href: "#/finance/reversion", text: "Reversion" }), " · ",
        h("a", { href: "#/finance/budget", text: "Budget" }), " · ", h("a", { href: "#/finance/cash", text: "Cash" })));
  };

  UI.listFilters.budgets = [
    { key: "businessLine", label: "Business line", options: Object.keys(LINES).map(function (k) { return [k, LINES[k]]; }) },
    { key: "kind", label: "Income or cost", options: [["income", "Income"], ["cost", "Cost"]] },
  ];
  UI.listFilters.valuations = [
    { key: "basis", label: "Basis", options: [["comparables", "Comparables"], ["agent-opinion", "Agent's opinion"], ["indexation", "Indexation"]] },
  ];
})();
