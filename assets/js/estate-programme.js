// The work programme screen (#/programme, #/programme/<grant id>): what each
// agreement needs done and when, when it pays, and one form that moves the
// start date and everything that hangs on it.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;
  var STATUS = { done: ["good", "Done"], overdue: ["overdue", "Overdue"], open: ["new", "Can be done now"], coming: ["", "Coming up"] };

  function canEdit() { return A.can("grants", "edit"); }
  function span(w) { return w.from === w.to ? A.date(w.from) : A.date(w.from) + " to " + A.date(w.to); }
  function spans(list) { return list.map(span).join(", or "); }

  // ------------------------------------------------------------------------
  // Moving the dates
  // ------------------------------------------------------------------------

  function dateForm(res, reload) {
    var g = res.grant;
    var next = Number(res.today.slice(0, 4)) + 1;
    var err = A.errorLine();
    var preview = h("div");
    var payout = res.years.length ? res.years[0].payout : next + "-12-31";
    var f = h("form", null,
      h("div", { class: "row" },
        A.field("Agreement starts", h("input", { type: "date", name: "starts", required: true, value: g.starts || next + "-01-01" })),
        A.field("First payout", h("input", { type: "date", name: "firstPayout", value: payout })),
        A.field("Are these dates confirmed?", A.select("assumed", [["yes", "No, assumed for planning"], ["no", "Yes, confirmed in writing"]], g.starts && !g.datesAssumed ? "no" : "yes"))),
      h("p", { class: "small muted", text: "Left blank, the first payout keeps its place against the end of the agreement year. Later payouts follow a year apart." }),
      h("button", { type: "submit", text: "See what would move" }), err);
    var payoutTouched = false;
    f.elements.firstPayout.addEventListener("input", function () { payoutTouched = true; });
    // Moving the start alone should carry the payout with it.
    f.elements.starts.addEventListener("input", function () { if (!payoutTouched && g.starts) f.elements.firstPayout.value = ""; });
    A.submitter(f, err, function () {
      var v = { id: g.id, starts: f.elements.starts.value, firstPayout: f.elements.firstPayout.value, assumed: f.elements.assumed.value === "yes" };
      return A.api("POST", "grantshift", null, v).then(function (r) {
        var saveErr = A.errorLine();
        preview.textContent = "";
        function row(label, a, b) { return h("tr", null, h("td", { text: label }), h("td", { text: a ? A.date(a) : "Not set" }), h("td", { text: A.date(b) })); }
        var s = r.assessments;
        A.append(preview, h("br"),
          h("div", { class: "table-wrap" }, h("table", null,
            h("thead", null, h("tr", null, ["", "Now", "Would be"].map(function (t) { return h("th", { text: t }); }))),
            h("tbody", null, row("Starts", r.before.starts, r.after.starts), row("First payout", r.before.firstPayout, r.after.firstPayout), row("Ends", r.before.ends, r.after.ends)))),
          h("p", { text: (r.work.length ? r.work.length + " pieces of work would move. " : "No work would move. ") + (r.payments ? r.payments + " expected payments would move. " : "") +
            (s.moves.length ? s.moves.length + " woodland assessments would move, between " + A.date(s.moves[0].to) + " and " + A.date(s.moves[s.moves.length - 1].to) + "." : "Woodland assessments stay where they are.") }),
          s.late ? h("p", { class: "alert-box", text: s.late + " assessments would run past the leaves-on season. Add a surveyor." }) : null,
          r.doneEarly.length ? h("p", { class: "alert-box", text: "Already marked done before the new start: " + r.doneEarly.join(", ") + ". Work before an agreement starts may not count, so check." }) : null,
          r.work.length ? h("details", null, h("summary", { text: "Show the work that would move" }), h("ul", { class: "small" }, r.work.map(function (w) { return h("li", { text: "Year " + w.year + ", " + w.title + ": " + spans(w.windows) }); }))) : null,
          h("br"), h("button", { type: "button", text: "Save these dates", onclick: function (ev) {
            ev.target.disabled = true;
            v.commit = true;
            A.api("POST", "grantshift", null, v).then(function () { UI.clearRefs(); A.toast("Dates saved."); reload(); }).catch(function (e) { ev.target.disabled = false; A.setError(saveErr, e.message); });
          } }), saveErr);
      });
    });
    return h("section", { class: "panel" }, h("h2", { text: g.starts ? "Move the dates" : "Set the dates" }),
      h("p", { class: "muted", text: "Change the start here and the work, payouts, evidence years and woodland assessments move with it. Nothing is saved until you have seen what changes." }), f, preview);
  }

  // ------------------------------------------------------------------------
  // The work
  // ------------------------------------------------------------------------

  function workTable(work, reload) {
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, ["Work", "When", "Who", "Where it stands", ""].map(function (t) { return h("th", { text: t }); }))),
      h("tbody", null, work.map(function (w) {
        var st = STATUS[w.status];
        function mark(on) { return A.api("POST", "programmedone", null, { id: w.id, year: w.key, on: on }).then(reload).catch(function (e) { A.toast(e.message); }); }
        return h("tr", null,
          h("td", null, h("a", { href: "#/reg/workItems/" + w.id, text: w.title }), w.quantity ? h("div", { class: "small muted", text: w.quantity }) : null),
          h("td", { text: spans(w.windows) }), h("td", { text: w.who || "Not chosen" }),
          h("td", null, h("span", { class: "pill " + st[0], text: st[1] }), w.doneOn ? " " + A.date(w.doneOn) : null),
          h("td", null, canEdit() ? h("button", { type: "button", class: "secondary", text: w.status === "done" ? "Undo" : "Done today", "aria-label": (w.status === "done" ? "Undo " : "Done today: ") + w.title, onclick: function () { mark(w.status === "done" ? null : A.todayIso()); } }) : null));
      }))));
  }

  function programmePage(parts) {
    var id = parts && parts[0] ? decodeURIComponent(parts[0]) : "";
    A.show(h("h1", { text: "Work programme" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "programme", id ? { grant: id } : null); }).then(function (res) {
      if (!id && res.grants.length === 1) { location.hash = "#/programme/" + res.grants[0].id; return; }
      var reload = function () { programmePage(parts); };
      var pick = A.select("grant", [["", "Choose an agreement"]].concat(res.grants.map(function (g) { return [g.id, g.title]; })), id);
      pick.addEventListener("change", function () { location.hash = "#/programme" + (pick.value ? "/" + pick.value : ""); });
      var top = [h("h1", { text: "Work programme" }), h("p", { class: "muted", text: "Work is held by agreement year and season, not by date. When a start date moves, the programme moves with it." }),
        res.grants.length ? A.field("Agreement", pick) : h("p", { class: "info-box" }, "No open agreements. ", h("a", { href: "#/reg/grants/new", text: "Add the agreement" }), " first."), h("br")];
      if (!id) return A.show(top);
      var g = res.grant;
      var a = res.assessments;
      A.show(top,
        g.datesAssumed ? h("p", { class: "alert-box", text: "Planning dates only. The start on " + A.date(g.starts) + " is assumed, so don't commit money against it." }) : null,
        res.years.length ? h("div", { class: "stats" }, A.stat(A.date(g.starts), g.datesAssumed ? "assumed start" : "start"), A.stat(A.date(res.years[0].payout), "first payout"), A.stat(res.work.filter(function (w) { return w.status === "overdue"; }).length, "overdue", true)) : h("p", { class: "info-box", text: "Set the start date to build the programme." }),
        canEdit() ? dateForm(res, reload) : null,
        res.years.length && !res.items && canEdit() ? h("section", { class: "panel" }, h("h2", { text: "Load the work" }),
          h("p", { text: "Start from the usual woodland Higher Tier work: year 1 set-up and surveys, yearly control and rides, coppicing and thinning from year 2, fencing by the end of year 3. Everything comes in as to confirm, to check against the signed agreement." }),
          h("button", { type: "button", text: "Load the woodland work list", onclick: function (ev) { ev.target.disabled = true; A.api("POST", "programmestart", null, { grant: g.id }).then(reload).catch(function (e) { ev.target.disabled = false; A.toast(e.message); }); } })) : null,
        a.woods ? h("p", null, h("a", { href: "#/woodcondition", text: "Woodland assessments" }), ": " + a.done + " of " + a.woods + " finished" + (a.first ? ", the rest planned to start between " + A.date(a.first) + " and " + A.date(a.last) : "") + ".") : null,
        res.items ? res.years.map(function (y) {
          var work = res.work.filter(function (w) { return w.year === y.year; });
          var body = [h("p", { class: "small muted", text: A.date(y.from) + " to " + A.date(y.to) + ". Payout " + A.date(y.payout) + (y.amount ? ", " + A.money(y.amount) : "") + "." }), work.length ? workTable(work, reload) : h("p", { class: "small muted", text: "No work due by the end of this year." })];
          var first = y.state === "current" || (y.year === 1 && y.state === "future");
          return h("section", { class: "panel" }, h("details", first ? { open: true } : null, h("summary", { text: "Year " + y.year + ", " + work.length + " pieces of work" }), body));
        }) : null,
        res.years.length && canEdit() ? h("p", null, UI.addLink("workItems", "Add a piece of work", { grant: g.id, firstYear: 1 })) : null);
    }).catch(function (e) { A.show(h("h1", { text: "Work programme" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("programme", programmePage);
  UI.extraTabs.push(["#/programme", "Work programme", "programme"]);

  UI.cards.programme = function (s) {
    if (!s.agreements) return null;
    return h("section", { class: "card" }, h("h3", null, h("a", { href: "#/programme", text: "Work programme" })),
      h("div", { class: "stats" }, A.stat(s.open, "can be done now"), A.stat(s.overdue, "overdue", true)),
      s.assumed.length ? h("ul", { class: "small" }, s.assumed.map(function (g) { return h("li", null, h("a", { href: "#/programme/" + g.id, text: g.title }), ": start on " + A.date(g.starts) + " is assumed."); })) : null);
  };
})();
