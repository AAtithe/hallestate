// Estate Xero screens: the overview card and the Xero page (#/xero), with
// the connection, bank receipts to match, and profit and loss.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var ERRORS = {
    state: "The connection request had expired or was not ours. Try connecting again.",
    code: "Xero did not send a sign-in code. Try connecting again.",
    token: "Xero refused the sign-in. Check the app's client id, secret and redirect address.",
    "no-organisation": "No Xero organisation was chosen.",
    access_denied: "Access was not allowed in Xero.",
  };

  var STATUS_LABEL = { unmatched: "Unmatched", suggested: "Suggested", matched: "Matched", ignored: "Ignored" };
  var STATUS_PILL = { unmatched: "owed", suggested: "requested", matched: "confirmed", ignored: "cancelled" };

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.xero = function (s) {
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/xero", text: "Xero" })),
      s.connected
        ? h("div", { class: "stats" },
          A.stat(s.unmatched, "receipts unmatched", s.unmatched > 0),
          A.stat(s.suggested, "suggested matches"))
        : h("p", { class: "small muted", text: s.configured ? "Not connected." : "Not set up yet." }),
      s.connected ? h("p", { class: "small muted", text: (s.tenantName || "Connected") + (s.lastSync ? ". Last synced " + A.date(s.lastSync.slice(0, 10)) + "." : ". Not synced yet.") }) : null);
  };

  // ------------------------------------------------------------------------
  // Connection panel
  // ------------------------------------------------------------------------

  function connectionPanel(st, reload) {
    var err = A.errorLine();
    var parts = [h("h2", { text: "Connection" })];
    if (!st.configured) {
      parts.push(h("p", { class: "muted", text: "Xero is not set up. XERO_CLIENT_ID and XERO_CLIENT_SECRET are needed in Vercel, and the Xero app's redirect address must be the estate's /api/estate/?r=xerocallback." }));
      return h("section", { class: "panel" }, parts);
    }
    if (st.connected) {
      parts.push(h("p", null, "Connected to " + (st.tenantName || "Xero") + (st.connectedBy ? " by " + st.connectedBy : "") + (st.connectedAt ? " on " + A.date(st.connectedAt.slice(0, 10)) : "") + "."));
      parts.push(h("p", { class: "small muted", text: (st.lastSync ? "Last synced " + A.when(st.lastSync) + ". " : "Not synced yet. ") + (st.tracking ? "Profit and loss is split by " + st.tracking + "." : "") }));
      var row = h("div", { class: "row" },
        h("button", { type: "button", text: "Sync now", onclick: function (e) {
          e.target.disabled = true;
          A.api("POST", "xerosync").then(function (r) {
            A.toast(r.added + " new, " + r.updated + " changed, " + r.suggested + " with a suggested match.");
            reload();
          }).catch(function (x) { A.setError(err, x.message); e.target.disabled = false; });
        } }));
      if (st.canConnect) {
        row.appendChild(h("button", { type: "button", class: "secondary", text: "Disconnect", onclick: function () {
          if (!window.confirm("Disconnect Xero? Lines already read stay here.")) return;
          A.api("POST", "xerodisconnect").then(function () { A.toast("Xero disconnected."); reload(); }).catch(function (x) { A.setError(err, x.message); });
        } }));
      }
      parts.push(row);
    } else {
      parts.push(h("p", { class: "muted", text: "Not connected." }));
      if (st.canConnect) {
        parts.push(h("button", { type: "button", text: "Connect Xero", onclick: function () {
          A.api("GET", "xeroconnect").then(function (r) { location.href = r.url; }).catch(function (x) { A.setError(err, x.message); });
        } }));
      } else {
        parts.push(h("p", { class: "small muted", text: "Only the owner can connect Xero." }));
      }
    }
    parts.push(err);
    return h("section", { class: "panel" }, parts);
  }

  // ------------------------------------------------------------------------
  // Receipts
  // ------------------------------------------------------------------------

  function assignForm(line, targets, done) {
    var err = A.errorLine();
    var opts = [["", "Choose…"]];
    targets.tenancies.forEach(function (t) { opts.push(["tenancies:" + t.id, "Rent: " + t.title]); });
    targets.grants.forEach(function (g) { opts.push(["grants:" + g.id, "Grant: " + g.title]); });
    var sel = A.select("target", opts, "");
    var form = h("form", { class: "row" }, sel, h("button", { type: "submit", text: "Record" }), err);
    A.submitter(form, err, function () {
      var v = sel.value;
      if (!v) throw new Error("Choose a tenancy or grant.");
      var bits = v.split(":");
      return A.api("POST", "xeroassign", null, { id: line.id, reg: bits[0], targetId: bits[1] }).then(function () {
        A.toast("Recorded.");
        done();
      });
    });
    return form;
  }

  function lineRow(line, targets, reload) {
    var actions = h("td");
    var extra = h("tr", { hidden: true }, h("td", { colspan: 6 }));
    function act(route) {
      return A.api("POST", route, null, { id: line.id }).then(function () { A.toast(route === "xeroaccept" ? "Recorded." : "Ignored."); reload(); })
        .catch(function (x) { A.toast(x.message); });
    }
    if (line.status === "unmatched" || line.status === "suggested") {
      if (line.status === "suggested") actions.appendChild(h("button", { type: "button", text: "Accept", onclick: function () { act("xeroaccept"); } }));
      actions.appendChild(h("button", { type: "button", class: "secondary", text: "Assign", onclick: function () {
        extra.hidden = !extra.hidden;
        if (!extra.firstChild.firstChild) extra.firstChild.appendChild(assignForm(line, targets, reload));
      } }));
      actions.appendChild(h("button", { type: "button", class: "link", text: "Ignore", onclick: function () { act("xeroignore"); } }));
    } else if (line.status === "ignored") {
      actions.appendChild(h("button", { type: "button", class: "link", text: "Restore", onclick: function () {
        A.api("POST", "xeroignore", null, { id: line.id, undo: true }).then(reload).catch(function (x) { A.toast(x.message); });
      } }));
    }
    var match = line._match
      ? h("td", null, h("a", { href: "#/reg/" + line.matchReg + "/" + line._match.id, text: line._match.title }),
        line.status === "suggested" ? h("div", { class: "small muted", text: (line.confidence || 0) + "%: " + (line.matchNote || "") }) : null)
      : h("td", { class: "muted", text: "-" });
    return [h("tr", null,
      h("td", { text: line.date ? A.date(line.date) : "-" }),
      h("td", null, line.contact || "-", line.reference ? h("div", { class: "small muted", text: line.reference }) : null),
      h("td", { class: "num", text: A.money(line.amount) }),
      h("td", null, h("span", { class: "pill " + (STATUS_PILL[line.status] || ""), text: STATUS_LABEL[line.status] || line.status })),
      match,
      actions), extra];
  }

  function linesPanel(state, reload) {
    var filter = A.select("status", [["open", "To match"], ["matched", "Matched"], ["ignored", "Ignored"], ["all", "All"]], state.filter);
    filter.addEventListener("change", function () { state.filter = filter.value; reload(); });
    var body = h("div", null, h("p", { class: "muted", text: "Loading…" }));
    A.api("GET", "xerolines", { status: state.filter }).then(function (res) {
      body.textContent = "";
      if (!res.lines.length) return body.appendChild(h("p", { class: "muted", text: "Nothing here." }));
      body.appendChild(h("div", { class: "table-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Date", "From", "Amount", "Status", "Match", ""].map(function (t) { return h("th", { text: t }); }))),
        h("tbody", null, res.lines.map(function (l) { return lineRow(l, res.targets, reload); })))));
    }).catch(function (x) { body.textContent = ""; body.appendChild(h("p", { class: "error", text: x.message })); });
    return h("section", { class: "panel" },
      h("h2", { text: "Money received" }),
      h("p", { class: "small muted", text: "Read from Xero's bank receipts. Accept records the payment as rent received or a grant payment here; Xero is not changed." }),
      h("div", { class: "row" }, A.field("Show", filter)),
      body);
  }

  // ------------------------------------------------------------------------
  // Profit and loss
  // ------------------------------------------------------------------------

  function plTable(r) {
    var cols = r.columns.length ? r.columns : ["Total"];
    var rows = [];
    r.sections.forEach(function (s) {
      if (s.title) rows.push(h("tr", null, h("th", { colspan: cols.length + 1, text: s.title })));
      s.rows.forEach(function (row) {
        rows.push(h("tr", null, h("td", { text: row.label }), row.values.map(function (v) { return h("td", { class: "num", text: v === null ? "" : A.money(v) }); })));
      });
      if (s.total) rows.push(h("tr", null, h("td", null, h("strong", { text: s.total.label })), s.total.values.map(function (v) { return h("td", { class: "num" }, h("strong", { text: v === null ? "" : A.money(v) })); })));
    });
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, h("th", { text: "" }), cols.map(function (c) { return h("th", { class: "num", text: c }); }))),
      h("tbody", null, rows)));
  }

  function plPanel() {
    var today = A.todayIso();
    var from = h("input", { type: "date", name: "from", value: (Number(today.slice(0, 4)) - 1) + today.slice(4) });
    var to = h("input", { type: "date", name: "to", value: today });
    var out = h("div");
    var err = A.errorLine();
    var form = h("form", { class: "row" }, A.field("From", from), A.field("To", to), h("button", { type: "submit", text: "Show" }), err);
    A.submitter(form, err, function () {
      out.textContent = "";
      out.appendChild(h("p", { class: "muted", text: "Loading…" }));
      return A.api("GET", "xeropl", { from: from.value, to: to.value }).then(function (r) {
        out.textContent = "";
        out.appendChild(h("p", { class: "small muted", text: r.title + ", " + A.date(r.from) + " to " + A.date(r.to) + (r.tracking ? ", by " + r.tracking : "") + "." }));
        out.appendChild(r.sections.length ? plTable(r) : h("p", { class: "muted", text: "Nothing in this period." }));
      }).catch(function (x) { out.textContent = ""; throw x; });
    });
    return h("section", { class: "panel" }, h("h2", { text: "Profit and loss" }), form, out);
  }

  // ------------------------------------------------------------------------
  // Page
  // ------------------------------------------------------------------------

  var state = { filter: "open" };

  function page(parts) {
    var errorCode = parts && parts[0] === "error" ? decodeURIComponent(parts[1] || "") : null;
    A.show(h("h1", { text: "Xero" }), h("p", { class: "muted", text: "Loading…" }));
    function reload() { page([]); }
    UI.load().then(function () { return A.api("GET", "xerostatus"); }).then(function (st) {
      A.show(
        h("h1", { text: "Xero" }),
        UI.tabs("xero"),
        errorCode ? h("div", { class: "alert-box", text: ERRORS[errorCode] || "Connecting Xero failed (" + errorCode + ")." }) : null,
        connectionPanel(st, reload),
        st.connected ? linesPanel(state, reload) : null,
        st.connected ? plPanel() : null);
    }).catch(function (e) { A.show(h("h1", { text: "Xero" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("xero", page);
  UI.extraTabs.push(["#/xero", "Xero", "xero"]);
})();
