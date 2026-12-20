// Estate cases screens: the case board, "Open a case", the conversation on a
// case page with "Log contact" and "Send email", the printable case history,
// the communications list, and the contact history panel on tenancy and
// property pages.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var CATEGORIES = [
    ["repair", "Repair"], ["damp-mould", "Damp and mould"], ["complaint", "Complaint"], ["neighbour-dispute", "Neighbour dispute"],
    ["noise", "Noise"], ["anti-social-behaviour", "Anti-social behaviour"], ["rent-query", "Rent query"], ["deposit", "Deposit"],
    ["alterations-request", "Alterations request"], ["pets-request", "Pets request"], ["access", "Access"], ["safety-concern", "Safety concern"],
    ["boundary-or-land", "Boundary or land"], ["utilities", "Utilities"], ["end-of-tenancy", "End of tenancy"], ["general-enquiry", "General enquiry"], ["other", "Other"],
  ];
  var PRIORITIES = [["emergency", "Emergency"], ["urgent", "Urgent"], ["normal", "Normal"], ["low", "Low"]];
  var STATUSES = [["new", "New"], ["acknowledged", "Acknowledged"], ["in-progress", "In progress"], ["waiting-tenant", "Waiting for tenant"], ["waiting-contractor", "Waiting for contractor"], ["resolved", "Resolved"], ["closed", "Closed"]];
  var RAISED_HOW = [["phone", "Phone"], ["email", "Email"], ["text", "Text message"], ["letter", "Letter"], ["in-person", "In person"], ["inspection", "Found on inspection"], ["staff", "Raised by staff"]];
  var DIRECTIONS = [["in", "In, from them"], ["out", "Out, from us"], ["internal", "Internal note"]];
  var CHANNELS = [["phone", "Phone"], ["email", "Email"], ["text", "Text message"], ["letter", "Letter"], ["visit", "Visit"], ["meeting", "Meeting"], ["note", "Note"]];
  var REPAIR_CATEGORIES = [["other", "Other"], ["heating", "Heating and hot water"], ["electrical", "Electrical"], ["plumbing", "Plumbing and drainage"], ["roof", "Roof and gutters"], ["structure", "Walls, floors and structure"], ["windows-doors", "Windows and doors"], ["fire-safety", "Fire safety and alarms"]];
  var TEMPLATES = [["acknowledgement", "Acknowledgement"], ["appointment", "Appointment"], ["update", "Update"], ["investigation-summary", "Investigation summary (hazards)"], ["completed", "Work completed"], ["closing", "Case closed"]];
  var PREFERRED = { email: "email", phone: "phone", text: "text message", letter: "letter" };
  var STATE_TEXT = { met: "Met", late: "Done late", missed: "Missed", due: "Due", upcoming: "Coming up", "not-recorded": "Not recorded" };
  var STATE_CLASS = { met: "good", late: "requested", missed: "overdue", due: "requested", upcoming: "confirmed", "not-recorded": "cancelled" };
  var OPEN = ["new", "acknowledged", "in-progress", "waiting-tenant", "waiting-contractor"];

  function label(list, v) {
    for (var i = 0; i < list.length; i++) if (list[i][0] === v) return list[i][1];
    return v ? A.cap(String(v).replace(/-/g, " ")) : "-";
  }
  function statePill(state, text) {
    return h("span", { class: "pill " + (STATE_CLASS[state] || ""), text: text || STATE_TEXT[state] || state });
  }
  function dirPill(d) {
    if (d === "in") return h("span", { class: "pill confirmed", text: "In" });
    if (d === "out") return h("span", { class: "pill good", text: "Out" });
    return h("span", { class: "pill cancelled", text: "Note" });
  }
  // "2026-12-21T09:30" as "Mon 21 Dec 2026, 09:30".
  function at(v) {
    if (!v) return "-";
    return A.date(String(v).slice(0, 10)) + (String(v).length > 10 ? ", " + String(v).slice(11, 16) : "");
  }
  function nowLocal() {
    var d = new Date();
    var t = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
    return A.todayIso() + "T" + t;
  }
  function snippet(s, n) {
    s = String(s || "").replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  }
  function targetText(r) {
    if (!r.nextTarget) return null;
    return statePill(r.targetState, (r.nextTargetLabel || "Next") + " by " + A.date(r.nextTarget));
  }

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.cases = function (s) {
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/casesboard", text: "Tenant cases" })),
      h("div", { class: "stats" },
        A.stat(s.openCases || 0, "cases open"),
        A.stat(s.overdueTargets || 0, "response targets missed", true),
        A.stat(s.promisesOverdue || 0, "promises overdue", true),
        A.stat(s.contactsLast30Days || 0, "contacts in 30 days")),
      h("p", { class: "small muted", text: s.averageDaysToResolve === null || s.averageDaysToResolve === undefined
        ? "No cases resolved in the last 12 months."
        : "Cases took " + s.averageDaysToResolve + " days to resolve on average over the last 12 months (" + s.resolvedLastYear + " resolved)." }),
      s.topProperties && s.topProperties.length ? h("p", { class: "small", text: "Most cases in 12 months: " + s.topProperties.slice(0, 3).map(function (p) { return p.name + " (" + p.cases + ")"; }).join(", ") + "." }) : null,
      h("p", null, h("a", { href: "#/casesboard", text: "Case board" }), " · ", h("a", { href: "#/caseopen", text: "Open a case" }), " · ", h("a", { href: "#/comms", text: "Communications" })));
  };

  // ------------------------------------------------------------------------
  // Case board
  // ------------------------------------------------------------------------

  function caseCard(r) {
    return h("a", { class: "card", href: "#/reg/cases/" + encodeURIComponent(r.id), style: "display:block;text-decoration:none;padding:20px 24px" },
      h("div", { class: "small muted", style: "letter-spacing:.04em", text: label(CATEGORIES, r.category) + (r.priority === "emergency" || r.priority === "urgent" ? " · " + label(PRIORITIES, r.priority) : "") }),
      h("div", { style: "font:500 19px/1.3 var(--serif);color:var(--ink);margin:6px 0 8px", text: r.title }),
      h("div", { class: "small", text: [r._property, r.tenant].filter(Boolean).join(", ") || "No property recorded" }),
      h("div", { class: "small muted", text: (r.daysOpen === null || r.daysOpen === undefined ? "" : r.daysOpen + (r.daysOpen === 1 ? " day" : " days") + " open") + (r.owner ? " · " + r.owner : " · No owner") + (r.lastContact ? " · Last contact " + at(r.lastContact) : "") }),
      h("div", { style: "margin-top:12px;display:flex;gap:8px;flex-wrap:wrap" },
        targetText(r),
        r.promisesOverdue ? h("span", { class: "pill overdue", text: r.promisesOverdue + " promise" + (r.promisesOverdue > 1 ? "s" : "") + " overdue" }) : null,
        r.repair ? h("span", { class: "pill cancelled", text: "Repair " + r.repair }) : null));
  }

  function boardPage() {
    A.show(h("h1", { text: "Case board" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "casesboard"); }).then(function (b) {
      var groups = b.groups.filter(function (g) { return g.cases.length; });
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Case board" }), h("div", null,
          h("span", { class: "muted small", text: A.date(b.today) }),
          h("a", { class: "button", href: "#/caseopen", text: "Open a case" }),
          h("button", { type: "button", class: "secondary", text: "Print", onclick: function () { window.print(); } }))),
        h("p", { class: "muted", text: "Every open matter with a tenant, by where it stands. Acknowledge within " + b.targets.acknowledgeWorkingDays + " working days (emergencies the same day), update at least every " + b.targets.updateWorkingDays + " working days, and answer complaints in writing within " + b.targets.complaintResponseWorkingDays + "." }),
        b.counts.breached ? h("div", { class: "alert-box" }, h("p", null, h("strong", { text: b.counts.breached + (b.counts.breached === 1 ? " case has" : " cases have") + " missed a response target." })),
          h("p", { text: "Contact the tenant and log it. A gap in contact is what a disrepair claim points to." })) : null,
        h("div", { class: "stats" },
          A.stat(b.counts.open, "open"),
          A.stat(b.counts.breached, "target missed", true),
          A.stat(b.counts.due, "target due in 2 days", true),
          A.stat(b.counts.promisesOverdue, "promises overdue", true),
          A.stat(b.counts.emergencies, "emergencies", true)),
        groups.length ? groups.map(function (g) {
          return h("section", null, h("h2", { text: g.label + " (" + g.cases.length + ")" }), h("div", { class: "cards", style: "margin-bottom:24px;grid-template-columns:repeat(auto-fill,minmax(320px,1fr))" }, g.cases.map(caseCard)));
        }) : h("div", { class: "table-wrap" }, h("p", { class: "empty", text: "No open cases." })),
        b.recentlyResolved.length ? h("section", null, h("h2", { text: "Resolved in the last 14 days" }), h("div", { class: "cards", style: "grid-template-columns:repeat(auto-fill,minmax(320px,1fr))" }, b.recentlyResolved.map(caseCard))) : null);
    }).catch(function (e) { A.show(h("h1", { text: "Case board" }), h("p", { class: "error", text: e.message })); });
  }

  // ------------------------------------------------------------------------
  // Open a case
  // ------------------------------------------------------------------------

  // #/caseopen, #/caseopen/tenancy/TN-..., #/caseopen/property/PR-...
  function openPage(parts) {
    var presetKind = parts && parts[0];
    var presetId = parts && parts[1] ? decodeURIComponent(parts[1]) : "";
    var tenancies = [];
    var tenSel = h("select", { name: "tenancy" }, h("option", { value: "", text: "No tenancy" }));
    var propSel = h("select", { name: "property" }, h("option", { value: "", text: "-" }));
    var contactLine = h("p", { class: "small muted" });
    var category = A.select("category", [["", "Choose"]].concat(CATEGORIES), "");
    var repairCat = A.select("repairCategory", REPAIR_CATEGORIES, "other");
    var repairWrap = A.field("Repair category", repairCat);
    repairWrap.hidden = true;
    var err = A.errorLine();

    function showContact() {
      var t = tenancies.filter(function (x) { return x.id === tenSel.value; })[0];
      contactLine.textContent = "";
      if (!t) return;
      var bits = [];
      if (t.tenantEmail) bits.push(t.tenantEmail);
      if (t.tenantPhone) bits.push(t.tenantPhone);
      if (t.preferredContact) bits.push("prefers " + PREFERRED[t.preferredContact]);
      contactLine.textContent = bits.length ? "Contact: " + bits.join(", ") + "." : "No contact details on this tenancy yet.";
    }
    tenSel.addEventListener("change", function () {
      var t = tenancies.filter(function (x) { return x.id === tenSel.value; })[0];
      if (t && t.property) propSel.value = t.property;
      showContact();
    });
    category.addEventListener("change", function () { repairWrap.hidden = category.value !== "repair"; });

    var f = h("form", { class: "panel" },
      h("h3", { text: "Who and where" }),
      h("div", { class: "grid" }, A.field("Tenancy", tenSel), A.field("Property", propSel)),
      contactLine,
      h("h3", { text: "The matter", style: "margin-top:24px" }),
      h("div", { class: "grid" },
        (function () { var w = A.field("What *", h("input", { name: "title", required: true, placeholder: "Mould in back bedroom" })); w.style.gridColumn = "1 / -1"; return w; })(),
        A.field("Category *", category),
        repairWrap,
        A.field("Priority", A.select("priority", PRIORITIES, "normal")),
        A.field("Raised how", A.select("raisedHow", [["", "-"]].concat(RAISED_HOW), "phone")),
        A.field("Raised by", h("input", { name: "raisedBy", placeholder: "The tenant, unless someone else" })),
        A.field("Owner", h("input", { name: "owner", value: (A.me() && (A.me().name || A.me().email)) || "" })),
        A.field("Opened", h("input", { type: "date", name: "opened", value: A.todayIso(), required: true }))),
      (function () { var w = A.field("Summary", h("textarea", { name: "summary", placeholder: "What the tenant said, in their words where possible." })); w.style.marginTop = "8px"; return w; })(),
      h("h3", { text: "First contact", style: "margin-top:32px" }),
      h("div", { class: "grid" },
        A.field("Channel", A.select("fcChannel", CHANNELS, "phone")),
        A.field("Direction", A.select("fcDirection", DIRECTIONS, "in")),
        A.field("When", h("input", { type: "datetime-local", name: "fcAt", value: nowLocal() })),
        A.field("With", h("input", { name: "fcWith", placeholder: "Who we spoke to" }))),
      (function () { var w = A.field("What was said", h("textarea", { name: "fcBody", placeholder: "A careful summary of the call, or the text of the email or letter." })); w.style.marginTop = "8px"; return w; })(),
      h("p", { class: "small muted", style: "margin-top:12px", text: "Repairs and damp cases also open a repair, which holds the work and its Awaab's Law deadlines." }),
      h("br"),
      h("button", { type: "submit", text: "Open the case" }), err);

    A.submitter(f, err, function () {
      var el = f.elements;
      if (!category.value) throw new Error("Choose a category.");
      return A.api("POST", "caseopen", null, {
        tenancy: tenSel.value || undefined, property: propSel.value || undefined,
        title: el.title.value, category: category.value, priority: el.priority.value, raisedHow: el.raisedHow.value || undefined,
        raisedBy: el.raisedBy.value || undefined, owner: el.owner.value || undefined, opened: el.opened.value, summary: el.summary.value || undefined,
        repairCategory: category.value === "repair" ? repairCat.value : undefined,
        firstContact: { channel: el.fcChannel.value, direction: el.fcDirection.value, at: el.fcAt.value || undefined, withWhom: el.fcWith.value || undefined, body: el.fcBody.value },
      }).then(function (res) {
        UI.clearRefs();
        A.toast("Case " + res.record.id + " opened.");
        location.hash = "#/reg/cases/" + res.record.id;
      });
    });

    A.show(h("p", { class: "small" }, h("a", { href: "#/casesboard", text: "Back to the case board" })),
      h("h1", { text: "Open a case" }),
      h("p", { class: "muted", text: "Log what was raised and the first contact together. Every later call, email, letter and visit goes on the case." }),
      f);

    Promise.all([A.api("GET", "list", { reg: "tenancies" }), A.api("GET", "list", { reg: "properties" })]).then(function (res) {
      tenancies = res[0].records.filter(function (t) { return !t.status || t.status !== "ended"; });
      tenancies.sort(function (a, b) { return String(a._property || "").localeCompare(String(b._property || "")); });
      tenancies.forEach(function (t) { tenSel.appendChild(h("option", { value: t.id, text: (t._property || t.property) + ", " + (t.tenant || t.id) })); });
      res[1].records.forEach(function (p) { propSel.appendChild(h("option", { value: p.id, text: p._title || p.name })); });
      if (presetKind === "tenancy" && presetId) { tenSel.value = presetId; tenSel.dispatchEvent(new Event("change")); }
      if (presetKind === "property" && presetId) propSel.value = presetId;
    }).catch(function (e) { A.toast(e.message); });
  }

  // ------------------------------------------------------------------------
  // Case page
  // ------------------------------------------------------------------------

  function thread(list) {
    if (!list || !list.length) return h("p", { class: "small muted", text: "No contact logged yet." });
    return h("ul", { class: "log" }, list.map(function (c) {
      return h("li", { style: c.direction === "internal" ? "padding-left:16px;border-left:2px solid var(--line)" : c.direction === "out" ? "padding-left:16px;border-left:2px solid var(--estate)" : "padding-left:16px;border-left:2px solid var(--line-strong)" },
        h("time", { text: at(c.at) + " · " + label(CHANNELS, c.channel) + (c.who ? " · " + c.who : "") + (c.withWhom ? " with " + c.withWhom : "") }),
        h("div", { style: "display:flex;gap:10px;align-items:baseline;margin:4px 0" }, dirPill(c.direction),
          h("a", { href: "#/reg/comms/" + encodeURIComponent(c.id), style: "font-weight:500;color:var(--ink)", text: c.subject || label(CHANNELS, c.channel) + " " + (c.direction === "in" ? "from the tenant" : c.direction === "out" ? "to the tenant" : "note") }),
          c.emailId ? h("span", { class: "small muted", text: "Sent from here" }) : null),
        c.body ? h("div", { style: "white-space:pre-wrap;color:var(--ink-soft)", text: c.body }) : null,
        c.promise || c.promiseDue ? h("div", { class: "small", style: "margin-top:6px" }, h("strong", { text: "Promised: " }), (c.promise || "") + (c.promiseDue ? " by " + A.date(c.promiseDue) : "")) : null,
        c.followUp ? h("div", { class: "small muted", text: "Follow up on " + A.date(c.followUp) }) : null);
    }));
  }

  function logForm(rec, reload) {
    var err = A.errorLine();
    var me = A.me();
    var f = h("form", null,
      h("div", { class: "grid" },
        A.field("Channel", A.select("channel", CHANNELS, "phone")),
        A.field("Direction", A.select("direction", DIRECTIONS, "out")),
        A.field("When", h("input", { type: "datetime-local", name: "at", value: nowLocal(), required: true })),
        A.field("Our person", h("input", { name: "who", value: (me && (me.name || me.email)) || "" })),
        A.field("With", h("input", { name: "withWhom", placeholder: "The tenant" })),
        A.field("Subject", h("input", { name: "subject" }))),
      (function () { var w = A.field("What was said", h("textarea", { name: "body", required: true, placeholder: "A careful summary. Write it as if a judge will read it." })); w.style.marginTop = "8px"; return w; })(),
      h("div", { class: "grid", style: "margin-top:16px" },
        A.field("Promised", h("input", { name: "promise", placeholder: "Surveyor to visit" })),
        A.field("Promised by", h("input", { type: "date", name: "promiseDue" })),
        A.field("Follow up on", h("input", { type: "date", name: "followUp" }))),
      rec.category === "complaint" ? h("label", { class: "check" }, h("input", { type: "checkbox", name: "formalResponse" }), "This is our formal written response to the complaint") : null,
      h("br"),
      h("button", { type: "submit", text: "Log contact" }), err);
    A.submitter(f, err, function () {
      var el = f.elements;
      return A.api("POST", "commslog", null, {
        case: rec.id, channel: el.channel.value, direction: el.direction.value, at: el.at.value, who: el.who.value || undefined, withWhom: el.withWhom.value || undefined,
        subject: el.subject.value || undefined, body: el.body.value, promise: el.promise.value || undefined, promiseDue: el.promiseDue.value || undefined,
        followUp: el.followUp.value || undefined, formalResponse: el.formalResponse ? el.formalResponse.checked : undefined,
      }).then(function (res) {
        A.toast("Logged" + (res.case.status !== rec.status ? ". Case now " + label(STATUSES, res.case.status).toLowerCase() : "") + ".");
        reload();
      });
    });
    return f;
  }

  // Extra facts each template asks for.
  var TEMPLATE_FIELDS = {
    appointment: [["appointmentDate", "Date", "date"], ["appointmentWindow", "Time window", "text", "9am and 12 noon"], ["visitor", "Who is coming", "text", "Our surveyor, Tom Brown"], ["access", "Access", "textarea", "Please make sure someone can let them in."]],
    update: [["message", "The update", "textarea"]],
    "investigation-summary": [["findings", "What we found", "textarea"], ["plannedWork", "What we will do", "textarea"], ["workBy", "Finished by", "date"]],
    completed: [["workDone", "What was done", "textarea"]],
    closing: [["outcome", "Outcome", "textarea"]],
  };

  function emailPanel(rec, related, reload) {
    var contact = related.contact || {};
    var err = A.errorLine();
    var tpl = A.select("template", TEMPLATES, rec.status === "new" ? "acknowledgement" : "update");
    var extra = h("div", { class: "grid" });
    var to = h("input", { type: "email", name: "to", value: contact.tenantEmail || "", placeholder: "tenant@example.com" });
    var subject = h("input", { name: "subject" });
    var body = h("textarea", { name: "body", rows: 16, style: "min-height:320px;font-size:14px" });
    var notes = h("div");
    var draft = h("div", { hidden: true },
      A.field("Subject", subject), h("br"),
      A.field("Text, edit before sending", body),
      rec.category === "complaint" ? h("label", { class: "check", style: "margin-top:12px" }, h("input", { type: "checkbox", name: "formalResponse" }), "Formal written response to the complaint") : null,
      h("br"),
      h("button", { type: "button", text: "Send email", onclick: send }));
    function drawExtra() {
      extra.textContent = "";
      (TEMPLATE_FIELDS[tpl.value] || []).forEach(function (fd) {
        var el = fd[2] === "textarea" ? h("textarea", { name: fd[0], placeholder: fd[3] || null }) : h("input", { type: fd[2], name: fd[0], placeholder: fd[3] || null });
        if (fd[0] === "outcome" && rec.outcome) el.value = rec.outcome;
        var w = A.field(fd[1], el);
        if (fd[2] === "textarea") w.style.gridColumn = "1 / -1";
        extra.appendChild(w);
      });
      draft.hidden = true;
    }
    function payload() {
      var p = { case: rec.id, template: tpl.value, to: to.value || undefined };
      Array.prototype.forEach.call(extra.querySelectorAll("input, textarea"), function (el) { if (el.value) p[el.name] = el.value; });
      return p;
    }
    // The preferred-contact warning already shows above the form.
    function notPref(w) { return !/prefers contact/.test(w); }
    function preview() {
      A.setError(err, "");
      var p = payload();
      p.preview = true;
      A.api("POST", "commsemail", null, p).then(function (res) {
        subject.value = res.subject;
        body.value = res.text;
        notes.textContent = "";
        A.append(notes, res.warnings && res.warnings.filter(notPref).length ? h("div", { class: "info-box" }, h("ul", null, res.warnings.filter(notPref).map(function (w) { return h("li", { text: w }); }))) : null,
          h("p", { class: "small muted", text: "From " + (res.from || "the default sender") + (res.replyTo ? ", replies to " + res.replyTo : "") + ". Sent to " + (res.to || "nobody yet") + "." }));
        draft.hidden = false;
      }).catch(function (e) { A.setError(err, e.message); });
    }
    function send(ev) {
      var btn = ev.target;
      A.setError(err, "");
      var p = payload();
      p.subject = subject.value;
      p.body = body.value;
      var fr = draft.querySelector("input[name=formalResponse]");
      if (fr) p.formalResponse = fr.checked;
      btn.disabled = true;
      A.api("POST", "commsemail", null, p).then(function (res) {
        btn.disabled = false;
        if (!res.sent) return A.setError(err, res.reason || "Not sent.");
        A.toast("Sent and logged.");
        reload();
      }).catch(function (e) { btn.disabled = false; A.setError(err, e.message); });
    }
    tpl.addEventListener("change", drawExtra);
    drawExtra();
    var pref = contact.preferredContact;
    return h("section", { class: "panel" }, h("h3", { text: "Send email" }),
      h("dl", { class: "facts" },
        h("dt", { text: "Tenant" }), h("dd", { text: contact.tenant || "No tenancy linked" }),
        h("dt", { text: "Email" }), h("dd", { text: contact.tenantEmail || "None recorded" }),
        h("dt", { text: "Phone" }), h("dd", { text: contact.tenantPhone || "None recorded" }),
        h("dt", { text: "Prefers" }), h("dd", { text: pref ? A.cap(PREFERRED[pref]) : "Not recorded" }),
        contact.contactNotes ? [h("dt", { text: "Notes" }), h("dd", { text: contact.contactNotes })] : null),
      pref && pref !== "email" ? h("div", { class: "info-box", style: "margin-top:16px" }, h("p", { text: "The tenant prefers contact by " + PREFERRED[pref] + ". Send the email for the record if you like, but reach them that way too, and log it." })) : null,
      related.emailConfigured ? null : h("p", { class: "small muted", style: "margin-top:12px", text: "Email is not set up on this server. You can preview and copy the text; sending is refused and nothing is logged." }),
      h("div", { class: "grid", style: "margin-top:20px" }, A.field("Template", tpl), A.field("To", to)),
      extra,
      h("p", null, h("button", { type: "button", class: "secondary", text: "Preview", onclick: preview })),
      notes, draft, err);
  }

  function repairPanel(rec, related) {
    var r = related.repair;
    if (!r) {
      if (rec.category !== "repair" && rec.category !== "damp-mould") return null;
      return h("section", { class: "panel" }, h("h3", { text: "Repair" }),
        h("p", { class: "small muted", text: "No repair linked. Add one so the work and its deadlines are tracked." }),
        UI.addLink("repairs", "Add the repair", { property: rec.property, tenancy: rec.tenancy, title: rec.title, case: rec.id, reported: rec.opened, category: rec.category === "damp-mould" ? "damp-mould" : "other", hazard: rec.category === "damp-mould" }));
    }
    return h("section", { class: "panel" }, h("h3", { text: "Repair" }),
      h("p", null, h("a", { href: "#/reg/repairs/" + encodeURIComponent(r.id), text: r.title }), " ", h("span", { class: "muted small", text: r.id + ", " + A.cap(String(r.status || "open").replace(/-/g, " ")) + (r.hazard ? ", hazard: Awaab's Law timings apply" : "") })),
      h("div", { class: "table-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Deadline", "Due", "Done", ""].map(function (t) { return h("th", { text: t }); }))),
        h("tbody", null, (r.deadlines || []).map(function (d) {
          return h("tr", { title: d.rule }, h("td", { text: d.label }), h("td", { text: A.date(d.due) }), h("td", { text: d.done ? A.date(d.done) : "-" }), h("td", null, statePill(d.state)));
        })))),
      h("p", { class: "small muted", text: "Steps: " + (r.steps || []).filter(function (s) { return s.date; }).map(function (s) { return s.label + " " + A.date(s.date); }).join("; ") + "." }));
  }

  function targetsPanel(rec) {
    var t = rec.targets || [];
    var promises = rec.promisesOutstanding || [];
    if (!t.length && !promises.length) return null;
    return h("section", { class: "panel" }, h("h3", { text: "Response targets" }),
      t.length ? h("div", { class: "table-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Target", "Due", "Done", ""].map(function (x) { return h("th", { text: x }); }))),
        h("tbody", null, t.map(function (x) {
          return h("tr", null, h("td", null, x.label, h("div", { class: "small muted", text: x.rule })), h("td", { text: A.date(x.due) }), h("td", { text: x.done ? A.date(x.done) : "-" }), h("td", null, statePill(x.state)));
        })))) : null,
      promises.length ? [h("h4", { text: "Promises outstanding" }), h("ul", null, promises.map(function (p) {
        return h("li", null, p.promise + ", by " + A.date(p.promiseDue) + " ", p.overdue ? h("span", { class: "pill overdue", text: "Overdue" }) : null);
      }))] : null);
  }

  UI.detail.cases = function (rec, related, reload) {
    related = related || {};
    return h("div", null,
      targetsPanel(rec),
      h("section", { class: "panel" },
        h("div", { class: "bar" }, h("h3", { text: "Conversation", style: "margin:0" }), h("a", { href: "#/casehistory/" + encodeURIComponent(rec.id), text: "Print case history" })),
        thread(related.comms)),
      h("section", { class: "panel" }, h("h3", { text: "Log contact" }), logForm(rec, reload)),
      emailPanel(rec, related, reload),
      repairPanel(rec, related));
  };

  // Moving a case on without opening the edit form.
  UI.actions.cases = function (rec, reload) {
    if (rec.archived) return null;
    var err = A.errorLine();
    var status = A.select("status", STATUSES, rec.status || "new");
    var f = h("form", null, A.field("Status", status), h("br"), h("button", { type: "submit", class: "secondary", text: "Update status" }), err);
    A.submitter(f, err, function () {
      var patch = { status: status.value };
      if ((status.value === "resolved" || status.value === "closed") && !rec.resolved) patch.resolved = A.todayIso();
      return A.api("PATCH", "item", { reg: "cases", id: rec.id }, patch).then(function () { A.toast("Status updated."); reload(); });
    });
    return h("section", { class: "panel" }, h("h3", { text: "Where it stands" }),
      h("p", { class: "small" }, rec.nextTarget ? ["Next: ", targetText(rec)] : "No target due."),
      f,
      h("p", { class: "small", style: "margin-top:16px" }, h("a", { href: "#/casehistory/" + encodeURIComponent(rec.id), text: "Print case history" })));
  };

  // ------------------------------------------------------------------------
  // Printable case history
  // ------------------------------------------------------------------------

  var KIND_TEXT = { case: "Case", comms: "Contact", repair: "Repair", note: "Note", document: "Document" };

  function printNow() {
    // Hide the frame while printing; the print stylesheet does the rest.
    var hide = Array.prototype.slice.call(document.querySelectorAll(".top, .side"));
    hide.forEach(function (el) { el.style.display = "none"; });
    var restore = function () { hide.forEach(function (el) { el.style.display = ""; }); window.removeEventListener("afterprint", restore); };
    window.addEventListener("afterprint", restore);
    window.print();
    setTimeout(restore, 1000);
  }

  function historyPage(parts) {
    var id = parts && parts[0] ? decodeURIComponent(parts[0]) : "";
    A.show(h("h1", { text: "Case history" }), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "casetimeline", { id: id }); }).then(function (t) {
      var c = t.case;
      var ten = t.tenancy;
      A.show(
        h("p", { class: "small" }, h("a", { href: "#/reg/cases/" + encodeURIComponent(c.id), text: "Back to the case" })),
        h("div", { class: "bar" }, h("h1", null, c.title + " ", h("span", { class: "muted small", text: c.id })),
          h("button", { type: "button", class: "secondary", text: "Print", onclick: printNow })),
        h("section", { class: "panel" },
          h("dl", { class: "facts" },
            h("dt", { text: "Property" }), h("dd", { text: t.property ? [t.property.name, t.property.address, t.property.postcode].filter(Boolean).join(", ") : "-" }),
            h("dt", { text: "Tenant" }), h("dd", { text: ten ? ten.tenant + (ten.tenantEmail ? ", " + ten.tenantEmail : "") + (ten.tenantPhone ? ", " + ten.tenantPhone : "") : "-" }),
            h("dt", { text: "Category" }), h("dd", { text: label(CATEGORIES, c.category) + ", " + label(PRIORITIES, c.priority).toLowerCase() + " priority" }),
            h("dt", { text: "Opened" }), h("dd", { text: A.date(c.opened) + (c.raisedBy ? " by " + c.raisedBy : "") }),
            h("dt", { text: "Status" }), h("dd", { text: label(STATUSES, c.status) + (c.resolved ? ", resolved " + A.date(c.resolved) : "") }),
            c.summary ? [h("dt", { text: "Summary" }), h("dd", { text: c.summary })] : null,
            c.outcome ? [h("dt", { text: "Outcome" }), h("dd", { text: c.outcome })] : null),
          h("p", { class: "small muted", style: "margin-top:16px", text: "Prepared " + A.date(t.today) + " from the estate records. " + t.events.length + " dated entries, oldest first." })),
        t.repair ? h("section", { class: "panel" }, h("h3", { text: "Repair deadlines: " + t.repair.title }),
          h("div", { class: "table-wrap" }, h("table", null,
            h("thead", null, h("tr", null, ["Deadline", "Due", "Done", "", "Rule"].map(function (x) { return h("th", { text: x }); }))),
            h("tbody", null, t.repair.deadlines.map(function (d) {
              return h("tr", null, h("td", { text: d.label }), h("td", { text: A.date(d.due) }), h("td", { text: d.done ? A.date(d.done) : "-" }), h("td", null, statePill(d.state)), h("td", { class: "small", text: d.rule }));
            }))))) : null,
        h("section", { class: "panel" }, h("h3", { text: "Timeline" }),
          h("div", { class: "table-wrap" }, h("table", null,
            h("thead", null, h("tr", null, ["When", "Kind", "What", "Detail"].map(function (x) { return h("th", { text: x }); }))),
            h("tbody", null, t.events.map(function (e) {
              var timeText = e.kind === "comms" ? at(e.at) : A.date(e.date);
              return h("tr", null,
                h("td", { style: "white-space:nowrap", text: timeText }),
                h("td", { text: KIND_TEXT[e.kind] || e.kind }),
                h("td", null, e.ref ? h("a", { href: "#/reg/" + e.ref.reg + "/" + e.ref.id, text: e.title }) : e.title,
                  e.who || e.withWhom ? h("div", { class: "small muted", text: [e.who, e.withWhom ? "with " + e.withWhom : null].filter(Boolean).join(" ") }) : null),
                h("td", null, e.detail ? h("div", { style: "white-space:pre-wrap", text: e.detail }) : null, e.promise ? h("div", { class: "small", text: "Promised: " + e.promise }) : null));
            }))))));
    }).catch(function (e) { A.show(h("h1", { text: "Case history" }), h("p", { class: "error", text: e.message })); });
  }

  // ------------------------------------------------------------------------
  // A contact's own page: no editing, corrections instead
  // ------------------------------------------------------------------------

  UI.detail.comms = function (rec, related) {
    related = related || {};
    // Contacts are append-only, so the generic Edit button is hidden. The
    // server refuses changes to the facts after 24 hours as well.
    setTimeout(function () {
      Array.prototype.forEach.call(document.querySelectorAll("[data-main] .bar button"), function (b) { if (b.textContent === "Edit" || b.textContent === "Close the form") b.style.display = "none"; });
    }, 0);
    var err = A.errorLine();
    var f = h("form", null,
      A.field("What should it have said", h("textarea", { name: "body", required: true })), h("br"),
      h("button", { type: "submit", class: "secondary", text: "Log a correction" }), err);
    A.submitter(f, err, function () {
      if (!rec.case) throw new Error("This contact has no case. Add a note instead.");
      return A.api("POST", "commslog", null, { case: rec.case, direction: "internal", channel: "note", correctionOf: rec.id, body: f.elements.body.value }).then(function (res) {
        A.toast("Correction logged.");
        location.hash = "#/reg/comms/" + res.comms.id;
      });
    });
    return h("div", null,
      rec.body ? h("section", { class: "panel" }, h("h3", { text: "What was said" }), h("div", { style: "white-space:pre-wrap", text: rec.body })) : null,
      related.case ? h("section", { class: "panel" }, h("h3", { text: "Case" }), h("p", null, h("a", { href: "#/reg/cases/" + encodeURIComponent(related.case.id), text: related.case.title }))) : null,
      related.corrections && related.corrections.length ? h("section", { class: "panel" }, h("h3", { text: "Corrections" }),
        h("ul", null, related.corrections.map(function (c) { return h("li", null, h("a", { href: "#/reg/comms/" + c.id, text: c._title })); }))) : null,
      h("section", { class: "panel" }, h("h3", { text: "Correct this entry" }),
        h("p", { class: "small muted", text: "Contacts are a dated record and are not rewritten. A correction is logged as a new entry that points back to this one." }), f));
  };

  // ------------------------------------------------------------------------
  // Tenancy and property pages: cases and contact history
  // ------------------------------------------------------------------------

  UI.recordPanels.push(function (r, rec) {
    if (r.name !== "tenancies" && r.name !== "properties") return null;
    var key = r.name === "tenancies" ? "tenancy" : "property";
    var holder = h("div", null, h("p", { class: "small muted", text: "Loading…" }));
    var params = {};
    params[key] = rec.id;
    A.api("GET", "commsfor", params).then(function (res) {
      holder.textContent = "";
      var open = res.cases.filter(function (c) { return OPEN.indexOf(c.status || "new") !== -1; });
      var c = res.contact;
      A.append(holder,
        c ? h("p", { class: "small", text: [c.tenantEmail, c.tenantPhone, c.preferredContact ? "prefers " + PREFERRED[c.preferredContact] : null].filter(Boolean).join(" · ") || "No contact details recorded. Add them under Contact." }) : null,
        h("h4", { text: "Open cases (" + open.length + ")" }),
        open.length ? h("ul", { class: "log" }, open.map(function (x) {
          return h("li", null, h("a", { href: "#/reg/cases/" + encodeURIComponent(x.id), text: x.title }),
            h("div", { class: "small muted", text: label(STATUSES, x.status) + ", " + (x.daysOpen || 0) + " days open" }),
            x.nextTarget ? h("div", { style: "margin-top:4px" }, targetText(x)) : null);
        })) : h("p", { class: "small muted", text: "None." }),
        res.cases.length > open.length ? h("p", { class: "small muted", text: (res.cases.length - open.length) + " closed or resolved." }) : null,
        h("h4", { text: "Recent contact" }),
        res.comms.length ? h("ul", { class: "log" }, res.comms.slice(0, 6).map(function (m) {
          return h("li", null, h("time", { text: at(m.at) + " · " + label(CHANNELS, m.channel) }),
            dirPill(m.direction), " ", h("a", { href: "#/reg/comms/" + encodeURIComponent(m.id), text: m.subject || snippet(m.body, 70) || "Contact" }));
        })) : h("p", { class: "small muted", text: "No contact logged." }),
        h("p", { style: "margin-top:16px;display:flex;gap:12px;flex-wrap:wrap" },
          h("a", { class: "button secondary", href: "#/caseopen/" + key + "/" + encodeURIComponent(rec.id), text: "Open a case" }),
          res.comms.length ? h("a", { href: "#/comms/" + key + "/" + encodeURIComponent(rec.id), style: "align-self:center", text: "All contact (" + res.comms.length + ")" }) : null));
    }).catch(function (e) { holder.textContent = e.message; });
    return h("section", { class: "panel" }, h("h3", { text: "Cases and contact history" }), holder);
  });

  // ------------------------------------------------------------------------
  // Communications list
  // ------------------------------------------------------------------------

  function commsTable(list) {
    if (!list.length) return h("div", { class: "table-wrap" }, h("p", { class: "empty", text: "No contact matches." }));
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, ["When", "", "Channel", "Case", "With", "What", "Promised"].map(function (t) { return h("th", { text: t }); }))),
      h("tbody", null, list.map(function (m) {
        return h("tr", { class: "click", onclick: function () { location.hash = "#/reg/comms/" + encodeURIComponent(m.id); } },
          h("td", { style: "white-space:nowrap", text: at(m.at) }),
          h("td", null, dirPill(m.direction)),
          h("td", { text: label(CHANNELS, m.channel) }),
          h("td", { text: m._case || "-" }),
          h("td", { text: m.withWhom || "-" }),
          h("td", null, m.subject ? h("div", { style: "color:var(--ink)", text: m.subject }) : null, m.body ? h("div", { class: "small muted", text: snippet(m.body, 110) }) : null),
          h("td", { class: "small", text: m.promiseDue ? (m.promise || "") + " by " + A.date(m.promiseDue) : "-" }));
      })),
      h("tfoot", null, h("tr", null, h("td", { colspan: "7", text: list.length + " shown" })))));
  }

  // #/comms, or #/comms/tenancy/TN-... and #/comms/property/PR-... for one tenant's history.
  function commsPage(parts) {
    var scopeKey = parts && (parts[0] === "tenancy" || parts[0] === "property") ? parts[0] : null;
    var scopeId = scopeKey && parts[1] ? decodeURIComponent(parts[1]) : null;
    var search = h("input", { type: "search", placeholder: "Search" });
    var channel = A.select("channel", [["", "All"]].concat(CHANNELS), "");
    var direction = A.select("direction", [["", "All"], ["in", "In"], ["out", "Out"], ["internal", "Internal"]], "");
    var from = h("input", { type: "date" });
    var to = h("input", { type: "date" });
    var holder = h("div", null, h("p", { class: "muted", text: "Loading…" }));
    var all = [];
    function draw() {
      var needle = search.value.trim().toLowerCase();
      var list = all.filter(function (m) {
        var d = String(m.at || "").slice(0, 10);
        if (channel.value && m.channel !== channel.value) return false;
        if (direction.value && m.direction !== direction.value) return false;
        if (from.value && d < from.value) return false;
        if (to.value && d > to.value) return false;
        if (needle && [m.subject, m.body, m.withWhom, m.who, m._case, m.id, m.promise].join(" ").toLowerCase().indexOf(needle) === -1) return false;
        return true;
      });
      holder.textContent = "";
      A.append(holder, commsTable(list));
    }
    [search, channel, direction, from, to].forEach(function (el) { el.addEventListener(el === search ? "input" : "change", draw); });
    var title = scopeKey ? "Contact history" : "Communications";
    A.show(
      scopeKey ? h("p", { class: "small" }, h("a", { href: "#/reg/" + (scopeKey === "tenancy" ? "tenancies" : "properties") + "/" + encodeURIComponent(scopeId), text: "Back to the " + scopeKey })) : null,
      h("div", { class: "bar" }, h("h1", { text: title }), h("div", null,
        h("a", { class: "button", href: "#/caseopen" + (scopeKey ? "/" + scopeKey + "/" + encodeURIComponent(scopeId) : ""), text: "Open a case" }),
        h("a", { class: "button secondary", href: A.exportUrl("export", { reg: "comms" }), text: "Download CSV" }))),
      h("p", { class: "muted", text: "Every call, email, letter, text and visit with a tenant, newest first. Contacts are logged on a case, and are not rewritten once made." }),
      h("div", { class: "row" }, A.field("Search", search), A.field("Channel", channel), A.field("Direction", direction), A.field("From", from), A.field("To", to)),
      holder);
    var req = scopeKey
      ? A.api("GET", "commsfor", (function () { var p = {}; p[scopeKey] = scopeId; return p; })()).then(function (res) { return res.comms; })
      : A.api("GET", "list", { reg: "comms" }).then(function (res) { return res.records; });
    req.then(function (list) {
      all = list.slice().sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); });
      draw();
    }).catch(function (e) { holder.textContent = e.message; });
  }

  A.page("casesboard", boardPage);
  A.page("caseopen", openPage);
  A.page("casehistory", historyPage);
  A.page("comms", commsPage);
  UI.extraTabs.push(["#/casesboard", "Case board", "casesboard"]);
  UI.extraTabs.push(["#/comms", "Communications", "comms"]);

  UI.listFilters.cases = [
    { key: "status", label: "Status", options: STATUSES },
    { key: "category", label: "Category", options: CATEGORIES },
    { key: "priority", label: "Priority", options: PRIORITIES },
  ];
  UI.listFilters.comms = [
    { key: "channel", label: "Channel", options: CHANNELS },
    { key: "direction", label: "Direction", options: DIRECTIONS },
  ];
})();
