// Rent review screens: the plan of current tenancies with what each may have
// and when, a bulk "Propose increase" panel with a preview, the reviews
// pipeline with Apply buttons, a rules reference, the overview card and the
// rent review record page.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var TYPES = [
    ["ast", "AST"], ["periodic", "Periodic assured"], ["regulated", "Regulated"], ["service", "Service"],
    ["business-1954-out", "Business, outside 1954 Act"], ["business-1954-protected", "Business, 1954 Act protected"],
    ["fbt", "FBT"], ["ahah-1986", "AHA 1986"], ["licence", "Licence"], ["long-lease", "Long lease"], ["family-use", "Family use"], ["other", "Other"],
  ];
  var PLAN_STATUSES = [
    ["can-increase-now", "Can increase now"], ["window-open", "Notice window open"], ["needs-tribunal-or-officer", "Apply to the Rent Officer"],
    ["not-yet", "Not yet"], ["check-lease", "Check the lease"], ["not-applicable", "Not applicable"],
  ];
  var PLAN_CLASS = { "can-increase-now": "confirmed", "window-open": "confirmed", "needs-tribunal-or-officer": "requested", "check-lease": "requested", "not-yet": "cancelled", "not-applicable": "cancelled" };
  var REVIEW_STATUSES = [
    ["proposed", "Proposed"], ["approved", "Approved"], ["served", "Notice served"], ["agreed", "Agreed"],
    ["challenged", "Challenged"], ["determined", "Determined"], ["in-effect", "In effect"], ["withdrawn", "Withdrawn"],
  ];
  var METHODS = [
    ["percent", "Percentage"], ["index", "Index (CPI or RPI)"], ["to-market", "To market rent"], ["fixed", "Fixed increase"],
    ["fair-rent", "Fair rent (Rent Officer)"], ["arbitration", "Arbitration"], ["lease-clause", "Lease review clause"], ["agreed", "Agreed with the tenant"],
  ];
  var SECTION13 = ["ast", "periodic"];

  function label(list, v) {
    for (var i = 0; i < list.length; i++) if (list[i][0] === v) return list[i][1];
    return v ? A.cap(String(v).replace(/-/g, " ")) : "-";
  }
  function planPill(status) {
    return h("span", { class: "pill " + (PLAN_CLASS[status] || ""), text: label(PLAN_STATUSES, status) });
  }
  function th(list) {
    return h("thead", null, h("tr", null, list.map(function (t) { return typeof t === "string" ? h("th", { text: t }) : h("th", null, t); })));
  }
  function percent(n) {
    return n === null || n === undefined ? "" : (n > 0 ? "+" : "") + n + "%";
  }

  // The same test the server makes before applying a review.
  function canApply(r, today) {
    if (!r.effectiveDate || r.effectiveDate > today) return false;
    if (r.status === "agreed" || r.status === "determined") return true;
    return r.status === "served" && SECTION13.indexOf(r.tenancyType) !== -1;
  }
  function applyButton(r, done) {
    var b = h("button", { type: "button", class: "secondary", text: "Apply", onclick: function () {
      if (!window.confirm("Put " + A.money(r.determinedRent || r.proposedRent) + " a year onto the tenancy from " + A.date(r.effectiveDate) + "?")) return;
      b.disabled = true;
      A.api("POST", "rentreviewapply", null, { id: r.id }).then(function () {
        A.toast("Applied. The tenancy now shows the new rent.");
        done();
      }).catch(function (e) { b.disabled = false; A.toast(e.message); });
    } });
    return b;
  }

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.rentreview = function (s) {
    return h("section", { class: "card" },
      h("h3", { text: "Rent reviews" }),
      h("div", { class: "stats" },
        A.stat(s.eligibleNow || 0, "can be reviewed now"),
        A.stat(s.open || 0, "reviews open"),
        A.stat(s.noIncrease3Years || 0, "no increase in 3 years", true),
        A.stat((s.staffBelowPolicy || 0) + (s.staffAbovePolicy || 0), "staff rents off policy", true)),
      h("p", { class: "small muted", text:
        "In progress " + A.money(s.upliftInProgress || 0) + " a year; in effect this year " + A.money(s.upliftInEffectThisYear || 0) + ". " +
        "Market rent known for " + (s.marketRentKnown || 0) + " of " + (s.tenancies || 0) + " tenancies." }),
      h("p", null, h("a", { href: "#/rentreview", text: "Rent reviews" })));
  };

  // ------------------------------------------------------------------------
  // The rent reviews page
  // ------------------------------------------------------------------------

  function planTable(rows, chosen, onChange) {
    if (!rows.length) return h("p", { class: "small muted", text: "No tenancies match." });
    var all = h("input", { type: "checkbox", title: "Choose all that can be reviewed", onchange: function () {
      rows.forEach(function (r) { if (r.eligible && !r.openReview) chosen[r.id] = all.checked; else delete chosen[r.id]; });
      onChange(true);
    } });
    return h("div", { class: "table-wrap" }, h("table", null,
      th([all, "Property", "Tenant", "Type", "Rent a year", "Last increase", "Earliest start", "Market rent", "Gap", "Status", "Review"]),
      h("tbody", null, rows.map(function (r) {
        var box = h("input", { type: "checkbox", checked: Boolean(chosen[r.id]), disabled: !r.eligible || Boolean(r.openReview), onchange: function () {
          if (box.checked) chosen[r.id] = true; else delete chosen[r.id];
          onChange(false);
        } });
        return h("tr", null,
          h("td", null, box),
          h("td", null, h("a", { href: "#/reg/properties/" + r.property, text: r.propertyName })),
          h("td", null, h("a", { href: "#/reg/tenancies/" + r.id, text: r.tenant }), r.toConfirm ? h("div", { class: "small muted", text: "To confirm" }) : null),
          h("td", { text: label(TYPES, r.tenancyType) }),
          h("td", { class: "num", text: A.money(r.rent) }),
          h("td", null, r.lastIncrease ? A.date(r.lastIncrease) : "-",
            h("div", { class: "small muted", text: r.lastIncreaseFrom === "start" ? "start date, no increase recorded" : r.monthsSince !== null ? r.monthsSince + " months ago" : "" })),
          h("td", null, r.earliestStart ? A.date(r.earliestStart) : "-",
            r.serveBy && r.status !== "can-increase-now" ? h("div", { class: "small muted", text: (r.windowOpens && r.windowOpens !== r.serveBy ? "notice " + A.date(r.windowOpens) + " to " : "notice by ") + A.date(r.serveBy) }) : null),
          h("td", { class: "num", text: r.marketRent ? A.money(r.marketRent) : "-" }),
          h("td", { class: "num" }, r.gapToMarket === null ? "-" : A.money(r.gapToMarket),
            r.gapPercent !== null ? h("div", { class: "small muted", text: percent(r.gapPercent) }) : null,
            r.staff ? h("div", { class: "small" + (r.staff.state === "below" || r.staff.state === "above" ? "" : " muted"), text: "Staff: " + (r.staff.state === "on-policy" ? "on policy" : r.staff.state === "unknown" ? "no market rent" : r.staff.state + " policy") }) : null),
          h("td", null, planPill(r.status), h("div", { class: "small muted", text: r.action })),
          h("td", null, r.openReview ? [h("a", { href: "#/reg/rentReviews/" + r.openReview.id, text: label(REVIEW_STATUSES, r.openReview.status) }),
            h("div", { class: "small muted", text: A.money(r.openReview.proposedRent) })] : "-"));
      }))));
  }

  // Method, value, start date and a preview before anything is saved.
  function proposePanel(getChosen, done) {
    var method = A.select("method", [["percent", "Percentage"], ["index", "Index (CPI or RPI)"], ["to-market", "To market rent"], ["fixed", "Fixed increase, £ a year"]], "percent");
    var value = h("input", { name: "value", inputmode: "decimal", placeholder: "5" });
    var valueLabel = h("label", null, h("span", { text: "Increase %" }), value);
    var effective = h("input", { type: "date", name: "effectiveDate" });
    var round = h("input", { type: "checkbox", name: "round", checked: true });
    var result = h("div");
    var err = A.errorLine();
    var create = h("button", { type: "button", text: "Create proposals", disabled: true });
    var lastBody = null;

    function syncValue() {
      var m = method.value;
      valueLabel.firstChild.textContent = m === "fixed" ? "Increase £ a year" : m === "index" ? "Index %" : "Increase %";
      value.disabled = m === "to-market";
      value.placeholder = m === "fixed" ? "300" : m === "index" ? "3.4" : "5";
    }
    method.addEventListener("change", function () { syncValue(); invalidate(); });
    [value, effective, round].forEach(function (el) { el.addEventListener("change", invalidate); });
    function invalidate() { create.disabled = true; lastBody = null; }

    function body() {
      var ids = getChosen();
      if (!ids.length) throw new Error("Tick the tenancies to review in the plan above.");
      var m = method.value;
      var v = null;
      if (m === "fixed") {
        v = A.toPence(value.value);
        if (!v || isNaN(v)) throw new Error("Enter the increase in pounds a year.");
      } else if (m !== "to-market") {
        v = Number(String(value.value).replace(/[%\s]/g, ""));
        if (!v || isNaN(v)) throw new Error("Enter the increase as a percentage.");
      }
      return { tenancyIds: ids, method: m, value: v, effectiveDate: effective.value || undefined, round: round.checked ? "monthly-pound" : undefined };
    }

    function showResult(res, saved) {
      result.textContent = "";
      A.append(result, [
        h("p", null, h("strong", { text: (saved ? "Created " : "Would create ") + res.created.length + " proposal" + (res.created.length === 1 ? "" : "s") + ", " + A.money(res.totalUplift) + " a year more in total." })),
        res.created.length ? h("div", { class: "table-wrap" }, h("table", null,
          th(["Property", "Tenant", "Now", "Proposed", "Monthly", "Increase", "From", "Serve by"]),
          h("tbody", null, res.created.map(function (r) {
            return h("tr", null,
              h("td", { text: r.propertyName }),
              h("td", null, saved ? h("a", { href: "#/reg/rentReviews/" + r.id, text: r.tenant }) : r.tenant),
              h("td", { class: "num", text: A.money(r.currentRent) }),
              h("td", { class: "num", text: A.money(r.proposedRent) }),
              h("td", { class: "num", text: A.money(Math.round(r.proposedRent / 12)) }),
              h("td", { class: "num", text: A.money(r.uplift) + " (" + percent(Math.round(r.uplift / r.currentRent * 1000) / 10) + ")" }),
              h("td", { text: r.effectiveDate ? A.date(r.effectiveDate) : "-" }),
              h("td", { text: r.serveBy ? A.date(r.serveBy) : "-" }));
          })))) : null,
        res.skipped.length ? h("div", { class: "info-box" }, h("p", null, h("strong", { text: "Left out (" + res.skipped.length + ")" })),
          h("ul", null, res.skipped.map(function (s) { return h("li", { text: (s.tenant ? s.tenant + (s.propertyName ? ", " + s.propertyName : "") : s.id) + ": " + s.reason }); }))) : null,
      ]);
    }

    var preview = h("button", { type: "button", class: "secondary", text: "Preview", onclick: function () {
      A.setError(err, "");
      var b;
      try { b = body(); } catch (e) { A.setError(err, e.message); return; }
      preview.disabled = true;
      A.api("POST", "rentpropose", null, Object.assign({ preview: true }, b)).then(function (res) {
        showResult(res, false);
        lastBody = b;
        create.disabled = !res.created.length;
      }).catch(function (e) { A.setError(err, e.message); }).then(function () { preview.disabled = false; });
    } });
    create.addEventListener("click", function () {
      if (!lastBody) return;
      create.disabled = true;
      A.api("POST", "rentpropose", null, lastBody).then(function (res) {
        showResult(res, true);
        lastBody = null;
        A.toast("Created " + res.created.length + " proposals.");
        done();
      }).catch(function (e) { create.disabled = false; A.setError(err, e.message); });
    });
    syncValue();

    return h("section", { class: "panel" },
      h("h2", { text: "Propose increase" }),
      h("p", { class: "small muted", text: "Tick tenancies in the plan, choose how to set the new rent, preview, then create. Proposals are not notices: for an AST or periodic tenancy the notice is Form 4A, with the figures on the tenancy page. Leave the start date blank to use each tenancy's earliest start." }),
      h("div", { class: "row" },
        A.field("Method", method), valueLabel,
        A.field("New rent from", effective),
        h("label", { class: "check" }, round, "Round to whole pounds a month")),
      h("p", null, preview, " ", create), err, result);
  }

  function pipeline(reviews, today, reload) {
    var open = reviews.filter(function (r) { return r.status !== "withdrawn" && (r.status !== "in-effect" || String(r.effectiveDate || "").slice(0, 4) === today.slice(0, 4)); });
    if (!open.length) return h("p", { class: "small muted", text: "No rent reviews yet. Tick tenancies in the plan and propose an increase." });
    return REVIEW_STATUSES.filter(function (s) { return s[0] !== "withdrawn"; }).map(function (s) {
      var list = open.filter(function (r) { return (r.status || "proposed") === s[0]; });
      if (!list.length) return null;
      return h("div", null,
        h("h3", { text: s[1] + (s[0] === "in-effect" ? " this year" : "") + " (" + list.length + ")" }),
        h("div", { class: "table-wrap" }, h("table", null,
          th(["Tenancy", "Method", "Now", "Proposed", "Increase", "From", "Serve by", "", ""]),
          h("tbody", null, list.map(function (r) {
            return h("tr", null,
              h("td", null, h("a", { href: "#/reg/rentReviews/" + r.id, text: r._tenancy || r.tenancy })),
              h("td", { text: label(METHODS, r.method) }),
              h("td", { class: "num", text: A.money(r.currentRent) }),
              h("td", { class: "num", text: A.money(r.determinedRent || r.proposedRent) }),
              h("td", { class: "num", text: A.money(r.annualChange) + (r.upliftPercent !== null && r.upliftPercent !== undefined ? " (" + percent(r.upliftPercent) + ")" : "") }),
              h("td", { text: r.effectiveDate ? A.date(r.effectiveDate) : "-" }),
              h("td", { text: r.serveBy ? A.date(r.serveBy) : "-" }),
              h("td", null, r._flag ? h("span", { class: "pill declined", text: r._flag }) : null),
              h("td", null, canApply(r, today) ? applyButton(r, reload) : null));
          })))));
    });
  }

  function rulesList(rules) {
    return rules.map(function (r) {
      return h("details", null,
        h("summary", null, h("strong", { text: r.label }), " ", h("span", { class: "muted", text: r.how })),
        h("p", { text: r.explain }),
        h("table", null, h("tbody", null, [["Law", r.statute], ["How often", r.interval], ["Notice", r.notice], ["If not agreed", r.decides]].map(function (x) {
          return h("tr", null, h("th", { text: x[0] }), h("td", { text: x[1] }));
        }))));
    });
  }

  function page() {
    A.show(h("h1", { text: "Rent reviews" }), h("p", { class: "muted", text: "Loading…" }));
    var chosen = {};
    function load() {
      return Promise.all([A.api("GET", "rentplan"), A.api("GET", "list", { reg: "rentReviews" })]);
    }
    UI.load().then(load).then(function (res) {
      var plan = res[0];
      var reviews = res[1].records;
      var type = A.select("type", [["", "All"]].concat(TYPES), "");
      var status = A.select("status", [["", "All"]].concat(PLAN_STATUSES), "");
      var holder = h("div");
      var count = h("span", { class: "small muted" });
      function filtered() {
        return plan.rows.filter(function (r) { return (!type.value || r.tenancyType === type.value) && (!status.value || r.status === status.value); });
      }
      function draw(keepTable) {
        var n = Object.keys(chosen).filter(function (k) { return chosen[k]; }).length;
        count.textContent = n ? n + " ticked" : "";
        if (keepTable) return;
        holder.textContent = "";
        A.append(holder, planTable(filtered(), chosen, function (redraw) { draw(!redraw); }));
      }
      [type, status].forEach(function (el) { el.addEventListener("change", function () { draw(false); }); });
      draw(false);
      var t = plan.totals;
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Rent reviews" }), h("span", { class: "muted", text: A.date(plan.today) })),
        UI.tabs("rentreview"),
        h("p", { class: "small muted", text: "What each current tenancy allows and when, from the tenancy type and the dates recorded. Where the answer depends on the lease, it says so. Market rent is known for " + t.marketRentKnown + " of " + t.count + " tenancies; add it on each tenancy as the agent advises." }),
        h("div", { class: "stats" },
          A.stat(A.money(t.rentRoll), "rent roll a year"),
          A.stat((t.byStatus["can-increase-now"] || 0) + (t.byStatus["window-open"] || 0) + (t.byStatus["needs-tribunal-or-officer"] || 0), "can be reviewed now"),
          A.stat(A.money(t.potentialUplift), "more a year if all went to market"),
          A.stat(reviews.filter(function (r) { return r.status !== "in-effect" && r.status !== "withdrawn"; }).length, "reviews open")),
        h("section", { class: "panel" },
          h("div", { class: "bar" }, h("h2", { text: "Plan" }), count),
          h("div", { class: "row" }, A.field("Type", type), A.field("Status", status)),
          holder),
        proposePanel(function () { return Object.keys(chosen).filter(function (k) { return chosen[k]; }); }, function () { setTimeout(page, 1500); }),
        h("section", { class: "panel" }, h("h2", { text: "Reviews" }), pipeline(reviews, plan.today, page)),
        h("section", { class: "panel" }, h("h2", { text: "Rules by tenancy type" }),
          h("p", { class: "small muted", text: "A summary to work from, not legal advice. Check the lease, and take advice where the rent is disputed." }),
          rulesList(plan.rules)));
    }).catch(function (e) { A.show(h("h1", { text: "Rent reviews" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("rentreview", page);
  UI.extraTabs.push(["#/rentreview", "Rent reviews", "rentreview"]);

  // ------------------------------------------------------------------------
  // Rent review record page
  // ------------------------------------------------------------------------

  UI.detail.rentReviews = function (rec, related) {
    related = related || {};
    var t = related.tenancy;
    if (!t) return h("section", { class: "panel" }, h("p", { class: "small muted", text: "The tenancy for this review was not found." }));
    var rule = related.rule || {};
    var p = related.plan || {};
    var rows = [
      ["Tenancy", h("a", { href: "#/reg/tenancies/" + t.id, text: t.tenant + ", " + label(TYPES, t.tenancyType) })],
      ["Rent now", A.money(t.rent) + " a year"],
      ["Last increase", t.lastIncrease ? A.date(t.lastIncrease) : t.startDate ? "None recorded, started " + A.date(t.startDate) : "Not recorded"],
      ["Market rent", t.marketRent ? A.money(t.marketRent) + " a year" : "Not recorded"],
      ["How rent changes", rule.how],
      ["Law", rule.statute],
      ["How often", rule.interval],
      ["Notice", rule.notice],
      ["If not agreed", rule.decides],
    ];
    if (related.s13) {
      rows.push(["Earliest start", A.date(related.s13.earliestPeriodStart) + " (rent period date), with notice served " + A.date(related.s13.served)]);
    } else if (p.earliestStart) {
      rows.push(["Earliest start", A.date(p.earliestStart) + (p.serveBy ? ", notice by " + A.date(p.serveBy) : "")]);
    }
    if (p.staff) rows.push(["Staff housing", p.staff.text]);
    return h("div", null,
      h("section", { class: "panel" }, h("h3", { text: "Rule and dates" }),
        h("table", null, h("tbody", null, rows.map(function (r) { return h("tr", null, h("th", { text: r[0] }), h("td", null, r[1] || "-")); }))),
        h("p", { class: "small", text: rule.explain }),
        related.s13 ? h("ul", { class: "small muted" }, related.s13.rules.map(function (x) { return h("li", { text: x.text + " (" + A.date(x.date) + ")" }); })) : null,
        related.section13 ? h("p", null, h("a", { href: "#/reg/tenancies/" + t.id, text: "Section 13 figures" }), h("span", { class: "small muted", text: " on the tenancy page, to fill in Form 4A." })) : null),
      related.otherReviews && related.otherReviews.length ? h("section", { class: "panel" }, h("h3", { text: "Earlier reviews of this tenancy" }),
        h("div", { class: "table-wrap" }, UI.relatedTable("rentReviews", related.otherReviews, ["method", "proposedRent", "effectiveDate", "status"]))) : null);
  };

  UI.actions.rentReviews = function (rec, reload) {
    if (rec.archived) return null;
    var today = A.todayIso();
    if (rec.status === "in-effect") return h("section", { class: "panel" }, h("h3", { text: "In effect" }), h("p", { class: "small muted", text: "The tenancy shows the new rent." }));
    if (canApply(rec, today)) {
      return h("section", { class: "panel" }, h("h3", { text: "Apply" }),
        h("p", { class: "small muted", text: "Sets the tenancy's rent to " + A.money(rec.determinedRent || rec.proposedRent) + " and its last increase to " + A.date(rec.effectiveDate) + "." }),
        applyButton(rec, reload));
    }
    return h("section", { class: "panel" }, h("h3", { text: "Apply" }),
      h("p", { class: "small muted", text: "Can be applied once agreed or determined (or, for a section 13 notice, served and not challenged) and the new rent has started." }));
  };

  UI.listFilters.rentReviews = [
    { key: "status", label: "Status", options: REVIEW_STATUSES },
    { key: "method", label: "Method", options: METHODS },
  ];
})();
