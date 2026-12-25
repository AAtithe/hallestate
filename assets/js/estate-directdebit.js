// Estate Direct Debit screens: the overview card, the Direct Debit page
// (#/directdebit) with set-up state, collection run, failures, arrears
// exceptions and mandates, and a "Set up Direct Debit" panel on each tenancy.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var MANDATE_LABEL = { pending: "Waiting for tenant", active: "Active", cancelled: "Cancelled", failed: "Failed", expired: "Expired" };
  var MANDATE_PILL = { pending: "requested", active: "confirmed", cancelled: "cancelled", failed: "declined", expired: "cancelled" };
  var PAY_LABEL = { pending_submission: "Pending", submitted: "Submitted", confirmed: "Collected", paid_out: "Paid out", failed: "Failed", cancelled: "Cancelled", charged_back: "Charged back" };
  var PAY_PILL = { pending_submission: "requested", submitted: "requested", confirmed: "confirmed", paid_out: "confirmed", failed: "declined", cancelled: "cancelled", charged_back: "declined" };
  var REASON_PILL = { "failed-payment": "declined", "mandate-cancelled": "declined", "mandate-pending": "requested", "no-mandate": "owed", partial: "owed", "not-collected": "owed", "former-tenant": "owed" };

  function pill(map, labels, v) {
    return h("span", { class: "pill " + (map[v] || ""), text: labels[v] || v || "-" });
  }
  function tenancyLink(id, text) {
    return h("a", { href: "#/reg/tenancies/" + id, text: text || id });
  }
  function table(head, rows, numeric) {
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, head.map(function (x, i) { return h("th", { class: numeric && numeric.indexOf(i) >= 0 ? "num" : null, text: x }); }))),
      h("tbody", null, rows)));
  }
  function td(content, cls) {
    return typeof content === "string" || typeof content === "number" ? h("td", { class: cls || null, text: String(content) }) : h("td", { class: cls || null }, content);
  }
  function hookUrl(st) {
    return location.origin + (st.webhookPath || "/api/estate/?r=gcwebhook");
  }

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  UI.cards.directdebit = function (s) {
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/directdebit", text: "Direct Debit" })),
      s.configured || s.active
        ? h("div", { class: "stats" },
          A.stat(s.active, "active mandates"),
          A.stat(s.pending, "waiting for tenant"),
          A.stat(s.failedLastMonth, "failed this month", s.failedLastMonth > 0))
        : h("p", { class: "small muted", text: "Not set up yet." }),
      s.inFlight ? h("p", { class: "small muted", text: A.money(s.inFlight) + " being collected." }) : null);
  };

  // ------------------------------------------------------------------------
  // Set-up link: used on the page and on the tenancy
  // ------------------------------------------------------------------------

  function setupForm(t, done) {
    var err = A.errorLine();
    var out = h("div");
    var emailInput = h("input", { type: "email", name: "email", value: t.tenantEmail || "", placeholder: "tenant@example.com" });
    var send = h("input", { type: "checkbox", name: "send" });
    send.checked = Boolean(t.tenantEmail);
    var btn = h("button", { type: "submit", text: "Make set-up link" });
    var form = h("form", null,
      A.field("Tenant email", emailInput),
      h("label", { class: "small" }, send, " Email the link to the tenant"),
      h("div", { class: "row" }, btn), err, out);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      A.setError(err, "");
      btn.disabled = true;
      A.api("POST", "ddsetup", null, { tenancy: t.id, email: emailInput.value.trim() || undefined, send: send.checked }).then(function (r) {
        btn.disabled = false;
        var link = h("input", { type: "text", readonly: true, value: r.url });
        link.style.width = "100%";
        out.textContent = "";
        A.append(out,
          h("div", { class: "info-box" },
            h("p", { class: "small", text: r.emailed ? "Emailed to " + emailInput.value.trim() + ". The link is also here if you need it." : "Send this link to the tenant. They set up the Direct Debit on GoCardless's page." }),
            link,
            h("div", { class: "row" },
              h("button", { type: "button", class: "secondary", text: "Copy link", onclick: function () {
                link.select();
                (navigator.clipboard ? navigator.clipboard.writeText(r.url) : Promise.reject()).then(function () { A.toast("Link copied."); }).catch(function () { document.execCommand("copy"); A.toast("Link copied."); });
              } })),
            r.emailNote ? h("p", { class: "small muted", text: r.emailNote }) : null));
        if (done) done(r);
      }).catch(function (x) { btn.disabled = false; A.setError(err, x.message); });
    });
    return form;
  }

  // ------------------------------------------------------------------------
  // Page panels
  // ------------------------------------------------------------------------

  function setupPanel(st) {
    var parts = [h("h2", { text: "Set-up" })];
    if (!st.configured) {
      parts.push(h("p", { class: "muted", text: "GoCardless is not set up. Add GOCARDLESS_ACCESS_TOKEN in Vercel (and GOCARDLESS_ENV=live once tested in the sandbox), then GOCARDLESS_WEBHOOK_SECRET from the webhook endpoint below." }));
    }
    var hook = h("input", { type: "text", readonly: true, value: hookUrl(st) });
    hook.style.width = "100%";
    parts.push(h("table", null, h("tbody", null,
      h("tr", null, h("th", { text: "GoCardless" }), h("td", null, st.configured ? h("span", { class: "pill " + (st.env === "live" ? "confirmed" : "requested"), text: st.env === "live" ? "Live" : "Sandbox, test money only" }) : h("span", { class: "pill cancelled", text: "Not set up" }))),
      h("tr", null, h("th", { text: "Webhook" }), h("td", null, st.webhookReady ? h("span", { class: "pill confirmed", text: "Secret set" }) : h("span", { class: "pill owed", text: "No secret, updates will not arrive" }))),
      h("tr", null, h("th", { text: "Email" }), h("td", null, st.emailReady ? h("span", { class: "pill confirmed", text: "Set-up links can be emailed" }) : h("span", { class: "pill cancelled", text: "Not set up, copy links by hand" }))))));
    parts.push(A.field("Webhook address for GoCardless", hook));
    return h("section", { class: "panel" }, parts);
  }

  function statsRow(st) {
    var c = st.mandateCounts || {};
    return h("div", { class: "stats" },
      A.stat(c.active || 0, "active mandates"),
      A.stat(c.pending || 0, "waiting for tenant"),
      A.stat(st.withoutMandate.length, "tenancies not on Direct Debit"),
      A.stat(A.money(st.inFlight), "being collected"),
      A.stat(st.failures.length, "failed in 3 months", st.failures.length > 0));
  }

  function runPanel(st, reload) {
    var err = A.errorLine();
    var month = h("input", { type: "month", value: st.nextMonth, required: true });
    var result = h("div");
    var previewBtn = h("button", { type: "button", text: "Preview", onclick: preview });

    function preview() {
      A.setError(err, "");
      previewBtn.disabled = true;
      A.api("POST", "ddcollect", null, { month: month.value }).then(function (p) {
        previewBtn.disabled = false;
        draw(p);
      }).catch(function (x) { previewBtn.disabled = false; A.setError(err, x.message); });
    }

    function draw(p) {
      result.textContent = "";
      if (!p.rows.length) {
        result.appendChild(h("p", { class: "muted", text: "No rent falls due in " + p.month + " on a tenancy with a mandate." }));
        return;
      }
      var rows = p.rows.map(function (r) {
        return h("tr", null,
          td(h("span", null, tenancyLink(r.tenancy, r.tenant), h("br"), h("span", { class: "small muted", text: r.propertyName }))),
          td(A.date(r.periodDate)),
          td(r.chargeDate ? A.date(r.chargeDate) : "-"),
          td(A.money(r.amount), "num"),
          td(h("span", null,
            r.action === "collect" ? h("span", { class: "pill confirmed", text: "Collect" }) : h("span", { class: "pill cancelled", text: "Skip" }),
            r.reason ? h("span", { class: "small muted", text: " " + r.reason }) : null,
            r.warnings.length ? h("ul", { class: "small muted" }, r.warnings.map(function (w) { return h("li", { text: w }); })) : null)));
      });
      result.appendChild(table(["Tenancy", "Rent due", "Charge date", "Amount", ""], rows, [3]));
      result.appendChild(h("p", { class: "small muted", text: "Rent periods follow each tenancy's start date and frequency, the same as the rent position. Amounts include VAT where the rent carries it; only the rent part is recorded as received." }));
      if (!p.totals.collect) {
        result.appendChild(h("p", { class: "muted", text: "Nothing to collect." }));
        return;
      }
      if (!p.configured) {
        result.appendChild(h("p", { class: "muted", text: "GoCardless is not set up, so this can only be previewed." }));
        return;
      }
      var go = h("button", { type: "button", text: "Collect " + A.money(p.totals.amount) + " from " + p.totals.collect + (p.totals.collect === 1 ? " tenancy" : " tenancies"), onclick: function () {
        if (!window.confirm("Ask GoCardless to collect " + A.money(p.totals.amount) + "? Each tenant is told the amount and date by GoCardless.")) return;
        go.disabled = true;
        A.api("POST", "ddcollect", null, { month: p.month, commit: true, key: p.key }).then(function (r) {
          A.toast(r.created + " collections made, " + A.money(r.amount) + ".");
          if (r.errors && r.errors.length) {
            result.appendChild(h("div", { class: "alert-box" }, h("ul", null, r.errors.map(function (e) { return h("li", { text: e.tenant + ": " + e.error }); }))));
            go.disabled = false;
            return;
          }
          reload();
        }).catch(function (x) { go.disabled = false; A.setError(err, x.message); });
      } });
      result.appendChild(h("div", { class: "row" }, go));
    }

    return h("section", { class: "panel" },
      h("h2", { text: "Collection run" }),
      h("p", { class: "small muted", text: "Preview the rent falling due in a month for every active mandate, then collect. Each tenancy and rent date is only ever collected once, so running it again is safe." }),
      h("div", { class: "row" }, A.field("Month", month), previewBtn),
      err, result);
  }

  function failuresPanel(st, reload) {
    if (!st.failures.length) return null;
    var rows = st.failures.map(function (p) {
      return h("tr", null,
        td(h("span", null, tenancyLink(p.tenancy, p._tenant), h("br"), h("span", { class: "small muted", text: p._propertyName || "" }))),
        td(A.date(p.periodDate)),
        td(A.money(p.amount), "num"),
        td(pill(PAY_PILL, PAY_LABEL, p.status)),
        td(p.failureReason || "-"),
        td(p.status === "failed" ? h("button", { type: "button", class: "secondary", text: "Retry", onclick: function (e) {
          if (!window.confirm("Ask GoCardless to try this payment again?")) return;
          e.target.disabled = true;
          A.api("POST", "ddretry", null, { payment: p.id }).then(function () { A.toast("Retry asked for."); reload(); }).catch(function (x) { e.target.disabled = false; A.toast(x.message); });
        } }) : ""));
    });
    return h("section", { class: "panel" },
      h("h2", { text: "Failures" }),
      h("p", { class: "small muted", text: "Failed or charged back in the last three months. The rent receipt has been reversed and a note left on the tenancy." }),
      table(["Tenancy", "Rent due", "Amount", "Status", "Why", ""], rows, [2]));
  }

  function exceptionsPanel(st) {
    var holder = h("div");
    var tol = h("input", { type: "text", value: "5.00", inputmode: "decimal" });
    tol.style.width = "6em";
    function load() {
      var pence = A.toPence(tol.value);
      A.api("GET", "arrearsexceptions", { tolerance: pence === null || pence === undefined ? "" : String(pence) }).then(function (x) {
        holder.textContent = "";
        if (!x.rows.length) holder.appendChild(h("p", { class: "muted", text: "No tenancy is behind by more than " + A.money(x.tolerance) + " without a collection on its way." }));
        else {
          holder.appendChild(table(["Tenancy", "Arrears", "Since", "Reason", ""], x.rows.map(function (r) {
            return h("tr", null,
              td(h("span", null, tenancyLink(r.tenancy, r.tenant), h("br"), h("span", { class: "small muted", text: r.propertyName }))),
              td(A.money(r.arrears), "num"),
              td(r.arrearsSince ? A.date(r.arrearsSince) + " (" + r.daysOverdue + " days)" : "-"),
              td(h("span", null, h("span", { class: "pill " + (REASON_PILL[r.reason] || ""), text: r.reasonLabel }), r.failure ? h("span", { class: "small muted", text: " " + r.failure }) : null,
                r.inFlight ? h("span", { class: "small muted", text: " " + A.money(r.inFlight) + " on its way." }) : null)),
              td(r.reason === "no-mandate" || r.reason === "mandate-cancelled" ? h("a", { href: "#/reg/tenancies/" + r.tenancy, text: "Set up Direct Debit" }) : ""));
          }), [1]));
          holder.appendChild(h("p", { class: "small" }, h("b", { text: "Total " + A.money(x.total) + " across " + x.rows.length + (x.rows.length === 1 ? " tenancy." : " tenancies.") })));
        }
        var foot = [];
        if (x.inFlightExcluded) foot.push(x.inFlightExcluded + " left out because a Direct Debit is on its way.");
        if (x.untracked) foot.push(x.untracked + " tenancies have no \"Receipts recorded from\" date, so their arrears are not worked out.");
        if (foot.length) holder.appendChild(h("p", { class: "small muted", text: foot.join(" ") }));
      }).catch(function (e) { holder.textContent = ""; holder.appendChild(h("p", { class: "error", text: e.message })); });
    }
    load();
    return h("section", { class: "panel" },
      h("h2", { text: "Arrears exceptions" }),
      h("p", { class: "small muted", text: "Only the tenancies that need someone to act: behind by more than the tolerance, with no collection on its way to cover it." }),
      h("div", { class: "row" }, A.field("Tolerance (£)", tol), h("button", { type: "button", class: "secondary", text: "Apply", onclick: load })),
      holder);
  }

  function mandatesPanel(st, reload) {
    if (!st.mandates.length) return h("section", { class: "panel" }, h("h2", { text: "Mandates" }), h("p", { class: "muted", text: "No mandates yet. Set one up from a tenancy, or from the list below." }));
    var rows = st.mandates.map(function (m) {
      var actions = h("span");
      if (m.status === "pending" && m.authorisationUrl) {
        actions.appendChild(h("button", { type: "button", class: "secondary", text: "Copy link", onclick: function () {
          (navigator.clipboard ? navigator.clipboard.writeText(m.authorisationUrl) : Promise.reject()).then(function () { A.toast("Link copied."); }).catch(function () { window.prompt("Set-up link", m.authorisationUrl); });
        } }));
      }
      if (m.mandateId && st.configured) {
        actions.appendChild(h("button", { type: "button", class: "link", text: "Check now", onclick: function (e) {
          e.target.disabled = true;
          A.api("POST", "ddrefresh", null, { mandate: m.id }).then(function () { reload(); }).catch(function (x) { e.target.disabled = false; A.toast(x.message); });
        } }));
      }
      return h("tr", null,
        td(h("span", null, tenancyLink(m.tenancy, m._tenant), h("br"), h("span", { class: "small muted", text: m._propertyName || "" }))),
        td(pill(MANDATE_PILL, MANDATE_LABEL, m.status)),
        td(m.customerEmail || "-"),
        td(m.created ? A.date(m.created) : "-"),
        td(m.nextCollection && m.status === "active" ? A.date(m.nextCollection) : "-"),
        td(h("span", { class: "small muted", text: m.lastEvent || "" })),
        td(actions));
    });
    return h("section", { class: "panel" },
      h("h2", { text: "Mandates" }),
      table(["Tenancy", "Status", "Email", "Started", "Next collection", "Last news", ""], rows));
  }

  function withoutPanel(st, reload) {
    if (!st.withoutMandate.length) return null;
    var rows = st.withoutMandate.map(function (t) {
      var cell = h("td");
      if (st.configured) {
        cell.appendChild(h("button", { type: "button", class: "secondary", text: "Set up", onclick: function () {
          cell.textContent = "";
          cell.appendChild(setupForm(t, null));
        } }));
      }
      return h("tr", null,
        td(h("span", null, tenancyLink(t.id, t.tenant), h("br"), h("span", { class: "small muted", text: t.propertyName }))),
        td(A.money(t.rent), "num"),
        td(A.cap(t.rentFrequency)),
        cell);
    });
    return h("section", { class: "panel" },
      h("h2", { text: "Not on Direct Debit" }),
      h("p", { class: "small muted", text: "Current tenancies with rent and no active or pending mandate." }),
      table(["Tenancy", "Rent a year", "Paid", ""], rows, [1]));
  }

  function paymentsPanel(st, reload) {
    if (!st.payments.length) return null;
    var rows = st.payments.slice(0, 60).map(function (p) {
      return h("tr", null,
        td(tenancyLink(p.tenancy, p._tenant)),
        td(A.date(p.periodDate)),
        td(p.chargeDate ? A.date(p.chargeDate) : "-"),
        td(A.money(p.amount), "num"),
        td(pill(PAY_PILL, PAY_LABEL, p.status)),
        td(p.status === "pending_submission" && st.configured ? h("button", { type: "button", class: "link", text: "Cancel", onclick: function (e) {
          if (!window.confirm("Cancel this collection before it goes to the bank?")) return;
          e.target.disabled = true;
          A.api("POST", "ddcancel", null, { payment: p.id }).then(function () { A.toast("Cancelled."); reload(); }).catch(function (x) { e.target.disabled = false; A.toast(x.message); });
        } }) : ""));
    });
    return h("section", { class: "panel" }, h("h2", { text: "Recent collections" }), table(["Tenancy", "Rent due", "Charge date", "Amount", "Status", ""], rows, [3]));
  }

  function page() {
    function reload() { page(); }
    A.show(h("h1", { text: "Direct Debit" }), UI.tabs("directdebit"), h("p", { class: "muted", text: "Loading…" }));
    UI.load().then(function () { return A.api("GET", "ddstatus"); }).then(function (st) {
      A.show(
        h("h1", { text: "Direct Debit" }),
        UI.tabs("directdebit"),
        statsRow(st),
        failuresPanel(st, reload),
        exceptionsPanel(st),
        runPanel(st, reload),
        mandatesPanel(st, reload),
        withoutPanel(st, reload),
        paymentsPanel(st, reload),
        setupPanel(st));
    }).catch(function (e) { A.show(h("h1", { text: "Direct Debit" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("directdebit", page);
  UI.extraTabs.push(["#/directdebit", "Direct Debit", "directdebit"]);

  // ------------------------------------------------------------------------
  // Tenancy record: Direct Debit panel. Keeps any panel another module put here.
  // ------------------------------------------------------------------------

  function tenancyPanel(rec) {
    var body = h("div", null, h("p", { class: "small muted", text: "Loading…" }));
    var panel = h("section", { class: "panel" }, h("h3", { text: "Direct Debit" }), body);
    A.api("GET", "ddstatus", { tenancy: rec.id }).then(function (st) {
      body.textContent = "";
      var live = st.mandates.filter(function (m) { return m.status === "active" || m.status === "pending"; })[0];
      var last = st.mandates[0];
      if (live) {
        A.append(body, h("p", null, pill(MANDATE_PILL, MANDATE_LABEL, live.status), live.nextCollection && live.status === "active" ? h("span", { class: "small muted", text: " Next collection " + A.date(live.nextCollection) + "." }) : null));
        if (live.status === "pending" && live.authorisationUrl) {
          A.append(body, h("p", { class: "small muted", text: "Waiting for the tenant to finish on GoCardless's page." }));
        }
      } else if (last) {
        A.append(body, h("p", null, pill(MANDATE_PILL, MANDATE_LABEL, last.status), h("span", { class: "small muted", text: " " + (last.lastEvent || "") })));
      } else {
        A.append(body, h("p", { class: "small muted", text: "Not on Direct Debit." }));
      }
      var bad = st.payments.filter(function (p) { return p.status === "failed" || p.status === "charged_back"; })[0];
      if (bad) A.append(body, h("p", { class: "small" }, pill(PAY_PILL, PAY_LABEL, bad.status), " " + A.money(bad.amount) + " for " + A.date(bad.periodDate) + (bad.failureReason ? ". " + bad.failureReason : "")));
      if (!st.configured) {
        A.append(body, h("p", { class: "small muted", text: "GoCardless is not set up." }));
      } else if (!live || live.status === "pending") {
        if (rec.archived || rec.status === "ended") return;
        var holder = h("div");
        A.append(body, holder);
        holder.appendChild(h("button", { type: "button", text: live ? "Make a new set-up link" : "Set up Direct Debit", onclick: function () {
          holder.textContent = "";
          holder.appendChild(setupForm(rec, null));
        } }));
      }
      A.append(body, h("p", { class: "small" }, h("a", { href: "#/directdebit", text: "All Direct Debits" })));
    }).catch(function () {
      // No finance access: say nothing rather than show an error.
      if (panel.parentNode) panel.parentNode.removeChild(panel);
      panel.hidden = true;
    });
    return panel;
  }

  var earlier = UI.actions.tenancies;
  UI.actions.tenancies = function (rec, reload) {
    var before = earlier ? earlier(rec, reload) : null;
    var mine = A.can("finance") ? tenancyPanel(rec) : null;
    if (!before) return mine;
    if (!mine) return before;
    return h("div", null, before, mine);
  };
})();
