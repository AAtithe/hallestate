// Estate repairs screens: the overview card, the repair step timeline with
// "done today" buttons, "Mark done" for inspections, the weekly repairs board
// and the printable disrepair timeline for one property.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var STEPS = [
    ["reported", "Reported"], ["acknowledged", "Acknowledged"], ["investigated", "Investigated"],
    ["tenantUpdated", "Tenant given written update"], ["madeSafe", "Made safe"], ["workStarted", "Work started"], ["completed", "Completed"],
  ];
  var STATUSES = [["open", "Open"], ["in-progress", "In progress"], ["done", "Done"], ["closed-no-action", "Closed, no action"]];
  var PRIORITIES = [["emergency", "Emergency"], ["urgent", "Urgent"], ["routine", "Routine"]];
  var CATEGORIES = [
    ["damp-mould", "Damp and mould"], ["heating", "Heating and hot water"], ["electrical", "Electrical"], ["plumbing", "Plumbing and drainage"],
    ["roof", "Roof and gutters"], ["structure", "Walls, floors and structure"], ["windows-doors", "Windows and doors"], ["fire-safety", "Fire safety and alarms"], ["other", "Other"],
  ];
  var STATE_TEXT = { met: "Met", late: "Done late", missed: "Missed", due: "Due", upcoming: "Coming up", "not-recorded": "Not recorded" };
  var STATE_CLASS = { met: "confirmed", late: "requested", missed: "overdue", due: "requested", upcoming: "", "not-recorded": "cancelled" };

  function label(list, v) {
    for (var i = 0; i < list.length; i++) if (list[i][0] === v) return list[i][1];
    return v ? A.cap(String(v).replace(/-/g, " ")) : "-";
  }
  function statePill(state) {
    return h("span", { class: "pill " + (STATE_CLASS[state] || ""), text: STATE_TEXT[state] || state });
  }
  function photoLinks(list) {
    if (!list || !list.length) return null;
    return h("ul", null, list.map(function (u, i) {
      return h("li", null, /^https?:\/\//.test(u) ? h("a", { href: u, target: "_blank", rel: "noopener", text: "Photo " + (i + 1) }) : h("span", { text: u }));
    }));
  }

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.repairs = function (s) {
    return h("section", { class: "card" },
      h("h3", { text: "Repairs and inspections" }),
      h("div", { class: "stats" },
        A.stat(s.openRepairs || 0, "repairs open"),
        A.stat(s.hazardsOpen || 0, "hazards open", true),
        A.stat(s.deadlinesMissed || 0, "deadlines missed", true),
        A.stat(s.inspectionsOverdue || 0, "inspections overdue", true)),
      h("p", { class: "small muted", text:
        (s.averageDaysToComplete === null || s.averageDaysToComplete === undefined ? "No repairs completed in the last 12 months. " : "Repairs took " + s.averageDaysToComplete + " days on average over the last 12 months (" + s.completedLastYear + " done). ") +
        (s.dwellingsNeverInspected || 0) + " of " + (s.letDwellings || 0) + " let dwellings never inspected." }),
      h("p", null, h("a", { href: "#/repairsboard", text: "Repairs board" }), " · ", h("a", { href: "#/reg/repairs", text: "Repairs" }), " · ",
        h("a", { href: "#/reg/inspections", text: "Inspections" }), " · ", h("a", { href: "#/disrepair", text: "Disrepair timeline" })));
  };

  // ------------------------------------------------------------------------
  // Repair record page
  // ------------------------------------------------------------------------

  // One row per step: its date, the deadline if one applies, and a button to set it to today.
  function stepTimeline(rec, reload) {
    var byKey = {};
    (rec.deadlines || []).forEach(function (d) { byKey[d.key] = d; });
    var today = A.todayIso();
    var open = rec.status === "open" || rec.status === "in-progress" || !rec.status;
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, ["Step", "Date", "Deadline", ""].map(function (t) { return h("th", { text: t }); }))),
      h("tbody", null, STEPS.map(function (s) {
        var key = s[0];
        var d = byKey[key];
        var btn = null;
        if (!rec[key] && key !== "reported" && open && !rec.archived) {
          btn = h("button", { type: "button", class: "secondary", text: "Done today", onclick: function () {
            btn.disabled = true;
            var patch = {};
            patch[key] = today;
            // Status follows the work so the board stays right without a second edit.
            if (key === "completed") patch.status = "done";
            else if ((key === "workStarted" || key === "madeSafe") && rec.status !== "in-progress") patch.status = "in-progress";
            A.api("PATCH", "item", { reg: "repairs", id: rec.id }, patch).then(function () { A.toast(s[1] + ": " + A.date(today) + "."); reload(); })
              .catch(function (e) { btn.disabled = false; A.toast(e.message); });
          } });
        }
        return h("tr", null,
          h("td", { text: s[1] }),
          h("td", { text: rec[key] ? A.date(rec[key]) : "-" }),
          h("td", null, d ? [A.date(d.due), " ", statePill(d.state), h("div", { class: "small muted", text: d.rule })] : null),
          h("td", null, btn));
      }))));
  }

  UI.detail.repairs = function (rec, related, reload) {
    related = related || {};
    return h("div", null,
      // The conversation with the tenant lives on the case (estate-cases.js).
      rec.case ? h("section", { class: "panel" }, h("h3", { text: "Tenant case" }),
        h("p", null, h("a", { href: "#/reg/cases/" + encodeURIComponent(rec.case), text: rec._case || rec.case }),
          h("span", { class: "small muted", text: "  Every contact with the tenant about this repair is logged there." }))) : null,
      h("section", { class: "panel" }, h("h3", { text: "Steps" }),
        rec.hazard || rec.category === "damp-mould" ? h("p", { class: "small", text: "Treated as a hazard to health: Awaab's Law timings apply." }) : null,
        stepTimeline(rec, reload),
        rec._rule ? h("p", { class: "small muted", text: rec._rule }) : null),
      rec.photos && rec.photos.length ? h("section", { class: "panel" }, h("h3", { text: "Photos" }), photoLinks(rec.photos)) : null,
      h("section", { class: "panel" }, h("h3", { text: "Inspections of this property" }),
        related.lastInspection
          ? h("p", null, "Last inspected ", h("a", { href: "#/reg/inspections/" + related.lastInspection.id, text: A.date(related.lastInspection.done) }),
            related.lastInspection.condition ? ", condition " + related.lastInspection.condition + "." : ".")
          : h("p", { class: "small muted", text: "Never inspected." }),
        related.nextInspection
          ? h("p", null, "Next due ", h("a", { href: "#/reg/inspections/" + related.nextInspection.id, text: related.nextInspection.due ? A.date(related.nextInspection.due) : "no date" }), ".")
          : UI.addLink("inspections", "Book an inspection", { property: rec.property, kind: "post-repair" })),
      h("section", { class: "panel" }, h("h3", { text: "Other repairs at this property" }),
        h("div", { class: "table-wrap" }, UI.relatedTable("repairs", related.otherRepairs, ["reported", "category", "status", "daysOpen"])),
        h("p", null, h("a", { href: "#/disrepair/" + encodeURIComponent(rec.property), text: "Full timeline for this property" }))));
  };

  // ------------------------------------------------------------------------
  // Inspection record page
  // ------------------------------------------------------------------------

  UI.detail.inspections = function (rec, related) {
    related = related || {};
    return h("div", null,
      rec.photos && rec.photos.length ? h("section", { class: "panel" }, h("h3", { text: "Photos" }), photoLinks(rec.photos)) : null,
      h("section", { class: "panel" }, h("h3", { text: "Other inspections of this property" }),
        h("div", { class: "table-wrap" }, UI.relatedTable("inspections", related.otherInspections, ["kind", "due", "done", "condition"]))),
      h("section", { class: "panel" }, h("h3", { text: "Repairs at this property" }),
        h("div", { class: "table-wrap" }, UI.relatedTable("repairs", related.repairs, ["reported", "status", "daysOpen"])),
        UI.addLink("repairs", "Add a repair found on this inspection", { property: rec.property, reportedHow: "inspection", reported: rec.done || A.todayIso() })));
  };

  UI.actions.inspections = function (rec, reload) {
    if (rec.archived) return null;
    if (rec.done) {
      return h("section", { class: "panel" }, h("h3", { text: "Done" }),
        h("p", { class: "small muted", text: "Inspected on " + A.date(rec.done) + "." }),
        rec.next ? h("p", null, h("a", { href: "#/reg/inspections/" + rec.next, text: "The next inspection" })) : null);
    }
    var err = A.errorLine();
    var f = h("form", null,
      A.field("Done on", h("input", { type: "date", name: "done", value: A.todayIso(), required: true })),
      A.field("Condition", A.select("condition", [["", "-"], ["good", "Good"], ["fair", "Fair"], ["poor", "Poor"]], "")),
      A.field("Findings", h("textarea", { name: "findings", rows: 4 })),
      h("br"),
      h("button", { type: "submit", text: "Mark done" }), err);
    A.submitter(f, err, function () {
      return A.api("POST", "inspectiondone", null, {
        id: rec.id, done: f.elements.done.value, condition: f.elements.condition.value || undefined, findings: f.elements.findings.value || undefined,
      }).then(function (res) {
        A.toast("Done. Next inspection due " + A.date(res.next.due) + ".");
        reload();
      });
    });
    return h("section", { class: "panel" }, h("h3", { text: "Mark done" }),
      h("p", { class: "small muted", text: "Books the next inspection " + (rec.everyMonths || 6) + " months on." }), f);
  };

  // ------------------------------------------------------------------------
  // Repairs board, for the weekly meeting
  // ------------------------------------------------------------------------

  function boardTable(rows) {
    if (!rows.length) return h("p", { class: "small muted", text: "None." });
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, ["Repair", "Property", "Priority", "Reported", "Days open", "Next deadline", "Contractor"].map(function (t) { return h("th", { text: t }); }))),
      h("tbody", null, rows.map(function (r) {
        return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/repairs/" + r.id; } },
          h("td", null, r.title, r.hazard ? [" ", h("span", { class: "pill declined", text: "Hazard" })] : null),
          h("td", { text: r._property }),
          h("td", { text: label(PRIORITIES, r.priority) }),
          h("td", { text: A.date(r.reported) }),
          h("td", { class: "num", text: r.daysOpen === null || r.daysOpen === undefined ? "-" : String(r.daysOpen) }),
          h("td", null, r.nextDeadline ? A.date(r.nextDeadline) : "-", " ", statePill(r.deadlineState)),
          h("td", { text: r.contractor || "-" }));
      }))));
  }

  function boardPage() {
    A.show(h("h1", { text: "Repairs board" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "repairsboard"); }).then(function (b) {
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Repairs board" }), h("span", null,
          h("span", { class: "muted", text: A.date(b.today) + " " }),
          UI.addLink("repairs", "Add a repair", { reported: b.today }), " ",
          h("button", { type: "button", class: "secondary", text: "Print", onclick: function () { window.print(); } }))),
        UI.tabs("repairsboard"),
        b.counts.missed ? h("div", { class: "alert-box" }, h("p", null, h("strong", { text: b.counts.missed + " open repairs have missed a deadline." })),
          h("p", { text: "Record what has been done, with dates. A missed deadline with nothing recorded is what a disrepair claim is built on." })) : null,
        h("div", { class: "stats" },
          A.stat(b.counts.open, "open"),
          A.stat(b.counts.missed, "missed a deadline", true),
          A.stat(b.counts.due, "deadline in 3 days", true),
          A.stat(b.counts.hazards, "hazards", true)),
        b.groups.map(function (g) {
          return h("section", { class: "panel" }, h("h2", { text: g.label + " (" + g.repairs.length + ")" }), boardTable(g.repairs));
        }),
        h("section", { class: "panel" }, h("h2", { text: "Done in the last 14 days" }), boardTable(b.recentlyDone)));
    }).catch(function (e) { A.show(h("h1", { text: "Repairs board" }), h("p", { class: "error", text: e.message })); });
  }

  // ------------------------------------------------------------------------
  // Disrepair timeline: everything dated about one property, printable
  // ------------------------------------------------------------------------

  var KIND_TEXT = { repair: "Repair", inspection: "Inspection", certificate: "Certificate", tenancy: "Tenancy", note: "Note" };

  function timelineView(t) {
    var p = t.property;
    return h("div", null,
      h("section", { class: "panel" },
        h("h2", { text: p.name || p.id }),
        h("p", { class: "muted", text: [p.address, p.postcode].filter(Boolean).join(", ") || "No address recorded." }),
        h("p", { class: "small muted", text: "Prepared " + A.date(t.today) + " from the estate records. " + t.events.length + " dated entries." }),
        t.tenancies.length ? h("p", { class: "small", text: "Tenancies: " + t.tenancies.map(function (x) {
          return (x.tenant || x.id) + " (" + (x.startDate ? A.date(x.startDate) : "start not recorded") + " to " + (x.endDate ? A.date(x.endDate) : "now") + ")";
        }).join("; ") }) : null),
      t.repairs.length ? h("section", { class: "panel" }, h("h3", { text: "Repairs and deadlines" }),
        h("div", { class: "table-wrap" }, h("table", null,
          h("thead", null, h("tr", null, ["Repair", "Reported", "Status", "Deadlines"].map(function (x) { return h("th", { text: x }); }))),
          h("tbody", null, t.repairs.map(function (r) {
            return h("tr", null,
              h("td", null, h("a", { href: "#/reg/repairs/" + r.id, text: r.title }), r.hazard ? " (hazard)" : null),
              h("td", { text: A.date(r.reported) }),
              h("td", { text: label(STATUSES, r.status) }),
              h("td", null, r.deadlines.map(function (d) {
                return h("div", { class: "small" }, d.label + " by " + A.date(d.due) + (d.done ? ", done " + A.date(d.done) : "") + " ", statePill(d.state));
              })));
          }))))) : null,
      h("section", { class: "panel" }, h("h3", { text: "Timeline" }),
        t.events.length ? h("div", { class: "table-wrap" }, h("table", null,
          h("thead", null, h("tr", null, ["Date", "Kind", "What", "Detail"].map(function (x) { return h("th", { text: x }); }))),
          h("tbody", null, t.events.map(function (e) {
            return h("tr", null,
              h("td", { text: A.date(e.date) }),
              h("td", { text: KIND_TEXT[e.kind] || e.kind }),
              h("td", null, e.ref ? h("a", { href: "#/reg/" + e.ref.reg + "/" + e.ref.id, text: e.title }) : e.title, e.hazard ? h("div", { class: "small muted", text: "Hazard" }) : null),
              h("td", null, e.detail || "", e.by ? h("div", { class: "small muted", text: e.by }) : null, e.photos ? photoLinks(e.photos) : null));
          })))) : h("p", { class: "small muted", text: "Nothing recorded for this property yet." })));
  }

  function disrepairPage(parts) {
    var chosen = parts && parts[0] ? decodeURIComponent(parts[0]) : "";
    var holder = h("div");
    var pick = A.select("property", [["", "Choose a property"]], chosen);
    pick.addEventListener("change", function () { location.hash = "#/disrepair/" + encodeURIComponent(pick.value); });
    A.show(
      h("div", { class: "bar" }, h("h1", { text: "Disrepair timeline" }),
        h("button", { type: "button", class: "secondary", text: "Print", onclick: function () { window.print(); } })),
      UI.tabs("disrepair"),
      h("p", { class: "small muted", text: "Every dated record for one property: tenancy dates, repairs step by step, inspections, certificates and notes, oldest first. This is the evidence of when the estate knew of a defect and what it did." }),
      h("div", { class: "row" }, A.field("Property", pick)),
      holder);
    A.api("GET", "list", { reg: "properties" }).then(function (res) {
      res.records.forEach(function (p) {
        var o = h("option", { value: p.id, text: p._title || p.name || p.id });
        if (p.id === chosen) o.selected = true;
        pick.appendChild(o);
      });
    }).catch(function (e) { A.toast(e.message); });
    if (!chosen) return;
    holder.textContent = "Loading…";
    UI.load().then(function () { return A.api("GET", "disrepair", { property: chosen }); }).then(function (t) {
      holder.textContent = "";
      A.append(holder, timelineView(t));
    }).catch(function (e) { holder.textContent = ""; A.append(holder, h("p", { class: "error", text: e.message })); });
  }

  A.page("repairsboard", boardPage);
  A.page("disrepair", disrepairPage);
  UI.extraTabs.push(["#/repairsboard", "Repairs", "repairsboard"]);

  // ------------------------------------------------------------------------
  // List filters
  // ------------------------------------------------------------------------

  UI.listFilters.repairs = [
    { key: "status", label: "Status", options: STATUSES },
    { key: "priority", label: "Priority", options: PRIORITIES },
    { key: "category", label: "Category", options: CATEGORIES },
  ];
  UI.listFilters.inspections = [
    { key: "condition", label: "Condition", options: [["good", "Good"], ["fair", "Fair"], ["poor", "Poor"]] },
  ];
})();
