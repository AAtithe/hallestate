// Planned maintenance screens: the twelve-month programme, due plans with
// "Raise jobs", open jobs with "Mark done", the budget and five-year plan,
// setting up standard plans, and the panels on plan, job and property pages.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var JOB_STATUSES = [["planned", "Planned"], ["booked", "Booked"], ["done", "Done"], ["cancelled", "Cancelled"]];
  var SEASON_TEXT = { any: "Any time", spring: "Spring", summer: "Summer", autumn: "Autumn", winter: "Winter" };
  var STATE_PILL = { overdue: ["overdue", "Overdue"], due: ["requested", "Due soon"], upcoming: ["confirmed", "Coming up"], paused: ["cancelled", "Paused"], undated: ["", "No date"] };
  var TASKS = []; // filled from the page data, for labels

  function taskLabel(key) {
    for (var i = 0; i < TASKS.length; i++) if (TASKS[i].key === key) return TASKS[i].label;
    return key ? A.cap(String(key).replace(/-/g, " ")) : "-";
  }
  function statePill(state, statutory) {
    var p = STATE_PILL[state] || ["", state];
    return h("span", { class: "pill " + p[0], text: state === "overdue" && statutory ? "Overdue, required by law" : p[1] });
  }
  function shortDate(iso) {
    if (!iso) return "-";
    return new Date(iso + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  }
  function monthLabel(ym, withYear) {
    return new Date(ym + "-15T12:00:00Z").toLocaleDateString("en-GB", withYear ? { month: "short", year: "2-digit", timeZone: "UTC" } : { month: "short", timeZone: "UTC" });
  }
  function every(n) {
    n = Number(n);
    if (!n) return "-";
    if (n % 12 === 0) return n === 12 ? "Yearly" : "Every " + n / 12 + " years";
    return "Every " + n + " months";
  }
  function th(list) { return h("thead", null, h("tr", null, list.map(function (t) { return Array.isArray(t) ? h("th", { class: t[1], text: t[0] }) : h("th", { text: t }); }))); }
  function link(reg, id, text) { return h("a", { href: "#/reg/" + reg + "/" + id, text: text }); }
  function panel(title, children, extra) {
    return h("section", { class: "panel" }, extra ? h("div", { class: "bar" }, h("h2", { text: title }), extra) : h("h2", { text: title }), children);
  }
  // A small square marker for the programme and the legend.
  function dot(colour, size) {
    var d = h("span", { "aria-hidden": "true" });
    d.style.display = "inline-block";
    d.style.width = d.style.height = (size || 8) + "px";
    d.style.background = colour;
    d.style.verticalAlign = "1px";
    return d;
  }
  var COLOURS = { due: "var(--estate)", overdue: "var(--bad-text)", done: "var(--good-text)" };

  // ------------------------------------------------------------------------
  // After "Mark done": the certificate and repair hints
  // ------------------------------------------------------------------------

  function doneHints(res) {
    var parts = [];
    if (res.nextDue) parts.push(h("p", null, "Done. The plan is next due ", h("b", { text: A.date(res.nextDue) }), "."));
    else parts.push(h("p", { text: "Done." }));
    if (res.certificate) {
      parts.push(h("p", null, res.certificate.hint + " ", UI.addLink("certificates", "Add the certificate", res.certificate.preset)));
    }
    if (res.repair) {
      parts.push(h("p", null, res.repair.hint + " ", UI.addLink("repairs", "Raise a repair", res.repair.preset)));
    }
    return h("div", { class: res.repair ? "alert-box" : "info-box" }, parts);
  }

  // Date, cost and outcome. onDone receives the route's answer.
  function doneForm(job, onDone) {
    var err = A.errorLine();
    var f = h("form", null,
      h("div", { class: "row" },
        A.field("Done on", h("input", { type: "date", name: "done", value: A.todayIso(), max: A.todayIso(), required: true })),
        A.field("Cost", h("input", { type: "text", name: "cost", inputmode: "decimal", placeholder: "£" })),
        A.field("Invoice reference", h("input", { type: "text", name: "invoiceRef" }))),
      A.field("Outcome", h("textarea", { name: "outcome", rows: 3, placeholder: "What was found and done. Note any defects." })),
      h("br"),
      h("button", { type: "submit", text: "Mark done" }), err);
    A.submitter(f, err, function () {
      var cost = A.toPence(f.elements.cost.value);
      if (cost !== null && isNaN(cost)) throw new Error("Cost is not an amount.");
      return A.api("POST", "jobdone", null, {
        id: job.id, done: f.elements.done.value, cost: cost === null ? undefined : cost,
        outcome: f.elements.outcome.value || undefined, invoiceRef: f.elements.invoiceRef.value || undefined,
      }).then(onDone);
    });
    return f;
  }

  // ------------------------------------------------------------------------
  // The programme: properties down, months across
  // ------------------------------------------------------------------------

  function programmeTable(p) {
    if (!p.rows.length) return h("p", { class: "empty", text: "No plans yet. Set up standard plans below, or add a plan." });
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, h("th", { text: "Property" }), p.months.map(function (m, i) {
        var c = h("th", { text: monthLabel(m, i === 0 || m.slice(5) === "01") });
        c.style.textAlign = "center";
        return c;
      }))),
      h("tbody", null, p.rows.map(function (row) {
        return h("tr", null,
          h("td", null, row.property ? link("properties", row.property, row.name) : row.name),
          row.cells.map(function (cell) {
            var td = h("td");
            td.style.textAlign = "center";
            td.style.whiteSpace = "nowrap";
            if (!cell.length) return td;
            var overdue = cell.some(function (c) { return c.state === "overdue"; });
            if (overdue) td.style.background = "var(--bad-tint)";
            td.title = cell.map(function (c) { return c.title + ", " + shortDate(c.date) + (c.state === "overdue" ? " (overdue)" : c.state === "done" ? " (done)" : ""); }).join("\n");
            cell.slice(0, 4).forEach(function (c, i) {
              var a = h("a", { href: "#/reg/maintenancePlans/" + c.plan, "aria-label": c.title + ", " + shortDate(c.date) }, dot(COLOURS[c.state] || COLOURS.due, c.statutory ? 8 : 6));
              a.style.textDecoration = "none";
              if (i) a.style.marginLeft = "3px";
              td.appendChild(a);
            });
            if (cell.length > 4) A.append(td, h("span", { class: "small muted", text: " +" + (cell.length - 4) }));
            return td;
          }));
      }))));
  }

  function legend() {
    return h("div", { class: "legend" },
      h("span", null, dot(COLOURS.due, 6), " Due"),
      h("span", null, dot(COLOURS.overdue, 6), " Overdue"),
      h("span", null, dot(COLOURS.done, 6), " Done"),
      h("span", null, dot("var(--muted)", 8), " Larger: required by law"));
  }

  // ------------------------------------------------------------------------
  // Due plans and open jobs
  // ------------------------------------------------------------------------

  function duePanel(data, reload) {
    var boxes = [];
    var err = A.errorLine();
    var rows = data.due.map(function (p) {
      var box = h("input", { type: "checkbox", value: p.id, "aria-label": "Choose " + p.title, checked: !p.openJob, disabled: p.openJob });
      boxes.push(box);
      return h("tr", null,
        h("td", null, box),
        h("td", null, link("maintenancePlans", p.id, p.title), p.statutory ? h("div", { class: "small muted", text: "Required by law" }) : null),
        h("td", { text: p._property }),
        h("td", null, shortDate(p.nextDue), " ", statePill(p.dueState, p.statutory)),
        h("td", { text: p.contractor || "-" }),
        h("td", { class: "num", text: p.estimatedCost ? A.money(p.estimatedCost) : "-" }),
        h("td", { class: "small muted", text: p.openJob ? "Job open" : "" }));
    });
    function raise(ids) {
      A.setError(err, "");
      return A.api("POST", "maintenanceraise", null, ids ? { planIds: ids } : { withinDays: data.dueWithinDays }).then(function (res) {
        A.toast(res.created.length ? res.created.length + " job" + (res.created.length === 1 ? "" : "s") + " raised." : "Nothing new to raise.");
        reload();
      }).catch(function (e) { A.setError(err, e.message); });
    }
    var raiseChosen = h("button", { type: "button", text: "Raise jobs for those ticked", onclick: function () {
      var ids = boxes.filter(function (b) { return b.checked && !b.disabled; }).map(function (b) { return b.value; });
      if (!ids.length) return A.setError(err, "Tick at least one plan.");
      raise(ids);
    } });
    var raiseAll = h("button", { type: "button", class: "secondary", text: "Raise all due", onclick: function () { raise(null); } });
    return panel("Due and overdue", [
      h("p", { class: "small muted", text: "Plans overdue or due within " + data.dueWithinDays + " days, those required by law first. Raising a job is safe to repeat: a plan with a job already open is skipped." }),
      data.due.length ? h("div", { class: "table-wrap" }, h("table", null,
        th(["", "Plan", "Property", "Next due", "Contractor", ["Estimate", "num"], ""]),
        h("tbody", null, rows))) : h("p", { class: "empty", text: "Nothing due in the next " + data.dueWithinDays + " days." }),
      data.due.length ? h("p", null, raiseChosen, " ", raiseAll) : null, err,
    ]);
  }

  function jobsPanel(data, reload) {
    var result = h("div");
    var rows = [];
    data.openJobs.forEach(function (j) {
      var formRow = h("tr", { hidden: true });
      var cell = h("td", { colspan: "7" });
      formRow.appendChild(cell);
      var btn = h("button", { type: "button", class: "secondary", text: "Mark done", onclick: function () {
        formRow.hidden = !formRow.hidden;
        if (!formRow.hidden && !cell.firstChild) {
          A.append(cell, doneForm(j, function (res) {
            result.textContent = "";
            A.append(result, h("p", { class: "small", text: j.title + ", " + j._property + ":" }), doneHints(res));
            A.toast("Marked done.");
            reload(result);
          }));
        }
      } });
      rows.push(h("tr", null,
        h("td", null, link("workOrders", j.id, j.title), j._flag ? [" ", h("span", { class: "pill " + (j._flag === "To book" ? "" : "overdue"), text: j._flag })] : null),
        h("td", { text: j._property }),
        h("td", { text: shortDate(j.due) }),
        h("td", { text: j.status === "booked" ? "Booked" : "Planned" }),
        h("td", { text: j.bookedFor ? shortDate(j.bookedFor) : "-" }),
        h("td", { text: j.contractor || "-" }),
        h("td", null, btn)));
      rows.push(formRow);
    });
    return panel("Open jobs", [
      result,
      data.openJobs.length ? h("div", { class: "table-wrap" }, h("table", null,
        th(["Job", "Property", "Due", "Status", "Booked for", "Contractor", ""]),
        h("tbody", null, rows))) : h("p", { class: "empty", text: "No jobs open." }),
      data.recentlyDone.length ? h("details", null, h("summary", { text: "Done in the last 90 days (" + data.recentlyDone.length + ")" }),
        h("div", { class: "table-wrap" }, UI.relatedTable("workOrders", data.recentlyDone, ["property", "done", "contractor", "cost"]))) : null,
    ], h("a", { href: "#/reg/workOrders", class: "small", text: "All jobs" }));
  }

  // ------------------------------------------------------------------------
  // Budget and five-year plan
  // ------------------------------------------------------------------------

  function budgetBars(b) {
    var max = 1;
    b.months.forEach(function (m) { max = Math.max(max, m.planned, m.actual + (m.unplanned || 0)); });
    var height = 120;
    var bars = h("div", { class: "bars", "aria-hidden": "true" }, b.months.map(function (m) {
      var col = h("div", { title: monthLabel(m.month, true) + ": planned " + A.money(m.planned) + ", actual " + A.money(m.actual) + (b.unplanned ? ", repairs " + A.money(m.unplanned) : "") });
      col.style.flexDirection = "row";
      col.style.alignItems = "flex-end";
      col.style.gap = "3px";
      col.style.maxWidth = "56px";
      var planned = h("span");
      planned.style.flex = "1";
      planned.style.height = Math.round((m.planned / max) * height) + "px";
      planned.style.background = "var(--line-strong)";
      // Actual planned jobs with reactive repairs stacked above them.
      var stack = h("span");
      stack.style.flex = "1";
      stack.style.display = "flex";
      stack.style.flexDirection = "column-reverse";
      var act = h("span");
      act.style.height = Math.round((m.actual / max) * height) + "px";
      act.style.background = "var(--estate)";
      var rep = h("span");
      rep.style.height = Math.round(((m.unplanned || 0) / max) * height) + "px";
      rep.style.background = "var(--warn-text)";
      stack.appendChild(act);
      stack.appendChild(rep);
      col.appendChild(planned);
      col.appendChild(stack);
      return col;
    }));
    var labels = h("div", { class: "bars", "aria-hidden": "true" }, b.months.map(function (m) {
      var d = h("div", null, h("span", { class: "small muted", text: monthLabel(m.month).slice(0, 3) }));
      d.style.maxWidth = "56px";
      d.style.flexDirection = "row";
      d.style.justifyContent = "center";
      return d;
    }));
    labels.style.height = "auto";
    labels.style.border = "0";
    labels.style.marginTop = "6px";
    return h("div", null, bars, labels,
      h("div", { class: "legend" },
        h("span", null, dot("var(--line-strong)", 7), " Planned"),
        h("span", null, dot("var(--estate)", 7), " Actual, planned jobs"),
        b.unplanned ? h("span", null, dot("var(--warn-text)", 7), " Repairs") : null));
  }

  function moneyTable(firstCol, rows, nameOf) {
    var tp = 0, ta = 0;
    rows.forEach(function (r) { tp += r.planned; ta += r.actual; });
    return h("div", { class: "table-wrap" }, h("table", null,
      th([firstCol, ["Planned", "num"], ["Actual", "num"], ["Difference", "num"]]),
      h("tbody", null, rows.map(function (r) {
        return h("tr", null, h("td", null, nameOf(r)), h("td", { class: "num", text: A.money(r.planned) }), h("td", { class: "num", text: A.money(r.actual) }),
          h("td", { class: "num" + (r.actual > r.planned ? " owed" : ""), text: A.money(r.actual - r.planned) }));
      })),
      h("tfoot", null, h("tr", null, h("td", { text: "Total" }), h("td", { class: "num", text: A.money(tp) }), h("td", { class: "num", text: A.money(ta) }), h("td", { class: "num", text: A.money(ta - tp) })))));
  }

  function forwardTable(f, all) {
    var rows = all ? f.rows : f.rows.filter(function (r) { return r.longCycle && r.costs.some(Boolean); });
    if (!rows.length) return h("p", { class: "small muted", text: all ? "No plans." : "No plans on cycles longer than a year with a cost in these five years." });
    return h("div", { class: "table-wrap" }, h("table", null,
      th(["Plan", "Property", "Cycle"].concat(f.years.map(function (y) { return [String(y), "num"]; }))),
      h("tbody", null, rows.map(function (r) {
        return h("tr", null,
          h("td", null, link("maintenancePlans", r.plan, r.title)),
          h("td", { text: r.name }),
          h("td", { class: "small", text: every(r.everyMonths) }),
          r.costs.map(function (c, i) {
            var td = h("td", { class: "num", text: r.counts[i] ? (c ? A.money(c) : "Due") : "" });
            if (r.counts[i] > 1) A.append(td, h("div", { class: "small muted", text: r.counts[i] + " times" }));
            return td;
          }));
      })),
      h("tfoot", null, h("tr", null, h("td", { colspan: "3", text: all ? "All cyclical costs" : "Longer cycles" }),
        (all ? f.totals : f.longTotals).map(function (t) { return h("td", { class: "num", text: A.money(t) }); })))));
  }

  function budgetPanel(today) {
    var thisYear = Number(today.slice(0, 4));
    var years = [];
    for (var y = thisYear - 2; y <= thisYear + 4; y++) years.push([String(y), String(y)]);
    var pick = A.select("year", years, String(thisYear));
    var holder = h("div", null, h("p", { class: "small muted", text: "Working out…" }));
    var fwdHolder = h("div");
    var showAll = h("input", { type: "checkbox" });
    var last = null;
    function drawForward() {
      fwdHolder.textContent = "";
      if (last) A.append(fwdHolder, forwardTable(last.forward, showAll.checked));
    }
    function load() {
      A.api("GET", "maintenancebudget", { year: pick.value }).then(function (b) {
        last = b;
        holder.textContent = "";
        A.append(holder,
          h("div", { class: "stats" },
            A.stat(A.money(b.totals.planned), "planned in " + b.year),
            A.stat(A.money(b.totals.actual), "spent on planned jobs"),
            b.unplanned ? A.stat(A.money(b.unplanned.total), "repairs, unplanned") : null),
          budgetBars(b),
          h("h4", { text: "By task" }),
          b.byTask.length ? moneyTable("Task", b.byTask, function (r) { return r.label; }) : h("p", { class: "small muted", text: "Nothing planned or spent." }),
          h("h4", { text: "By property" }),
          b.byProperty.length ? moneyTable("Property", b.byProperty, function (r) { return r.property ? link("properties", r.property, r.name) : r.name; }) : h("p", { class: "small muted", text: "Nothing planned or spent." }),
          b.unplanned ? h("p", { class: "small muted", text: "Repairs: " + b.unplanned.count + " with a cost in " + b.year + ", by the date completed (or reported if not yet done)." }) : null);
        drawForward();
      }).catch(function (e) { holder.textContent = e.message; });
    }
    pick.addEventListener("change", load);
    showAll.addEventListener("change", drawForward);
    load();
    return [
      panel("Budget", [
        h("p", { class: "small muted", text: "Planned is each plan's estimate for every time it falls due in the year, so a 6-monthly service counts twice. Actual is the cost of jobs done in the year." }),
        holder,
      ], h("div", null, A.field("Year", pick))),
      panel("Five-year plan", [
        h("p", { class: "small muted", text: "Cyclical costs by year from the year chosen above. Long cycles such as external decoration show the year they fall." }),
        h("p", null, h("label", { class: "check" }, showAll, "Show every plan, not just the longer cycles")),
        fwdHolder,
      ]),
    ];
  }

  // ------------------------------------------------------------------------
  // Set up standard plans
  // ------------------------------------------------------------------------

  var TEMPLATE_KINDS = { "let-cottage-oil": ["dwelling"], "let-cottage-electric": ["dwelling"], "holiday-let": ["dwelling"], "commercial-unit": ["commercial"], "farmhouse-private-drainage": ["farm", "dwelling"], "woodland-and-estate": ["land", "other", "sporting"] };

  function setupPanel(data, reload) {
    var tpl = A.select("template", data.templates.map(function (t) { return [t.key, t.label]; }), data.templates[0] && data.templates[0].key);
    var start = h("input", { type: "date", name: "startFrom", value: data.today });
    var stove = h("input", { type: "checkbox", name: "stove" });
    var drain = h("input", { type: "checkbox", name: "privateDrainage" });
    var plant = h("input", { type: "checkbox", name: "treatmentPlant" });
    var props = h("select", { name: "properties", multiple: true, size: "10" });
    var showAllKinds = h("input", { type: "checkbox" });
    var allProps = [];
    var out = h("div");
    var err = A.errorLine();
    var note = h("p", { class: "small muted" });
    function fillProps() {
      var kinds = TEMPLATE_KINDS[tpl.value] || [];
      var chosen = {};
      Array.prototype.forEach.call(props.selectedOptions || [], function (o) { chosen[o.value] = true; });
      props.textContent = "";
      allProps.filter(function (p) { return showAllKinds.checked || !kinds.length || kinds.indexOf(p.kind) >= 0; }).forEach(function (p) {
        var o = h("option", { value: p.id, text: (p._title || p.name) + (p.kind ? " (" + p.kind + ")" : "") });
        if (chosen[p.id]) o.selected = true;
        props.appendChild(o);
      });
      var t = data.templates.filter(function (x) { return x.key === tpl.value; })[0];
      note.textContent = t && t.estateWide ? "Leave the properties empty for estate-wide plans (woodland, tracks, public areas)." : "Hold Ctrl or Cmd to choose several. Heating jobs follow each property's recorded heating.";
    }
    A.api("GET", "list", { reg: "properties" }).then(function (res) { allProps = res.records; fillProps(); }).catch(function (e) { A.setError(err, e.message); });
    tpl.addEventListener("change", fillProps);
    showAllKinds.addEventListener("change", fillProps);
    function payload(preview) {
      return {
        template: tpl.value, startFrom: start.value, preview: preview,
        propertyIds: Array.prototype.map.call(props.selectedOptions || [], function (o) { return o.value; }),
        stove: stove.checked, privateDrainage: drain.checked, treatmentPlant: plant.checked,
      };
    }
    function show(res) {
      out.textContent = "";
      A.append(out,
        h("h4", { text: res.preview ? "Would add " + res.plans.length + " plan" + (res.plans.length === 1 ? "" : "s") : "Added " + res.plans.length + " plan" + (res.plans.length === 1 ? "" : "s") }),
        res.plans.length ? h("div", { class: "table-wrap" }, h("table", null,
          th(["Property", "Plan", "Cycle", "Season", "Next due", "By law"]),
          h("tbody", null, res.plans.map(function (p) {
            return h("tr", null, h("td", { text: p.name }), h("td", null, res.preview ? p.title : link("maintenancePlans", p.id, p.title)), h("td", { text: every(p.everyMonths) }),
              h("td", { text: SEASON_TEXT[p.season] || "-" }), h("td", { text: shortDate(p.nextDue) }), h("td", { text: p.statutory ? "Yes" : "" }));
          })))) : null,
        res.skipped.length ? h("p", { class: "small muted", text: "Skipped " + res.skipped.length + ": " + res.skipped.map(function (s) { return (s.name || s.property || "") + (s.task ? ", " + taskLabel(s.task) : "") + " (" + s.reason + ")"; }).join("; ") + "." }) : null,
        res.preview && res.plans.length ? h("p", null, h("button", { type: "button", text: "Create these plans", onclick: function (e) {
          e.target.disabled = true;
          A.api("POST", "maintenancetemplate", null, payload(false)).then(function (r) { A.toast(r.plans.length + " plans added."); reload(); }).catch(function (x) { e.target.disabled = false; A.setError(err, x.message); });
        } })) : null);
    }
    var previewBtn = h("button", { type: "button", class: "secondary", text: "Preview", onclick: function () {
      A.setError(err, "");
      A.api("POST", "maintenancetemplate", null, payload(true)).then(show).catch(function (e) { A.setError(err, e.message); });
    } });
    return panel("Set up standard plans", [
      h("p", { class: "small muted", text: "Adds the usual set of plans for each property chosen. A property that already has a plan for a task keeps it. Add the contractor and estimate on each plan afterwards." }),
      h("div", { class: "row" }, A.field("Standard set", tpl), A.field("Start from", start)),
      h("div", { class: "row" },
        h("label", { class: "check" }, stove, "Has a wood burner or open fire"),
        h("label", { class: "check" }, drain, "Septic tank"),
        h("label", { class: "check" }, plant, "Treatment plant")),
      A.field("Properties", props), note,
      h("p", null, h("label", { class: "check" }, showAllKinds, "Show every kind of property")),
      h("p", null, previewBtn), err, out,
    ]);
  }

  // ------------------------------------------------------------------------
  // The page
  // ------------------------------------------------------------------------

  function maintenancePage() {
    A.show(h("h1", { text: "Planned maintenance" }), h("p", { class: "muted", text: "Loading…" }));
    var keep = null;
    function reload(carry) {
      keep = carry && carry.nodeType ? carry : null;
      draw();
    }
    function draw() {
      UI.load().then(function () { return A.api("GET", "maintenance"); }).then(function (d) {
        TASKS = d.tasks;
        var c = d.counts;
        A.show(
          h("div", { class: "bar" }, h("h1", { text: "Planned maintenance" }), h("div", null,
            h("a", { href: "#/reg/maintenancePlans", text: "All plans" }),
            h("a", { href: "#/reg/workOrders", text: "All jobs" }),
            UI.addLink("maintenancePlans", "Add a plan", { startFrom: d.today, season: "any", active: "yes" }))),
          h("p", { class: "muted", text: "The jobs that come round every year or every few years: services, sweeps, gutters, septic tanks, surveys, decoration. Reactive repairs are under Repairs." }),
          c.statutoryOverdue ? h("div", { class: "alert-box" }, h("p", null, h("strong", { text: c.statutoryOverdue + " job" + (c.statutoryOverdue === 1 ? "" : "s") + " required by law " + (c.statutoryOverdue === 1 ? "is" : "are") + " overdue." })),
            h("p", { text: "Raise and book these first." })) : null,
          keep,
          h("div", { class: "stats" },
            A.stat(c.plans, "active plans"),
            A.stat(c.overdue, "overdue", true),
            A.stat(c.statutoryOverdue, "overdue, required by law", true),
            A.stat(c.due, "due in " + d.dueWithinDays + " days"),
            A.stat(c.openJobs, "jobs open"),
            A.stat(c.noContractor, "no contractor")),
          panel("Next twelve months", [programmeTable(d.programme), d.programme.rows.length ? legend() : null]),
          duePanel(d, reload),
          jobsPanel(d, reload),
          budgetPanel(d.today),
          setupPanel(d, reload));
      }).catch(function (e) { A.show(h("h1", { text: "Planned maintenance" }), h("p", { class: "error", text: e.message })); });
    }
    draw();
  }

  A.page("maintenance", maintenancePage);
  UI.extraTabs.push(["#/maintenance", "Planned maintenance", "maintenance"]);

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.maintenance = function (s) {
    return h("section", { class: "card" },
      h("h3", { text: "Planned maintenance" }),
      h("div", { class: "stats" },
        A.stat(s.overdue || 0, "overdue", true),
        A.stat(s.statutoryOverdue || 0, "overdue, required by law", true),
        A.stat(s.dueIn30 || 0, "due in 30 days"),
        A.stat(s.jobsOpen || 0, "jobs open")),
      h("p", { class: "small muted", text: (s.plans || 0) + " active plans. " + s.year + " budget " + A.money(s.budgetPlanned || 0) + ", spent " + A.money(s.budgetActual || 0) + "." +
        (s.noContractor ? " " + s.noContractor + " with no contractor." : "") }),
      h("p", null, h("a", { href: "#/maintenance", text: "Planned maintenance" })));
  };

  // ------------------------------------------------------------------------
  // Plan and job pages
  // ------------------------------------------------------------------------

  UI.detail.maintenancePlans = function (rec, related, reload) {
    related = related || {};
    var task = related.task || {};
    var err = A.errorLine();
    var raiseBtn = h("button", { type: "button", class: "secondary", text: "Raise a job now", onclick: function () {
      raiseBtn.disabled = true;
      A.api("POST", "maintenanceraise", null, { planIds: [rec.id] }).then(function (res) {
        if (res.created.length) { A.toast("Job raised."); location.hash = "#/reg/workOrders/" + res.created[0].id; return; }
        raiseBtn.disabled = false;
        A.setError(err, res.skipped.length ? "Not raised: " + res.skipped[0].reason + "." : "Not raised.");
      }).catch(function (e) { raiseBtn.disabled = false; A.setError(err, e.message); });
    } });
    var openJob = (related.jobs || []).filter(function (j) { return j.status === "planned" || j.status === "booked"; })[0];
    return h("div", null,
      h("section", { class: "panel" }, h("h3", { text: "Cycle" }),
        h("dl", { class: "facts" },
          h("dt", { text: "Every" }), h("dd", { text: every(rec.everyMonths) }),
          h("dt", { text: "Season" }), h("dd", { text: SEASON_TEXT[rec.season] || "Any time" }),
          h("dt", { text: "Last done" }), h("dd", { text: rec.lastDone ? A.date(rec.lastDone) : "Not recorded" }),
          h("dt", { text: "Next due" }), h("dd", null, rec.nextDue ? A.date(rec.nextDue) : "-", " ", rec.dueState ? statePill(rec.dueState, rec.statutory) : null),
          h("dt", { text: "After that" }), h("dd", { text: (related.upcoming || []).slice(1, 5).map(shortDate).join(", ") || "-" }),
          h("dt", { text: "Budget this year" }), h("dd", { text: A.money(rec.costThisYear || 0) + (rec.timesThisYear > 1 ? " (" + rec.timesThisYear + " times)" : "") })),
        task.guidance ? h("p", { class: "small muted", text: task.guidance }) : null,
        h("br"),
        openJob ? h("p", null, "A job is open: ", link("workOrders", openJob.id, openJob.title), ".") : h("p", null, raiseBtn), err),
      h("section", { class: "panel" }, h("h3", { text: "Jobs" }),
        h("div", { class: "table-wrap" }, UI.relatedTable("workOrders", related.jobs, ["status", "done", "cost"]))));
  };

  // Hints from "Mark done" survive the page reload that follows it.
  var lastDone = {};

  UI.actions.workOrders = function (rec, reload) {
    if (rec.archived) return null;
    var hints = lastDone[rec.id];
    delete lastDone[rec.id];
    if (rec.status === "done" || rec.status === "cancelled") {
      return h("section", { class: "panel" }, h("h3", { text: rec.status === "done" ? "Done" : "Cancelled" }),
        rec.done ? h("p", { class: "small muted", text: "Done on " + A.date(rec.done) + (rec.cost ? ", cost " + A.money(rec.cost) : "") + "." }) : null,
        hints ? doneHints(hints) : null);
    }
    var f = doneForm(rec, function (res) {
      lastDone[rec.id] = res;
      A.toast("Marked done.");
      reload();
    });
    return h("section", { class: "panel" }, h("h3", { text: "Mark done" }),
      h("p", { class: "small muted", text: "Moves the plan on to its next date." }), f);
  };

  UI.detail.workOrders = function (rec, related) {
    related = related || {};
    var repairPreset = { property: rec.property || undefined, title: ("Found on " + rec.title.toLowerCase()).slice(0, 120), category: related.categoryForRepair || "other", reported: rec.done || A.todayIso(), reportedHow: "inspection", description: rec.outcome || undefined, contractor: rec.contractor || undefined };
    return h("div", null,
      h("section", { class: "panel" }, h("h3", { text: "Plan" }),
        related.plan ? h("p", null, link("maintenancePlans", related.plan.id, related.plan.title), ", " + every(related.plan.everyMonths).toLowerCase() + ". Next due " + shortDate(related.plan.nextDue) + ".") : h("p", { class: "small muted", text: "Not raised from a plan." }),
        related.otherJobs && related.otherJobs.length ? h("div", { class: "table-wrap" }, UI.relatedTable("workOrders", related.otherJobs, ["due", "status", "done", "cost"])) : null),
      h("section", { class: "panel" }, h("h3", { text: "Follow-up repair" }),
        related.repair ? h("p", null, link("repairs", related.repair.id, related.repair.title), related.repair.status ? " (" + related.repair.status.replace(/-/g, " ") + ")" : "")
          : [h("p", { class: "small muted", text: "If the job found a defect, raise a repair so it is tracked. Then edit this job to link it." }), UI.addLink("repairs", "Raise a repair", repairPreset)]));
  };

  // ------------------------------------------------------------------------
  // Property pages
  // ------------------------------------------------------------------------

  UI.recordPanels.push(function (register, rec) {
    if (!register || register.name !== "properties") return null;
    var body = h("div", null, h("p", { class: "small muted", text: "Loading…" }));
    A.api("GET", "maintenancefor", { property: rec.id }).then(function (res) {
      body.textContent = "";
      if (!res.plans.length) {
        A.append(body, h("p", { class: "small muted", text: "No planned maintenance yet." }));
      } else {
        A.append(body, h("div", { class: "table-wrap" }, h("table", null,
          th(["Plan", "Cycle", "Next due"]),
          h("tbody", null, res.plans.map(function (p) {
            return h("tr", { class: "click" + (p.active === "no" ? " muted" : ""), onclick: function () { location.hash = "#/reg/maintenancePlans/" + p.id; } },
              h("td", { text: p.title }),
              h("td", { class: "small", text: every(p.everyMonths) }),
              h("td", null, shortDate(p.nextDue), p.dueState === "overdue" || p.dueState === "due" ? [" ", statePill(p.dueState, p.statutory)] : null));
          })))));
        if (res.jobs.length) A.append(body, h("p", { class: "small" }, res.jobs.length + " job" + (res.jobs.length === 1 ? "" : "s") + " open: ", res.jobs.map(function (j, i) { return [i ? ", " : "", link("workOrders", j.id, j.title)]; })));
      }
      A.append(body, h("p", null, UI.addLink("maintenancePlans", "Add a plan", { property: rec.id, startFrom: A.todayIso(), season: "any", active: "yes" }), " ", h("a", { href: "#/maintenance", class: "small", text: "Set up standard plans" })));
    }).catch(function (e) { body.textContent = e.message; });
    return h("section", { class: "panel" }, h("h3", { text: "Planned maintenance" }), body);
  });

  // ------------------------------------------------------------------------
  // List filters
  // ------------------------------------------------------------------------

  var TASK_OPTIONS = [
    ["boiler-service", "Boiler service (gas or LPG)"], ["oil-boiler-service", "Oil boiler service"], ["biomass-service", "Biomass boiler service"], ["heat-pump-service", "Heat pump service"],
    ["district-heating-service", "District heating service"], ["chimney-sweep", "Chimney sweep"], ["gutters-and-downpipes", "Gutters and downpipes"], ["roof-inspection", "Roof inspection"],
    ["septic-tank-empty", "Septic tank emptying"], ["treatment-plant-service", "Treatment plant service"], ["water-tank-and-legionella", "Water tanks and legionella"],
    ["fire-alarm-service", "Fire alarm service"], ["emergency-lighting", "Emergency lighting"], ["extinguishers", "Fire extinguishers"], ["smoke-co-alarm-test", "Smoke and CO alarms"],
    ["external-decoration", "External decoration"], ["internal-decoration", "Internal decoration"], ["window-and-door-care", "Windows and doors"], ["drains-cctv", "Drains CCTV survey"],
    ["tree-safety-survey", "Tree safety survey"], ["hedge-and-verge", "Hedges and verges"], ["track-and-drive", "Tracks and drives"], ["gates-and-fences", "Gates and fences"],
    ["play-or-public-area-check", "Public area check"], ["lightning-protection", "Lightning protection"], ["pat-testing", "PAT testing"], ["gas-safety-annual", "Gas safety check"],
    ["eicr-5-yearly", "Electrical report (EICR)"], ["other", "Other"],
  ];
  UI.listFilters.maintenancePlans = [
    { key: "task", label: "Task", options: TASK_OPTIONS },
    { key: "active", label: "Status", options: [["yes", "Active"], ["no", "Paused"]] },
    { key: "statutory", label: "Required by law", options: [["true", "Yes"], ["false", "No"]] },
  ];
  UI.listFilters.workOrders = [
    { key: "status", label: "Status", options: JOB_STATUSES },
  ];
})();
