// Estate registers in /admin/: the overview, the compliance calendar, and a
// list, form and record page for every register, all drawn from the field
// declarations the server sends (GET /api/estate?r=meta). Module scripts
// (estate-properties.js and the rest) add cards, record panels and pages.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  if (!A) return;
  var h = A.h;

  var UI = (window.EstateUI = {
    meta: null,
    cards: {}, // module name -> function (summaryData) returning an element
    detail: {}, // register name -> function (record, related, reload) returning an element
    actions: {}, // register name -> function (record, reload) returning buttons
    listFilters: {}, // register name -> [{ key, label, options }]
    recordPanels: [], // function (register, record, reload) -> element, on every record page
  });

  var URGENCY = { overdue: "Overdue", due: "Due within 30 days", upcoming: "Coming up", undated: "No date" };

  function loadMeta() {
    if (UI.meta) return Promise.resolve(UI.meta);
    return A.api("GET", "meta").then(function (m) {
      UI.meta = m;
      return m;
    });
  }
  function reg(name) {
    return (UI.meta.registers || []).filter(function (r) { return r.name === name; })[0];
  }
  UI.reg = function (name) { return UI.meta && reg(name); };
  UI.load = loadMeta;

  // ------------------------------------------------------------------------
  // Values
  // ------------------------------------------------------------------------

  function optionLabel(field, v) {
    for (var i = 0; i < (field.options || []).length; i++) {
      var o = field.options[i];
      if ((Array.isArray(o) ? o[0] : o) === v) return Array.isArray(o) ? o[1] : A.cap(String(v).replace(/-/g, " "));
    }
    return v;
  }

  function format(field, v, rec) {
    if (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length)) return "-";
    switch (field.type) {
      case "money": return A.money(v);
      case "date": return A.date(v);
      case "bool": return v ? "Yes" : "No";
      case "select": return optionLabel(field, v);
      case "list": return v.join("\n");
      case "ref": return (rec && rec["_" + field.key]) || v;
      case "url": return h("a", { href: v, target: "_blank", rel: "noopener", text: "Open" });
      case "email": return h("a", { href: "mailto:" + v, text: v });
      default: return String(v);
    }
  }
  UI.format = format;

  function pill(urgency) {
    var cls = { overdue: "overdue", due: "requested", upcoming: "confirmed", undated: "" }[urgency] || "";
    return h("span", { class: "pill " + cls, text: URGENCY[urgency] || urgency });
  }
  UI.pill = pill;

  // ------------------------------------------------------------------------
  // Forms
  // ------------------------------------------------------------------------

  // Options for a ref field come from that register's list.
  var refCache = {};
  function refOptions(regName) {
    if (refCache[regName]) return refCache[regName];
    refCache[regName] = A.api("GET", "list", { reg: regName }).then(function (r) {
      return r.records.map(function (x) { return [x.id, x._title]; });
    }).catch(function () { return []; });
    return refCache[regName];
  }
  UI.clearRefs = function () { refCache = {}; };

  function input(field, value) {
    var name = "f-" + field.key;
    if (field.type === "textarea" || field.type === "list") {
      return h("textarea", { name: name, value: field.type === "list" ? (value || []).join("\n") : value || "", placeholder: field.type === "list" ? "One per line" : field.placeholder });
    }
    if (field.type === "select") {
      return A.select(name, [["", "-"]].concat(field.options.map(function (o) { return Array.isArray(o) ? o : [o, optionLabel(field, o)]; })), value || "");
    }
    if (field.type === "bool") return h("input", { type: "checkbox", name: name, checked: Boolean(value) });
    if (field.type === "ref") {
      var sel = h("select", { name: name }, h("option", { value: "", text: "-" }));
      refOptions(field.ref).then(function (opts) {
        opts.forEach(function (o) {
          var opt = h("option", { value: o[0], text: o[1] });
          if (o[0] === value) opt.selected = true;
          sel.appendChild(opt);
        });
      });
      return sel;
    }
    var type = { date: "date", number: "number", email: "email", url: "url", money: "text" }[field.type] || "text";
    return h("input", {
      type: type,
      name: name,
      inputmode: field.type === "money" ? "decimal" : null,
      step: field.type === "number" ? "any" : null,
      value: field.type === "money" ? A.pounds(value) : value === null || value === undefined ? "" : value,
      placeholder: field.placeholder || (field.type === "money" ? "£" : null),
    });
  }

  function read(field, el) {
    if (field.type === "bool") return el.checked;
    if (field.type === "money") {
      var p = A.toPence(el.value);
      if (isNaN(p)) throw new Error(field.label + " is not an amount.");
      return p;
    }
    if (field.type === "number") return el.value === "" ? null : Number(el.value);
    if (field.type === "list") return el.value.split("\n");
    return el.value;
  }

  function form(r, rec, onSave) {
    var err = A.errorLine();
    var groups = {};
    var order = [];
    r.fields.forEach(function (f) {
      if (f.computed) return;
      var g = f.group || "Details";
      if (!groups[g]) { groups[g] = []; order.push(g); }
      groups[g].push(f);
    });
    var f = h("form", { class: "panel" },
      order.map(function (g) {
        return [h("h3", { text: g }), h("div", { class: "grid" }, groups[g].map(function (fd) {
          var el = input(fd, rec ? rec[fd.key] : fd.default);
          var label = fd.label + (fd.required ? " *" : "");
          if (fd.type === "bool") return h("label", { class: "check", title: fd.help || null }, el, label);
          var wrap = A.field(label, el);
          if (fd.type === "textarea" || fd.type === "list") wrap.style.gridColumn = "1 / -1";
          if (fd.help) A.append(wrap, h("span", { class: "small muted", text: fd.help }));
          return wrap;
        })), h("br")];
      }),
      h("button", { type: "submit", text: rec ? "Save changes" : "Save" }), err);
    A.submitter(f, err, function () {
      var payload = {};
      r.fields.forEach(function (fd) {
        if (fd.computed) return;
        var el = f.elements["f-" + fd.key];
        if (el) payload[fd.key] = read(fd, el);
      });
      return onSave(payload);
    });
    return f;
  }
  UI.form = form;

  // ------------------------------------------------------------------------
  // Overview and calendar
  // ------------------------------------------------------------------------

  function calendarTable(items) {
    if (!items.length) return h("p", { class: "muted", text: "Nothing dated in this period." });
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, ["When", "What", "Area", "Owner", ""].map(function (t) { return h("th", { text: t }); }))),
      h("tbody", null, items.map(function (o) {
        var link = o.ref ? "#/reg/" + o.ref.reg + "/" + o.ref.id : null;
        return h("tr", { class: link ? "click" : null, onclick: link ? function () { location.hash = link; } : null },
          h("td", { text: o.date ? A.date(o.date) : "No date" }),
          h("td", null, o.title, o.note ? h("div", { class: "small muted", text: o.note }) : null),
          h("td", { text: A.cap(o.kind || o.module || "") }),
          h("td", { text: o.owner || "-" }),
          h("td", null, pill(o.urgency)));
      }))));
  }
  UI.calendarTable = calendarTable;

  // Tabs grouped by what people come to do. Keys are register names or a
  // module page's key; anything a later module adds lands under "More".
  var TAB_GROUPS = [
    ["Overview", ["overview", "scorecard", "health", "calendar", "map", "boardpack"]],
    ["Tenants and maintenance", ["casesboard", "cases", "comms", "portal", "mailunfiled", "repairsboard", "repairs", "maintenance", "inspections", "jobsheets", "contractors"]],
    ["Property", ["properties", "tenancies", "rentroll", "directdebit", "rentreview", "leases"]],
    ["Finance", ["finance"]],
    ["Land", ["land", "parcels", "fieldapp", "woodcondition", "woodlandSurveys", "fieldRecords", "treeSafety", "natcap", "carbonProjects", "bngSites", "schemeOptions", "timberInventory", "natcaprates"]],
    ["Compliance", ["gaps", "certificates", "obligations", "insurance"]],
    ["Grants", ["grants", "programme", "grantincome", "evidence"]],
    ["Governance", ["risks", "decisions"]],
    ["Tax", ["tax", "heritageUndertakings", "optionsToTax"]],
    ["Data", ["library", "documents", "import", "spreadsheets", "xero"]],
  ];
  var TAB_LABELS = { repairsboard: "Repairs board", repairs: "All repairs", risks: "Risks", casesboard: "Case board", cases: "All cases", comms: "Communications", maintenance: "Planned maintenance", jobsheets: "Job sheets", contractors: "Contractors", portal: "Tenant portal", mailunfiled: "Unfiled emails", natcap: "Natural capital", natcaprates: "Natural capital rates", timberInventory: "Timber" };

  // Register tab labels for before /api/estate meta has loaded; meta wins
  // once it arrives.
  var STATIC_REGS = {
    properties: "Properties", tenancies: "Tenancies", repairs: "Repairs", inspections: "Inspections", cases: "Cases",
    parcels: "Land parcels", certificates: "Certificates", obligations: "Obligations",
    grants: "Grants", risks: "Risks", decisions: "Decisions",
  };
  var metaAsked = false;

  // The estate's pages grouped the way the sidebar shows them.
  function estateGroups() {
    var byKey = { overview: ["#/estate", "Overview"], calendar: ["#/calendar", "Calendar"] };
    if (UI.meta) {
      (UI.meta.registers || []).forEach(function (r) { if (r.area === "estate" && r.tab !== false) byKey[r.name] = ["#/reg/" + r.name, r.label]; });
    } else {
      Object.keys(STATIC_REGS).forEach(function (k) { byKey[k] = ["#/reg/" + k, STATIC_REGS[k]]; });
    }
    // A module page wins over a plain register list with the same key (Risks).
    (UI.extraTabs || []).forEach(function (t) { byKey[t[2]] = [t[0], t[1]]; });
    var used = {};
    var groups = TAB_GROUPS.map(function (g) {
      return [g[0], g[1].filter(function (k) { if (byKey[k]) { used[k] = true; return true; } return false; })];
    });
    var rest = Object.keys(byKey).filter(function (k) { return !used[k]; });
    if (rest.length) groups.push(["More", rest]);
    return groups.filter(function (g) { return g[1].length; }).map(function (g) {
      return [g[0], g[1].map(function (k) { return [byKey[k][0], TAB_LABELS[k] || byKey[k][1], k]; })];
    });
  }

  // Which permission group a sidebar key or register stands for. Any one of
  // the groups listed is enough. "estate" means any estate group; "edit"
  // means edit on any group (importing writes records). Keys not listed
  // (a module added later) show to anyone with an estate group; the server
  // still refuses what they may not see.
  var KEY_GROUPS = {
    overview: "estate", calendar: "estate", library: "estate", documents: "estate", docs: "estate",
    import: "edit",
    casesboard: ["lettings"], cases: ["lettings"], comms: ["lettings"],
    properties: ["lettings"], tenancies: ["lettings"], rentreview: ["lettings"], rentReviews: ["lettings"], leases: ["lettings"],
    rentroll: ["lettings", "finance"],
    repairsboard: ["maintenance"], repairs: ["maintenance"], inspections: ["maintenance"], maintenance: ["maintenance"],
    maintenancePlans: ["maintenance"], workOrders: ["maintenance"],
    gaps: ["compliance"], certificates: ["compliance"], obligations: ["compliance"], insurance: ["compliance"], policies: ["compliance"],
    land: ["land"], parcels: ["land"], map: ["land", "lettings"],
    grants: ["grants"], grantincome: ["grants"], grantPayments: ["grants"], evidence: ["grants"],
    risks: ["governance"], decisions: ["governance"], boardpack: ["governance"],
    xero: ["finance"], xeroLines: ["finance"], rentReceipts: ["finance"],
    people: ["people"], tickets: ["people"], teamchart: ["people"],
    scorecard: ["governance"], health: ["governance"], spreadsheets: ["governance"], healthTargets: ["governance"],
    finance: ["finance"], valuations: ["finance"], budgets: ["finance"], cashLines: ["finance"],
    directdebit: ["finance"], mandates: ["finance"], ddPayments: ["finance"],
    jobsheets: ["maintenance"], contractors: ["maintenance"], jobSheets: ["maintenance"], treeSafety: ["maintenance"],
    portal: ["lettings"], mailunfiled: ["lettings"], portalAccess: ["lettings"], mailItems: ["lettings"],
    fieldapp: ["land", "grants", "maintenance"], fieldRecords: ["land"], plans: ["land"],
    programme: ["grants"], workItems: ["grants"], woodcondition: ["grants"], woodlandSurveys: ["grants"], woodlandPlots: ["grants"],
    natcap: ["grants"], natcaprates: ["grants"], carbonProjects: ["grants"], carbonUnits: ["grants"], bngSites: ["grants"], bngAllocations: ["grants"], schemeOptions: ["grants"], timberInventory: ["grants"],
    tax: ["owner"], ihtAssets: ["owner"], heritageUndertakings: ["owner"], optionsToTax: ["owner"], taxEntries: ["owner"],
  };
  function canKey(key, level) {
    if (!A.can) return true;
    var g = KEY_GROUPS[key] || "estate";
    if (g === "estate") return A.canAny(A.estateGroups, level);
    if (g === "edit") return A.canAny(A.estateGroups.concat(A.businessGroups, ["people"]), "edit");
    return A.canAny(g, level);
  }
  UI.keyGroups = KEY_GROUPS;
  UI.canKey = canKey;

  // Sidebar sections for admin.js: [[label, [[href, label, key], ...]], ...].
  UI.sideNav = function () {
    var out = [];
    function only(links) { return links.filter(function (l) { return canKey(l[2]); }); }
    if (A.canSee("estate")) {
      if (!UI.meta && !metaAsked) {
        metaAsked = true;
        loadMeta().then(function () { if (A.redrawNav) A.redrawNav(); }).catch(function () { /* the static labels stay */ });
      }
      estateGroups().forEach(function (g) {
        var links = only(g[1]);
        if (links.length) out.push([g[0] === "Overview" ? "Estate" : g[0], links]);
      });
    }
    if (A.canSee("people")) {
      out.push(["People", only([["#/reg/people", "People", "people"], ["#/reg/tickets", "Tickets", "tickets"], ["#/teamchart", "Team chart", "teamchart"]])]);
    }
    return out;
  };

  // The sidebar now carries the estate's sections, so pages no longer show
  // rows of tabs. Kept so module pages can go on calling them.
  function tabs() { return null; }
  UI.tabs = tabs;

  function peopleTabs() { return null; }
  UI.extraTabs = [["/field/", "Field app", "fieldapp"]];

  function overview() {
    A.show(h("h1", { text: "Estate" }), h("p", { class: "muted", text: "Loading…" }));
    loadMeta().then(function () { return A.api("GET", "summary"); }).then(function (s) {
      var cards = [];
      Object.keys(UI.cards).forEach(function (m) {
        if (s[m]) cards.push(s[m].error ? h("section", { class: "card" }, h("h3", { text: A.cap(m) }), h("p", { class: "error", text: s[m].error })) : UI.cards[m](s[m]));
      });
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Estate" }), h("span", { class: "muted", text: A.date(s.today) })),
        tabs("overview"),
        h("div", { class: "cards" }, cards),
        h("section", { class: "panel" },
          h("div", { class: "bar" }, h("h2", { text: "Next three months" }),
            h("div", { class: "stats" }, A.stat(s.calendar.overdue, "overdue", true), A.stat(s.calendar.due, "due within 30 days", true))),
          calendarTable(s.calendar.next),
          h("p", null, h("a", { href: "#/calendar", text: "The full calendar" }))));
    }).catch(function (e) { A.show(h("h1", { text: "Estate" }), h("p", { class: "error", text: e.message })); });
  }

  function calendarPage() {
    var from = h("input", { type: "date", value: A.todayIso() });
    var to = h("input", { type: "date" });
    var t = new Date(); t.setMonth(t.getMonth() + 12); to.value = t.toISOString().slice(0, 10);
    var which = A.select("which", [["", "Everything"], ["overdue", "Overdue"], ["due", "Due within 30 days"], ["upcoming", "Coming up"]], "");
    var holder = h("div");
    function load() {
      holder.textContent = "Loading…";
      A.api("GET", "calendar", { from: from.value, to: to.value }).then(function (res) {
        holder.textContent = "";
        A.append(holder, calendarTable(res.items.filter(function (o) { return !which.value || o.urgency === which.value; })));
      }).catch(function (e) { holder.textContent = e.message; });
    }
    [from, to, which].forEach(function (el) { el.addEventListener("change", load); });
    loadMeta().then(function () {
      A.show(h("h1", { text: "Compliance calendar" }), tabs("calendar"),
        h("p", { class: "muted", text: "Every dated obligation across the estate: certificates, tenancy events, grant claims and deadlines, staff tickets. Overdue items always show, whatever the dates." }),
        h("div", { class: "row" }, A.field("From", from), A.field("To", to), A.field("Show", which)), h("br"), holder);
      load();
    });
  }

  // ------------------------------------------------------------------------
  // Register list, new and record pages
  // ------------------------------------------------------------------------

  function listPage(r) {
    var search = h("input", { type: "search", placeholder: "Search" });
    var archived = h("input", { type: "checkbox" });
    var filters = (UI.listFilters[r.name] || []).map(function (fl) {
      return { key: fl.key, el: A.select("fl-" + fl.key, [["", "All"]].concat(fl.options), "") };
    });
    var holder = h("div", null, h("p", { class: "muted", text: "Loading…" }));
    var cols = r.columns.map(function (k) { return r.fields.filter(function (f) { return f.key === k; })[0] || { key: k, label: k, type: "text" }; });
    function load() {
      var params = { reg: r.name, q: search.value.trim(), archived: archived.checked ? "1" : "" };
      filters.forEach(function (fl) { params["f." + fl.key] = fl.el.value; });
      A.api("GET", "list", params).then(function (res) {
        holder.textContent = "";
        if (!res.records.length) return A.append(holder, h("div", { class: "table-wrap" }, h("p", { class: "empty", text: canKey(r.name, "edit") ? "Nothing here yet. Add one, or import a spreadsheet." : "Nothing here yet." })));
        A.append(holder, h("div", { class: "table-wrap" }, h("table", null,
          h("thead", null, h("tr", null, h("th", { text: r.singular }), cols.map(function (c) { return h("th", { class: c.type === "money" ? "num" : null, text: c.label }); }))),
          h("tbody", null, res.records.map(function (rec) {
            return h("tr", { class: "click" + (rec.archived ? " muted" : ""), onclick: function () { location.hash = "#/reg/" + r.name + "/" + rec.id; } },
              h("td", null, rec._title, rec._flag ? [" ", h("span", { class: "pill declined", text: rec._flag })] : null),
              cols.map(function (c) { return h("td", { class: c.type === "money" ? "num" : null }, format(c, rec[c.key], rec)); }));
          })),
          h("tfoot", null, h("tr", null, h("td", { colspan: String(cols.length + 1), text: res.records.length + " shown" }))))));
      }).catch(function (e) { holder.textContent = e.message; });
    }
    var t;
    search.addEventListener("input", function () { clearTimeout(t); t = setTimeout(load, 250); });
    archived.addEventListener("change", load);
    filters.forEach(function (fl) { fl.el.addEventListener("change", load); });
    A.show(
      h("div", { class: "bar" }, h("h1", { text: r.label }), h("div", null,
        canKey(r.name, "edit") ? [h("a", { class: "button", href: "#/reg/" + r.name + "/new", text: "Add" }), " ",
          h("a", { class: "button secondary", href: "#/import/" + r.name, text: "Import" }), " "] : null,
        h("a", { class: "button secondary", href: A.exportUrl("export", { reg: r.name }), text: "Download CSV" }))),
      r.area === "estate" ? tabs(r.name) : peopleTabs(r.name),
      r.help ? h("p", { class: "muted", text: r.help }) : null,
      h("div", { class: "row" }, A.field("Search", search), filters.map(function (fl) {
        var def = UI.listFilters[r.name].filter(function (x) { return x.key === fl.key; })[0];
        return A.field(def.label, fl.el);
      }), h("label", { class: "check" }, archived, "Show archived")),
      h("br"), holder);
    load();
  }

  function newPage(r) {
    A.show(h("p", { class: "small" }, h("a", { href: "#/reg/" + r.name, text: "Back to " + r.label.toLowerCase() })), h("h1", { text: "Add " + r.singular.toLowerCase() }),
      form(r, null, function (payload) {
        return A.api("POST", "item", { reg: r.name }, payload).then(function (res) {
          UI.clearRefs();
          A.toast("Saved.");
          location.hash = "#/reg/" + r.name + "/" + res.record.id;
        });
      }));
    // A preset from a link such as "Add a tenancy for this property".
    if (UI.preset) {
      var f = main().querySelector("form");
      Object.keys(UI.preset).forEach(function (k) {
        var el = f && f.elements["f-" + k];
        if (!el) return;
        if (el.tagName === "SELECT" && !el.querySelector("option[value='" + UI.preset[k] + "']")) {
          el.appendChild(h("option", { value: UI.preset[k], text: UI.preset[k] }));
        }
        if (el.type === "checkbox") { el.checked = Boolean(UI.preset[k]); return; }
        el.value = UI.preset[k];
      });
      UI.preset = null;
    }
  }
  function main() { return document.querySelector("[data-main]"); }

  function recordPage(r, id) {
    A.show(h("p", { class: "muted", text: "Loading…" }));
    var reload = function () { recordPage(r, id); };
    A.api("GET", "item", { reg: r.name, id: id }).then(function (res) {
      var rec = res.record;
      var me = A.me();
      // Fields marked hideOnRecord (map boundaries) are too long to list.
      var facts = h("dl", { class: "facts" }, r.fields.filter(function (f) { return !f.hideOnRecord; }).map(function (f) {
        return [h("dt", { text: f.label }), h("dd", null, format(f, rec[f.key], rec))];
      }));
      var editing = false;
      var editHolder = h("div");
      var editBtn = h("button", { type: "button", class: "secondary", text: "Edit", onclick: function () {
        editing = !editing;
        editHolder.textContent = "";
        if (editing) A.append(editHolder, form(r, rec, function (payload) {
          return A.api("PATCH", "item", { reg: r.name, id: rec.id }, payload).then(function () { UI.clearRefs(); A.toast("Saved."); reload(); });
        }));
        editBtn.textContent = editing ? "Close the form" : "Edit";
      } });
      var noteErr = A.errorLine();
      var noteForm = h("form", null, A.field("Add a note", h("textarea", { name: "text", required: true })), h("br"), h("button", { type: "submit", class: "secondary", text: "Add note" }), noteErr);
      A.submitter(noteForm, noteErr, function () {
        return A.api("POST", "note", { reg: r.name, id: rec.id }, { text: noteForm.elements.text.value }).then(reload);
      });
      A.show(
        h("p", { class: "small" }, h("a", { href: "#/reg/" + r.name, text: "Back to " + r.label.toLowerCase() })),
        h("div", { class: "bar" }, h("h1", null, rec._title + " ", h("span", { class: "muted small", text: rec.id })),
          h("div", null, rec.archived ? h("span", { class: "pill cancelled", text: "Archived" }) : null, " ", editBtn)),
        rec._warnings && rec._warnings.length ? h("div", { class: "alert-box" }, h("ul", null, rec._warnings.map(function (w) { return h("li", { text: w }); }))) : null,
        h("div", { class: "detail" },
          h("div", null,
            h("section", { class: "panel" }, h("h3", { text: "Details" }), facts),
            editHolder,
            UI.detail[r.name] ? UI.detail[r.name](rec, res.related, reload) : null),
          h("div", null,
            UI.actions[r.name] ? UI.actions[r.name](rec, reload) : null,
            // Panels every record page shows, such as attached documents.
            UI.recordPanels.map(function (fn) { try { return fn(r, rec, reload); } catch (e) { return null; } }),
            h("section", { class: "panel" }, h("h3", { text: "Notes" }),
              rec.notes.length ? h("ul", { class: "log" }, rec.notes.slice().reverse().map(function (n) { return h("li", null, h("time", { text: A.when(n.at) + ", " + n.by }), n.text); })) : h("p", { class: "small muted", text: "No notes yet." }),
              h("br"), noteForm),
            h("section", { class: "panel" }, h("h3", { text: "History" }),
              h("ul", { class: "log" }, rec.history.slice().reverse().map(function (x) { return h("li", null, h("time", { text: A.when(x.at) + ", " + x.by }), A.cap(x.action) + (x.detail ? ": " + x.detail : "")); }))),
            h("p", null,
              h("button", { type: "button", class: "secondary", text: rec.archived ? "Restore" : "Archive", onclick: function () {
                A.api("POST", "archive", { reg: r.name, id: rec.id }, { archived: !rec.archived }).then(reload).catch(function (e) { A.toast(e.message); });
              } }), " ",
              me && me.role === "owner" ? h("button", { type: "button", class: "danger", text: "Delete", onclick: function () {
                if (!confirm("Delete " + rec._title + " for good? Archive keeps the history; delete is for mistakes and data deletion requests.")) return;
                A.api("DELETE", "item", { reg: r.name, id: rec.id }).then(function () { UI.clearRefs(); A.toast("Deleted."); location.hash = "#/reg/" + r.name; }).catch(function (e) { A.toast(e.message); });
              } }) : null))));
    }).catch(function (e) {
      A.show(h("h1", { text: id }), h("p", { class: "error", text: e.message }), h("a", { href: "#/reg/" + r.name, text: "Back" }));
    });
  }

  // Link helper for module panels: "Add a tenancy for this property".
  UI.addLink = function (regName, text, preset) {
    return h("a", { class: "button secondary", href: "#/reg/" + regName + "/new", text: text, onclick: function () { UI.preset = preset; } });
  };

  // A small table of related records for record pages.
  UI.relatedTable = function (regName, records, columns) {
    var r = reg(regName);
    if (!r) return null;
    if (!records || !records.length) return h("p", { class: "small muted", text: "None." });
    var cols = columns.map(function (k) { return r.fields.filter(function (f) { return f.key === k; })[0] || { key: k, label: A.cap(k), type: "text" }; });
    return h("table", null,
      h("thead", null, h("tr", null, h("th", { text: r.singular }), cols.map(function (c) { return h("th", { class: c.type === "money" ? "num" : null, text: c.label }); }))),
      h("tbody", null, records.map(function (rec) {
        return h("tr", { class: "click" + (rec.archived ? " muted" : ""), onclick: function () { location.hash = "#/reg/" + regName + "/" + rec.id; } },
          h("td", { text: rec._title || rec.id }), cols.map(function (c) { return h("td", { class: c.type === "money" ? "num" : null }, format(c, rec[c.key], rec)); }));
      })));
  };

  // ------------------------------------------------------------------------
  // Routes
  // ------------------------------------------------------------------------

  A.nav("#/estate", "Estate", "estate");
  A.nav("#/reg/people", "People", "people");
  A.page("estate", overview);
  A.page("calendar", calendarPage);
  A.page("reg", function (parts) {
    A.show(h("p", { class: "muted", text: "Loading…" }));
    loadMeta().then(function () {
      var r = reg(parts[0]);
      if (!r) return A.show(h("h1", { text: "Not found" }), h("p", { text: "That register doesn't exist, or you don't have access to it." }));
      if (parts[1] === "new") return newPage(r);
      if (parts[1]) return recordPage(r, decodeURIComponent(parts[1]));
      return listPage(r);
    }).catch(function (e) { A.show(h("p", { class: "error", text: e.message })); });
  });
})();
