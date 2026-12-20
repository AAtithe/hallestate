// Estate import: #/import/<register>. Paste a CSV or choose a file, check it
// (a dry run on the server), then import. Nothing is saved unless every row
// passes, so a bad sheet never leaves half its rows behind.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var TYPE_HELP = {
    money: "pounds, e.g. 6480 or £6,480.00",
    date: "date, e.g. 2027-01-31 or 31/01/2027",
    bool: "yes or no",
    ref: "id or exact name",
    list: "several lines, or separated by |",
    number: "number",
  };

  function optionValue(o) { return Array.isArray(o) ? o[0] : o; }

  // The column guide, drawn from the same field list the forms use.
  function guide(r) {
    var rows = [h("tr", null, h("td", { text: "id" }), h("td", { text: "Id" }), h("td", { text: "Leave blank for a new record. An existing id changes that record; blank cells leave its values alone." }))];
    r.fields.filter(function (f) { return !f.computed; }).forEach(function (f) {
      var what = TYPE_HELP[f.type] || "text";
      if (f.type === "select") what = "one of: " + f.options.map(optionValue).join(", ");
      if (f.type === "ref") what += " (" + f.ref + ")";
      rows.push(h("tr", null, h("td", { text: f.key }), h("td", { text: f.label + (f.required ? " (needed)" : "") }), h("td", { text: what })));
    });
    return h("details", null, h("summary", { text: "Columns" }),
      h("div", { class: "table-wrap" }, h("table", null,
        h("thead", null, h("tr", null, h("th", { text: "Column" }), h("th", { text: "Field" }), h("th", { text: "What to put" }))),
        h("tbody", null, rows))));
  }

  function cell(f, v) {
    if (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length)) return "-";
    if (f.type === "money") return A.money(v);
    if (f.type === "bool") return v ? "Yes" : "No";
    if (f.type === "list") return v.join("; ");
    return String(v);
  }

  function preview(r, res) {
    var fields = r.fields.filter(function (f) { return !f.computed && res.columns.indexOf(f.key) >= 0; });
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, h("th", { text: "Row" }), h("th", { text: "Action" }), fields.map(function (f) { return h("th", { text: f.label }); }))),
      h("tbody", null, res.preview.map(function (p) {
        return h("tr", null, h("td", { class: "num", text: String(p._row) }), h("td", { text: p._action === "create" ? "New" : p._action === "update" ? "Change " + p.id : "No change" }),
          fields.map(function (f) { return h("td", { text: cell(f, p[f.key]) }); }));
      }))));
  }

  function errorList(errors) {
    return h("div", { class: "alert-box" },
      h("strong", { text: errors.length + (errors.length === 1 ? " row needs fixing" : " rows need fixing") }),
      h("ul", null, errors.slice(0, 200).map(function (e) { return h("li", { text: "Row " + e.row + ": " + e.message }); })),
      errors.length > 200 ? h("p", { text: "And " + (errors.length - 200) + " more." }) : null);
  }

  function importPage(parts) {
    A.show(h("h1", { text: "Import" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function (meta) {
      var regs = (meta.registers || []);
      if (!regs.length) return A.show(h("h1", { text: "Import" }), h("p", { text: "You don't have access to any register." }));
      var name = decodeURIComponent(parts[0] || "");
      var r = regs.filter(function (x) { return x.name === name; })[0] || regs[0];

      var chooser = A.select("reg", regs.map(function (x) { return [x.name, x.label]; }), r.name);
      chooser.addEventListener("change", function () { location.hash = "#/import/" + chooser.value; });
      var text = h("textarea", { name: "csv", rows: "10", placeholder: "Paste rows from a spreadsheet, with the column names on the first line", style: "width:100%;font-family:monospace" });
      var file = h("input", { type: "file", accept: ".csv,text/csv,text/plain" });
      file.addEventListener("change", function () {
        var f = file.files && file.files[0];
        if (!f) return;
        var reader = new FileReader();
        reader.onload = function () { text.value = String(reader.result || ""); reset(); };
        reader.onerror = function () { A.toast("That file could not be read."); };
        reader.readAsText(f);
      });
      text.addEventListener("input", reset);

      var errEl = h("p", { class: "error" });
      var result = h("div");
      var checkBtn = h("button", { type: "button", text: "Check" });
      var importBtn = h("button", { type: "button", text: "Import", hidden: true });
      var checked = null;

      function reset() {
        checked = null;
        importBtn.hidden = true;
        result.textContent = "";
      }
      function busy(on) { checkBtn.disabled = importBtn.disabled = on; }
      function fail(e) { errEl.textContent = e.message; busy(false); }

      checkBtn.addEventListener("click", function () {
        errEl.textContent = "";
        reset();
        if (!text.value.trim()) return fail(new Error("Paste a CSV or choose a file first."));
        busy(true);
        A.api("POST", "import", { reg: r.name }, { csv: text.value, commit: false }).then(function (res) {
          busy(false);
          checked = text.value;
          var bits = [h("p", { text: res.rows + " rows read: " + res.creates + " new, " + res.updates + " changed" + (res.errors.length ? ", " + res.errors.length + " with problems." : ".") })];
          if (res.unknownColumns.length) bits.push(h("p", { class: "info-box", text: "These columns are not in the register and will be left out: " + res.unknownColumns.join(", ") + "." }));
          if (res.errors.length) bits.push(errorList(res.errors));
          if (res.preview.length) bits.push(h("h3", { text: res.preview.length < res.ok ? "First " + res.preview.length + " rows" : "Rows" }), preview(r, res));
          A.append(result, bits);
          var n = res.creates + res.updates;
          if (!res.errors.length && n) {
            importBtn.textContent = "Import " + n + (n === 1 ? " row" : " rows");
            importBtn.hidden = false;
          }
        }).catch(fail);
      });

      importBtn.addEventListener("click", function () {
        if (checked !== text.value) return fail(new Error("The text has changed. Check it again."));
        busy(true);
        A.api("POST", "import", { reg: r.name }, { csv: text.value, commit: true }).then(function (res) {
          busy(false);
          if (res.errors && res.errors.length) {
            reset();
            return A.append(result, [h("p", { text: "Nothing was saved." }), errorList(res.errors)]);
          }
          A.toast(res.saved + " saved to " + r.label.toLowerCase() + ".");
          location.hash = "#/reg/" + r.name;
        }).catch(fail);
      });

      A.show(
        h("h1", { text: "Import" }),
        UI.tabs("import"),
        h("section", { class: "panel" },
          h("div", { class: "row" }, A.field("Register", chooser),
            h("a", { class: "button secondary", href: A.exportUrl("template", { reg: r.name }), text: "Download template" }),
            h("a", { class: "button secondary", href: A.exportUrl("export", { reg: r.name }), text: "Download current records" })),
          h("p", { class: "muted", text: "Use the template's column names, or the field names shown below. Linked records can be given by name, so a tenancy's property can be \"Spa House\". Rows marked toConfirm (yes) stay flagged \"To confirm\" until someone checks them against the lease or agreement and clears the box. Nothing is saved until every row passes the check." }),
          guide(r),
          A.field("Choose a CSV file", file),
          A.field("Or paste it here", text),
          errEl,
          h("div", { class: "row" }, checkBtn, importBtn)),
        result);
    }).catch(function (e) { A.show(h("h1", { text: "Import" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("import", importPage);
  UI.extraTabs.push(["#/import", "Import", "import"]);
})();
