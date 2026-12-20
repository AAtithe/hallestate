// Estate people screens: the overview card, a person's tickets and housing,
// list filters, and the team chart. HR data: the router only sends these
// registers to people with the "people" area.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var BUSINESS = [["estate", "Estate"], ["woodlands", "Woodlands"], ["orchards", "Orchards"], ["halecat", "Halecat"], ["office", "Office"], ["board", "Board"], ["adviser", "Adviser"], ["contractor", "Contractor"]];
  var TYPES = [["employee", "Employee"], ["apprentice", "Apprentice"], ["contractor", "Contractor"], ["freelance", "Freelance"], ["board", "Board"], ["adviser", "Adviser"], ["volunteer", "Volunteer"]];

  function label(list, v) {
    for (var i = 0; i < list.length; i++) if (list[i][0] === v) return list[i][1];
    return v ? A.cap(String(v)) : "Not set";
  }

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.people = function (s) {
    var rows = Object.keys(s.headcount || {}).sort().map(function (b) {
      var c = s.headcount[b];
      var parts = Object.keys(c).filter(function (k) { return k !== "total"; }).map(function (k) { return c[k] + " " + label(TYPES, k).toLowerCase(); });
      return h("tr", null, h("td", { text: label(BUSINESS, b) }), h("td", { class: "num", text: String(c.total) }), h("td", { class: "small muted", text: parts.join(", ") }));
    });
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/reg/people", text: "People" })),
      h("p", { class: "small" }, h("a", { href: "#/teamchart", text: "Team chart" }), " · ", h("a", { href: "#/reg/tickets", text: "Tickets" })),
      h("div", { class: "stats" },
        A.stat(s.staff, "staff and apprentices"),
        A.stat(s.missingContracts, "without a contract", true),
        A.stat(s.missingRtw, "without a right-to-work check", true),
        A.stat(s.ticketsExpiring, "tickets expiring in 60 days", true)),
      rows.length ? h("table", null, h("tbody", null, rows)) : h("p", { class: "small muted", text: "No one on the register yet." }),
      s.expiring && s.expiring.length ? h("table", null, h("tbody", null, s.expiring.map(function (t) {
        return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/tickets/" + t.id; } },
          h("td", { text: t.person }), h("td", { text: t.ticket }), h("td", { text: A.date(t.date) }), h("td", null, UI.pill(t.urgency)));
      }))) : null);
  };

  // ------------------------------------------------------------------------
  // Record pages
  // ------------------------------------------------------------------------

  UI.detail.people = function (rec, related) {
    related = related || {};
    var out = [h("section", { class: "panel" },
      h("div", { class: "bar" }, h("h3", { text: "Tickets" }), UI.addLink("tickets", "Add a ticket", { person: rec.id })),
      h("div", { class: "table-wrap" }, UI.relatedTable("tickets", related.tickets || [], ["issued", "renewBy", "provider", "reference"])))];
    if (related.housing) {
      var t = related.housing;
      out.push(h("section", { class: "panel" }, h("h3", { text: "Staff housing" }),
        h("dl", { class: "facts" },
          h("dt", { text: "Property" }), h("dd", { text: t.property || "-" }),
          h("dt", { text: "Tenancy" }), h("dd", null, h("a", { href: "#/reg/tenancies/" + t.id, text: t.tenant || t.id })),
          h("dt", { text: "Type" }), h("dd", { text: t.tenancyType ? A.cap(t.tenancyType.replace(/-/g, " ")) : "Not set" }),
          h("dt", { text: "Start" }), h("dd", { text: t.startDate ? A.date(t.startDate) : "-" }))));
    }
    if (related.reports && related.reports.length) {
      out.push(h("section", { class: "panel" }, h("h3", { text: "Reports to " + rec.name }),
        h("ul", null, related.reports.map(function (p) {
          return h("li", null, h("a", { href: "#/reg/people/" + p.id, text: p.name }), p.role ? " (" + p.role + ")" : "");
        }))));
    }
    return h("div", null, out);
  };

  UI.detail.tickets = function (rec, related) {
    var p = related && related.person;
    if (!p) return null;
    return h("section", { class: "panel" }, h("h3", { text: "Held by" }),
      h("p", null, h("a", { href: "#/reg/people/" + p.id, text: p.name }), p.role ? ", " + p.role : "", p.business ? " (" + label(BUSINESS, p.business) + ")" : ""),
      h("p", null, UI.addLink("tickets", "Add another ticket for " + p.name, { person: p.id })));
  };

  UI.listFilters.people = [
    { key: "business", label: "Business", options: BUSINESS },
    { key: "employmentType", label: "Type", options: TYPES },
    { key: "status", label: "Status", options: [["current", "Current"], ["left", "Left"]] },
  ];

  // ------------------------------------------------------------------------
  // Team chart: who does what, by business, and who they report to.
  // ------------------------------------------------------------------------

  function teamChart() {
    A.show(h("h1", { text: "Team chart" }), h("p", { class: "muted", text: "Loading…" }));
    A.api("GET", "list", { reg: "people" }).then(function (res) {
      var current = res.records.filter(function (p) { return p.status !== "left"; });
      var groups = {};
      current.forEach(function (p) { var b = p.business || ""; (groups[b] = groups[b] || []).push(p); });
      var order = BUSINESS.map(function (b) { return b[0]; }).concat([""]).filter(function (b) { return groups[b]; });
      A.show(
        h("p", { class: "small" }, h("a", { href: "#/reg/people", text: "Back to people" })),
        h("div", { class: "bar" }, h("h1", { text: "Team chart" }), h("span", { class: "muted", text: current.length + " current" })),
        current.length ? order.map(function (b) {
          return h("section", { class: "panel" }, h("h2", { text: b ? label(BUSINESS, b) : "No business set" }),
            h("div", { class: "table-wrap" }, h("table", null,
              h("thead", null, h("tr", null, ["Name", "Role", "Type", "Reports to"].map(function (t) { return h("th", { text: t }); }))),
              h("tbody", null, groups[b].map(function (p) {
                return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/people/" + p.id; } },
                  h("td", null, p.name, p._flag ? [" ", h("span", { class: "pill declined", text: p._flag })] : null),
                  h("td", { text: p.role || "-" }),
                  h("td", { text: p.employmentType ? label(TYPES, p.employmentType) : "-" }),
                  h("td", { text: p._manager || "-" }));
              })))));
        }) : h("p", { class: "muted", text: "No one on the register yet." }));
    }).catch(function (e) { A.show(h("h1", { text: "Team chart" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("teamchart", teamChart);
})();
