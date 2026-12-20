// Estate property screens: the overview card, property and tenancy record
// panels, list filters and the rent roll page. Data comes from
// api/_lib/estate/properties.js.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var KINDS = [["dwelling", "Dwelling"], ["farm", "Farm"], ["land", "Land"], ["commercial", "Commercial"], ["sporting", "Sporting"], ["other", "Other"]];
  var TYPES = [
    ["ast", "Assured shorthold (AST)"], ["periodic", "Periodic assured"], ["regulated", "Regulated (Rent Act 1977)"], ["service", "Service occupancy"],
    ["business-1954-out", "Business, outside the 1954 Act"], ["business-1954-protected", "Business, 1954 Act protected"], ["fbt", "Farm business tenancy (FBT)"],
    ["ahah-1986", "Agricultural Holdings Act 1986"], ["licence", "Licence"], ["long-lease", "Long lease"], ["family-use", "Family use"], ["other", "Other"],
  ];
  var STATUSES = [["current", "Current"], ["ended", "Ended"], ["holding-over", "Holding over"], ["in-dispute", "In dispute"]];
  var FREQ = { monthly: "monthly", quarterly: "quarterly", "half-yearly": "half-yearly", yearly: "yearly" };

  function typeName(v) {
    for (var i = 0; i < TYPES.length; i++) if (TYPES[i][0] === v) return TYPES[i][1];
    return v || "Not set";
  }

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.properties = function (s) {
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/rentroll", text: "Property and rent" })),
      h("div", { class: "stats" },
        A.stat(A.money(s.rentRoll), "rent roll a year"),
        A.stat(s.dwellings.occupied + " / " + (s.dwellings.occupied + s.dwellings.vacant), "dwellings occupied"),
        A.stat(s.dwellings.vacant, "vacant", true),
        A.stat(s.arrears ? A.money(s.arrears) : 0, "arrears", true)),
      h("p", { class: "small muted", text: s.properties + " properties, " + s.tenancies + " current tenancies. " +
        s.reviewsDue + " rent review(s) in the next three months." + (s.inDispute ? " " + s.inDispute + " in dispute." : "") }),
      s.toConfirm ? h("p", { class: "small" }, h("a", { href: "#/reg/tenancies", text: s.toConfirm + " record(s) still to confirm" })) : null);
  };

  // ------------------------------------------------------------------------
  // Property record
  // ------------------------------------------------------------------------

  UI.detail.properties = function (rec, rel) {
    rel = rel || {};
    var out = [
      h("section", { class: "panel" },
        h("div", { class: "bar" }, h("h3", { text: "Tenancies" }), UI.addLink("tenancies", "Add a tenancy", { property: rec.id, status: "current" })),
        h("p", { class: "small muted", text: rec.occupancy + (rec.annualRent ? ", " + A.money(rec.annualRent) + " a year" : "") }),
        h("div", { class: "table-wrap" }, UI.relatedTable("tenancies", rel.tenancies, ["tenancyType", "rent", "startDate", "endDate", "status", "arrears"]))),
    ];
    if (rel.certificates) {
      out.push(h("section", { class: "panel" },
        h("div", { class: "bar" }, h("h3", { text: "Certificates" }), UI.addLink("certificates", "Add a certificate", { property: rec.id })),
        h("div", { class: "table-wrap" }, UI.relatedTable("certificates", rel.certificates, ["certType", "issued", "expires"]))));
    }
    return h("div", null, out);
  };

  // ------------------------------------------------------------------------
  // Tenancy record
  // ------------------------------------------------------------------------

  function receiptForm(rec, reload) {
    var err = A.errorLine();
    var methods = (UI.reg("rentReceipts") || { fields: [] }).fields.filter(function (f) { return f.key === "method"; })[0];
    var f = h("form", null,
      h("div", { class: "row" },
        A.field("Received", h("input", { type: "date", name: "date", value: A.todayIso(), required: true })),
        A.field("Amount", h("input", { type: "text", name: "amount", inputmode: "decimal", placeholder: "£", required: true })),
        A.field("How", A.select("method", [["", "-"]].concat(methods ? methods.options : []), "standing-order")),
        A.field("Reference", h("input", { type: "text", name: "reference" }))),
      h("br"), h("button", { type: "submit", text: "Record rent received" }), err);
    A.submitter(f, err, function () {
      var amount = A.toPence(f.elements.amount.value);
      if (!amount || isNaN(amount)) throw new Error("Enter the amount received.");
      return A.api("POST", "item", { reg: "rentReceipts" }, {
        tenancy: rec.id, date: f.elements.date.value, amount: amount, method: f.elements.method.value, reference: f.elements.reference.value,
      }).then(function () { A.toast("Rent recorded."); reload(); });
    });
    return f;
  }

  UI.detail.tenancies = function (rec, rel, reload) {
    rel = rel || {};
    var r = rel.rent || {};
    return h("div", null,
      h("section", { class: "panel" },
        h("h3", { text: "Rent position" }),
        r.tracked === false && rec.rent ? h("p", { class: "info-box", text: "Receipts are not being recorded for this tenancy yet, so arrears are not worked out. Edit the tenancy and set \"Receipts recorded from\" to the first date you start entering rent received here." }) : null,
        h("div", { class: "stats" },
          A.stat(A.money(r.rentDueToDate || 0), "due this rent year"),
          A.stat(A.money(r.receivedToDate || 0), "received"),
          A.stat(r.arrears ? A.money(r.arrears) : 0, "arrears", true),
          A.stat(r.nextRentDue ? A.date(r.nextRentDue) : "-", "next rent due")),
        h("p", { class: "small muted", text: rec.rent
          ? "Rent " + A.money(rec.rent) + " a year, paid " + (FREQ[rel.frequency] || "monthly") + " in advance. Rent year from " + (r.rentYearStart ? A.date(r.rentYearStart) : "-") + "." +
            (r.credit ? " In credit by " + A.money(r.credit) + "." : "") + (r.arrearsSince ? " Unpaid since " + A.date(r.arrearsSince) + "." : "")
          : "No rent recorded." })),
      h("section", { class: "panel" },
        h("h3", { text: "Rent received" }),
        receiptForm(rec, reload), h("br"),
        h("div", { class: "table-wrap" }, UI.relatedTable("rentReceipts", rel.receipts, ["date", "amount", "method", "reference"]))));
  };

  // ------------------------------------------------------------------------
  // List filters
  // ------------------------------------------------------------------------

  UI.listFilters.properties = [{ key: "kind", label: "Kind", options: KINDS }];
  UI.listFilters.tenancies = [{ key: "tenancyType", label: "Type", options: TYPES }, { key: "status", label: "Status", options: STATUSES }];

  // ------------------------------------------------------------------------
  // Rent roll page
  // ------------------------------------------------------------------------

  function num(text) { return h("td", { class: "num", text: text }); }

  function rentRollPage() {
    var kind = A.select("kind", [["", "All kinds"]].concat(KINDS), "");
    var type = A.select("type", [["", "All types"]].concat(TYPES), "");
    var csv = h("a", { class: "button secondary", text: "Download CSV" });
    var holder = h("div", null, h("p", { class: "muted", text: "Loading…" }));

    function load() {
      var params = { kind: kind.value, type: type.value };
      csv.setAttribute("href", A.exportUrl("rentrollcsv", params));
      A.api("GET", "rentroll", params).then(function (roll) {
        holder.textContent = "";
        var t = roll.totals;
        A.append(holder,
          h("div", { class: "stats" }, A.stat(t.count, "current tenancies"), A.stat(A.money(t.rent), "rent a year"),
            A.stat(A.money(t.due), "due this rent year"), A.stat(A.money(t.received), "received"), A.stat(t.arrears ? A.money(t.arrears) : 0, "arrears", true)),
          h("h2", { text: "By type" }),
          h("div", { class: "table-wrap" }, h("table", null,
            h("thead", null, h("tr", null, h("th", { text: "Type" }), h("th", { class: "num", text: "Tenancies" }), h("th", { class: "num", text: "Rent a year" }), h("th", { class: "num", text: "Arrears" }))),
            h("tbody", null, roll.byType.map(function (g) {
              return h("tr", null, h("td", { text: g.label }), num(String(g.count)), num(A.money(g.rent)), num(g.arrears ? A.money(g.arrears) : "-"));
            })))),
          h("h2", { text: "Tenancies" }),
          roll.rows.length ? h("div", { class: "table-wrap" }, h("table", null,
            h("thead", null, h("tr", null, ["Property", "Tenant", "Type", "Rent a year", "Due", "Received", "Arrears", "Next due"].map(function (x, i) {
              return h("th", { class: i >= 3 && i <= 6 ? "num" : null, text: x });
            }))),
            h("tbody", null, roll.rows.map(function (r) {
              return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/tenancies/" + r.id; } },
                h("td", { text: r.propertyName }),
                h("td", null, r.tenant, r.toConfirm ? [" ", h("span", { class: "pill requested", text: "To confirm" })] : null, r.staffHousing ? h("div", { class: "small muted", text: "Staff housing" }) : null),
                h("td", { text: typeName(r.tenancyType) }),
                num(A.money(r.rent)), num(A.money(r.rentDueToDate)), num(A.money(r.receivedToDate)),
                h("td", { class: "num" }, r.arrears ? h("span", { class: "pill declined owed", text: A.money(r.arrears) }) : "-"),
                h("td", { text: r.nextRentDue ? A.date(r.nextRentDue) : "-" }));
            })),
            h("tfoot", null, h("tr", null, h("td", { colspan: "3", text: "Total" }), num(A.money(t.rent)), num(A.money(t.due)), num(A.money(t.received)), num(A.money(t.arrears)), h("td"))))) :
            h("p", { class: "muted", text: "No current tenancies match." }));
      }).catch(function (e) { holder.textContent = e.message; });
    }

    kind.addEventListener("change", load);
    type.addEventListener("change", load);
    UI.load().then(function () {
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Rent roll" }), csv),
        UI.tabs("rentroll"),
        h("p", { class: "muted", text: "Every current tenancy with its rent. Rent is due in advance on each period date; arrears are rent due so far this rent year less rent received." }),
        h("div", { class: "row" }, A.field("Kind", kind), A.field("Type", type)),
        h("br"), holder);
      load();
    }).catch(function (e) { A.show(h("p", { class: "error", text: e.message })); });
  }

  A.page("rentroll", rentRollPage);
  UI.extraTabs.push(["#/rentroll", "Rent roll", "rentroll"]);
})();
