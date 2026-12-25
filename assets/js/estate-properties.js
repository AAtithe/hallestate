// Estate property screens: the overview card, property and tenancy record
// panels, list filters, the rent roll page, printable notices and letters,
// and the missing documents page. Data comes from
// api/_lib/estate/properties.js and notices.js.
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
        s.reviewsDue + " rent review(s) in the next three months." + (s.inDispute ? " " + s.inDispute + " in dispute." : "") + (s.formerArrears ? " Arrears include " + A.money(s.formerArrears) + " owed by former tenants." : "") }),
      s.toConfirm ? h("p", { class: "small" }, h("a", { href: "#/reg/tenancies", text: s.toConfirm + " record(s) still to confirm" })) : null);
  };

  // ------------------------------------------------------------------------
  // Property record
  // ------------------------------------------------------------------------

  // VAT on rent follows the property's option to tax; dwellings are never opted.
  function vatPanel(rec) {
    var text;
    if (rec.kind === "dwelling") text = "A dwelling: rent is exempt from VAT and the property cannot be opted to tax.";
    else if (rec.optionToTax) text = "Opted to tax" + (rec.optedOn ? " on " + A.date(rec.optedOn) : "") + ". VAT is charged on the rent." +
      (rec.hmrcNotified ? " HMRC notified on " + A.date(rec.hmrcNotified) + "." : " No date recorded for notifying HMRC (form VAT1614A, within 30 days).");
    else text = "Not opted to tax. Commercial rent is exempt from VAT unless the estate opts. An option covers the whole building or land, lasts 20 years and must be notified to HMRC within 30 days. Check with the tax adviser before opting.";
    return h("section", { class: "panel" }, h("h3", { text: "VAT" }), h("p", { class: "small", text: text }));
  }

  function locationPanel(rec) {
    var has = rec.lat !== null && rec.lat !== undefined && rec.lng !== null && rec.lng !== undefined;
    var points = (rec.boundary || []).length;
    return h("section", { class: "panel" },
      h("h3", { text: "Location and documents" }),
      has ? h("p", null, h("a", { href: "https://www.openstreetmap.org/?mlat=" + encodeURIComponent(rec.lat) + "&mlon=" + encodeURIComponent(rec.lng) + "#map=16/" + rec.lat + "/" + rec.lng,
        target: "_blank", rel: "noopener", text: "Open on the map" }), rec.locationApprox ? h("span", { class: "small muted", text: " (approximate)" }) : null) :
        h("p", { class: "small muted", text: "No location recorded. Edit the property and add the latitude and longitude." }),
      points ? h("p", { class: "small muted", text: "Boundary of " + points + " points recorded." }) : null,
      rec.documentsFolder ? h("p", null, h("a", { href: rec.documentsFolder, target: "_blank", rel: "noopener", text: "Open the documents folder" })) :
        h("p", { class: "small muted", text: "No documents folder linked. Add the SharePoint folder for this property's leases, certificates and photos." }));
  }

  // Missing documents for one property, filled in when the check answers.
  function documentsPanel(rec) {
    var body = h("div", null, h("p", { class: "small muted", text: "Checking…" }));
    A.api("GET", "documentcheck", { property: rec.id }).then(function (d) {
      body.textContent = "";
      var items = [];
      (d.certificates || []).forEach(function (c) { items.push(h("li", null, h("a", { href: "#/reg/certificates/" + c.id, text: c.title }), " has no copy linked")); });
      d.tenancies.forEach(function (t) { items.push(h("li", null, h("a", { href: "#/reg/tenancies/" + t.id, text: t.tenant }), " has no lease linked")); });
      if (d.properties.length) items.unshift(h("li", { text: "No documents folder for the property" }));
      A.append(body, items.length ? h("ul", { class: "small" }, items) : h("p", { class: "small muted", text: "Every document is linked." }));
    }).catch(function (e) { body.textContent = e.message; });
    return h("section", { class: "panel" }, h("div", { class: "bar" }, h("h3", { text: "Missing documents" }), h("a", { href: "#/documents", class: "small", text: "All properties" })), body);
  }

  UI.detail.properties = function (rec, rel) {
    rel = rel || {};
    var vatDefault = rec.kind !== "dwelling" && Boolean(rec.optionToTax);
    var out = [
      h("section", { class: "panel" },
        h("div", { class: "bar" }, h("h3", { text: "Tenancies" }), UI.addLink("tenancies", "Add a tenancy", { property: rec.id, status: "current", vatOnRent: vatDefault })),
        h("p", { class: "small muted", text: rec.occupancy + (rec.annualRent ? ", " + A.money(rec.annualRent) + " a year" : "") }),
        h("div", { class: "table-wrap" }, UI.relatedTable("tenancies", rel.tenancies, ["tenancyType", "rent", "startDate", "endDate", "status", "arrears"]))),
    ];
    if (rel.certificates) {
      out.push(h("section", { class: "panel" },
        h("div", { class: "bar" }, h("h3", { text: "Certificates" }), UI.addLink("certificates", "Add a certificate", { property: rec.id })),
        h("div", { class: "table-wrap" }, UI.relatedTable("certificates", rel.certificates, ["certType", "issued", "expires"]))));
    }
    out.push(locationPanel(rec), vatPanel(rec), documentsPanel(rec));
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

  // ------------------------------------------------------------------------
  // Printable notices and letters
  // ------------------------------------------------------------------------

  function letterhead(d) {
    return h("div", null,
      h("h2", { text: d.landlord.name }),
      h("p", { class: "small", text: d.landlord.address }),
      d.date ? h("p", { text: longDate(d.date) }) : null);
  }

  function longDate(iso) {
    return iso ? new Date(iso + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : "-";
  }

  function rows(pairs) {
    return h("table", null, h("tbody", null, pairs.map(function (p) {
      return h("tr", null, h("th", { text: p[0], style: "text-align:left;width:40%" }), h("td", { text: p[1] }));
    })));
  }

  function section13Doc(d) {
    return h("div", null,
      letterhead({ landlord: d.landlord }),
      h("h1", { text: d.title }),
      h("p", { class: "info-box", text: "This is not the notice. The prescribed form, Form 4A as updated for the Renters' Rights Act 2025, must be used. This sheet gives the figures to complete it." }),
      d.errors.length ? h("div", { class: "alert-box" }, h("strong", { text: "Problems to fix before serving" }), h("ul", null, d.errors.map(function (e) { return h("li", { text: e }); }))) : null,
      rows([
        ["Landlord", d.landlord.name + ", " + d.landlord.address],
        ["Tenant", d.tenant],
        ["Property", d.property.address],
        ["Tenancy type", typeName(d.tenancyType)],
        ["Rent period", d.periodWord],
        ["Tenancy began", d.tenancyStart ? longDate(d.tenancyStart) : "Not recorded"],
        ["Last increase", d.lastIncrease ? longDate(d.lastIncrease) : "None recorded"],
        ["Current rent", A.money(d.currentRentPerPeriod) + " a " + d.periodWord + " (" + A.money(d.currentRent) + " a year)"],
        ["Proposed new rent", d.newRent ? A.money(d.newRentPerPeriod) + " a " + d.periodWord + " (" + A.money(d.newRent) + " a year)" : "-"],
        ["Increase", d.increase !== null ? A.money(d.increase) + " a year" + (d.increasePercent !== null ? ", " + d.increasePercent + "%" : "") : "-"],
        ["Notice served on", longDate(d.served)],
        ["New rent starts", longDate(d.startDate)],
        ["Earliest valid start", longDate(d.earliestStart) + (d.earliestPeriodStart !== d.earliestStart ? ", or " + longDate(d.earliestPeriodStart) + " as the next rent period date" : "")],
      ]),
      h("h3", { text: "Date checks" }),
      h("ul", null, d.rules.map(function (r) { return h("li", { text: r.text + " Earliest: " + longDate(r.date) + "." }); })),
      h("h3", { text: "Notes" }),
      h("ul", null, d.notes.map(function (n) { return h("li", { text: n }); })));
  }

  function statementDoc(d) {
    return h("div", null,
      letterhead(d),
      h("h1", { text: d.title }),
      rows([["Tenant", d.tenant], ["Property", d.property.address], ["Rent", A.money(d.rent) + " a year, paid " + (FREQ[d.frequency] || "monthly")], ["Period", longDate(d.from) + " to " + longDate(d.to)]]),
      h("br"),
      h("table", null,
        h("thead", null, h("tr", null, h("th", { text: "Date" }), h("th", { text: "Item" }), h("th", { class: "num", text: "Due" }), h("th", { class: "num", text: "Paid" }), h("th", { class: "num", text: "Balance" }))),
        h("tbody", null, d.lines.map(function (l) {
          return h("tr", null, h("td", { text: longDate(l.date) }), h("td", { text: l.text }), num(l.charge ? A.money(l.charge) : ""), num(l.paid ? A.money(l.paid) : ""), num(A.money(l.balance)));
        })),
        h("tfoot", null, h("tr", null, h("td", { colspan: "2", text: "Total" }), num(A.money(d.totals.due + Math.max(0, d.totals.broughtForward))), num(A.money(d.totals.received + Math.max(0, -d.totals.broughtForward))), num(A.money(d.balance))))),
      h("p", { text: d.totals.arrears ? "Balance owing: " + A.money(d.totals.arrears) + "." : d.totals.credit ? "In credit by " + A.money(d.totals.credit) + "." : "Nothing owing." }),
      d.notes.map(function (n) { return h("p", { class: "small", text: n }); }));
  }

  function arrearsDoc(d) {
    return h("div", null,
      letterhead(d),
      h("p", { text: d.tenant }),
      h("p", { text: d.property.address }),
      h("br"),
      h("p", { text: d.salutation }),
      h("p", null, h("strong", { text: d.subject })),
      d.paragraphs.map(function (p) {
        if (typeof p === "string") return h("p", { text: p });
        return h("ul", null, p.list.map(function (x) { return h("li", { text: x }); }));
      }),
      d.signOff.map(function (line) { return line ? h("p", { text: line }) : h("br"); }));
  }

  // Draws a document in the main area with Back and Print. The site header and
  // the buttons are hidden while the browser prints.
  function printView(doc, back) {
    var tools = h("div", { class: "bar" },
      h("button", { type: "button", class: "secondary", text: "Back", onclick: back }),
      h("button", { type: "button", text: "Print", onclick: function () {
        var header = document.querySelector("header.top");
        var hidden = [header, tools].filter(Boolean);
        hidden.forEach(function (el) { el.style.display = "none"; });
        var restore = function () { hidden.forEach(function (el) { el.style.display = ""; }); window.removeEventListener("afterprint", restore); };
        window.addEventListener("afterprint", restore);
        window.print();
        restore();
      } }));
    A.show(tools, h("article", { class: "panel" }, doc));
  }

  var DOCS = { section13: section13Doc, statement: statementDoc, arrears: arrearsDoc };

  function openNotice(rec, type, params) {
    var q = { tenancy: rec.id, type: type };
    Object.keys(params || {}).forEach(function (k) { q[k] = params[k]; });
    return A.api("GET", "notice", q).then(function (d) {
      printView(DOCS[type](d), function () { A.render(); });
    });
  }

  function section13Form(rec) {
    var err = A.errorLine();
    var out = h("div");
    var last = null;
    var f = h("form", null,
      h("div", { class: "row" },
        A.field("New rent a year", h("input", { type: "text", name: "newRent", inputmode: "decimal", placeholder: "£", required: true })),
        A.field("Notice served on", h("input", { type: "date", name: "served", value: A.todayIso(), required: true })),
        A.field("New rent starts", h("input", { type: "date", name: "startDate" }))),
      h("p", { class: "small muted", text: "Leave the start date blank to use the earliest valid rent period date." }),
      h("button", { type: "submit", text: "Check the dates" }), err, out);
    A.submitter(f, err, function () {
      var rent = A.toPence(f.elements.newRent.value);
      if (!rent || isNaN(rent)) throw new Error("Enter the new rent a year.");
      var params = { newRent: rent, served: f.elements.served.value, startDate: f.elements.startDate.value };
      return A.api("GET", "notice", { tenancy: rec.id, type: "section13", newRent: params.newRent, served: params.served, startDate: params.startDate }).then(function (d) {
        last = params;
        out.textContent = "";
        A.append(out, h("br"),
          h("div", { class: "stats" },
            A.stat(A.date(d.earliestStart), "earliest start"),
            A.stat(A.date(d.earliestPeriodStart), "next period date"),
            A.stat(A.money(d.newRentPerPeriod) , "new rent a " + d.periodWord),
            A.stat(d.increasePercent !== null ? d.increasePercent + "%" : "-", "increase")),
          d.errors.length ? h("div", { class: "alert-box" }, h("ul", null, d.errors.map(function (e) { return h("li", { text: e }); }))) :
            h("p", { class: "info-box", text: "The dates work. Complete Form 4A with these figures; this check is not the notice." }),
          h("button", { type: "button", class: "secondary", text: "Print the figures", onclick: function () {
            openNotice(rec, "section13", last).catch(function (e) { A.toast(e.message); });
          } }));
      });
    });
    return f;
  }

  function noticesPanel(rec) {
    var open = function (type) {
      return function () { openNotice(rec, type).catch(function (e) { A.toast(e.message); }); };
    };
    return h("section", { class: "panel" },
      h("h3", { text: "Notices" }),
      h("h4", { text: "Rent increase (section 13)" }),
      h("p", { class: "small muted", text: "Works out the earliest date a new rent can start: the notice period for the rent period, 52 weeks since the last increase, and two months' notice under the Renters' Rights Act 2025. The notice itself must be on Form 4A." }),
      section13Form(rec),
      h("h4", { text: "Statements and letters" }),
      h("div", { class: "row" },
        h("button", { type: "button", class: "secondary", text: "Rent statement", onclick: open("statement") }),
        h("button", { type: "button", class: "secondary", text: "Arrears letter", onclick: open("arrears") })));
  }

  UI.detail.tenancies = function (rec, rel, reload) {
    rel = rel || {};
    var r = rel.rent || {};
    return h("div", null,
      h("section", { class: "panel" },
        h("h3", { text: "Rent position" }),
        r.tracked === false && rec.rent ? h("p", { class: "info-box", text: "Receipts are not being recorded for this tenancy yet, so arrears are not worked out. Edit the tenancy and set \"Receipts recorded from\" to the first date you start entering rent received here." }) : null,
        h("div", { class: "stats" },
          r.broughtForward ? A.stat(A.money(Math.abs(r.broughtForward)), r.broughtForward > 0 ? "owed, brought forward" : "credit, brought forward") : null,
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
        h("div", { class: "table-wrap" }, UI.relatedTable("rentReceipts", rel.receipts, ["date", "amount", "method", "reference"]))),
      noticesPanel(rec),
      rec.leaseUrl ? null : h("p", { class: "small muted", text: "No lease document linked. Edit the tenancy and add the link to the signed lease." }));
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

  // A balance brought forward can be a credit.
  function money(p) { return p < 0 ? A.money(-p) + " credit" : A.money(p || 0); }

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
          h("div", { class: "stats" }, A.stat(t.count, "current tenancies"), A.stat(A.money(t.net), "rent a year, net"),
            A.stat(A.money(t.vat), "VAT a year"), A.stat(A.money(t.gross), "gross a year"),
            A.stat(money(t.broughtForward), "brought forward"), A.stat(A.money(t.due), "due this rent year"), A.stat(A.money(t.received), "received"), A.stat(t.arrears ? A.money(t.arrears) : 0, "arrears", true),
            t.credit ? A.stat(A.money(t.credit), "held in credit") : null,
            t.formerArrears ? A.stat(A.money(t.formerArrears), "owed by former tenants", true) : null,
            t.formerArrears ? A.stat(A.money(t.allArrears), "all arrears", true) : null),
          h("h2", { text: "By type" }),
          h("div", { class: "table-wrap" }, h("table", null,
            h("thead", null, h("tr", null, h("th", { text: "Type" }), h("th", { class: "num", text: "Tenancies" }), h("th", { class: "num", text: "Rent a year" }), h("th", { class: "num", text: "Arrears" }))),
            h("tbody", null, roll.byType.map(function (g) {
              return h("tr", null, h("td", { text: g.label }), num(String(g.count)), num(A.money(g.rent)), num(g.arrears ? A.money(g.arrears) : "-"));
            })))),
          h("h2", { text: "Tenancies" }),
          roll.rows.length ? h("div", { class: "table-wrap" }, h("table", null,
            h("thead", null, h("tr", null, ["Property", "Tenant", "Type", "Rent a year", "VAT", "Brought forward", "Due", "Received", "Arrears", "Next due"].map(function (x, i) {
              return h("th", { class: i >= 3 && i <= 8 ? "num" : null, text: x });
            }))),
            h("tbody", null, roll.rows.map(function (r) {
              return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/tenancies/" + r.id; } },
                h("td", { text: r.propertyName }),
                h("td", null, r.tenant, r.toConfirm ? [" ", h("span", { class: "pill requested", text: "To confirm" })] : null, r.staffHousing ? h("div", { class: "small muted", text: "Staff housing" }) : null),
                h("td", { text: typeName(r.tenancyType) }),
                num(A.money(r.rent)), num(r.vat ? A.money(r.vat) : "-"), num(r.broughtForward ? money(r.broughtForward) : "-"), num(A.money(r.rentDueToDate)), num(A.money(r.receivedToDate)),
                h("td", { class: "num" }, r.arrears ? h("span", { class: "pill declined owed", text: A.money(r.arrears) }) : "-"),
                h("td", { text: r.nextRentDue ? A.date(r.nextRentDue) : "-" }));
            })),
            h("tfoot", null, h("tr", null, h("td", { colspan: "3", text: "Total" }), num(A.money(t.rent)), num(A.money(t.vat)), num(money(t.broughtForward)), num(A.money(t.due)), num(A.money(t.received)), num(A.money(t.arrears)), h("td"))))) :
            h("p", { class: "muted", text: "No current tenancies match." }),
          roll.former.length ? [h("h2", { text: "Former tenants" }),
            h("p", { class: "muted", text: "Tenancies that have ended with rent still owed, or money held in credit. They are not part of the rent roll." }),
            h("div", { class: "table-wrap" }, h("table", null,
              h("thead", null, h("tr", null, ["Property", "Tenant", "Rent stopped", "Unpaid since", "Arrears", "Credit"].map(function (x, i) { return h("th", { class: i >= 4 ? "num" : null, text: x }); }))),
              h("tbody", null, roll.former.map(function (r) {
                return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/tenancies/" + r.id; } },
                  h("td", { text: r.propertyName }),
                  h("td", { text: r.tenant }),
                  h("td", null, r.rentStopped ? A.date(r.rentStopped) : "-", r.check ? [" ", h("span", { class: "pill requested", text: "Check date" })] : null),
                  h("td", { text: r.arrearsSince ? A.date(r.arrearsSince) : "-" }),
                  h("td", { class: "num" }, r.arrears ? h("span", { class: "pill declined owed", text: A.money(r.arrears) }) : "-"),
                  num(r.credit ? A.money(r.credit) : "-"));
              })),
              h("tfoot", null, h("tr", null, h("td", { colspan: "4", text: "Total" }), num(A.money(t.formerArrears)), num(A.money(t.formerCredit))))))] : null);
      }).catch(function (e) { holder.textContent = e.message; });
    }

    kind.addEventListener("change", load);
    type.addEventListener("change", load);
    UI.load().then(function () {
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Rent roll" }), csv),
        UI.tabs("rentroll"),
        h("p", { class: "muted", text: "Every current tenancy with its rent. Rent is due in advance on each period date; arrears are any balance brought forward plus rent due so far this rent year, less rent received. A tenant in credit does not reduce another's arrears. Rent is shown net; VAT at 20% is added where the property is opted to tax." }),
        h("div", { class: "row" }, A.field("Kind", kind), A.field("Type", type)),
        h("br"), holder);
      load();
    }).catch(function (e) { A.show(h("p", { class: "error", text: e.message })); });
  }

  A.page("rentroll", rentRollPage);
  UI.extraTabs.push(["#/rentroll", "Rent roll", "rentroll"]);

  // ------------------------------------------------------------------------
  // Missing documents page
  // ------------------------------------------------------------------------

  function linkList(title, items, emptyText) {
    return [h("h2", { text: title + " (" + items.length + ")" }),
      items.length ? h("ul", null, items) : h("p", { class: "muted", text: emptyText })];
  }

  function documentsPage() {
    var holder = h("div", null, h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () {
      A.show(
        h("h1", { text: "Documents" }),
        UI.tabs("documents"),
        h("p", { class: "muted", text: "Records with no document linked. Each property should have one SharePoint folder for its leases, certificates and photos." }),
        holder);
      return A.api("GET", "documentcheck");
    }).then(function (d) {
      holder.textContent = "";
      A.append(holder,
        linkList("Properties with no documents folder", d.properties.map(function (p) {
          return h("li", null, h("a", { href: "#/reg/properties/" + p.id, text: p.name }));
        }), "Every property has a folder."),
        d.certificates ? linkList("Certificates with no copy", d.certificates.map(function (c) {
          return h("li", null, h("a", { href: "#/reg/certificates/" + c.id, text: c.title }), ", " + c.propertyName);
        }), "Every certificate has a copy.") : null,
        linkList("Current tenancies with no lease", d.tenancies.map(function (t) {
          return h("li", null, h("a", { href: "#/reg/tenancies/" + t.id, text: t.tenant }), ", " + t.propertyName);
        }), "Every current tenancy has its lease."));
    }).catch(function (e) { holder.textContent = e.message; });
  }

  A.page("documents", documentsPage);
  UI.extraTabs.push(["#/documents", "Documents", "documents"]);
})();
