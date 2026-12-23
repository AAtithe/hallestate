// Office screens for the tenant portal and Outlook email logging: the portal
// page (#/portal) with who has access and invitations, the unfiled emails
// page (#/mailunfiled), a "Tenant portal" panel on every tenancy, and two
// overview cards.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  // Comms are dated "YYYY-MM-DDTHH:MM" in UK time already.
  function ukTime(at) {
    if (!at) return "-";
    return A.date(at.slice(0, 10)) + ", " + at.slice(11, 16);
  }
  function canEdit() { return !A.can || A.can("lettings", "edit"); }

  // ------------------------------------------------------------------------
  // Overview cards
  // ------------------------------------------------------------------------

  UI.cards.portal = function (s) {
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/portal", text: "Tenant portal" })),
      h("div", { class: "stats" },
        A.stat(s.withAccess, "tenancies with access"),
        A.stat(s.signedInLast30Days, "signed in, last 30 days")),
      s.configured ? null : h("p", { class: "small muted", text: "Email is not set up, so sign-in links cannot be sent yet." }));
  };

  UI.cards.maillog = function (s) {
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/mailunfiled", text: "Tenant emails" })),
      s.configured
        ? h("div", { class: "stats" }, A.stat(s.unfiled, "waiting to be filed", s.unfiled > 0))
        : h("p", { class: "small muted", text: "Outlook logging is not set up." }),
      s.configured ? h("p", { class: "small muted", text: (s.lastRun ? "Last checked " + A.when(s.lastRun) + "." : "Not run yet.") + (s.lastError ? " The last run failed." : "") }) : null);
  };

  // ------------------------------------------------------------------------
  // Tenant portal page
  // ------------------------------------------------------------------------

  function statusLine(d) {
    var items = [];
    items.push(d.emailConfigured ? "Sign-in links are sent by email." : "Email is not set up (RESEND_API_KEY), so no sign-in links can be sent.");
    items.push(d.inviteOnly ? "Only invited addresses can sign in." : "A current tenancy's own email can sign in without an invitation; invite anyone else.");
    items.push(d.notify ? "New repairs and messages are emailed to " + d.notify + "." : "Set ESTATE_PORTAL_NOTIFY to be emailed when a tenant reports a repair or writes.");
    if (!d.paymentDetails) items.push("Set ESTATE_RENT_PAYMENT_DETAILS to show tenants how to pay.");
    return h("section", { class: d.emailConfigured ? "info-box" : "alert-box" },
      h("p", null, "Tenants sign in at ", h("a", { href: d.portalUrl, target: "_blank", rel: "noopener", text: d.portalUrl }), "."),
      h("ul", { class: "small" }, items.map(function (t) { return h("li", { text: t }); })));
  }

  function accessRow(a, reload, err) {
    var acts = h("div", { class: "row" });
    acts.style.cssText = "margin:0;gap:8px;justify-content:flex-end";
    function act(route, confirmText, done) {
      return function (e) {
        if (confirmText && !window.confirm(confirmText)) return;
        e.target.disabled = true;
        A.api("POST", route, null, { id: a.id, tenancy: a.tenancy, email: a.email }).then(function (r) {
          A.toast(done(r));
          reload();
        }).catch(function (x) { A.setError(err, x.message); e.target.disabled = false; });
      };
    }
    if (canEdit()) {
      if (a.revoked) {
        acts.appendChild(h("button", { type: "button", class: "secondary", text: "Restore", onclick: act("portalrestore", null, function () { return "Access restored."; }) }));
      } else {
        acts.appendChild(h("button", { type: "button", class: "secondary", text: a.lastSignIn ? "Send link" : "Invite again", onclick: act("portalinvite", null, function (r) { return r.sent ? "Link sent to " + a.email + "." : r.reason; }) }));
        if (a.signedIn) acts.appendChild(h("button", { type: "button", class: "link", text: "Sign out", onclick: act("portalsignout", "Sign " + a.email + " out of the portal on every device?", function (r) { return r.signedOut + " session" + (r.signedOut === 1 ? "" : "s") + " ended."; }) }));
        acts.appendChild(h("button", { type: "button", class: "link", text: "Stop access", onclick: act("portalrevoke", "Stop " + a.email + " using the portal for this tenancy? They are signed out at once.", function () { return "Access stopped."; }) }));
      }
    }
    var state = a.revoked ? h("span", { class: "pill cancelled", text: "Stopped" })
      : !a.tenancyLive ? h("span", { class: "pill cancelled", text: "Tenancy ended" })
        : a.lastSignIn ? h("span", { class: "pill good", text: "Active" })
          : h("span", { class: "pill requested", text: a.invitedAt ? "Invited" : "Not signed in" });
    return h("tr", null,
      h("td", null, h("a", { href: "#/reg/tenancies/" + a.tenancy, text: a.property || a.tenancy }), h("div", { class: "small muted", text: a.tenant || "" })),
      h("td", null, a.email, a.name && a.name !== a.tenant ? h("div", { class: "small muted", text: a.name }) : null),
      h("td", null, state),
      h("td", { class: "small", text: a.lastSignIn ? A.when(a.lastSignIn) : "Never" }),
      h("td", { class: "small", text: a.invitedAt ? A.date(a.invitedAt.slice(0, 10)) : "-" }),
      h("td", null, acts));
  }

  function inviteForm(d, reload) {
    var err = A.errorLine();
    var options = [["", "Choose a tenancy"]].concat(d.tenancies.map(function (t) {
      return [t.id, (t.property || t.id) + ", " + t.tenant + (t.invited ? " (has access)" : "")];
    }));
    var tenancy = A.select("tenancy", options, "");
    var email = h("input", { name: "email", type: "email", placeholder: "Leave blank to use the tenancy's email", autocomplete: "off" });
    tenancy.addEventListener("change", function () {
      var t = d.tenancies.filter(function (x) { return x.id === tenancy.value; })[0];
      email.placeholder = t && t.tenantEmail ? t.tenantEmail : "No email on the tenancy: type one";
    });
    var form = h("form", { class: "row" },
      A.field("Tenancy", tenancy),
      A.field("Email", email),
      h("button", { type: "submit", text: "Send invitation" }));
    A.submitter(form, err, function () {
      if (!tenancy.value) throw new Error("Choose a tenancy.");
      return A.api("POST", "portalinvite", null, { tenancy: tenancy.value, email: email.value.trim() || undefined }).then(function (r) {
        A.toast(r.sent ? "Invitation sent to " + r.record.email + "." : r.reason);
        reload();
      });
    });
    return h("section", { class: "panel" }, h("h2", { text: "Invite a tenant" }),
      h("p", { class: "small muted", text: "The tenant gets an email with a link that signs them in. It works once, for 30 minutes; after that they can ask for a new one from the sign-in page." }),
      form, err);
  }

  function portalPage() {
    A.show(h("h1", { text: "Tenant portal" }), h("p", { class: "muted", text: "Loading…" }));
    function reload() { portalPage(); }
    A.api("GET", "portaladmin").then(function (d) {
      var err = A.errorLine();
      var filter = h("input", { type: "search", placeholder: "Find a tenant, property or email" });
      var body = h("tbody");
      function draw() {
        var needle = filter.value.trim().toLowerCase();
        body.textContent = "";
        d.access.filter(function (a) {
          return !needle || [a.email, a.tenant, a.property, a.name].join(" ").toLowerCase().indexOf(needle) >= 0;
        }).forEach(function (a) { body.appendChild(accessRow(a, reload, err)); });
        if (!body.children.length) body.appendChild(h("tr", null, h("td", { colspan: "6", class: "muted", text: d.access.length ? "No match." : "No one has used or been invited to the portal yet." })));
      }
      filter.addEventListener("input", draw);
      draw();
      var signedIn = d.access.filter(function (a) { return a.lastSignIn && !a.revoked; }).length;
      var withAccess = {};
      d.access.forEach(function (a) { if (!a.revoked) withAccess[a.tenancy] = true; });
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Tenant portal" }), h("a", { href: d.portalUrl, target: "_blank", rel: "noopener", text: "Open the portal" })),
        h("p", { class: "muted", text: "Tenants report repairs, follow their requests and messages, download their certificates and see their rent statement. Everything they send lands in Cases and Communications." }),
        statusLine(d),
        h("div", { class: "stats" },
          A.stat(Object.keys(withAccess).length, "tenancies with access"),
          A.stat(signedIn, "addresses that have signed in"),
          A.stat(d.tenancies.filter(function (t) { return !t.invited; }).length, "current tenancies not yet invited")),
        canEdit() ? inviteForm(d, reload) : null,
        h("section", { class: "panel" },
          h("div", { class: "bar" }, h("h2", { text: "Who has access" }), filter),
          err,
          h("div", { class: "table-wrap" }, h("table", null,
            h("thead", null, h("tr", null, ["Home", "Email", "Status", "Last signed in", "Invited", ""].map(function (t) { return h("th", { text: t }); }))),
            body))));
    }).catch(function (e) { A.show(h("h1", { text: "Tenant portal" }), h("p", { class: "error", text: e.message })); });
  }

  // ------------------------------------------------------------------------
  // Tenancy record panel
  // ------------------------------------------------------------------------

  UI.recordPanels.push(function (r, rec) {
    if (r.name !== "tenancies") return null;
    var box = h("section", { class: "panel" }, h("h3", { text: "Tenant portal" }), h("p", { class: "small muted", text: "Loading…" }));
    function load() {
      A.api("GET", "portaltenancy", { tenancy: rec.id }).then(function (d) {
        var err = A.errorLine();
        box.textContent = "";
        box.appendChild(h("h3", { text: "Tenant portal" }));
        var active = d.access.filter(function (a) { return !a.revoked; });
        if (!d.live) box.appendChild(h("p", { class: "small muted", text: "This tenancy has ended, so no one can sign in for it." }));
        else if (active.length) {
          box.appendChild(h("ul", { class: "small" }, active.map(function (a) {
            return h("li", null, a.email + ": " + (a.lastSignIn ? "last signed in " + A.when(a.lastSignIn) : a.invitedAt ? "invited " + A.date(a.invitedAt.slice(0, 10)) + ", not signed in yet" : "not signed in yet"));
          })));
        } else {
          box.appendChild(h("p", { class: "small muted", text: d.tenantEmail && !d.inviteOnly ? "The tenant can sign in with " + d.tenantEmail + ". Send an invitation so they know the portal is there." : "No one has access yet." }));
        }
        if (d.live && canEdit()) {
          box.appendChild(h("p", null, h("button", { type: "button", class: "secondary", text: "Invite to tenant portal", onclick: function (e) {
            var to = d.tenantEmail || window.prompt("The tenant's email address:");
            if (!to) return;
            e.target.disabled = true;
            A.api("POST", "portalinvite", null, { tenancy: rec.id, email: to }).then(function (x) {
              A.toast(x.sent ? "Invitation sent to " + x.record.email + "." : x.reason);
              load();
            }).catch(function (x) { A.setError(err, x.message); e.target.disabled = false; });
          } }), " ", h("a", { href: "#/portal", class: "small", text: "All portal access" })));
        }
        box.appendChild(err);
      }).catch(function () { box.hidden = true; });
    }
    load();
    return box;
  });

  // ------------------------------------------------------------------------
  // Unfiled emails page
  // ------------------------------------------------------------------------

  function emailCard(x, reload) {
    var err = A.errorLine();
    var open = x.cases.filter(function (c) { return c.open; });
    var choose = A.select("case", [["", x.cases.length ? "Choose a case" : "No cases for this tenancy"]].concat(x.cases.map(function (c) {
      return [c.id, c.title + " (" + (c.open ? "open" : "closed") + ", " + c.id + ")"];
    })), open.length === 1 ? open[0].id : "");
    var preview = h("pre", { text: x.body || "" });
    preview.style.cssText = "white-space:pre-wrap;font:13.5px/1.6 var(--sans);margin:12px 0;max-height:220px;overflow:auto;padding:12px 16px;background:var(--hover);border-left:2px solid var(--line-strong)";
    var actions = h("div", { class: "row" });
    actions.style.cssText = "margin:0";
    if (canEdit()) {
      actions.appendChild(A.field("File on case", choose));
      actions.appendChild(h("button", { type: "button", text: "File", onclick: function (e) {
        if (!choose.value) return A.setError(err, "Choose a case.");
        e.target.disabled = true;
        A.api("POST", "mailfile", null, { id: x.id, case: choose.value }).then(function () { A.toast("Filed."); reload(); })
          .catch(function (m) { A.setError(err, m.message); e.target.disabled = false; });
      } }));
      actions.appendChild(h("a", { class: "button secondary", href: "#/caseopen/tenancy/" + encodeURIComponent(x.tenancy), text: "Open a new case" }));
      actions.appendChild(h("button", { type: "button", class: "link", text: "Ignore", onclick: function (e) {
        if (!window.confirm("Ignore this email? Its contact entry is archived, not deleted.")) return;
        e.target.disabled = true;
        A.api("POST", "mailignore", null, { id: x.id }).then(function () { A.toast("Ignored."); reload(); })
          .catch(function (m) { A.setError(err, m.message); e.target.disabled = false; });
      } }));
    }
    return h("section", { class: "panel" },
      h("div", { class: "bar" },
        h("div", null,
          h("h4", { text: x.subject || "(no subject)" }),
          h("p", { class: "small muted", text: (x.direction === "in" ? "From " : "To ") + x.counterpart + ", " + ukTime(x.at) })),
        h("span", { class: "pill " + (x.direction === "in" ? "requested" : "confirmed"), text: x.direction === "in" ? "In" : "Out" })),
      h("p", { class: "small" }, h("a", { href: "#/reg/tenancies/" + x.tenancy, text: (x.property || x.tenancy) + (x.tenant ? ", " + x.tenant : "") }),
        x.webLink ? [" · ", h("a", { href: x.webLink, target: "_blank", rel: "noopener", text: "Open in Outlook" })] : null,
        x.comms ? [" · ", h("a", { href: "#/reg/comms/" + x.comms, text: "Contact entry" })] : null),
      preview,
      actions,
      err);
  }

  function unfiledPage() {
    A.show(h("h1", { text: "Unfiled emails" }), h("p", { class: "muted", text: "Loading…" }));
    function reload() { unfiledPage(); }
    A.api("GET", "mailunfiled").then(function (d) {
      var s = d.status;
      var err = A.errorLine();
      var head = [];
      if (!s.configured) {
        head.push(h("section", { class: "info-box" },
          h("p", { text: "Outlook logging is not set up. It needs MAILLOG_MAILBOX (the shared office mailbox) and a Microsoft Entra app with the Graph application permission Mail.Read, limited to that mailbox by an application access policy. The SharePoint app can be reused." })));
      } else {
        var r = s.lastResult;
        head.push(h("div", { class: "bar" },
          h("p", { class: "small muted", text: "Copying from " + s.mailbox + ". " + (s.lastRun ? "Last checked " + A.when(s.lastRun) + (r && r.ran ? ": " + r.filed + " filed, " + r.unfiled + " unfiled." : ".") : "Not run yet.") }),
          canEdit() ? h("button", { type: "button", class: "secondary", text: "Check now", onclick: function (e) {
            e.target.disabled = true;
            A.api("POST", "mailsync").then(function (x) {
              A.toast(x.ran ? (x.filed + x.unfiled) + " new email" + (x.filed + x.unfiled === 1 ? "" : "s") + " logged." : x.reason);
              reload();
            }).catch(function (m) { A.setError(err, m.message); e.target.disabled = false; });
          } }) : null));
        if (r && r.error) head.push(h("section", { class: "alert-box" }, h("p", { text: "The last run failed: " + r.error })));
      }
      A.show(
        h("h1", { text: "Unfiled emails" }),
        h("p", { class: "muted", text: "Emails with a tenant that could not be put on a case by themselves: the tenant has no open case, or more than one. File each on the right case, or ignore it if it is not about the tenancy. Every email is already in the tenant's communications." }),
        head, err,
        d.items.length ? d.items.map(function (x) { return emailCard(x, reload); }) : h("section", { class: "panel" }, h("p", { class: "muted", text: "Nothing waiting." })));
    }).catch(function (e) { A.show(h("h1", { text: "Unfiled emails" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("portal", portalPage);
  A.page("mailunfiled", unfiledPage);
  UI.extraTabs.push(["#/portal", "Tenant portal", "portal"]);
  UI.extraTabs.push(["#/mailunfiled", "Unfiled emails", "mailunfiled"]);
  if (UI.keyGroups) {
    UI.keyGroups.portal = UI.keyGroups.portal || ["lettings"];
    UI.keyGroups.mailunfiled = UI.keyGroups.mailunfiled || ["lettings"];
  }
})();
