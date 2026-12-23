// Estate tax screens (owner only): inheritance tax relief model, heritage
// undertakings, Making Tax Digital property figures, VAT options to tax and
// the settings every rate comes from. Data from api/_lib/estate/tax.js.
// Every figure here is a planning estimate, and the page says so.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  // The sidebar shows "tax" to owners only. "owner" is not a group, so
  // A.canAny(["owner"]) is true for the owner alone (owners pass every check).
  if (UI.keyGroups) {
    ["tax", "ihtAssets", "heritageUndertakings", "optionsToTax", "taxEntries"].forEach(function (k) { UI.keyGroups[k] = ["owner"]; });
  }

  var TABS = [["iht", "Inheritance tax"], ["heritage", "Heritage"], ["mtd", "MTD"], ["vat", "VAT"], ["settings", "Settings"]];
  var RELIEF_PILL = { apr: "good", "apr-bpr": "good", bpr: "good", "apr-50": "upcoming", heritage: "confirmed", woodland: "requested", none: "declined" };
  var PLANNING = "Planning model, not advice. Every rate and threshold comes from the Settings tab, where each shows its source and the date it was last checked.";

  function isOwner() { var me = A.me(); return Boolean(me && me.role === "owner"); }
  function d(v) { return v ? A.date(v) : "-"; }
  function money0(p) {
    if (p === null || p === undefined) return "-";
    var neg = p < 0, s = Math.round(Math.abs(p) / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return (neg ? "-£" : "£") + s;
  }
  function table(headers, rows, numeric) {
    numeric = numeric || [];
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, headers.map(function (t, i) { return h("th", { class: numeric.indexOf(i) >= 0 ? "num" : null, text: t }); }))),
      h("tbody", null, rows)));
  }
  function note(text) { return h("p", { class: "small muted", text: text }); }
  function section(title, children, right) {
    return h("section", { class: "panel" }, h("div", { class: "bar" }, h("h2", { text: title }), right || null), children);
  }
  function loading(el) { el.textContent = ""; A.append(el, h("p", { class: "muted", text: "Loading…" })); }
  function failed(el) { return function (e) { el.textContent = ""; A.append(el, h("p", { class: "error", text: e.message })); }; }

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.tax = function (s) {
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/tax", text: "Tax" })),
      h("div", { class: "stats" },
        A.stat(money0(s.estimatedTax), "IHT estimate"),
        A.stat(s.needsReview, "assets to review", true),
        A.stat(s.vatIssues, "VAT issues", true),
        A.stat(s.heritageOverdue, "heritage reports overdue", true)),
      note("Planning estimate across " + s.owners + " owner(s), not advice."));
  };

  // ------------------------------------------------------------------------
  // Inheritance tax
  // ------------------------------------------------------------------------

  function workings(o) {
    return h("table", null, h("tbody", null, o.lines.map(function (l) {
      var strong = l[0] === "Estimated inheritance tax" || l[0] === "Chargeable estate";
      return h("tr", null,
        h("td", { style: strong ? "font-weight:600" : null, text: l[0] }),
        h("td", { class: "num", style: strong ? "font-weight:600" : null, text: l[1] === null ? "" : money0(l[1]) }));
    })));
  }

  function ownerPanel(o) {
    var pct = o.allowance ? Math.min(100, Math.round((o.allowanceUsed / o.allowance) * 100)) : 0;
    return h("section", { class: "card" },
      h("h3", { text: o.name }),
      h("div", { class: "stats" }, A.stat(money0(o.tax), "estimated IHT"), A.stat(money0(o.relief), "relief")),
      h("div", { class: "small muted", text: "Allowance used " + money0(o.allowanceUsed) + " of " + money0(o.allowance) + (o.allowanceLeft !== null ? ", " + money0(o.allowanceLeft) + " left" : "") }),
      h("div", { style: "height:6px;background:var(--neutral-tint);margin:6px 0 14px" }, h("div", { style: "height:6px;width:" + pct + "%;background:var(--ink-soft)" })),
      workings(o),
      o.review.length ? h("ul", { class: "small muted" }, o.review.map(function (r) { return h("li", { text: r }); })) : null);
  }

  function assetRow(a, owners) {
    var detail = h("tr", { hidden: true }, h("td", { colspan: 7 },
      h("div", { class: "small" },
        h("b", { text: "Why" }),
        h("ul", null, a.reasons.map(function (r) { return h("li", { text: r }); })),
        a.review.length ? [h("b", { text: "Needs review" }), h("ul", null, a.review.map(function (r) { return h("li", { text: r }); }))] : null,
        a.note ? h("p", { class: "muted", text: a.note }) : null,
        h("p", null,
          h("a", { href: "#/reg/" + a.reg + "/" + a.id, text: "Open the " + (a.reg === "parcels" ? "parcel" : "property") }), " · ",
          a.overrideId ? h("a", { href: "#/reg/ihtAssets/" + a.overrideId, text: "Edit the IHT facts" })
            : h("a", { href: "#/reg/ihtAssets/new", text: "Add IHT facts", onclick: function () { UI.preset = a.reg === "parcels" ? { parcel: a.id } : { property: a.id }; } })))));
    var shares = Object.keys(a.shares).map(function (k) {
      var o = owners.filter(function (x) { return x.key === k; })[0];
      return (o ? o.name : k) + " " + a.shares[k] + "%";
    }).join(", ");
    var row = h("tr", { class: "click", onclick: function () { detail.hidden = !detail.hidden; } },
      h("td", null, a.name, h("div", { class: "small muted", text: a.kind + (a.tenancyTypes.length ? ", " + a.tenancyTypes.join(", ") : a.reg === "properties" ? ", no current tenancy" : "") })),
      h("td", null, h("span", { class: "pill " + (RELIEF_PILL[a.relief] || "declined"), text: a.reliefLabel })),
      h("td", { class: "num", text: a.counted ? money0(a.value) : "in property" }),
      h("td", { class: "num", text: a.agValue === null ? "-" : money0(a.agValue) }),
      h("td", { class: "small", text: shares || "-" }),
      h("td", { text: d(a.valuationDate) }),
      h("td", null, a.needsReview ? h("span", { class: "pill due", text: "Review " + a.review.length }) : h("span", { class: "small muted", text: "OK" })));
    return [row, detail];
  }

  function ihtTab(holder) {
    loading(holder);
    A.api("GET", "taxiht").then(function (r) {
      holder.textContent = "";
      var filter = { review: false, parcels: false };
      var body = h("tbody");
      function draw() {
        body.textContent = "";
        r.assets.filter(function (a) {
          if (filter.review && !a.needsReview) return false;
          if (!filter.parcels && a.reg === "parcels" && !a.counted) return false;
          return true;
        }).forEach(function (a) { A.append(body, assetRow(a, r.owners)); });
      }
      function toggle(key, label) {
        var box = h("input", { type: "checkbox", onchange: function () { filter[key] = box.checked; draw(); } });
        return h("label", { class: "check" }, box, label);
      }
      draw();
      var m = r.model;
      A.append(holder,
        h("div", { class: "info-box", text: r.label + (m.capped ? "" : " Today is before the capped regime starts, so 100% relief has no cap.") }),
        h("div", { class: "stats" },
          A.stat(money0(m.totals.tax), "estimated IHT, all owners"),
          A.stat(money0(m.totals.relief), "APR and BPR"),
          A.stat(money0(m.totals.gross), "assets modelled"),
          A.stat(r.needsReview, "assets need review", true)),
        h("div", { class: "cards" }, m.owners.map(ownerPanel)),
        section("Assets", [
          h("div", { class: "row" }, toggle("review", "Only those needing review"), toggle("parcels", "Show parcels valued within their property")),
          h("div", { class: "table-wrap" }, h("table", null,
            h("thead", null, h("tr", null, ["Asset", "Relief", "Market value", "Agricultural value", "Owners", "Valued", "Facts"].map(function (t, i) { return h("th", { class: i === 2 || i === 3 ? "num" : null, text: t }); }))),
            body)),
          note("Click a row for the reasoning and the facts that still need checking. Values come from the property's capital value unless IHT facts give one. APR is on agricultural value only: where none is given the market value stands in, and is flagged.")]),
        section("What changes would do", r.sensitivity.length ? [
          table(["Asset", "Change", "Relief now", "Relief after", "Tax change"], r.sensitivity.map(function (s) {
            return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/" + s.reg + "/" + s.id; } },
              h("td", { text: s.name }), h("td", { text: s.scenario }), h("td", { text: s.from }), h("td", { text: s.to }),
              h("td", { class: "num", style: "color:" + (s.change > 0 ? "var(--bad-text)" : "var(--good-text)"), text: (s.change > 0 ? "+" : "") + money0(s.change) }));
          }), [4]),
          note("Each line changes one asset alone and reruns the whole estimate. Tax change is the total across owners. Ownership period tests start again on a change of occupation.")]
          : note("No single change of letting moves the estimate.")),
        section("Rates used", table(["Setting", "Value", "Source", "Checked"], r.settings.map(settingSummaryRow))));
    }).catch(failed(holder));
  }

  function settingValueText(s) {
    if (s.type === "money") return money0(s.value);
    if (s.type === "percent") return s.value + "%";
    if (s.type === "bool") return s.value ? "Yes" : "No";
    if (s.type === "date") return d(s.value);
    if (s.type === "select") { var o = (s.options || []).filter(function (x) { return x[0] === s.value; })[0]; return o ? o[1] : s.value; }
    return String(s.value);
  }
  function settingSummaryRow(s) {
    return h("tr", null, h("td", { text: s.label }), h("td", { class: "num", text: settingValueText(s) }), h("td", { class: "small muted", text: s.source }), h("td", { class: "small", text: d(s.checked) }));
  }

  // ------------------------------------------------------------------------
  // Heritage
  // ------------------------------------------------------------------------

  function heritageTab(holder) {
    loading(holder);
    A.api("GET", "list", { reg: "heritageUndertakings" }).then(function (r) {
      holder.textContent = "";
      var today = A.todayIso();
      A.append(holder,
        h("div", { class: "info-box", text: "Undertakings given to HMRC for conditional exemption. Report dates go to the estate calendar and the weekly digest." }),
        section("Undertakings", r.records.length ? table(["Undertaking", "Property", "Undertakings", "Access days", "HMRC reference", "Last report", "Next report"], r.records.map(function (u) {
          var late = u.nextReport && u.nextReport < today;
          return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/heritageUndertakings/" + u.id; } },
            h("td", null, u.title, u._flag ? h("div", { class: "small", style: "color:var(--bad-text)", text: u._flag }) : null),
            h("td", { text: u._property || "-" }),
            h("td", { class: "small", text: (u.undertakings || []).join(", ") || "-" }),
            h("td", { class: "num", text: u.publicAccessDays === null || u.publicAccessDays === undefined ? "-" : String(u.publicAccessDays) }),
            h("td", { text: u.hmrcReference || "-" }),
            h("td", { text: d(u.lastReport) }),
            h("td", null, u.nextReport ? h("span", { class: "pill " + (late ? "overdue" : "upcoming"), text: A.date(u.nextReport) }) : "-"));
        }), [3]) : note("No heritage undertakings recorded."), UI.addLink("heritageUndertakings", "Add an undertaking")));
    }).catch(failed(holder));
  }

  // ------------------------------------------------------------------------
  // MTD
  // ------------------------------------------------------------------------

  function mtdOwner(r, o, reload) {
    var cats = r.incomeCategories.map(function (c) { return ["income", c]; }).concat(r.expenseCategories.map(function (c) { return ["expense", c]; }));
    var head = h("tr", null, h("th", { text: "" }), o.quarters.map(function (q) {
      return h("th", { class: "num" }, "Q" + q.n, h("div", { class: "small muted", text: d(q.start).replace(/^\w+,? /, "") + " to " + d(q.end).replace(/^\w+,? /, "") }));
    }), h("th", { class: "num", text: "Year to date" }));
    var last = o.quarters[3];
    var rows = cats.map(function (c) {
      var k = c[1][0];
      return h("tr", null, h("td", { class: c[0] === "expense" ? "small" : null, text: c[1][1] }),
        o.quarters.map(function (q) { return h("td", { class: "num", text: q.figures[k] ? A.money(q.figures[k]) : "-" }); }),
        h("td", { class: "num", text: last.ytd[k] ? A.money(last.ytd[k]) : "-" }));
    });
    rows.push(h("tr", null, h("td", { style: "font-weight:600", text: "Profit (before finance cost credit)" }),
      o.quarters.map(function (q) { return h("td", { class: "num", style: "font-weight:600", text: A.money(q.profit) }); }),
      h("td", { class: "num", style: "font-weight:600", text: A.money(o.year.profit) })));
    rows.push(h("tr", null, h("td", { text: "Deadline" }), o.quarters.map(function (q) {
      var btn = h("button", { type: "button", class: "link small", text: q.submitted ? "Sent. Undo" : "Mark sent", onclick: function () {
        btn.disabled = true;
        A.api("POST", "taxmtdmark", null, { owner: o.key, period: q.key, sent: !q.submitted }).then(reload).catch(function (e) { A.toast(e.message); btn.disabled = false; });
      } });
      return h("td", { class: "num" }, h("span", { class: "pill " + (q.submitted ? "good" : q.urgency), text: A.date(q.due) }), h("div", null, btn));
    }), h("td", { class: "num small", text: "Final " + A.date(r.finalDeclarationDue) })));
    return section(o.name, [h("div", { class: "table-wrap" }, h("table", null, h("thead", null, head), h("tbody", null, rows))), note(o.thresholdNote + (o.mtdFrom ? " Calendar reminders from " + A.date(o.mtdFrom) + "." : " No MTD start date in Settings, so no calendar reminders."))]);
  }

  function mtdTab(holder, year) {
    loading(holder);
    A.api("GET", "taxmtd", year ? { year: year } : null).then(function (r) {
      holder.textContent = "";
      var pick = A.select("year", [r.year - 2, r.year - 1, r.year, r.year + 1].map(function (y) { return [String(y), y + "-" + String((y + 1) % 100).padStart(2, "0")]; }), String(r.year));
      pick.onchange = function () { mtdTab(holder, pick.value); };
      A.append(holder,
        h("div", { class: "info-box", text: r.label }),
        h("div", { class: "alert-box", text: r.submission }),
        h("div", { class: "bar" },
          h("div", { class: "row" }, A.field("Tax year", pick), h("span", { class: "small muted", text: r.basis === "calendar" ? "Calendar quarters (election)" : "Standard quarters" })),
          h("div", { class: "row" },
            UI.addLink("taxEntries", "Add income or cost"),
            h("a", { class: "button secondary", href: "#/reg/taxEntries", text: "Entries" }),
            h("a", { class: "button", href: A.exportUrl("taxmtdcsv", { year: r.year }), text: "Download CSV" }))),
        r.owners.map(function (o) { return mtdOwner(r, o, function () { mtdTab(holder, r.year); }); }),
        r.leftOut.length ? section("Left out", [table(["Date", "Record", "Amount", "Why"], r.leftOut.map(function (l) {
          return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/" + l.reg + "/" + l.id; } }, h("td", { text: d(l.date) }), h("td", { text: l.id }), h("td", { class: "num", text: A.money(l.amount) }), h("td", { class: "small", text: l.why }));
        }), [2]), note("Costs on property not let at the time belong to the farm, the house or Halecat, not the property business.")]) : null);
    }).catch(failed(holder));
  }

  // ------------------------------------------------------------------------
  // VAT
  // ------------------------------------------------------------------------

  function issueList(title, items, cls) {
    if (!items.length) return null;
    return h("div", { class: cls || "alert-box" }, h("b", { text: title + " (" + items.length + ")" }),
      h("ul", null, items.map(function (i) {
        var id = i.property || i.id, reg = i.property ? "properties" : "optionsToTax";
        return h("li", null, h("a", { href: "#/reg/" + reg + "/" + id, text: i.name }), ": " + i.why);
      })));
  }

  function vatTab(holder) {
    loading(holder);
    Promise.all([A.api("GET", "taxvat"), A.api("GET", "list", { reg: "optionsToTax" })]).then(function (res) {
      var c = res[0], list = res[1].records;
      holder.textContent = "";
      A.append(holder,
        h("div", { class: "info-box", text: c.label + " Options to tax: " + c.options + " on file." }),
        c.ok ? h("div", { class: "info-box", text: "Every property charging VAT has an option on file, and no opted building has residential lettings." }) : null,
        issueList("VAT charged with no option to tax on file", c.missing),
        issueList("Residential use on an opted building", c.residential),
        issueList("Option and VAT on rent do not agree", c.mismatch, "info-box"),
        issueList("Late notifications", c.late, "info-box"),
        section("Options to tax", list.length ? table(["Property", "Opted", "Notified", "Acknowledged", "HMRC reference", "Revocable from", "Flags"], list.map(function (o) {
          return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/optionsToTax/" + o.id; } },
            h("td", { text: o._property || o.property }), h("td", { text: d(o.dateOpted) }), h("td", { text: d(o.notifiedOn) }), h("td", { text: d(o.hmrcAckDate) }),
            h("td", { text: o.hmrcReference || "-" }), h("td", { text: d(o.revocableFrom) }), h("td", { class: "small", text: o._flag || "" }));
        })) : note("No options to tax recorded."), UI.addLink("optionsToTax", "Add an option to tax")));
    }).catch(failed(holder));
  }

  // ------------------------------------------------------------------------
  // Settings
  // ------------------------------------------------------------------------

  var OWNER_COLS = [
    ["key", "Key", "text", "tom"], ["name", "Name", "text"], ["type", "Type", "select"], ["defaultShare", "Default share %", "number"],
    ["spouse", "Spouse key", "text"], ["transferredNrbPercent", "NRB transferred %", "number"], ["transferredRnrbPercent", "RNRB transferred %", "number"],
    ["transferredAllowance", "Allowance transferred £", "money"], ["otherNetAssets", "Other net assets £", "money"], ["mtdFrom", "MTD from", "date"],
  ];

  function settingInput(s) {
    if (s.type === "bool") { var b = h("input", { type: "checkbox", name: "v-" + s.key }); b.checked = Boolean(s.value); return b; }
    if (s.type === "select") return A.select("v-" + s.key, s.options, s.value);
    if (s.type === "date") return h("input", { type: "date", name: "v-" + s.key, value: s.value || "" });
    if (s.type === "money") return h("input", { name: "v-" + s.key, inputmode: "decimal", value: A.pounds(s.value), style: "max-width:160px" });
    return h("input", { name: "v-" + s.key, inputmode: "decimal", value: String(s.value), style: "max-width:100px" });
  }

  function ownerRow(o, types) {
    return h("tr", null, OWNER_COLS.map(function (c) {
      var v = o[c[0]];
      var el = c[2] === "select" ? A.select("o-" + c[0], types, v || "individual")
        : h("input", { name: "o-" + c[0], type: c[2] === "date" ? "date" : "text", value: c[2] === "money" ? A.pounds(v || 0) : v === undefined || v === null ? "" : String(v), placeholder: c[3] || null, style: "min-width:70px" });
      return h("td", null, el);
    }), h("td", null, h("button", { type: "button", class: "link", text: "Remove", onclick: function (e) { e.target.closest("tr").remove(); } })));
  }

  function settingsTab(holder) {
    loading(holder);
    A.api("GET", "taxsettings").then(function (r) {
      holder.textContent = "";
      var err = A.errorLine();
      var groups = [["iht", "Inheritance tax"], ["mtd", "Making Tax Digital"], ["vat", "VAT"]];
      var ownerBody = h("tbody", null, r.owners.map(function (o) { return ownerRow(o, r.ownerTypes); }));
      var form = h("form", null,
        groups.map(function (g) {
          return section(g[1], table(["Setting", "Value", "Source", "Last checked", "Checked today"], r.settings.filter(function (s) { return s.group === g[0]; }).map(function (s) {
            var changed = JSON.stringify(s.value) !== JSON.stringify(s.defaultValue);
            return h("tr", null,
              h("td", null, s.label, changed ? h("div", { class: "small muted", text: "Default " + settingValueText({ type: s.type, value: s.defaultValue, options: s.options }) }) : null),
              h("td", null, settingInput(s)),
              h("td", null, h("textarea", { name: "s-" + s.key, rows: 3, style: "min-width:320px;font-size:13px", text: s.source })),
              h("td", { class: "small", text: d(s.checked) + (s.by && s.by !== "default" ? " by " + s.by : s.by === "default" ? " (default)" : "") }),
              h("td", null, h("input", { type: "checkbox", name: "c-" + s.key, title: "Mark as checked today without changing it" })));
          })));
        }),
        section("Owners", [
          note("Who owns the estate and in what default shares (must add up to 100%). Give an asset different shares on its IHT facts. Transfers from a late spouse: percent of the nil rate bands unused, and any unused allowance if the transfer setting is on. Other net assets are everything outside the estate registers, after debts. MTD from starts the quarterly reminders in the calendar."),
          h("div", { class: "table-wrap" }, h("table", null, h("thead", null, h("tr", null, OWNER_COLS.map(function (c) { return h("th", { text: c[1] }); }), h("th"))), ownerBody)),
          h("button", { type: "button", class: "secondary", text: "Add an owner", onclick: function () { A.append(ownerBody, ownerRow({ type: "individual", defaultShare: 0 }, r.ownerTypes)); } })]),
        h("button", { type: "submit", text: "Save settings" }), err);
      A.submitter(form, err, function () {
        var values = {}, sources = {}, confirm = [];
        r.settings.forEach(function (s) {
          var el = form.elements["v-" + s.key];
          if (s.type === "bool") values[s.key] = el.checked;
          else if (s.type === "money") { var p = A.toPence(el.value); if (p === null || isNaN(p)) throw new Error(s.label + " is not an amount."); values[s.key] = p; }
          else if (s.type === "percent" || s.type === "number") values[s.key] = Number(el.value);
          else values[s.key] = el.value;
          sources[s.key] = form.elements["s-" + s.key].value;
          if (form.elements["c-" + s.key].checked) confirm.push(s.key);
        });
        var owners = Array.prototype.map.call(ownerBody.querySelectorAll("tr"), function (tr) {
          var o = {};
          OWNER_COLS.forEach(function (c) {
            var v = tr.querySelector("[name='o-" + c[0] + "']").value;
            o[c[0]] = c[2] === "money" ? A.toPence(v || "0") : c[2] === "number" ? Number(v || 0) : v;
          });
          return o;
        });
        return A.api("POST", "taxsettings", null, { values: values, sources: sources, confirm: confirm, owners: owners }).then(function () {
          A.toast("Tax settings saved.");
          settingsTab(holder);
        });
      });
      A.append(holder,
        h("div", { class: "info-box", text: "Every rate and threshold the tax screens use. Check each against the current legislation before relying on an estimate; changing a value or its source records today's date and your name." }),
        form);
    }).catch(failed(holder));
  }

  // ------------------------------------------------------------------------
  // The page
  // ------------------------------------------------------------------------

  var DRAW = { iht: ihtTab, heritage: heritageTab, mtd: function (el) { mtdTab(el); }, vat: vatTab, settings: settingsTab };

  function taxPage(parts) {
    if (!isOwner()) return A.show(h("h1", { text: "Tax" }), h("p", { class: "muted", text: "The tax screens are for the owner only." }));
    var tab = parts && DRAW[parts[0]] ? parts[0] : "iht";
    var holder = h("div");
    UI.load().then(function () {
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Tax" }), h("span", { class: "small muted", text: "Owner only" })),
        h("p", { class: "muted", text: PLANNING }),
        h("nav", { class: "tabs" }, TABS.map(function (t) { return h("a", { href: "#/tax/" + t[0], "aria-current": t[0] === tab ? "page" : null, text: t[1] }); })),
        h("br"), holder);
      DRAW[tab](holder);
    }).catch(function (e) { A.show(h("p", { class: "error", text: e.message })); });
  }

  A.page("tax", taxPage);
  UI.extraTabs.push(["#/tax", "Tax", "tax"]);

  // IHT facts record page: the model's view of this asset.
  UI.detail.ihtAssets = function (rec, related) {
    var a = related && related.iht;
    if (!a) return null;
    return h("section", { class: "panel" },
      h("div", { class: "bar" }, h("h3", { text: "In the IHT model" }), h("span", { class: "pill " + (RELIEF_PILL[a.relief] || "declined"), text: a.reliefLabel })),
      h("p", { class: "small", text: "Value " + money0(a.value) + (a.agValue !== null ? ", agricultural value " + money0(a.agValue) : "") + ". Planning model, not advice." }),
      h("ul", { class: "small" }, a.reasons.map(function (r) { return h("li", { text: r }); })),
      a.review.length ? h("div", { class: "alert-box small" }, h("b", { text: "Needs review" }), h("ul", null, a.review.map(function (r) { return h("li", { text: r }); }))) : null,
      h("a", { href: "#/tax/iht", class: "small", text: "The whole estimate" }));
  };

  // Property pages: a link to the property's IHT facts, owners only.
  UI.recordPanels.push(function (register, rec) {
    if (!isOwner() || !register || register.name !== "properties") return null;
    return h("section", { class: "panel" }, h("h3", { text: "Tax" }),
      note(rec.conditionallyExempt ? "Conditionally exempt for IHT: see the heritage undertakings." : "How this property is treated in the IHT planning model."),
      h("p", null, h("a", { href: "#/tax/iht", text: "IHT estimate" }), " · ",
        h("a", { href: "#/reg/ihtAssets/new", text: "Add IHT facts", onclick: function () { UI.preset = { property: rec.id }; } })));
  });
})();
