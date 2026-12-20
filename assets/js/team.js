// Team screen (#/team, #/team/invite, #/team/<id>) and the page that accepts
// an invitation (#/invite/<token>). Loaded after admin.js and the estate
// scripts; EstateAdmin.page("team") takes over from admin.js. Every piece of
// text from a record is set with textContent, never as HTML.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  if (!A) return;
  var h = A.h;

  function api(method, route, params, payload) {
    return A.adminApi(method, route, params, payload);
  }

  // ------------------------------------------------------------------------
  // Reading a user, whichever shape the server sends
  // ------------------------------------------------------------------------

  // Only "view" and "edit" count; anything else is no access.
  function clean(perms) {
    var out = {};
    Object.keys(perms || {}).forEach(function (k) { if (perms[k] === "view" || perms[k] === "edit") out[k] = perms[k]; });
    return out;
  }
  function samePerms(a, b) {
    a = clean(a); b = clean(b);
    var ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every(function (k) { return a[k] === b[k]; });
  }
  // The ready-made role a set of permissions matches exactly, if any.
  function presetFor(perms, meta) {
    return meta.presets.filter(function (p) { return p.key !== "custom" && samePerms(p.permissions, perms); })[0] || null;
  }
  function isOwner(u) {
    return u.role === "owner";
  }
  function roleLabel(u, meta) {
    if (isOwner(u)) return "Owner";
    var p = presetFor(A.permissionsOf(u), meta);
    return p ? p.label : "Custom";
  }
  function statusOf(u) {
    return u.status || (u.active === false ? "switched-off" : "active");
  }
  function mfaOf(u) {
    return u.mfaEnabled !== undefined ? Boolean(u.mfaEnabled) : Boolean(u.mfaOn);
  }
  function flagsOf(u) {
    return Array.isArray(u.flags) ? u.flags : [];
  }
  function statusPill(u) {
    var st = statusOf(u);
    if (st === "invited") {
      return h("span", { class: "pill requested", text: u.inviteExpires ? "Invited until " + shortDate(u.inviteExpires) : "Invited" });
    }
    if (st === "switched-off") return h("span", { class: "pill cancelled", text: "Switched off" });
    return h("span", { class: "pill good", text: "Active" });
  }
  // Off is marked only where it matters: an active person when it is required.
  function twoStepPill(u, required) {
    if (mfaOf(u)) return h("span", { class: "pill good", text: "On" });
    required = required && statusOf(u) === "active";
    return h("span", { class: "pill" + (required ? " owed" : ""), text: "Off", title: required ? "Two-step sign-in is required for everyone" : null });
  }
  var FLAG_TEXT = { "inactive-90-days": "Not seen in 90 days", "never-signed-in": "Never signed in" };

  function shortDate(iso) {
    return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Europe/London" });
  }
  // "3 days ago", with the exact time on hover.
  function ago(iso) {
    var s = (Date.now() - new Date(iso).getTime()) / 1000;
    var m = s / 60, hr = m / 60, d = hr / 24;
    if (m < 2) return "Just now";
    if (hr < 1) return Math.round(m) + " minutes ago";
    if (d < 1) return Math.round(hr) + (Math.round(hr) === 1 ? " hour ago" : " hours ago");
    if (d < 2) return "Yesterday";
    if (d < 45) return Math.round(d) + " days ago";
    if (d < 365) return Math.round(d / 30) + " months ago";
    return Math.round(d / 365) === 1 ? "A year ago" : Math.round(d / 365) + " years ago";
  }
  function lastSignIn(u) {
    if (!u.lastSignIn) return h("span", { class: "muted", text: "Never" });
    return h("span", { title: A.when(u.lastSignIn), text: ago(u.lastSignIn) });
  }

  // In plain words: what someone with these permissions can do.
  function summaryWords(meta, role, perms) {
    if (role === "owner") return "Everything, including the team, activity, backups and security.";
    var edit = [], view = [];
    meta.groups.forEach(function (g) {
      if (perms[g.key] === "edit") edit.push(g.label.toLowerCase());
      else if (perms[g.key] === "view") view.push(g.label.toLowerCase());
    });
    if (!edit.length && !view.length) return "Nothing yet. Choose a role, or set each area below.";
    return (edit.length ? "They can see and change " + A.listWords(edit) + ". " : "") +
      (view.length ? "They can see " + A.listWords(view) + (edit.length ? " but not change it." : ", without changing anything.") : "") +
      " Nothing else.";
  }

  function back(text) {
    return h("p", { class: "small" }, h("a", { href: "#/team", text: text || "Team" }));
  }
  function failed(title, e) {
    A.show(back(), h("h1", { text: title }), h("p", { class: "error", text: e.message }));
  }
  function ownerOnly() {
    var me = A.me();
    if (me && me.role === "owner") return true;
    A.show(h("h1", { text: "Team" }), h("p", { class: "error", text: "Only an owner can manage the team." }));
    return false;
  }
  function loadUsers() {
    return api("GET", "users").then(function (r) { return r.users || []; });
  }
  function loadSecurity() {
    return api("GET", "security").catch(function () { return { requireMfa: false }; });
  }

  // ------------------------------------------------------------------------
  // Permission grid: one row per group, None / View / Edit
  // ------------------------------------------------------------------------

  var gridCount = 0;
  function permGrid(meta, perms, onChange) {
    var id = "g" + (++gridCount);
    var radios = {};
    var el = h("div", { class: "perm-grid", role: "group", "aria-label": "What they can do" }, meta.groups.map(function (g) {
      radios[g.key] = {};
      var seg = h("div", { class: "seg", role: "radiogroup", "aria-label": g.label }, ["none", "view", "edit"].map(function (lv) {
        var input = h("input", { type: "radio", name: id + "-" + g.key, value: lv, checked: (perms[g.key] || "none") === lv, onchange: function () { if (onChange) onChange(); } });
        radios[g.key][lv] = input;
        return h("label", null, input, lv === "none" ? "None" : lv === "view" ? "View" : "Edit");
      }));
      return h("div", { class: "perm-row" },
        h("div", { class: "perm-row__text" }, h("b", { text: g.label }), g.description ? h("span", { text: g.description }) : null),
        seg);
    }));
    return {
      el: el,
      read: function () {
        var out = {};
        meta.groups.forEach(function (g) {
          ["view", "edit"].forEach(function (lv) { if (radios[g.key][lv].checked) out[g.key] = lv; });
        });
        return out;
      },
      set: function (p) {
        meta.groups.forEach(function (g) { radios[g.key][(p || {})[g.key] || "none"].checked = true; });
      },
      // Owners have everything, so the grid shows all Edit and stands still.
      owner: function (on) {
        el.classList.toggle("is-owner", on);
        meta.groups.forEach(function (g) {
          ["none", "view", "edit"].forEach(function (lv) { radios[g.key][lv].disabled = on; });
        });
      },
    };
  }
  function allEdit(meta) {
    var out = {};
    meta.groups.forEach(function (g) { out[g.key] = "edit"; });
    return out;
  }
  function presetOptions(meta) {
    return meta.presets.map(function (p) { return [p.key, p.label]; });
  }

  // An invitation link to pass on by hand, with a Copy button.
  function linkBox(link, expires) {
    var input = h("input", { value: link, readonly: true, "aria-label": "Invitation link" });
    return h("div", { class: "info-box" },
      h("p", { text: "Email is not set up, so the invitation was not sent. Copy this link and send it to them privately, for example by text. It works once" + (expires ? ", until " + A.when(expires) : "") + "." }),
      h("div", { class: "copy-line" }, input, h("button", { type: "button", class: "secondary", text: "Copy link", onclick: function () {
        var done = function () { A.toast("Link copied."); };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(link).then(done).catch(function () { input.select(); });
        } else {
          input.select();
          try { document.execCommand("copy"); done(); } catch (e) { /* selected for the person to copy */ }
        }
      } })));
  }

  // ------------------------------------------------------------------------
  // Team list
  // ------------------------------------------------------------------------

  function teamList() {
    A.show(h("h1", { text: "Team" }), h("p", { class: "muted", text: "Loading…" }));
    Promise.all([loadUsers(), A.permissionsMeta(), loadSecurity()]).then(function (got) {
      var users = got[0], meta = got[1], sec = got[2];
      var count = function (fn) { return users.filter(fn).length; };
      var active = count(function (u) { return statusOf(u) === "active"; });
      var invited = count(function (u) { return statusOf(u) === "invited"; });
      var off = count(function (u) { return statusOf(u) === "switched-off"; });
      var noMfa = count(function (u) { return statusOf(u) === "active" && !mfaOf(u); });
      var idle = count(function (u) { return flagsOf(u).indexOf("inactive-90-days") !== -1; });
      var summary = [active + " active", invited + " invited", off + " switched off"].join(", ") + ". " +
        noMfa + " without two-step sign-in, " + idle + " not seen in 90 days.";

      var rows = users.map(function (u) {
        var open = function () { location.hash = "#/team/" + encodeURIComponent(u.id); };
        var flags = flagsOf(u).filter(function (f) { return FLAG_TEXT[f]; }).map(function (f) { return h("span", { class: "pill", text: FLAG_TEXT[f] }); });
        return h("tr", { class: "click" + (statusOf(u) === "switched-off" ? " muted" : ""), onclick: open },
          h("td", null, h("div", { text: u.name }), h("div", { class: "small muted", text: u.email })),
          h("td", { text: roleLabel(u, meta) }),
          h("td", null, statusPill(u)),
          h("td", null, twoStepPill(u, sec.requireMfa)),
          h("td", null, lastSignIn(u)),
          h("td", null, flags.length ? flags.reduce(function (acc, f) { if (acc.length) acc.push(" "); acc.push(f); return acc; }, []) : null),
          h("td", { class: "num" }, h("a", { href: "#/team/" + encodeURIComponent(u.id), text: "Open", onclick: function (e) { e.stopPropagation(); } })));
      });

      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Team" }), h("div", null, h("a", { class: "button", href: "#/team/invite", text: "Invite someone" }))),
        h("p", { class: "muted", text: summary }),
        h("div", { class: "table-wrap" }, h("table", null,
          h("thead", null, h("tr", null, ["Person", "Role", "Status", "Two-step", "Last sign-in", "", ""].map(function (t) { return h("th", { text: t }); }))),
          h("tbody", null, rows.length ? rows : h("tr", null, h("td", { colspan: "7", class: "empty", text: "Nobody yet. Invite someone to give them their own sign-in." }))))),
        h("p", { class: "small muted", text: "Each person signs in with their own email and password and sees only what their role allows. Changing someone's access, or switching them off, signs them out at once." }),
        h("br"), A.securityPanel());
    }).catch(function (e) { failed("Team", e); });
  }

  // ------------------------------------------------------------------------
  // One person
  // ------------------------------------------------------------------------

  function personPage(id) {
    A.show(back(), h("h1", { text: "Team" }), h("p", { class: "muted", text: "Loading…" }));
    Promise.all([loadUsers(), A.permissionsMeta(), loadSecurity()]).then(function (got) {
      var u = got[0].filter(function (x) { return String(x.id) === id; })[0];
      var meta = got[1], sec = got[2];
      if (!u) return A.show(back(), h("h1", { text: "Not found" }), h("p", { class: "muted", text: "Nobody on the team has that link. They may have been removed." }));
      var st = statusOf(u);
      var me = A.me();
      var self = me && String(me.id) === String(u.id);

      var facts = h("dl", { class: "facts" },
        h("dt", { text: "Status" }), h("dd", null, statusPill(u)),
        h("dt", { text: "Two-step" }), h("dd", null, twoStepPill(u, sec.requireMfa)),
        h("dt", { text: "Last sign-in" }), h("dd", null, u.lastSignIn ? [ago(u.lastSignIn), h("span", { class: "muted", text: ", " + A.when(u.lastSignIn) })] : h("span", { class: "muted", text: "Never" })),
        u.createdAt ? [h("dt", { text: "Added" }), h("dd", { text: A.date(u.createdAt) })] : null);

      if (u.fromEnv) {
        return A.show(back(), h("h1", { text: u.name }), h("p", { class: "muted", text: u.email }),
          h("p", { class: "info-box", text: "The main owner is set in Vercel and always has everything. Their password and email are changed there, not here." }),
          h("div", { class: "panel" }, h("h3", { text: "Sign-in" }), facts));
      }

      // Access: role, a ready-made starting point, and the grid.
      var perms = clean(A.permissionsOf(u));
      var roleSel = A.select("role", [["member", "Member"], ["owner", "Owner"]], isOwner(u) ? "owner" : "member");
      var start = presetFor(perms, meta);
      var presetSel = A.select("preset", presetOptions(meta), start ? start.key : "custom");
      var words = h("p", { class: "small muted" });
      var grid = permGrid(meta, isOwner(u) ? allEdit(meta) : perms, function () {
        var p = presetFor(grid.read(), meta);
        presetSel.value = p ? p.key : "custom";
        words.textContent = summaryWords(meta, roleSel.value, grid.read());
      });
      var memberPerms = perms;
      function syncOwner() {
        var owner = roleSel.value === "owner";
        if (owner) { memberPerms = grid.read(); grid.set(allEdit(meta)); } else if (grid.el.classList.contains("is-owner")) { grid.set(memberPerms); }
        grid.owner(owner);
        presetSel.disabled = owner;
        words.textContent = summaryWords(meta, roleSel.value, grid.read());
      }
      roleSel.addEventListener("change", syncOwner);
      presetSel.addEventListener("change", function () {
        var p = meta.presets.filter(function (x) { return x.key === presetSel.value; })[0];
        if (p && p.key !== "custom") grid.set(p.permissions);
        words.textContent = summaryWords(meta, roleSel.value, grid.read());
      });
      grid.owner(isOwner(u));
      presetSel.disabled = isOwner(u);
      words.textContent = summaryWords(meta, roleSel.value, grid.read());

      var err = A.errorLine();
      var nameIn = h("input", { name: "name", value: u.name, required: true });
      var form = h("form", { class: "panel" }, h("h3", { text: "Access" }),
        h("div", { class: "grid" }, A.field("Name", nameIn), A.field("Email", h("input", { value: u.email, readonly: true })),
          A.field("Role", roleSel), A.field("Start from a role", presetSel)),
        grid.el, words,
        h("div", { class: "row", style: "align-items: center; margin-bottom: 0" }, h("button", { type: "submit", text: "Save" }), h("span", { class: "small muted", text: "Saving signs them out at once, so their new access takes effect straight away." })),
        err);
      A.submitter(form, err, function () {
        var role = roleSel.value;
        var p = role === "owner" ? {} : grid.read();
        return api("PATCH", "user", { id: u.id }, { name: nameIn.value, role: role, permissions: p }).then(function () {
          A.toast("Saved. " + u.name + " is signed out.");
          personPage(id);
        });
      });

      // Sign-in: switch off or on, passwords and two-step.
      var signErr = A.errorLine();
      var signIn = h("div", { class: "panel" }, h("h3", { text: "Sign-in" }), facts, h("br"),
        h("div", { class: "row" },
          st !== "invited" ? h("button", { type: "button", class: st === "switched-off" ? "secondary" : "danger", text: st === "switched-off" ? "Switch on" : "Switch off", disabled: self, onclick: function () {
            var on = st === "switched-off";
            if (!on && !confirm("Switch off " + u.name + "? They are signed out and cannot sign in until switched on again.")) return;
            api("PATCH", "user", { id: u.id }, { active: on }).then(function () { A.toast(on ? "Switched on." : "Switched off."); personPage(id); }).catch(function (e) { A.setError(signErr, e.message); });
          } }) : null,
          st !== "invited" ? h("button", { type: "button", class: "secondary", text: "Reset password", onclick: function () {
            var pw = prompt("New password for " + u.email + " (10 or more characters). Tell them it, and ask them to change it under their name.");
            if (pw) api("PATCH", "user", { id: u.id }, { password: pw }).then(function () { A.toast("Password reset."); }).catch(function (e) { A.setError(signErr, e.message); });
          } }) : null,
          mfaOf(u) ? h("button", { type: "button", class: "secondary", text: "Reset two-step", onclick: function () {
            if (!confirm("Reset two-step sign-in for " + u.email + "? They are signed out and set it up again with a new key.")) return;
            api("POST", "mfareset", { id: u.id }).then(function () { A.toast("Two-step reset."); personPage(id); }).catch(function (e) { A.setError(signErr, e.message); });
          } }) : null),
        self ? h("p", { class: "small muted", text: "You cannot switch yourself off." }) : null,
        signErr);

      // Invitation: resend, copy or revoke while it has not been accepted.
      var invite = null;
      if (st === "invited") {
        var invErr = A.errorLine();
        var linkHolder = h("div");
        invite = h("div", { class: "panel" }, h("h3", { text: "Invitation" }),
          h("p", { text: (u.invitedAt ? "Invited " + A.date(u.invitedAt) + ". " : "") + (u.inviteExpires ? "The link works until " + A.when(u.inviteExpires) + "." : "They have not accepted yet.") }),
          linkHolder,
          h("div", { class: "row" },
            h("button", { type: "button", class: "secondary", text: "Resend invitation", onclick: function () {
              A.setError(invErr, "");
              api("POST", "inviteresend", null, { id: u.id }).then(function (r) {
                linkHolder.textContent = "";
                if (r.link) A.append(linkHolder, linkBox(r.link, r.expires));
                A.toast(r.emailed ? "Invitation sent again. The old link no longer works." : "New link made. The old one no longer works.");
              }).catch(function (e) { A.setError(invErr, e.message); });
            } }),
            h("button", { type: "button", class: "danger", text: "Revoke invitation", onclick: function () {
              if (!confirm("Revoke the invitation for " + u.email + "? The link stops working and they are taken off the team.")) return;
              api("POST", "inviterevoke", null, { id: u.id }).then(function () { A.toast("Invitation revoked."); location.hash = "#/team"; }).catch(function (e) { A.setError(invErr, e.message); });
            } })),
          invErr);
      }

      A.show(back(),
        h("div", { class: "bar" }, h("h1", { text: u.name }), h("span", { class: "muted", text: roleLabel(u, meta) })),
        h("p", { class: "muted", text: u.email }),
        invite, form, signIn);
    }).catch(function (e) { failed("Team", e); });
  }

  // ------------------------------------------------------------------------
  // Invite someone
  // ------------------------------------------------------------------------

  function inviteForm() {
    A.show(back(), h("h1", { text: "Invite someone" }), h("p", { class: "muted", text: "Loading…" }));
    A.permissionsMeta().then(function (meta) {
      var roleSel = A.select("preset", [["", "Choose a role"]].concat(presetOptions(meta), [["owner", "Owner, everything"]]), "");
      roleSel.required = true;
      var words = h("p", { class: "info-box" });
      var grid = permGrid(meta, {}, function () {
        if (roleSel.value !== "owner") {
          var p = presetFor(grid.read(), meta);
          roleSel.value = p ? p.key : "custom";
        }
        update();
      });
      function update() {
        grid.owner(roleSel.value === "owner");
        words.textContent = summaryWords(meta, roleSel.value === "owner" ? "owner" : "member", grid.read());
      }
      roleSel.addEventListener("change", function () {
        if (roleSel.value === "owner") grid.set(allEdit(meta));
        else {
          var p = meta.presets.filter(function (x) { return x.key === roleSel.value; })[0];
          if (p && p.key !== "custom") grid.set(p.permissions);
          else if (grid.el.classList.contains("is-owner")) grid.set({});
        }
        update();
      });
      update();

      var err = A.errorLine();
      var pw = h("input", { type: "password", name: "password", minlength: 10, autocomplete: "new-password" });
      var form = h("form", { class: "panel" },
        h("div", { class: "grid" },
          A.field("Name", h("input", { name: "name", required: true, autocomplete: "off" })),
          A.field("Email", h("input", { type: "email", name: "email", required: true, autocomplete: "off" })),
          A.field("Role", roleSel)),
        h("h3", { text: "What they can do", style: "margin-top: 32px" }), grid.el, words,
        h("details", null, h("summary", { class: "small muted", text: "Set a first password instead of sending an invitation" }), h("br"),
          A.field("First password (10 or more characters)", pw),
          h("p", { class: "small muted", text: "Leave empty to email an invitation, so they choose their own." })),
        h("br"), h("button", { type: "submit", text: "Send invitation" }), err);
      A.submitter(form, err, function () {
        var el = form.elements;
        if (!roleSel.value) throw new Error("Choose a role. Pick Custom to set each area yourself.");
        var role = roleSel.value === "owner" ? "owner" : "member";
        var perms = role === "owner" ? {} : grid.read();
        if (role === "member" && !Object.keys(perms).length) throw new Error("Give them at least one area to view or edit.");
        var body = { name: el.name.value.trim(), email: el.email.value.trim(), role: role, permissions: perms };
        if (pw.value) {
          body.password = pw.value;
          return api("POST", "users", null, body).then(function () { A.toast("Added. Tell them their first password."); location.hash = "#/team"; });
        }
        return api("POST", "invite", null, body).then(function (r) { invited(body, r); });
      });
      A.show(back(),
        h("h1", { text: "Invite someone" }),
        h("p", { class: "muted", text: "They get an email with a link to choose their own password. The link works once, for 72 hours." }),
        form);
    }).catch(function (e) { failed("Invite someone", e); });
  }

  function invited(body, r) {
    var expires = r.expires || (r.user && r.user.inviteExpires);
    A.show(back(),
      h("h1", { text: r.emailed ? "Invitation sent" : "Invitation ready" }),
      h("p", { class: "muted", text: r.emailed
        ? body.name + " has an email at " + body.email + " with a link to join. It works once" + (expires ? ", until " + A.when(expires) : "") + "."
        : body.name + " has been added as invited." }),
      r.link ? linkBox(r.link, expires) : null,
      h("div", { class: "row" },
        h("a", { class: "button", href: "#/team", text: "Back to the team" }),
        h("a", { class: "button secondary", href: r.user && r.user.id ? "#/team/" + encodeURIComponent(r.user.id) : "#/team", text: "Open " + body.name })));
  }

  A.page("team", function (parts) {
    if (!ownerOnly()) return;
    var sub = parts[0] ? decodeURIComponent(parts[0]) : "";
    if (!sub) return teamList();
    if (sub === "invite") return inviteForm();
    return personPage(sub);
  });

  // ------------------------------------------------------------------------
  // Accepting an invitation (no session needed)
  // ------------------------------------------------------------------------

  function invitePage(parts) {
    var token = decodeURIComponent(parts[0] || "");
    A.show(A.loginBox(h("h1", { text: "Welcome" }), h("p", { class: "muted", text: "Checking your invitation…" })));
    api("GET", "inviteinfo", { token: token }).then(function (info) {
      var err = A.errorLine();
      var form = h("form", null,
        A.field("Email", h("input", { type: "email", name: "email", value: info.email, autocomplete: "username", readonly: true })),
        A.field("Choose a password (10 or more characters)", h("input", { type: "password", name: "password", autocomplete: "new-password", required: true, minlength: 10 })),
        A.field("The same again", h("input", { type: "password", name: "again", autocomplete: "new-password", required: true, minlength: 10 })),
        h("button", { type: "submit", text: "Accept and sign in" }), err);
      A.submitter(form, err, function () {
        if (form.elements.password.value !== form.elements.again.value) throw new Error("The two passwords are not the same.");
        return api("POST", "inviteaccept", null, { token: token, password: form.elements.password.value }).then(function (r) {
          var user = r.user;
          if (r.mustSetUpTwoStep && user) user.mfaSetupRequired = true;
          A.signedIn(user);
          // Takes the token out of the address bar and history.
          history.replaceState(null, "", location.pathname + "#/");
          A.toast("Welcome. Your password is set.");
          A.render();
        });
      });
      A.show(A.loginBox(
        h("h1", { text: "Welcome, " + String(info.name || "").split(" ")[0] }),
        h("p", { class: "muted", text: "You have been invited to the estate office. Choose a password to finish.", style: "margin-bottom: 28px" }),
        form,
        info.twoStepRequired ? h("p", { class: "small muted", text: "Next you will set up two-step sign-in with an authenticator app on your phone." }) : null));
      form.elements.password.focus();
    }).catch(function (e) {
      var gone = e.status === 404 || e.status === 410;
      A.show(A.loginBox(
        h("h1", { text: gone ? "This link no longer works" : "Something went wrong" }),
        h("p", { text: gone ? "The invitation has expired or has already been used." : e.message }),
        h("p", { class: "muted", text: "Please ask the estate office for a new invitation." }),
        h("p", { class: "small" }, h("a", { href: "#/", text: "Go to sign in", onclick: function (ev) { ev.preventDefault(); history.replaceState(null, "", location.pathname + "#/"); A.render(); } }))));
    });
  }

  A.page("invite", invitePage);
})();
