// Estate grants screens: the overview card, the money panel on a grant's
// record page (payments, schedule, what follows on), and the grant income
// planning page (#/grantincome).
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var SCHEMES = [
    ["cs-higher-tier", "CS Higher Tier"], ["cs-mid-tier", "CS Mid Tier"], ["hls", "HLS"], ["sfi", "SFI"], ["rhi", "RHI"],
    ["fipl", "FiPL"], ["woodland", "Woodland grant"], ["apprenticeship", "Apprenticeship funding"], ["other", "Other"],
  ];
  var STATUSES = [["application", "Application"], ["pending", "Pending"], ["active", "Active"], ["ended", "Ended"]];

  function link(id, text) {
    return h("a", { href: "#/reg/grants/" + id, text: text });
  }
  function days(n) {
    return n + (n === 1 ? " day" : " days");
  }

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.grants = function (s) {
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/reg/grants", text: "Grants" })),
      h("div", { class: "stats" },
        A.stat(s.active, "active agreements"),
        A.stat(A.money(s.annualIncome), "a year from active agreements"),
        A.stat(s.gaps.length, "payment gaps", true)),
      h("p", { class: "small" }, "This year: " + A.money(s.expectedThisYear) + " expected, " + A.money(s.receivedThisYear) + " received."),
      s.endingIn12Months.length ? [h("p", { class: "small", text: "Ending in the next 12 months:" }), h("ul", { class: "small" }, s.endingIn12Months.map(function (g) {
        return h("li", null, link(g.id, g.title), ", " + A.date(g.ends) + (g.followedOn ? "" : ". Nothing follows on yet."));
      }))] : null,
      s.gaps.length ? h("ul", { class: "small" }, s.gaps.map(function (g) {
        return h("li", null, link(g.id, g.title), ": " + days(g.days) + " before " + g.next + " starts.");
      })) : null,
      s.toConfirm ? h("p", { class: "small muted", text: s.toConfirm + " to confirm." }) : null,
      h("p", { class: "small" }, h("a", { href: "#/grantincome", text: "Grant income by year" })));
  };

  // ------------------------------------------------------------------------
  // Grant record page
  // ------------------------------------------------------------------------

  function moneyPanel(rec) {
    return h("section", { class: "panel" }, h("h3", { text: "Money" }),
      h("div", { class: "stats" },
        A.stat(A.money(rec.annualPayment), "a year"),
        A.stat(A.money(rec.expectedToDate), "expected to date"),
        A.stat(A.money(rec.receivedToDate), "received"),
        A.stat(rec.shortfall ? A.money(rec.shortfall) : 0, "short", true),
        rec.yearsLeft !== null && rec.yearsLeft !== undefined ? A.stat(rec.yearsLeft, "years left") : null));
  }

  function commitmentsPanel(rec) {
    var list = rec.commitments || [];
    return h("section", { class: "panel" }, h("h3", { text: "What we must do" }),
      list.length ? h("ul", null, list.map(function (c) { return h("li", { text: c }); })) : h("p", { class: "small muted", text: "No commitments recorded." }),
      (rec.options || []).length ? [h("h3", { text: "Options" }), h("ul", { class: "small" }, rec.options.map(function (o) { return h("li", { text: o }); }))] : null,
      rec.capitalWorks ? [h("h3", { text: "Capital works" }), h("p", { class: "small", text: rec.capitalWorks }),
        rec.capitalDeadline ? h("p", { class: "small", text: "Deadline: " + A.date(rec.capitalDeadline) }) : null] : null);
  }

  function followOnPanel(rec, rel) {
    var rows = [];
    if (rel.predecessor) {
      var p = rel.predecessor;
      rows.push(h("p", null, "Follows on from ", link(p.id, p._title), " (ended " + A.date(p.ends) + ")" + (p.gapDays ? ". Gap of " + days(p.gapDays) + "." : ".")));
    }
    (rel.successors || []).forEach(function (s) {
      rows.push(h("p", null, "Followed by ", link(s.id, s._title), ", " + (s.status || "status not set") + ", from " + A.date(s.starts) +
        (s.gapDays ? ". Gap of " + days(s.gapDays) + " with no payments." : ".")));
    });
    if (!rows.length) rows.push(h("p", { class: "small muted", text: "Nothing recorded as following on from this agreement." }));
    return h("section", { class: "panel" }, h("h3", { text: "Before and after" }), rows,
      rec.status !== "ended" ? UI.addLink("grants", "Add the follow-on agreement", { replaces: rec.id, scheme: rec.scheme || "", body: rec.body || "", agent: rec.agent || "", sbi: rec.sbi || "" }) : null);
  }

  function paymentsTable(payments, overdue) {
    if (!payments.length) return h("p", { class: "small muted", text: "No payments recorded yet." });
    var late = {};
    (overdue || []).forEach(function (id) { late[id] = true; });
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, ["Date", "Kind", "Year", "Reference", ""].map(function (t) { return h("th", { text: t }); }), h("th", { class: "num", text: "Amount" }))),
      h("tbody", null, payments.map(function (p) {
        return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/grantPayments/" + p.id; } },
          h("td", { text: A.date(p.date) }),
          h("td", { text: p.kind === "received" ? "Received" : "Expected" }),
          h("td", { text: p.year ? String(p.year) : "-" }),
          h("td", { text: p.reference || p.note || "-" }),
          h("td", null, late[p.id] ? h("span", { class: "pill declined owed", text: "Not received" }) : null),
          h("td", { class: "num", text: A.money(p.amount) }));
      }))));
  }

  function receivedForm(rec, reload) {
    var err = A.errorLine();
    var f = h("form", null,
      h("div", { class: "row" },
        A.field("Date", h("input", { type: "date", name: "date", required: true, value: A.todayIso() })),
        A.field("Amount", h("input", { type: "text", name: "amount", inputmode: "decimal", placeholder: "£", required: true })),
        A.field("Reference", h("input", { type: "text", name: "reference", placeholder: "Remittance or claim ref" }))),
      h("br"), h("button", { type: "submit", text: "Record payment received" }), err);
    A.submitter(f, err, function () {
      var pence = A.toPence(f.elements.amount.value);
      if (pence === null || isNaN(pence)) throw new Error("Enter the amount received.");
      return A.api("POST", "item", { reg: "grantPayments" }, { grant: rec.id, kind: "received", date: f.elements.date.value, amount: pence, reference: f.elements.reference.value })
        .then(function () { A.toast("Payment recorded."); reload(); });
    });
    return f;
  }

  function scheduleButton(rec, rel, reload) {
    var missing = !rec.starts || !rec.ends || !rec.annualPayment;
    var btn = h("button", { type: "button", class: "secondary", text: "Generate expected payments", disabled: missing, onclick: function () {
      btn.disabled = true;
      A.api("POST", "grantschedule", null, { id: rec.id }).then(function (res) {
        A.toast(res.created ? res.created + " expected payments added." : "Every year is already in the schedule.");
        reload();
      }).catch(function (e) { btn.disabled = false; A.toast(e.message); });
    } });
    var years = (rel.schedule || []).length;
    return h("p", null, btn, " ", h("span", { class: "small muted", text: missing
      ? "Needs start and end dates and an annual payment."
      : "One per agreement year (" + years + "), dated " + (typeof rec.payoutLagDays === "number" ? (rec.payoutLagDays ? rec.payoutLagDays + " days after each agreement year ends" : "on the last day of each agreement year") : rec.paymentMonthDay ? "each " + rec.paymentMonthDay : "on the anniversary of the start") + ". Years already there are skipped." }));
  }

  UI.detail.grants = function (rec, rel, reload) {
    rel = rel || {};
    return h("div", null,
      moneyPanel(rec),
      h("section", { class: "panel" }, h("h3", { text: "Payments" }),
        paymentsTable(rel.payments || [], rel.overdue),
        h("br"), receivedForm(rec, reload),
        scheduleButton(rec, rel, reload)),
      commitmentsPanel(rec),
      followOnPanel(rec, rel));
  };

  UI.detail.grantPayments = function (rec, rel) {
    if (!rel || !rel.grant) return null;
    return h("section", { class: "panel" }, h("p", null, "Payment for ", link(rel.grant.id, rel.grant._title), "."));
  };

  UI.listFilters.grants = [
    { key: "scheme", label: "Scheme", options: SCHEMES },
    { key: "status", label: "Status", options: STATUSES },
  ];
  UI.listFilters.grantPayments = [{ key: "kind", label: "Kind", options: [["expected", "Expected"], ["received", "Received"]] }];

  // ------------------------------------------------------------------------
  // Grant income by year
  // ------------------------------------------------------------------------

  function incomeTable(years) {
    var max = years.reduce(function (m, y) { return Math.max(m, y.total); }, 0) || 1;
    function bar(y) {
      var wrap = h("div", { title: A.money(y.total) });
      wrap.style.display = "flex";
      wrap.style.height = "1.1em";
      wrap.style.minWidth = "12em";
      [["active", "#4E6B51"], ["pending", "#C9B07A"]].forEach(function (part) {
        if (!y[part[0]]) return;
        var seg = h("div", { title: A.cap(part[0]) + ": " + A.money(y[part[0]]) });
        seg.style.width = (100 * y[part[0]] / max).toFixed(2) + "%";
        seg.style.background = part[1];
        wrap.appendChild(seg);
      });
      return wrap;
    }
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, h("th", { text: "Year" }), h("th", { class: "num", text: "Active" }), h("th", { class: "num", text: "Pending" }), h("th", { class: "num", text: "Total" }), h("th", { text: "" }))),
      h("tbody", null, years.map(function (y) {
        var detail = h("tr", { hidden: true }, h("td", { colspan: "5" }, h("ul", { class: "small" }, y.grants.map(function (g) {
          return h("li", null, link(g.id, g.title), ": " + A.money(g.amount) + (g.status === "pending" ? " (pending)" : "") + (g.toConfirm ? " (to confirm)" : "") + (g.openEnded ? " (no end date)" : ""));
        }))));
        var row = h("tr", { class: "click", onclick: function () { detail.hidden = !detail.hidden; } },
          h("td", { text: String(y.year) }),
          h("td", { class: "num", text: A.money(y.active) }),
          h("td", { class: "num", text: A.money(y.pending) }),
          h("td", { class: "num", text: A.money(y.total) }),
          h("td", null, bar(y)));
        return [row, detail];
      }))));
  }

  function incomePage() {
    A.show(h("h1", { text: "Grant income" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "grantincome", { years: 10 }); }).then(function (res) {
      A.show(
        h("h1", { text: "Grant income" }),
        UI.tabs("grantincome"),
        h("p", { class: "muted", text: "Income by calendar year from active and pending agreements: each annual payment counted for the days of the year it covers. Pending agreements are not confirmed. Click a year to see the agreements behind it." }),
        incomeTable(res.years),
        h("p", { class: "small muted" }, "Green: active. Amber: pending. Open-ended agreements are counted every year until an end date is added."));
    }).catch(function (e) { A.show(h("h1", { text: "Grant income" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("grantincome", incomePage);
  UI.extraTabs.push(["#/grantincome", "Grant income", "grantincome"]);
})();
