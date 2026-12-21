// Estate insurance screens: the overview card, the insurance page
// (#/insurance) listing what is not covered, renewals and the policies, and
// a panel on each policy's record page with the properties it names.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var COVER_TYPES = [
    ["farm-estate", "Farm and estate"], ["property-owners", "Property owner's"], ["employers-liability", "Employers' liability"],
    ["public-liability", "Public liability"], ["products-liability", "Products liability"], ["legal-expenses", "Legal expenses"],
    ["motor", "Motor"], ["engineering", "Engineering inspection"], ["cyber", "Cyber"], ["professional", "Professional indemnity"],
    ["holiday-let", "Holiday let"], ["business-combined", "Business combined"], ["other", "Other"],
  ];
  function coverLabel(k) {
    var o = COVER_TYPES.filter(function (c) { return c[0] === k; })[0];
    return o ? o[1] : k || "-";
  }
  function link(id, text) {
    return h("a", { href: "#/reg/policies/" + id, text: text });
  }
  function propLink(id, text) {
    return h("a", { href: "#/reg/properties/" + id, text: text });
  }
  function days(n) {
    return n + (Math.abs(n) === 1 ? " day" : " days");
  }

  UI.listFilters.policies = [{ key: "coverType", label: "Cover", options: COVER_TYPES }];

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.insurance = function (s) {
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/insurance", text: "Insurance" })),
      h("div", { class: "stats" },
        A.stat(s.policies, "current policies"),
        A.stat(A.money(s.annualPremium), "a year in premiums"),
        A.stat(s.expired, "expired", true),
        A.stat(s.businessIssues, "business cover gaps", true),
        A.stat(s.uncoveredProperties, "properties on no policy", true)),
      s.noEmployersLiabilityWithStaff ? h("p", { class: "small error", text: s.noEmployersLiabilityWithStaff + " business" + (s.noEmployersLiabilityWithStaff > 1 ? "es employ" : " employs") + " staff with no employers' liability recorded." }) : null,
      s.renewingSoon.length ? [h("p", { class: "small", text: "Renewing in the next 60 days:" }), h("ul", { class: "small" }, s.renewingSoon.map(function (p) {
        return h("li", null, link(p.id, p.title), ", " + A.date(p.renewal) + (p.broker ? ", " + p.broker : ""));
      }))] : null,
      s.toConfirm ? h("p", { class: "small muted", text: s.toConfirm + " to confirm." }) : null,
      h("p", { class: "small" }, h("a", { href: "#/insurance", text: "What is not covered" })));
  };

  // ------------------------------------------------------------------------
  // The insurance page
  // ------------------------------------------------------------------------

  function businessesPanel(list) {
    return h("section", { class: "panel" },
      h("h2", { text: "Businesses" }),
      h("p", { class: "small muted", text: "Each business needs public liability, products liability if it sells goods, and employers' liability if it employs anyone. Staff numbers come from the people register; Warmth, Juice and Gin staff are not tracked there." }),
      h("div", { class: "table-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Business", "Staff", "Policies", "Gaps"].map(function (t) { return h("th", { text: t }); }))),
        h("tbody", null, list.map(function (b) {
          return h("tr", null,
            h("td", { text: b.name }),
            h("td", { text: b.staff === null || b.staff === undefined ? "?" : String(b.staff) }),
            h("td", null, b.policies.length ? b.policies.map(function (p, i) { return [i ? ", " : "", link(p.id, p.title)]; }) : h("span", { class: "muted", text: "None" })),
            h("td", null, b.issues.length ? h("ul", { class: "small" }, b.issues.map(function (i) {
              return h("li", null, h("span", { class: "pill " + (i.severity === "required" ? "overdue" : "requested"), text: i.severity === "required" ? "Needed" : "Check" }), " ", i.text);
            })) : h("span", { class: "pill confirmed", text: "Covered" })));
        })))));
  }

  function propertiesPanel(g) {
    if (g.checked.properties === null) return h("section", { class: "panel" }, h("h2", { text: "Properties" }), h("p", { class: "small muted", text: "The property register is not available." }));
    return h("section", { class: "panel" },
      h("h2", { text: "Properties on no current policy" }),
      h("p", { class: "small muted", text: "Checked " + g.checked.properties + " properties against the properties named on each current policy, by name or id. Land and sporting rights still need liability cover that names them." }),
      g.uncoveredProperties.length ? h("ul", null, g.uncoveredProperties.map(function (p) {
        return h("li", null, propLink(p.id, p.name), p.kind ? h("span", { class: "muted small", text: " " + p.kind }) : null);
      })) : h("p", { class: "info-box", text: "Every property is named on a current policy." }));
  }

  function renewalsPanel(g) {
    var rows = g.expired.map(function (p) { return { p: p, state: "expired" }; }).concat(g.renewing.map(function (p) { return { p: p, state: "renewing" }; }));
    return h("section", { class: "panel" },
      h("h2", { text: "Renewals" }),
      rows.length ? h("div", { class: "table-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Policy", "Cover", "Broker", "Renewal", ""].map(function (t) { return h("th", { text: t }); }), h("th", { class: "num", text: "Premium" }))),
        h("tbody", null, rows.map(function (r) {
          var p = r.p;
          return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/policies/" + p.id; } },
            h("td", { text: p.title }), h("td", { text: coverLabel(p.coverType) }), h("td", { text: p.broker || p.insurer || "-" }),
            h("td", { text: A.date(p.renewal) }),
            h("td", null, r.state === "expired"
              ? h("span", { class: "pill declined owed", text: "Expired " + days(-p.days) + " ago" })
              : h("span", { class: "pill requested", text: "In " + days(p.days) })),
            h("td", { class: "num", text: A.money(p.premium) }));
        })))) : h("p", { class: "small muted", text: "Nothing expired or renewing in the next 60 days." }));
  }

  function lettingsPanel(g) {
    if (!g.checked.tenancies) return null;
    return h("section", { class: "panel" },
      h("h2", { text: "Let dwellings without legal expenses cover" }),
      h("p", { class: "small muted", text: "Advisory, not a legal requirement. Legal expenses or rent guarantee cover pays for possession claims, arrears and disrepair disputes. A legal expenses policy naming no properties is taken to cover every let." }),
      g.lettingsAdvisory.length ? h("ul", null, g.lettingsAdvisory.map(function (p) { return h("li", null, propLink(p.id, p.name)); }))
        : h("p", { class: "small", text: "Every let dwelling has legal expenses or rent guarantee cover." }));
  }

  function insurancePage() {
    A.show(h("h1", { text: "Insurance" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "insurancegaps"); }).then(function (g) {
      var c = g.counts;
      var total = c.uncoveredProperties + c.businessIssues + c.expired;
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Insurance" }), h("div", null,
          h("a", { class: "button", href: "#/reg/policies/new", text: "Add policy" }), " ",
          h("a", { class: "button secondary", href: "#/reg/policies", text: "All policies" }))),
        UI.tabs("insurance"),
        h("p", { class: "muted", text: "What we own and run, checked against the policies in force today. Record every policy with the properties and businesses its schedule names, and any sections a package policy includes, such as employers' or public liability." }),
        h("div", { class: total ? "alert-box" : "info-box" }, h("p", { text: total
          ? total + " things to take up with the broker: " + c.uncoveredProperties + " properties on no policy, " + c.businessIssues + " business cover gaps, " + c.expired + " expired policies."
          : "Nothing obviously uninsured. Check the schedules at each renewal." })),
        h("div", { class: "stats" },
          A.stat(c.noEmployersLiabilityWithStaff, "businesses with staff and no employers' liability", true),
          A.stat(c.noPublicLiability, "with no public liability", true),
          A.stat(c.noProductsLiability, "selling goods with no products liability", true),
          A.stat(c.renewing, "renewing in 60 days", true),
          A.stat(c.lettingsAdvisory, "lets without legal expenses")),
        renewalsPanel(g),
        businessesPanel(g.businesses),
        propertiesPanel(g),
        lettingsPanel(g));
    }).catch(function (e) { A.show(h("h1", { text: "Insurance" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("insurance", insurancePage);
  UI.extraTabs.push(["#/insurance", "Insurance", "insurance"]);

  // ------------------------------------------------------------------------
  // Policy record page
  // ------------------------------------------------------------------------

  UI.detail.policies = function (rec, rel) {
    var props = (rel && rel.properties) || [];
    return h("section", { class: "panel" },
      h("h3", { text: "Properties named" }),
      props.length ? UI.relatedTable("properties", props, ["kind", "postcode"]) : h("p", { class: "small muted", text: "None of the names in the schedule match a property." }),
      h("p", { class: "small" }, h("a", { href: "#/insurance", text: "What is not covered" })),
      rec.renewal ? h("p", null, UI.addLink("policies", "Add the renewed policy", {
        title: rec.title, coverType: rec.coverType || "", insurer: rec.insurer || "", broker: rec.broker || "", starts: rec.renewal,
        covers: (rec.covers || []).join("\n"), businesses: (rec.businesses || []).join("\n"), includes: (rec.includes || []).join("\n"),
      })) : null);
  };
})();
