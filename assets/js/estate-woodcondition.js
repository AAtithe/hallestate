// Woodland condition screens: the page (#/woodcondition) with every wood's
// progress, the schedule planner and the downloads; the overview card; and
// each assessment's own page with its score, its plots and the MAGIC check.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  var W = window.EstateWCA;
  if (!A || !UI || !W) return;
  var h = A.h;

  var STAGES = { planned: "Planned", "in-progress": "In progress", ready: "Ready to finish", complete: "Finished" };
  var BAND_PILL = { good: "good", moderate: "new", poor: "overdue" };

  function canEdit() { return A.can("grants", "edit"); }
  function bandPill(r) { return h("span", { class: "pill " + BAND_PILL[r.band], text: A.cap(r.band) + " " + r.total }); }
  function out(url, text) { return h("a", { href: url, target: "_blank", rel: "noopener", text: text }); }

  function sssiCell(m) {
    if (!m) return h("span", { class: "muted", text: "Not checked" });
    if (!m.sssi.length) return "None";
    return h("ul", { class: "small" }, m.sssi.map(function (u) { return h("li", { text: u.site + " unit " + u.unit + ": " + (u.condition || "not given") + (u.assessed ? " (" + u.assessed.slice(0, 4) + ")" : "") }); }));
  }

  // ------------------------------------------------------------------------
  // Planner
  // ------------------------------------------------------------------------

  function planner(res, reload) {
    var err = A.errorLine();
    var preview = h("div");
    var leaveOut = [];
    var year = Number(res.today.slice(0, 4)) + (res.today.slice(5) > "09-01" ? 1 : 0);
    var f = h("form", null,
      h("div", { class: "row" },
        A.field("Grant", A.select("grant", res.grants.map(function (g) { return [g.id, g.title]; }), "")),
        A.field("Start", h("input", { type: "date", name: "from", required: true, value: year + "-05-10" })),
        A.field("Finish by", h("input", { type: "date", name: "to", required: true, value: year + "-09-30" })),
        A.field("Plots a day, each surveyor", h("input", { type: "number", name: "plotsPerDay", min: "1", max: "30", value: String(res.plotsPerDay) }))),
      A.field("Surveyors, one per line", h("textarea", { name: "surveyors", rows: "3" })),
      h("br"), h("button", { type: "submit", text: "Show the schedule" }), err);
    // Each agreement's own leaves-on window, inside its first year.
    var note = h("p", { class: "small muted" });
    function useWindow() {
      var g = res.grants.filter(function (x) { return x.id === f.elements.grant.value; })[0];
      if (g && g.window) { f.elements.from.value = g.window.from; f.elements.to.value = g.window.to; }
      note.textContent = g && g.window ? "Set to when the leaves are on in the agreement's first year" + (g.datesAssumed ? ". The agreement's start is assumed; if it moves, these move too." : ".") : "This agreement has no dates yet. Set them on the Work programme page.";
    }
    f.elements.grant.addEventListener("change", useWindow);
    useWindow();
    function values() {
      var e = f.elements;
      return { grant: e.grant.value, from: e.from.value, to: e.to.value, plotsPerDay: Number(e.plotsPerDay.value), surveyors: e.surveyors.value, leaveOut: leaveOut };
    }
    A.submitter(f, err, function () { return draw(); });
    function draw() {
      var v = values();
      return A.api("POST", "woodlandschedule", null, v).then(function (p) {
        preview.textContent = "";
        if (!p.items.length) return A.append(preview, h("p", { class: "info-box", text: "Every woodland parcel on this grant already has an assessment." }));
        var saveErr = A.errorLine();
        A.append(preview,
          h("br"), h("h3", { text: "Draft schedule" }),
          h("p", { text: p.items.length + " woods, " + p.hectares + " ha, " + p.plots + " plots, " + p.days + " working days. The last finishes on " + A.date(p.finishes) + "." }),
          p.noArea.length ? h("p", { class: "alert-box", text: "Left out, as they have no boundary or area: " + p.noArea.join(", ") + "." }) : null,
          p.leftOut ? h("p", { class: "info-box" }, p.leftOut + " left out. ", h("a", { href: "#", text: "Put them back", onclick: function (ev) { ev.preventDefault(); leaveOut = []; draw(); } })) : null,
          p.leavesOff ? h("p", { class: "info-box", text: p.leavesOff + " would fall when the leaves are not fully out." }) : null,
          p.late ? h("p", { class: "alert-box", text: p.late + " would not be done in time. Add a surveyor, start sooner or finish later." }) : null,
          h("div", { class: "table-wrap" }, h("table", null,
            h("thead", null, h("tr", null, ["Wood", "Hectares", "Plots", "Start", "Until", "Surveyor", ""].map(function (t) { return h("th", { text: t }); }))),
            h("tbody", null, p.items.map(function (i) {
              return h("tr", null, h("td", null, i.name, i.small ? h("div", { class: "small muted", text: "Very small for five plots. Consider assessing it with the wood next to it." }) : null), h("td", { text: String(i.areaHa) }), h("td", { text: String(i.plotsNeeded) }), h("td", { text: A.date(i.plannedFor) }), h("td", { text: A.date(i.until) }), h("td", { text: i.surveyor || "Not chosen" }),
                h("td", null, h("button", { type: "button", class: "secondary", text: "Leave out", "aria-label": "Leave out " + i.name, onclick: function () { leaveOut.push(i.parcel); draw().catch(function (e) { A.setError(err, e.message); }); } })));
            })))),
          h("p", { class: "small muted", text: "Five plots a wood, or ten from 30 hectares. Add plots later for a wood that varies. Travel, the woodland walk and wet days are not counted." }),
          p.late ? null : h("button", { type: "button", text: "Save this schedule", onclick: function (ev) {
            ev.target.disabled = true;
            v.commit = true;
            A.api("POST", "woodlandschedule", null, v).then(function (r) { UI.clearRefs(); A.toast(r.items.length + " assessments planned."); reload(); })
              .catch(function (e) { ev.target.disabled = false; A.setError(saveErr, e.message); });
          } }), saveErr);
      });
    }
    return h("section", { class: "panel" }, h("h2", { text: "Plan the assessments" }),
      h("p", { class: "muted", text: "Makes one assessment for each woodland parcel linked to the grant, biggest first. Surveys go best with the leaves on, 10 May to 30 September." }), note, f, preview);
  }

  // ------------------------------------------------------------------------
  // The page
  // ------------------------------------------------------------------------

  function board() {
    A.show(h("h1", { text: "Woodland condition" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "woodlandboard"); }).then(function (res) {
      var t = res.totals;
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Woodland condition" }), h("a", { class: "button secondary", href: "/field/", text: "Open the field app" })),
        h("p", { class: "muted" }, "Every wood is assessed the same way: a desk check, a walk, and plots of 10 metres. Fifteen questions score 1 to 3. 36 or more is good, 26 to 35 moderate, 25 or less poor. The method is on the ", out(W.SYLVA_URL, "Sylva site"), "."),
        h("div", { class: "stats" }, A.stat(t.complete + " of " + t.woods, "woods finished"), A.stat(t.plotsDone + " of " + t.plotsNeeded, "plots done"), A.stat(t.overdue, "overdue", true), A.stat(t.toSylva, "to enter on Sylva", true)),
        res.surveys.length ? h("div", { class: "table-wrap" }, h("table", null,
          h("thead", null, h("tr", null, ["Wood", "Hectares", "Planned", "Surveyor", "Plots", "Stage", "Score", "SSSI unit, Natural England's view"].map(function (x) { return h("th", { text: x }); }))),
          h("tbody", null, res.surveys.map(function (s) {
            return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/woodlandSurveys/" + s.id; } },
              h("td", null, h("a", { href: "#/reg/woodlandSurveys/" + s.id, text: s.name })),
              h("td", { text: s.areaHa == null ? "" : String(s.areaHa) }), h("td", { text: s.plannedFor ? A.date(s.plannedFor) : "" }), h("td", { text: s.surveyor || "" }),
              h("td", { text: s.plotsDone + " of " + s.plotsNeeded }),
              h("td", null, STAGES[s.stage], s.flag === "Overdue" ? [" ", h("span", { class: "pill overdue", text: "Overdue" })] : null),
              h("td", null, s.results.length ? s.results.map(function (r) { return [bandPill(r), " "]; }) : ""),
              h("td", null, sssiCell(s.magic)));
          })))) : h("p", { class: "info-box", text: "No assessments yet. Load the woodland parcels on the Land page, link them to the grant, then plan the assessments below." }),
        res.surveys.length ? h("section", { class: "panel" }, h("h2", { text: "Send the results on" }),
          h("p", { class: "muted" }, "MAGIC can't be written to: it shows what Natural England, the Forestry Commission and the RPA publish. Send them these files. The Sylva site has no upload, so type the plot answers in there."),
          h("p", null,
            h("a", { class: "button secondary", href: A.exportUrl("woodlandpack", { format: "summary" }), text: "Summary for the officers (CSV)" }), " ",
            h("a", { class: "button secondary", href: A.exportUrl("woodlandpack", { format: "answers" }), text: "Plot answers for Sylva (CSV)" }), " ",
            h("a", { class: "button secondary", href: A.exportUrl("woodlandpack", { format: "geojson" }), text: "Map file (GeoJSON)" }))) : null,
        canEdit() ? (res.grants.length ? planner(res, board) : h("p", { class: "info-box", text: "Add the grant on the Grants page before planning." })) : null);
    }).catch(function (e) { A.show(h("h1", { text: "Woodland condition" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("woodcondition", board);
  UI.extraTabs.push(["#/woodcondition", "Woodland condition", "woodcondition"]);

  UI.cards.woodcondition = function (s) {
    if (!s.woods) return null;
    return h("section", { class: "card" }, h("h3", null, h("a", { href: "#/woodcondition", text: "Woodland condition" })),
      h("div", { class: "stats" }, A.stat(s.complete + " of " + s.woods, "woods finished"), A.stat(s.overdue, "overdue", true), A.stat(s.poor, "in poor condition", true)));
  };

  // ------------------------------------------------------------------------
  // One assessment
  // ------------------------------------------------------------------------

  function scorePanel(rec) {
    var sc = rec.score;
    if (!sc.complete) {
      return h("section", { class: "panel" }, h("h3", { text: "Score" }), h("p", { text: "No score until every answer is in. Still needed:" }), h("ul", null, sc.missing.map(function (m) { return h("li", { text: A.cap(m) }); })));
    }
    return h("section", { class: "panel" }, h("h3", { text: "Score" }),
      h("table", null,
        h("thead", null, h("tr", null, h("th", { text: "Question" }), sc.results.map(function (r) { return h("th", null, r.label, " ", bandPill(r)); }))),
        h("tbody", null, W.INDICATORS.map(function (i) {
          return h("tr", null, h("td", { text: i.n + ". " + i.label }), sc.results.map(function (r) { return h("td", null, r.scores[i.key] === 1 ? h("span", { class: "pill overdue", text: "1" }) : String(r.scores[i.key])); }));
        }))),
      h("p", { class: "small muted", text: "Out of 45. The questions scoring 1 are where work would raise the condition." }));
  }

  function magicPanel(rec, reload) {
    var m = rec.magic;
    var err = A.errorLine();
    return h("section", { class: "panel" }, h("h3", { text: "MAGIC map data" }),
      m ? [
        h("h4", { text: "SSSI units and Natural England's condition" }),
        m.sssi.length ? h("ul", null, m.sssi.map(function (u) { return h("li", { text: u.site + " unit " + u.unit + ": " + (u.condition || "condition not given") + (u.assessed ? ", assessed " + A.date(u.assessed) : "") + ". " + u.ha + " ha, " + u.pct + "% of the wood." }); })) : h("p", { text: "None." }),
        m.sac.length ? h("p", { text: "Special Area of Conservation: " + m.sac.map(function (x) { return x.name + ", " + x.pct + "%"; }).join("; ") + "." }) : null,
        m.ancient.length ? h("p", { text: "Ancient woodland: " + m.ancient.map(function (x) { return (x.status === "PAWS" ? "replanted" : "semi-natural") + ", " + x.pct + "%"; }).join("; ") + "." }) : null,
        h("p", { text: "Favourable land cover within 5.6 km: at least " + m.landCoverPct + "%. Wood pasture is not in the data, so the true figure may be higher." }),
        m.sssi.length ? h("p", { class: "alert-box", text: "Work in an SSSI can need Natural England's consent. Check before any felling, ride widening or fencing." }) : null,
        h("p", { class: "small muted", text: "Checked " + A.date(m.checkedOn) + " against Natural England's open data. Contains public sector information licensed under the Open Government Licence v3.0." }),
      ] : h("p", { class: "muted", text: "Not checked yet. This finds the SSSI units, ancient woodland and land cover for the parcel's boundary." }),
      canEdit() ? h("button", { type: "button", class: "secondary", text: m ? "Check again" : "Check against MAGIC data", onclick: function (ev) {
        ev.target.disabled = true;
        ev.target.textContent = "Checking…";
        A.api("POST", "woodlandmagic", null, { survey: rec.id }).then(reload).catch(function (e) { ev.target.disabled = false; ev.target.textContent = "Try again"; A.setError(err, e.message); });
      } }) : null, " ", out(W.MAGIC_URL, "Open MAGIC"), err);
  }

  UI.detail.woodlandSurveys = function (rec, rel, reload) {
    var list = (rel && rel.woodlandPlots) || [];
    return h("div", null, scorePanel(rec),
      h("section", { class: "panel" }, h("h3", { text: "Plots, " + rec.score.done + " of " + rec.score.needed }),
        UI.relatedTable("woodlandPlots", list, ["woodType", "gridRef", "recordedBy"]),
        canEdit() ? h("p", null, UI.addLink("woodlandPlots", "Add a plot by hand", { survey: rec.id })) : null),
      magicPanel(rec, reload));
  };

  UI.actions.woodlandSurveys = function (rec) {
    if (!rec.completedOn) return null;
    return h("section", { class: "panel" }, h("h3", { text: "Next" }),
      rec.sylvaEnteredOn ? null : h("p", null, "Enter the answers on the ", out(W.SYLVA_URL, "Sylva site"), ", then record the date and report link here."),
      rec.grant && canEdit() ? UI.addLink("evidence", "Log as grant evidence", { grant: rec.grant, date: rec.completedOn, activity: "Woodland condition assessment, " + rec.name + ". " + (rec.result || ""), documentUrl: rec.sylvaReport || "" }) : null);
  };
})();
