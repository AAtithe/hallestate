// Contractors and job sheets in /admin/: the "Send to contractor" panel on
// repairs and maintenance jobs, the job sheets board (#/jobsheets) with
// chasing, and the contractor and job sheet record pages.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var STATUS = { sent: "Sent", viewed: "Viewed", accepted: "Accepted", declined: "Declined", booked: "Booked", "on-site": "On site", done: "Done", invoiced: "Invoiced" };
  var STATUS_PILL = { sent: "new", viewed: "requested", accepted: "confirmed", declined: "declined", booked: "scheduled", "on-site": "upcoming", done: "good", invoiced: "fulfilled" };
  var LEVEL_PILL = { expired: "overdue", due: "due", missing: "requested", note: "declined" };

  function statusPill(s, revoked) {
    if (revoked) return h("span", { class: "pill cancelled", text: "Withdrawn" });
    return h("span", { class: "pill " + (STATUS_PILL[s] || ""), text: STATUS[s] || s });
  }
  function link(reg, id, text) {
    return h("a", { href: "#/reg/" + reg + "/" + encodeURIComponent(id), text: text || id });
  }
  function jobLink(job, text) {
    if (!job) return text || "-";
    return link(job.reg, job.id, text || job.id);
  }
  function days(n) {
    if (n === null || n === undefined) return "-";
    return n + (n === 1 ? " day" : " days");
  }
  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }
  function checkList(checks) {
    if (!checks || !checks.length) return null;
    return h("ul", { class: "small", style: "margin:8px 0 0;padding-left:18px" }, checks.map(function (c) {
      return h("li", null, h("span", { class: "pill " + (LEVEL_PILL[c.level] || ""), text: c.level === "expired" ? "Expired" : c.level === "due" ? "Due" : c.level === "missing" ? "Missing" : "Note" }), " ", c.text);
    }));
  }

  // Copies a link, falling back to selecting it where the clipboard is blocked.
  function linkBox(url, note) {
    var input = h("input", { type: "text", value: url, readonly: true, style: "flex:1 1 auto;min-width:0;font-size:13px" });
    var btn = h("button", { type: "button", class: "secondary", text: "Copy link", onclick: function () {
      input.select();
      var done = function () { btn.textContent = "Copied"; setTimeout(function () { btn.textContent = "Copy link"; }, 1800); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, function () { document.execCommand("copy"); done(); });
      else { document.execCommand("copy"); done(); }
    } });
    return h("div", { class: "info-box" },
      note ? h("p", { text: note }) : null,
      h("div", { style: "display:flex;gap:8px;align-items:center" }, input, btn),
      h("p", { class: "small muted", style: "margin:8px 0 0", text: "This is the only time the link is shown. It opens this one job, needs no sign-in and lasts 60 days. To send it again, use Chase, which makes a new link." }));
  }

  function chase(id, after) {
    return A.api("POST", "jobsheetchase", null, { id: id }).then(function (res) {
      A.toast(res.emailed ? "Chased. " + res.emailNote : "New link made.");
      after(res);
    }).catch(function (e) { A.toast(e.message); });
  }
  function withdraw(id, after) {
    var why = prompt("Withdraw this job sheet? The link stops working. Reason (optional):", "");
    if (why === null) return;
    A.api("POST", "jobsheetrevoke", null, { id: id, reason: why }).then(function () { A.toast("Withdrawn."); after(); }).catch(function (e) { A.toast(e.message); });
  }

  // ------------------------------------------------------------------------
  // Send to contractor, on repair and maintenance job pages
  // ------------------------------------------------------------------------

  function sendForm(regName, rec, data, onSent) {
    var err = A.errorLine();
    var d = data.defaults;
    var chosen = null;
    var options = [["", "Choose a contractor"]].concat(data.contractors.map(function (c) {
      var bad = c.checks.some(function (x) { return x.level === "expired"; });
      return [c.id, c.name + (c.trades.length ? " (" + c.trades.join(", ") + ")" : "") + (bad ? ", insurance or registration expired" : c.approved ? "" : ", not approved")];
    }));
    var who = A.select("contractor", options, "");
    who.required = true;
    var whoInfo = h("div");
    var override = h("input", { type: "checkbox", name: "override" });
    var overrideRow = h("label", { class: "check", hidden: true }, override, "Send anyway. I have seen a current certificate.");
    var email = h("input", { type: "checkbox", name: "email", checked: data.emailReady });
    var emailRow = h("label", { class: "check" }, email, "Email the link to the contractor");
    function pick() {
      chosen = data.contractors.filter(function (c) { return c.id === who.value; })[0] || null;
      whoInfo.textContent = "";
      overrideRow.hidden = true;
      if (!chosen) return;
      var s = chosen.stats;
      A.append(whoInfo,
        h("p", { class: "small muted", style: "margin:8px 0 0", text: [chosen.email || "No email address", chosen.rating ? "rated " + chosen.rating + " of 5" : null, s.done ? plural(s.done, "job", "jobs") + " done, " + (s.avgDays !== null ? "average " + days(s.avgDays) : "") + (s.avgCost !== null ? ", average " + A.money(s.avgCost) : "") : "No jobs done yet"].filter(Boolean).join(" · ") }),
        checkList(chosen.checks));
      overrideRow.hidden = !chosen.checks.some(function (x) { return x.level === "expired"; });
      email.disabled = !chosen.email || !data.emailReady;
      if (email.disabled) email.checked = false;
    }
    who.addEventListener("change", pick);

    var instructions = h("textarea", { name: "instructions", rows: 5, value: d.instructions || "" });
    var access = h("textarea", { name: "access", rows: 2, placeholder: "Keys, gates, dogs, parking, best times" });
    var showTenant = h("input", { type: "checkbox", name: "showTenantContact", disabled: !d.tenantContact });
    var tenantRow = h("label", { class: "check", title: d.tenantContact ? null : "No tenant contact details recorded" }, showTenant,
      d.tenantContact ? "Show the tenant's contact details to the contractor: " + d.tenantContact : "No tenant contact details recorded");
    var target = h("input", { type: "date", name: "targetDate", value: d.targetDate || "" });
    var limit = h("input", { type: "text", name: "costLimit", inputmode: "decimal", placeholder: "£" });
    var f = h("form", null,
      A.field("Contractor", who), whoInfo,
      h("div", { class: "grid", style: "margin-top:12px" },
        A.field("Target date", target),
        A.field("Cost limit", limit)),
      d.targetNote ? h("p", { class: "small muted", text: d.targetNote }) : null,
      (function () { var w = A.field("Instructions", instructions); w.style.marginTop = "12px"; return w; })(),
      h("p", { class: "small muted", text: "The contractor sees the instructions and access notes. Keep anything private out." }),
      A.field("Access", access),
      h("div", { style: "margin:12px 0;display:grid;gap:6px" }, tenantRow, emailRow, overrideRow),
      data.emailReady ? null : h("p", { class: "small muted", text: "Email is not set up, so you will get a link to send by text or your own email." }),
      h("button", { type: "submit", text: "Send job sheet" }), err);
    A.submitter(f, err, function () {
      if (!chosen) throw new Error("Choose a contractor.");
      var pence = limit.value.trim() ? A.toPence(limit.value) : null;
      if (pence !== null && isNaN(pence)) throw new Error("The cost limit is not an amount.");
      return A.api("POST", "jobsheetsend", null, {
        reg: regName, id: rec.id, contractor: chosen.id, instructions: instructions.value, access: access.value,
        showTenantContact: showTenant.checked, targetDate: target.value || null, costLimit: pence,
        email: email.checked, override: override.checked,
      }).then(onSent);
    });
    return f;
  }

  function sheetRow(s, reload) {
    var last = (s.events || [])[(s.events || []).length - 1];
    var live = !s.revoked && ["sent", "viewed", "accepted", "booked", "on-site"].indexOf(s.status) !== -1;
    return h("li", null,
      h("div", { style: "display:flex;gap:8px;align-items:center;flex-wrap:wrap" },
        link("jobSheets", s.id, s._contractor || s.contractorName || s.id), statusPill(s.status, s.revoked),
        s.chase ? h("span", { class: "pill overdue", text: "Chase" }) : null),
      h("div", { class: "small muted", text: [
        s.targetDate ? "Target " + A.date(s.targetDate) : null,
        s.bookedFor ? "booked " + A.date(s.bookedFor) : null,
        s.doneOn ? "done " + A.date(s.doneOn) : null,
        s.cost !== null && s.cost !== undefined ? A.money(s.cost) : null,
        last ? "last update " + A.when(last.at) : null,
      ].filter(Boolean).join(" · ") }),
      s.chase ? h("div", { class: "small", text: s.chase }) : null,
      live ? h("div", { style: "margin-top:6px;display:flex;gap:12px" },
        h("button", { type: "button", class: "link", text: "Chase", onclick: function () { chase(s.id, reload); } }),
        h("button", { type: "button", class: "link", text: "Withdraw", onclick: function () { withdraw(s.id, reload); } })) : null);
  }

  var justSent = {};

  function contractorPanel(regName, rec) {
    var closed = regName === "repairs" ? ["done", "closed-no-action"].indexOf(rec.status) !== -1 : ["done", "cancelled"].indexOf(rec.status) !== -1;
    var body = h("div", null, h("p", { class: "small muted", text: "Loading…" }));
    var canEdit = UI.canKey ? UI.canKey(regName, "edit") : true;
    function load() {
      A.api("GET", "jobsheetsfor", { reg: regName, id: rec.id }).then(function (data) {
        body.textContent = "";
        var sent = justSent[rec.id];
        delete justSent[rec.id];
        if (sent) A.append(body, linkBox(sent.link, sent.emailed ? sent.emailNote + " You can also copy the link:" : sent.emailNote + " Copy the link and send it by text or email:"));
        if (data.sheets.length) A.append(body, h("ul", { class: "log" }, data.sheets.map(function (s) { return sheetRow(s, load); })));
        else A.append(body, h("p", { class: "small muted", text: "Not sent to a contractor yet." }));
        if (closed || !canEdit) return;
        if (!data.contractors.length) {
          A.append(body, h("p", { class: "small" }, "No contractors yet. ", UI.addLink("contractors", "Add a contractor", { approved: false })));
          return;
        }
        var holder = h("div");
        var open = h("button", { type: "button", class: data.sheets.length ? "secondary" : null, text: "Send to contractor", onclick: function () {
          open.hidden = true;
          A.append(holder, sendForm(regName, rec, data, function (res) {
            justSent[rec.id] = res;
            A.toast(res.emailed ? "Sent." : "Job sheet made.");
            load();
          }));
        } });
        A.append(body, h("div", { style: "margin-top:12px" }, open, holder));
      }).catch(function (e) { body.textContent = e.message; });
    }
    load();
    return h("section", { class: "panel" }, h("h3", { text: "Contractor" }), body);
  }

  UI.recordPanels.push(function (r, rec) {
    if (!r || (r.name !== "repairs" && r.name !== "workOrders") || rec.archived) return null;
    if (UI.canKey && !UI.canKey("jobsheets")) return null;
    return contractorPanel(r.name, rec);
  });

  // ------------------------------------------------------------------------
  // Job sheets board
  // ------------------------------------------------------------------------

  function card(s, reload) {
    var live = !s.revoked && ["sent", "viewed", "accepted", "booked", "on-site"].indexOf(s.status) !== -1;
    var el = h("div", { style: "background:var(--surface);border:1px solid var(--line);padding:12px 14px;margin:0 0 10px" + (s.chase ? ";border-left:2px solid var(--bad-text)" : "") },
      h("div", { style: "font-weight:500;color:var(--ink);margin-bottom:2px" }, link("jobSheets", s.id, s.title)),
      h("div", { class: "small", text: s._contractor }),
      h("div", { class: "small muted", text: [s._property, s.job ? s.job.id : null].filter(Boolean).join(" · ") }),
      h("div", { class: "small muted", style: "margin-top:6px", text: [
        s.targetDate ? "Target " + A.date(s.targetDate) : null,
        s.bookedFor ? "Booked " + A.date(s.bookedFor) : null,
        s.doneOn ? "Done " + A.date(s.doneOn) : null,
        s.cost !== null ? A.money(s.cost) + (s.costLimit && s.cost > s.costLimit ? " (over the " + A.money(s.costLimit) + " limit)" : "") : s.costLimit ? "Limit " + A.money(s.costLimit) : null,
      ].filter(Boolean).join(" · ") }),
      s.chase ? h("div", { class: "small", style: "margin-top:6px;color:var(--bad-text)", text: s.chase }) : null,
      s.link === "Expired" && live ? h("div", { class: "small", style: "color:var(--warn-text)", text: "Link expired." }) : null,
      live ? h("div", { style: "margin-top:8px;display:flex;gap:12px" },
        h("button", { type: "button", class: "link small", text: s.chase ? "Chase now" : "Chase", onclick: function () { chase(s.id, reload); } }),
        h("button", { type: "button", class: "link small", text: "Withdraw", onclick: function () { withdraw(s.id, reload); } })) : null);
    return el;
  }

  function contractorTable(list) {
    if (!list.length) return h("p", { class: "muted" }, "No contractors yet. ", UI.addLink("contractors", "Add a contractor", {}));
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, ["Contractor", "Trades", "Checks", "Open", "Done", "Average days", "Average cost", "Total"].map(function (t, i) { return h("th", { class: i >= 3 ? "num" : null, text: t }); }))),
      h("tbody", null, list.map(function (c) {
        var bad = c.checks.filter(function (x) { return x.level === "expired" || x.level === "due"; });
        return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/contractors/" + c.id; } },
          h("td", null, c.name, c.approved ? null : [" ", h("span", { class: "pill declined", text: "Not approved" })]),
          h("td", { class: "small", text: c.trades.join(", ") || "-" }),
          h("td", null, bad.length ? bad.map(function (x) { return h("div", { class: "small" }, h("span", { class: "pill " + LEVEL_PILL[x.level], text: x.level === "expired" ? "Expired" : "Due" }), " ", x.text.split(".")[0]); })
            : c.checks.length ? h("span", { class: "small muted", text: plural(c.checks.length, "thing", "things") + " to check" }) : h("span", { class: "pill good", text: "In date" })),
          h("td", { class: "num", text: String(c.stats.open) }),
          h("td", { class: "num", text: String(c.stats.done) }),
          h("td", { class: "num", text: c.stats.avgDays !== null ? String(c.stats.avgDays) : "-" }),
          h("td", { class: "num", text: c.stats.avgCost !== null ? A.money(c.stats.avgCost) : "-" }),
          h("td", { class: "num", text: c.stats.costCount ? A.money(c.stats.totalCost) : "-" }));
      }))),
      h("p", { class: "small muted", style: "margin-top:8px", text: "Average days run from sending the job sheet to the day the contractor marked it done. Cost is the invoice including VAT, or the figure given when done if no invoice has come in." }));
  }

  function boardPage() {
    A.show(h("h1", { text: "Job sheets" }), h("p", { class: "muted", text: "Loading…" }));
    var reload = function () { boardPage(); };
    A.api("GET", "jobsheets").then(function (b) {
      var t = b.totals;
      var columns = b.columns.filter(function (c) { return c.sheets.length || ["sent", "accepted", "booked", "done"].indexOf(c.status) !== -1; });
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Job sheets" }),
          h("div", null, h("a", { class: "button secondary", href: "#/reg/contractors", text: "Contractors" }), " ", h("a", { class: "button secondary", href: "#/reg/contractors/new", text: "Add a contractor" }))),
        h("p", { class: "muted", text: "Repairs and maintenance jobs sent to contractors by link. Send one from the repair or job's page. A job with no word for " + b.chaseDays + " days, or past its target or booked date, is marked to chase." }),
        h("div", { class: "stats" },
          A.stat(t.open, "open"), A.stat(t.chase, "to chase", true), A.stat(t.awaitingInvoice, "awaiting an invoice"), A.stat(t.contractorProblems, "contractors with cover expired or due", true)),
        h("div", { style: "display:flex;gap:16px;overflow-x:auto;padding-bottom:12px;align-items:flex-start" }, columns.map(function (c) {
          return h("section", { style: "flex:0 0 260px;min-width:260px" },
            h("h3", { style: "display:flex;justify-content:space-between" }, h("span", { text: c.label }), h("span", { text: String(c.sheets.length) })),
            c.sheets.length ? c.sheets.map(function (s) { return card(s, reload); }) : h("p", { class: "small muted", text: "None." }),
            c.status === "declined" ? h("p", { class: "small muted", text: "Last 30 days." }) : c.status === "invoiced" ? h("p", { class: "small muted", text: "Last 60 days." }) : null);
        })),
        b.withdrawn.length ? h("p", { class: "small muted" }, "Withdrawn in the last 30 days: ", b.withdrawn.map(function (s, i) { return [i ? ", " : "", link("jobSheets", s.id, s.title + " (" + s._contractor + ")")]; })) : null,
        h("h2", { text: "Contractors" }),
        contractorTable(b.contractors));
    }).catch(function (e) { A.show(h("h1", { text: "Job sheets" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("jobsheets", boardPage);
  UI.extraTabs.push(["#/jobsheets", "Job sheets", "jobsheets"]);

  // ------------------------------------------------------------------------
  // Record pages
  // ------------------------------------------------------------------------

  UI.detail.jobSheets = function (rec, related, reload) {
    related = related || {};
    var events = (related.events || []).slice().reverse();
    var uploads = related.uploads || [];
    return h("div", null,
      h("section", { class: "panel" }, h("h3", { text: "Job" }),
        h("p", null, related.job ? [related.job.reg === "repairs" ? "Repair " : "Maintenance job ", jobLink(related.job)] : "-", " ", statusPill(rec.status, rec.revoked))),
      h("section", { class: "panel" }, h("h3", { text: "Updates" }),
        events.length ? h("ul", { class: "log" }, events.map(function (e) {
          return h("li", null, h("time", { text: A.when(e.at) + ", " + (e.by === "contractor" ? rec._contractor || "Contractor" : e.by) }),
            e.status && STATUS[e.status] ? [statusPill(e.status), " "] : null, e.note || "");
        })) : h("p", { class: "small muted", text: "None yet." })),
      h("section", { class: "panel" }, h("h3", { text: "Files from the contractor" }),
        uploads.length ? h("ul", { class: "log" }, uploads.slice().reverse().map(function (u) {
          return h("li", null, h("time", { text: A.when(u.at) }),
            { before: "Before photo", after: "After photo", invoice: "Invoice", certificate: "Certificate" }[u.kind] || u.kind, ": ",
            link("docs", u.doc, u.filename),
            u.certificate ? [" · ", link("certificates", u.certificate, "certificate record to confirm")] : null);
        })) : h("p", { class: "small muted", text: "None yet." })));
  };

  UI.actions.jobSheets = function (rec, reload) {
    var live = !rec.revoked && ["sent", "viewed", "accepted", "booked", "on-site"].indexOf(rec.status) !== -1;
    if (!live || (UI.canKey && !UI.canKey("jobSheets", "edit"))) return null;
    var holder = h("div");
    return h("section", { class: "panel" }, h("h3", { text: "Link" }),
      h("p", { class: "small muted", text: "Link " + String(rec.linkState || "").toLowerCase() + (rec.linkExpires ? ", expires " + A.date(rec.linkExpires) : "") + ". Chasing sends a new link and stops the old one." }),
      h("p", { style: "display:flex;gap:8px;flex-wrap:wrap" },
        h("button", { type: "button", text: "Chase", onclick: function () {
          chase(rec.id, function (res) { holder.textContent = ""; A.append(holder, linkBox(res.link, res.emailNote)); });
        } }),
        h("button", { type: "button", class: "secondary", text: "Withdraw", onclick: function () { withdraw(rec.id, reload); } })),
      holder);
  };

  UI.detail.contractors = function (rec, related) {
    related = related || {};
    var s = related.stats || {};
    return h("div", null,
      h("section", { class: "panel" }, h("h3", { text: "Work" }),
        h("div", { class: "stats" },
          A.stat(s.open || 0, "open"), A.stat(s.done || 0, "done"),
          A.stat(s.avgDays !== null && s.avgDays !== undefined ? s.avgDays : "-", "average days to complete"),
          A.stat(s.avgCost !== null && s.avgCost !== undefined ? A.money(s.avgCost) : "-", "average cost"),
          A.stat(s.declined || 0, "declined")),
        h("div", { class: "table-wrap" }, UI.relatedTable("jobSheets", related.jobSheets || [], ["status", "targetDate", "doneOn", "invoiceNet"])),
        h("p", { class: "small muted", style: "margin-top:8px" }, "Send work from a repair or maintenance job's page. ", h("a", { href: "#/jobsheets", text: "All job sheets" }))),
      related.checks && related.checks.length ? h("section", { class: "panel" }, h("h3", { text: "Checks" }), checkList(related.checks)) : null);
  };

  UI.listFilters.contractors = [{ key: "approved", label: "Approved", options: [["true", "Approved"], ["false", "Not approved"]] }];

  UI.cards.contractors = function (s) {
    return h("section", { class: "card" }, h("h3", null, h("a", { href: "#/jobsheets", text: "Contractors and job sheets" })),
      h("div", { class: "stats" }, A.stat(s.open, "open"), A.stat(s.chase, "to chase", true), A.stat(s.awaitingInvoice, "awaiting an invoice")),
      s.contractorProblems ? h("p", { class: "small", text: plural(s.contractorProblems, "contractor has", "contractors have") + " insurance or a registration expired or due." }) : null,
      h("p", { class: "small muted", text: plural(s.approved, "approved contractor", "approved contractors") + " of " + s.contractors + "." }));
  };
})();
