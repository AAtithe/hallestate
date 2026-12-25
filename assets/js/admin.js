// Estate backend at /admin/. Talks only to /api/admin. Every piece of text from
// a record is set with textContent, never as HTML.
(function () {
  "use strict";

  var main = document.querySelector("[data-main]");
  var nav = document.querySelector("[data-nav]");
  var userBox = document.querySelector("[data-user]");
  var toastEl = document.querySelector("[data-toast]");
  var me = null;
  var ready = {};

  var BUSINESS = {
    halecat: { name: "Halecat House", kind: "booking", path: "bookings", plural: "Bookings" },
    woodlands: { name: "Witherslack Woodlands", kind: "firewood", path: "firewood", plural: "Firewood orders" },
    orchards: { name: "Witherslack Orchards", kind: "shop", path: "shop", plural: "Shop orders" },
  };
  var KIND = {
    booking: { business: "halecat", path: "bookings", statuses: ["requested", "confirmed", "declined", "cancelled"] },
    firewood: { business: "woodlands", path: "firewood", statuses: ["new", "scheduled", "delivered", "cancelled"] },
    shop: { business: "orchards", path: "shop", statuses: ["new", "packed", "fulfilled", "cancelled", "refunded"] },
  };
  var METHODS = [["card", "Card"], ["bacs", "BACS"], ["cash", "Cash"], ["cheque", "Cheque"], ["stripe", "Stripe"], ["other", "Other"]];

  // ------------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------------

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === "text") el.textContent = v;
        else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
        else if (k === "value") el.value = v;
        else if (k === "checked") el.checked = Boolean(v);
        // The page's security policy blocks inline style attributes, but
        // styles set through the DOM are allowed, so "style" goes that way.
        else if (k === "style") el.style.cssText = v;
        else el.setAttribute(k, v === true ? "" : v);
      });
    }
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }
  function append(el, child) {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) return child.forEach(function (c) { append(el, c); });
    el.appendChild(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
  }
  function show() {
    main.textContent = "";
    for (var i = 0; i < arguments.length; i++) append(main, arguments[i]);
    window.scrollTo(0, 0);
  }
  function toast(text) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimeout(toast.t);
    toast.t = setTimeout(function () { toastEl.hidden = true; }, 3500);
  }
  function money(p) {
    if (p === null || p === undefined) return "-";
    var neg = p < 0;
    var s = (Math.abs(p) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return (neg ? "-£" : "£") + s;
  }
  function toPence(value) {
    var v = String(value || "").replace(/[£,\s]/g, "");
    if (v === "") return null;
    var n = Number(v);
    return isFinite(n) ? Math.round(n * 100) : NaN;
  }
  function pounds(p) {
    return p === null || p === undefined ? "" : (p / 100).toFixed(2);
  }
  function date(iso) {
    if (!iso) return "-";
    return new Date(iso.length === 10 ? iso + "T12:00:00Z" : iso).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "Europe/London" });
  }
  function when(iso) {
    return new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
  }
  function todayIso() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
  }
  function methodName(m) {
    var found = METHODS.filter(function (x) { return x[0] === m; })[0];
    return found ? found[1] : m;
  }
  function cap(s) {
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  }
  function pill(status) {
    return h("span", { class: "pill " + status, text: cap(status) });
  }
  // Permission groups: what a person can view or edit. The session user
  // carries `permissions` ({ group: "view" | "edit" }); people saved before
  // groups existed carry `businesses` instead, mapped the same way the server
  // maps them so the menus agree with what the server allows.
  var BUSINESS_GROUPS = ["bookings", "firewood", "shop"];
  var ESTATE_GROUPS = ["lettings", "maintenance", "compliance", "land", "grants", "finance", "governance"];
  var AREA_GROUPS = { halecat: ["bookings"], woodlands: ["firewood"], orchards: ["shop"], estate: ESTATE_GROUPS, people: ["people"] };
  function permissionsOf(u) {
    if (!u) return {};
    if (u.permissions && typeof u.permissions === "object") return u.permissions;
    var out = {};
    (u.businesses || []).forEach(function (b) { (AREA_GROUPS[b] || []).forEach(function (g) { out[g] = "edit"; }); });
    return out;
  }
  function isOwner() {
    return Boolean(me && me.role === "owner");
  }
  function can(group, level) {
    if (!me) return false;
    if (isOwner()) return true;
    var p = permissionsOf(me)[group];
    if (p !== "view" && p !== "edit") return false;
    return level === "edit" ? p === "edit" : true;
  }
  function canAny(groups, level) {
    return groups.some(function (g) { return can(g, level); });
  }
  // Older callers ask by business area ("halecat", "estate", "people").
  function canSee(b) {
    if (!me) return false;
    if (isOwner()) return true;
    return AREA_GROUPS[b] ? canAny(AREA_GROUPS[b]) : false;
  }
  // The groups, levels and ready-made roles. Asked once; if the server does
  // not answer the route yet, the list below stands in.
  var FALLBACK_META = {
    groups: [
      { key: "bookings", label: "Bookings", description: "Halecat House bookings and its website settings." },
      { key: "firewood", label: "Firewood", description: "Woodlands firewood orders and settings." },
      { key: "shop", label: "Shop", description: "Orchards shop orders and settings." },
      { key: "lettings", label: "Lettings", description: "Properties, tenancies, rent reviews, leases, tenant cases and letters." },
      { key: "maintenance", label: "Maintenance", description: "Repairs, inspections and planned maintenance." },
      { key: "compliance", label: "Compliance", description: "Certificates, obligations and insurance." },
      { key: "land", label: "Land", description: "Land parcels and the map." },
      { key: "grants", label: "Grants", description: "Grants, grant payments and evidence." },
      { key: "finance", label: "Finance", description: "Rent received, Xero, takings, customers and exports." },
      { key: "governance", label: "Governance", description: "Risks, decisions and the board pack." },
      { key: "people", label: "People", description: "Staff and tickets." },
    ],
    levels: ["none", "view", "edit"],
    presets: [
      { key: "estate-manager", label: "Estate manager", permissions: { lettings: "edit", maintenance: "edit", compliance: "edit", land: "edit", grants: "edit", finance: "edit", governance: "edit", people: "view" } },
      { key: "lettings", label: "Lettings", permissions: { lettings: "edit", maintenance: "edit", compliance: "view", finance: "view" } },
      { key: "maintenance", label: "Maintenance", permissions: { maintenance: "edit", lettings: "view", compliance: "view" } },
      { key: "grants-officer", label: "Grants officer", permissions: { grants: "edit", land: "edit", compliance: "view", governance: "view" } },
      { key: "woodyard", label: "Woodyard", permissions: { firewood: "edit", maintenance: "view", land: "view" } },
      { key: "halecat", label: "Halecat House", permissions: { bookings: "edit", maintenance: "view" } },
      { key: "orchards", label: "Orchards", permissions: { shop: "edit" } },
      { key: "accountant", label: "Accountant", permissions: { finance: "view", lettings: "view", grants: "view", bookings: "view", firewood: "view", shop: "view", governance: "view" } },
      { key: "board", label: "Board", permissions: { bookings: "view", firewood: "view", shop: "view", lettings: "view", maintenance: "view", compliance: "view", land: "view", grants: "view", finance: "view", governance: "view" } },
      { key: "hr", label: "HR", permissions: { people: "edit" } },
      { key: "custom", label: "Custom", permissions: {} },
    ],
  };
  var metaPromise = null;
  function permissionsMeta() {
    if (!metaPromise) {
      metaPromise = api("GET", "permissions").then(function (m) {
        return m && m.groups && m.groups.length ? m : FALLBACK_META;
      }).catch(function () { metaPromise = null; return FALLBACK_META; });
    }
    return metaPromise;
  }
  function field(label, input) {
    return h("label", null, label, input);
  }
  function select(name, options, value) {
    return h("select", { name: name }, options.map(function (o) {
      var v = Array.isArray(o) ? o[0] : o;
      var t = Array.isArray(o) ? o[1] : cap(o);
      var opt = h("option", { value: v, text: t });
      if (String(v) === String(value)) opt.selected = true;
      return opt;
    }));
  }
  function errorLine() {
    return h("p", { class: "error", role: "alert", hidden: true });
  }
  function setError(el, msg) {
    el.textContent = msg || "";
    el.hidden = !msg;
  }

  function api(method, route, params, payload, base) {
    var qs = "r=" + encodeURIComponent(route);
    Object.keys(params || {}).forEach(function (k) {
      if (params[k] !== undefined && params[k] !== null && params[k] !== "") qs += "&" + encodeURIComponent(k) + "=" + encodeURIComponent(params[k]);
    });
    var opts = { method: method, credentials: "same-origin", headers: { Accept: "application/json" } };
    if (method !== "GET") {
      opts.headers["X-Estate-Admin"] = "1";
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(payload || {});
    }
    return fetch((base || "/api/admin/") + "?" + qs, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (body) {
        if (r.status === 401 && ["login", "firstowner", "mfa", "resetpassword", "resetrequest", "inviteinfo", "inviteaccept"].indexOf(route) === -1) {
          me = null;
          render();
        }
        if (!r.ok) {
          var e = new Error(body.error || "Something went wrong (" + r.status + ").");
          e.status = r.status;
          throw e;
        }
        return body;
      });
    });
  }
  function exportUrl(params) {
    var qs = "r=export";
    Object.keys(params).forEach(function (k) { if (params[k]) qs += "&" + k + "=" + encodeURIComponent(params[k]); });
    return "/api/admin/?" + qs;
  }

  // Disable a form while it saves; show any error under it.
  function submitter(form, errEl, fn) {
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      setError(errEl, "");
      var buttons = form.querySelectorAll("button");
      buttons.forEach(function (b) { b.disabled = true; });
      Promise.resolve()
        .then(fn)
        .catch(function (err) { setError(errEl, err.message); })
        .then(function () { buttons.forEach(function (b) { b.disabled = false; }); });
    });
  }

  // ------------------------------------------------------------------------
  // Frame
  // ------------------------------------------------------------------------

  // The sidebar: sections of links, the current one marked by the longest
  // href that the location starts with. EstateUI.sideNav adds the estate and
  // people sections when that script is loaded.
  function signOut() {
    return h("button", { type: "button", class: "top__signout", text: "Sign out", onclick: function () {
      api("POST", "logout").then(function () { me = null; location.hash = "#/"; render(); });
    } });
  }
  // Each link shows only to someone who can view what it opens.
  function navSections() {
    var biz = [];
    if (canAny(BUSINESS_GROUPS)) biz.push(["#/", "Overview"]);
    Object.keys(BUSINESS).forEach(function (b) {
      if (canSee(b)) biz.push(["#/" + BUSINESS[b].path, BUSINESS[b].plural]);
    });
    if (can("finance")) biz.push(["#/customers", "Customers"]);
    if (canAny(BUSINESS_GROUPS)) biz.push(["#/settings", "Settings"]);
    if (can("finance")) biz.push(["#/export", "Exports"]);
    var sections = [["Businesses", biz]];
    var more = window.EstateUI && window.EstateUI.sideNav ? window.EstateUI.sideNav() : [];
    sections = sections.concat(more || []);
    // Anything a module added with EstateAdmin.nav and no section shows it.
    var seen = {};
    sections.forEach(function (sec) { sec[1].forEach(function (l) { seen[l[0]] = true; }); });
    ext.nav.forEach(function (n) {
      if ((!n.area || canSee(n.area)) && !seen[n.href]) biz.push([n.href, n.text]);
    });
    // Admin is for owners; everyone reaches their account from their name.
    if (isOwner()) sections.push(["Admin", [["#/team", "Team"], ["#/activity", "Activity"], ["#/backups", "Backups"], ["#/account", "Account"]]]);
    return sections.filter(function (sec) { return sec[1].length; });
  }
  function activeHref(sections) {
    var hash = location.hash || "#/";
    if (hash === "#") hash = "#/";
    var best = null;
    sections.forEach(function (sec) {
      sec[1].forEach(function (l) {
        // A register reached at #/reg/<key> marks the page that stands for it.
        var hrefs = [l[0]];
        if (l[2]) hrefs.push("#/reg/" + l[2]);
        hrefs.forEach(function (href) {
          var hit = href === "#/" ? hash === "#/" : hash === href || hash.indexOf(href + "/") === 0;
          if (hit && (!best || href.length > best.len)) best = { href: l[0], len: href.length, section: sec[0] };
        });
      });
    });
    return best;
  }
  // Keep the current page's link in view when the sidebar scrolls.
  function showCurrentLink() {
    var a = nav.querySelector("a[aria-current]");
    if (!a || !nav.clientHeight) return;
    if (a.offsetTop < nav.scrollTop || a.offsetTop + a.offsetHeight > nav.scrollTop + nav.clientHeight) {
      nav.scrollTop = Math.max(0, a.offsetTop - nav.clientHeight / 3);
    }
  }
  function drawFrame() {
    nav.textContent = "";
    userBox.textContent = "";
    nav.hidden = userBox.hidden = !me;
    main.removeAttribute("data-section");
    document.body.classList.toggle("signed-in", Boolean(me && !me.mfaSetupRequired));
    document.body.classList.remove("menu-open");
    document.body.classList.toggle("signed-out", !me);
    if (!me) return;
    if (me.mfaSetupRequired) {
      nav.hidden = true;
      append(userBox, signOut());
      return;
    }
    var sections = navSections();
    var active = activeHref(sections);
    sections.forEach(function (sec) {
      if (!sec[1].length) return;
      append(nav, h("div", { class: "side__section" },
        h("p", { class: "side__heading", text: sec[0] }),
        h("ul", null, sec[1].map(function (l) {
          return h("li", null, h("a", { href: l[0], "aria-current": active && active.href === l[0] ? "page" : null, text: l[1] }));
        }))));
    });
    if (active) main.setAttribute("data-section", active.section);
    showCurrentLink();
    append(userBox, [
      h("button", { type: "button", class: "top__menu", "aria-expanded": "false", text: "Menu", onclick: function (e) {
        var open = document.body.classList.toggle("menu-open");
        e.currentTarget.setAttribute("aria-expanded", open ? "true" : "false");
        showCurrentLink();
      } }),
      h("a", { class: "top__name-link", href: "#/account", text: me.name || me.email }),
      signOut()]);
  }

  function render() {
    drawFrame();
    if (!ready.database) return showSetup();
    var parts = location.hash.replace(/^#\/?/, "").split("/");
    var page = parts[0] || "";
    if (page === "reset" && parts[1]) return showReset(parts[1]);
    // Accepting an invitation needs no session (assets/js/team.js).
    if (page === "invite" && parts[1] && ext.pages.invite) return ext.pages.invite(parts.slice(1));
    if (!me) return showLogin();
    if (me.mfaSetupRequired) return mfaSetupPage(true);
    if (page === "") return canAny(BUSINESS_GROUPS) ? overview() : landing();
    if (ext.pages[page]) return ext.pages[page](parts.slice(1));
    if (page === "customers") return customersPage();
    if (page === "settings") return settingsPage(parts[1]);
    if (page === "export") return exportPage();
    if (page === "activity") return activityPage();
    if (page === "account") return accountPage();
    if (page === "backups") return backupsPage();
    var kind = Object.keys(KIND).filter(function (k) { return KIND[k].path === page; })[0];
    if (kind && parts[1] === "new") return newRecord(kind);
    if (kind && parts[1]) return recordPage(kind, decodeURIComponent(parts[1]));
    if (kind) return listPage(kind);
    show(h("h1", { text: "Not found" }), h("p", null, h("a", { href: "#/", text: "Back to the overview" })));
  }

  // Someone with no business to run starts on the first page they can use.
  function landing() {
    var first = null;
    navSections().some(function (sec) { first = sec[1][0] && sec[1][0][0]; return Boolean(first); });
    if (first && first !== "#/") return location.replace(first);
    show(h("h1", { text: "Welcome" }),
      h("p", { class: "muted", text: "Nothing has been shared with you yet. Ask the estate office to give you access." }));
  }

  // Signed-out screens: the estate's mark and name over a quiet panel.
  function loginBox() {
    var panel = h("div", { class: "login__panel panel" });
    for (var i = 0; i < arguments.length; i++) append(panel, arguments[i]);
    var mark = document.querySelector(".top__home svg");
    return h("div", { class: "login" },
      h("div", { class: "login__brand" }, mark ? mark.cloneNode(true) : null,
        h("p", { class: "login__name", text: "Witherslack Hall Estate" }), h("p", { class: "login__sub", text: "Estate office" })),
      panel);
  }

  function showSetup() {
    show(loginBox(
      h("h1", { text: "Not connected yet" }),
      h("p", { text: "The estate backend needs its database and sign-in settings in Vercel before anyone can use it." }),
      h("ul", null,
        h("li", { text: (ready.database ? "Connected: " : "Missing: ") + "database (Storage, Upstash for Redis)" }),
        h("li", { text: (ready.signIn ? "Set: " : "Missing: ") + "ESTATE_SESSION_SECRET" }),
        h("li", { text: (ready.email ? "Set: " : "Missing: ") + "RESEND_API_KEY (customer emails)" })),
      h("p", { class: "muted small", text: "The README, under \"Estate backend\", lists each step." })));
  }

  // First run: nobody owns the backend yet. The first account made here is
  // the owner, with every permission, signed in straight away.
  function showFirstRun() {
    if (!ready.setupCode) {
      return show(loginBox(h("h1", { text: "Set up the estate office" }),
        h("p", { text: "Nobody owns this estate office yet. Set-up is locked until a set-up code is added in Vercel." }),
        h("ol", null,
          h("li", { text: "In Vercel, open the project, then Settings, Environment Variables." }),
          h("li", { text: "Add ESTATE_SETUP_CODE: a phrase of 12 characters or more, for Production." }),
          h("li", { text: "Redeploy, then come back to this page." })),
        h("p", { class: "muted small", text: "The code stops anyone else who finds this page from claiming the estate office first." })));
    }
    var err = errorLine();
    var form = h("form", null,
      field("Set-up code", h("input", { type: "password", name: "code", autocomplete: "off", required: true })),
      field("Your name", h("input", { type: "text", name: "name", autocomplete: "name", required: true })),
      field("Email", h("input", { type: "email", name: "email", autocomplete: "username", required: true })),
      field("Password", h("input", { type: "password", name: "password", autocomplete: "new-password", minlength: "10", required: true })),
      field("Password again", h("input", { type: "password", name: "again", autocomplete: "new-password", minlength: "10", required: true })),
      h("button", { type: "submit", text: "Create owner account" }), err);
    submitter(form, err, function () {
      var f = form.elements;
      if (f.password.value !== f.again.value) return Promise.reject(new Error("The two passwords are not the same."));
      return api("POST", "firstowner", null, { code: f.code.value, name: f.name.value, email: f.email.value, password: f.password.value }).then(function (b) {
        ready.firstRun = false;
        me = b.user;
        toast("Welcome. You are the owner: everything is open to you. Next, two-step sign-in.");
        render();
      });
    });
    show(loginBox(h("h1", { text: "Set up the estate office" }),
      h("p", { class: "muted", text: "This first account is the owner: it sees and changes everything, and adds everyone else from Team. It can only be made once." }),
      form));
    form.elements.code.focus();
  }

  function showLogin() {
    if (ready.firstRun && ready.signIn) return showFirstRun();
    var err = errorLine();
    var form = h("form", null,
      field("Email", h("input", { type: "email", name: "email", autocomplete: "username", required: true })),
      field("Password", h("input", { type: "password", name: "password", autocomplete: "current-password", required: true })),
      h("button", { type: "submit", text: "Sign in" }), err);
    submitter(form, err, function () {
      return api("POST", "login", null, { email: form.elements.email.value, password: form.elements.password.value }).then(function (b) {
        if (b.mfa) return showCode(b.ticket);
        me = b.user;
        render();
      });
    });
    var forgot = h("p", { class: "small" }, h("a", { href: "#/", text: "Forgotten password?", onclick: function (e) { e.preventDefault(); showForgot(); } }));
    show(loginBox( h("h1", { text: "Sign in" }),
      ready.signIn ? [form, forgot] : h("p", { text: "Sign-in is not set up yet: ESTATE_SESSION_SECRET is missing in Vercel." })));
    if (ready.signIn) form.elements.email.focus();
  }

  // Second step: the six-digit code from the app, or a recovery code.
  function showCode(ticket) {
    var err = errorLine();
    var form = h("form", null,
      field("Code from your authenticator app", h("input", { name: "code", inputmode: "numeric", autocomplete: "one-time-code", required: true, maxlength: 20 })),
      h("p", { class: "small muted", text: "Lost your phone? Type one of your recovery codes instead. Each works once." }),
      h("button", { type: "submit", text: "Sign in" }), err);
    submitter(form, err, function () {
      return api("POST", "mfa", null, { ticket: ticket, code: form.elements.code.value }).then(function (b) {
        me = b.user;
        render();
      });
    });
    show(loginBox( h("h1", { text: "Two-step sign-in" }), form,
      h("p", { class: "small" }, h("a", { href: "#/", text: "Start again", onclick: function (e) { e.preventDefault(); showLogin(); } }))));
    form.elements.code.focus();
  }

  function showForgot() {
    var err = errorLine();
    var form = h("form", null,
      field("Your email", h("input", { type: "email", name: "email", autocomplete: "username", required: true })),
      h("button", { type: "submit", text: "Email me a link" }), err);
    submitter(form, err, function () {
      return api("POST", "resetrequest", null, { email: form.elements.email.value }).then(function (b) {
        show(loginBox( h("h1", { text: "Check your email" }), h("p", { text: b.message }),
          h("p", { class: "small" }, h("a", { href: "#/", text: "Back to sign in", onclick: function (e) { e.preventDefault(); showLogin(); } }))));
      });
    });
    show(loginBox( h("h1", { text: "Forgotten password" }),
      h("p", { class: "muted", text: "We will email you a link to set a new one. It works once, for 30 minutes." }), form,
      h("p", { class: "small" }, h("a", { href: "#/", text: "Back to sign in", onclick: function (e) { e.preventDefault(); showLogin(); } }))));
    form.elements.email.focus();
  }

  function showReset(token) {
    var err = errorLine();
    var form = h("form", null,
      field("New password (10 or more characters)", h("input", { type: "password", name: "password", autocomplete: "new-password", required: true, minlength: 10 })), h("br"),
      field("The same again", h("input", { type: "password", name: "again", autocomplete: "new-password", required: true, minlength: 10 })), h("br"),
      h("button", { type: "submit", text: "Set password" }), err);
    submitter(form, err, function () {
      if (form.elements.password.value !== form.elements.again.value) throw new Error("The two passwords are not the same.");
      return api("POST", "resetpassword", null, { token: decodeURIComponent(token), password: form.elements.password.value }).then(function () {
        me = null;
        // Takes the token out of the address bar and history.
        history.replaceState(null, "", location.pathname + "#/");
        toast("Password set. Please sign in.");
        render();
      });
    });
    show(loginBox( h("h1", { text: "Set a new password" }), form));
  }

  // ------------------------------------------------------------------------
  // Overview
  // ------------------------------------------------------------------------

  function stat(value, label, alert) {
    return h("div", { class: "stat" + (alert && value ? " alert" : "") }, h("b", { text: String(value) }), h("span", { text: label }));
  }

  function overview() {
    show(h("h1", { text: "Overview" }), h("p", { class: "muted", text: "Loading…" }));
    api("GET", "summary").then(function (s) {
      var cards = [];
      if (s.halecat) {
        var c = s.halecat;
        cards.push(h("section", { class: "card", "data-b": "halecat" },
          h("h3", null, h("a", { href: "#/bookings", text: "Halecat House" })),
          h("div", { class: "stats" }, stat(c.requests, "requests to answer", true), stat(c.arrivals.length, "arrivals in 30 days"), stat(c.inHouse.length ? "In" : "Empty", "the house today"), stat(money(c.owed), "owed")),
          c.unpriced ? h("p", { class: "small muted", text: c.unpriced + " open booking(s) without a price yet." }) : null,
          c.arrivals.length ? h("table", null, h("tbody", null, c.arrivals.map(function (a) {
            return h("tr", { class: "click", onclick: function () { location.hash = "#/bookings/" + a.id; } },
              h("td", { text: date(a.arrival) }), h("td", { text: a.name }), h("td", { text: a.guests + (a.dogs ? " + " + a.dogs + " dog" + (a.dogs > 1 ? "s" : "") : "") }),
              h("td", { class: "num" + (a.balance > 0 ? " owed" : ""), text: a.balance > 0 ? money(a.balance) + " due" : "" }));
          }))) : h("p", { class: "small muted", text: "No arrivals in the next 30 days." })));
      }
      if (s.woodlands) {
        var w = s.woodlands;
        cards.push(h("section", { class: "card", "data-b": "woodlands" },
          h("h3", null, h("a", { href: "#/firewood", text: "Witherslack Woodlands" })),
          h("div", { class: "stats" }, stat(w.new, "new orders to call", true), stat(w.scheduled.length, "booked in"), stat(w.bagsThisMonth, "bags out this month"), stat(money(w.owed), "owed")),
          w.scheduled.length ? h("table", null, h("tbody", null, w.scheduled.map(function (o) {
            return h("tr", { class: "click", onclick: function () { location.hash = "#/firewood/" + o.id; } },
              h("td", { text: o.date ? date(o.date) : "No date" }), h("td", { text: o.name }), h("td", { text: o.bags + " x " + o.product }), h("td", { text: o.method === "collect" ? "Collect" : o.postcode }));
          }))) : h("p", { class: "small muted", text: "Nothing booked in." })));
      }
      if (s.orchards) {
        var o = s.orchards;
        cards.push(h("section", { class: "card", "data-b": "orchards" },
          h("h3", null, h("a", { href: "#/shop", text: "Witherslack Orchards" })),
          h("div", { class: "stats" }, stat(o.toPack, "orders to pack", true), stat(o.packed, "packed, not out"), stat(money(o.owed), "owed")),
          o.unpriced ? h("p", { class: "small muted", text: o.unpriced + " open order(s) without a price yet." }) : null));
      }
      show(h("div", { class: "bar" }, h("h1", { text: "Overview" }), h("span", { class: "muted", text: date(s.today) })), h("div", { class: "cards" }, cards), takings(s.takings));
    }).catch(function (e) { show(h("h1", { text: "Overview" }), h("p", { class: "error", text: e.message })); });
  }

  function takings(rows) {
    var businesses = Object.keys(BUSINESS).filter(canSee);
    if (!rows.length) return h("section", { class: "panel" }, h("h2", { text: "Takings" }), h("p", { class: "muted", text: "No payments recorded in the last twelve months." }));
    var max = Math.max.apply(null, rows.map(function (r) { return r.total; })) || 1;
    var totals = { total: 0 };
    businesses.forEach(function (b) { totals[b] = 0; });
    rows.forEach(function (r) { businesses.forEach(function (b) { totals[b] += r[b]; }); totals.total += r.total; });
    var month = function (m) { return new Date(m + "-15T12:00:00Z").toLocaleDateString("en-GB", { month: "short", year: "2-digit" }); };
    var bars = h("div", { class: "bars", "aria-hidden": "true" }, rows.map(function (r) {
      var col = h("div", { title: month(r.month) + ": " + money(r.total) });
      businesses.forEach(function (b) {
        var seg = h("span", { class: b });
        seg.style.height = (r[b] / max) * 120 + "px";
        col.appendChild(seg);
      });
      return col;
    }));
    return h("section", { class: "panel" },
      h("h2", { text: "Takings, last twelve months" }),
      h("p", { class: "small muted", text: "Money received, by the date it came in. Agreed but unpaid amounts are in \"owed\" above." }),
      bars,
      h("div", { class: "legend" }, businesses.map(function (b) { var i = h("i", { class: b }); i.style.background = "var(--" + b + ")"; return h("span", null, i, BUSINESS[b].name); })),
      h("div", { class: "table-wrap" }, h("table", null,
        h("thead", null, h("tr", null, h("th", { text: "Month" }), businesses.map(function (b) { return h("th", { class: "num", text: BUSINESS[b].name }); }), h("th", { class: "num", text: "Total" }))),
        h("tbody", null, rows.map(function (r) {
          return h("tr", null, h("td", { text: month(r.month) }), businesses.map(function (b) { return h("td", { class: "num", text: money(r[b]) }); }), h("td", { class: "num", text: money(r.total) }));
        })),
        h("tfoot", null, h("tr", null, h("td", { text: "Twelve months" }), businesses.map(function (b) { return h("td", { class: "num", text: money(totals[b]) }); }), h("td", { class: "num", text: money(totals.total) }))))));
  }

  // ------------------------------------------------------------------------
  // Lists
  // ------------------------------------------------------------------------

  function describe(r) {
    var d = r.details;
    if (r.kind === "booking") return d.stayLabel + ", " + d.nights + " nights, " + d.guests + " guests" + (d.dogs ? ", " + d.dogs + " dog" + (d.dogs > 1 ? "s" : "") : "");
    if (r.kind === "firewood") return d.bags + " x " + d.productLabel + (d.method === "collect" ? ", collect" : ", " + (d.postcode || "delivery"));
    return d.items.map(function (l) { return l.qty + " x " + l.name; }).join(", ") + ", " + d.fulfilmentLabel;
  }

  var listState = {};

  function listPage(kind) {
    var k = KIND[kind];
    var b = BUSINESS[k.business];
    var state = listState[kind] = listState[kind] || { status: "open", q: "" };
    var filter = select("status", [["open", "Open"], ["owed", "Money owed"], ["", "All"]].concat(k.statuses.map(function (s) { return [s, cap(s)]; })), state.status);
    var search = h("input", { type: "search", placeholder: "Name, email, phone or reference", value: state.q });
    var holder = h("div", null, h("p", { class: "muted", text: "Loading…" }));
    function load() {
      state.status = filter.value;
      state.q = search.value.trim();
      api("GET", "records", { kind: kind, status: state.status, q: state.q }).then(function (res) {
        holder.textContent = "";
        append(holder, table(kind, res.records));
      }).catch(function (e) { holder.textContent = ""; append(holder, h("p", { class: "error", text: e.message })); });
    }
    filter.addEventListener("change", load);
    var t;
    search.addEventListener("input", function () { clearTimeout(t); t = setTimeout(load, 250); });
    show(
      h("div", { class: "bar" }, h("h1", { text: b.plural }), h("a", { class: "button", href: "#/" + k.path + "/new", text: kind === "booking" ? "Add a booking" : "Add an order" })),
      h("div", { class: "row", style: null }, field("Show", filter), field("Search", search), h("a", { class: "button secondary", href: exportUrl({ type: "records", kind: kind }), text: "Download CSV" })),
      h("br"), holder);
    load();
  }

  function table(kind, records) {
    if (!records.length) return h("div", { class: "table-wrap" }, h("p", { class: "empty", text: "Nothing here." }));
    var head = kind === "booking" ? ["Arrives", "Leaves", "Guest", "Stay", "Status", "Price", "Balance"] : ["Received", "Ref", "Customer", "Order", "Status", "Amount", "Balance"];
    var total = 0;
    var owed = 0;
    var rows = records.map(function (r) {
      total += r.amount || 0;
      owed += Math.max(0, r.balance || 0);
      var cells = kind === "booking"
        ? [date(r.details.arrival), date(r.details.departure), r.customer.name, describe(r)]
        : [date(r.createdAt), r.id, r.customer.name, describe(r) + (kind === "firewood" && r.details.scheduledFor ? " (for " + date(r.details.scheduledFor) + ")" : "")];
      return h("tr", { class: "click", tabindex: "0", onclick: function () { location.hash = "#/" + KIND[kind].path + "/" + r.id; }, onkeydown: function (e) { if (e.key === "Enter") location.hash = "#/" + KIND[kind].path + "/" + r.id; } },
        cells.map(function (c) { return h("td", { text: c }); }),
        h("td", null, pill(r.status)),
        h("td", { class: "num", text: r.amount === null ? "Not set" : money(r.amount) }),
        h("td", { class: "num" + (r.balance > 0 ? " owed" : ""), text: r.balance === null ? "-" : money(r.balance) }));
    });
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, head.map(function (t, i) { return h("th", { class: i >= 5 ? "num" : null, text: t }); }))),
      h("tbody", null, rows),
      h("tfoot", null, h("tr", null, h("td", { colspan: "5", text: records.length + " shown" }), h("td", { class: "num", text: money(total) }), h("td", { class: "num", text: money(owed) })))));
  }

  // ------------------------------------------------------------------------
  // One record
  // ------------------------------------------------------------------------

  function recordPage(kind, id) {
    show(h("p", { class: "muted", text: "Loading…" }));
    api("GET", "record", { kind: kind, id: id }).then(function (res) {
      drawRecord(kind, res.record, res.clashes || []);
    }).catch(function (e) {
      show(h("h1", { text: id }), h("p", { class: "error", text: e.message }), h("a", { href: "#/" + KIND[kind].path, text: "Back to the list" }));
    });
  }

  function facts(rec) {
    var d = rec.details;
    var c = rec.customer;
    var rows = [["Name", c.name], ["Email", c.email ? h("a", { href: "mailto:" + c.email, text: c.email }) : "-"], ["Phone", c.phone ? h("a", { href: "tel:" + c.phone.replace(/\s/g, ""), text: c.phone }) : "-"]];
    if (rec.kind === "booking") {
      rows.push(["Stay", d.stayLabel === d.nights + " nights" ? d.stayLabel : d.stayLabel + " (" + d.nights + " nights)"], ["Arrives", date(d.arrival)], ["Leaves", date(d.departure)], ["Guests", String(d.guests)], ["Dogs", String(d.dogs)]);
      if (rec.source === "website") rows.push(["Diary", d.diaryChecked ? "Free in the diary when requested" : "Not checked automatically"]);
      if (d.message) rows.push(["Message", d.message]);
    } else if (rec.kind === "firewood") {
      rows.push(["Order", d.bags + " x " + d.productLabel], ["How", d.method === "collect" ? "Collecting from the yard" : "Delivery"]);
      if (d.method === "delivery") rows.push(["Address", [d.address, d.postcode].filter(Boolean).join(", ") || "-"], ["Area", d.area || "-"]);
      if (d.length) rows.push(["Log length", d.length]);
      rows.push(["Booked for", d.scheduledFor ? date(d.scheduledFor) : "Not booked in yet"], ["Reminder list", d.reminder ? "Yes, wants the September email" : "No"]);
      if (d.notes) rows.push(["Notes", d.notes]);
    } else {
      rows.push(["Items", d.items.map(function (l) { return l.qty + " x " + l.name + (l.unit !== null ? " @ " + money(l.unit) : ""); }).join("\n")], ["How", d.fulfilmentLabel + (d.delivery ? " (" + money(d.delivery) + ")" : "")]);
      if (d.shipping) rows.push(["Send to", d.shipping]);
      if (d.giftMessage) rows.push(["Gift message", d.giftMessage]);
      if (d.items.some(function (l) { return l.alcohol; })) rows.push(["Age", d.ageConfirmed ? "Confirmed 18 or over. Check ID on handover." : "Not confirmed. Check ID on handover."]);
      if (d.tracking) rows.push(["Tracking", d.tracking]);
    }
    rows.push(["Source", rec.source === "website" ? "Website" : rec.source === "stripe" ? "Website shop, paid by card" : "Added by hand"], ["Received", when(rec.createdAt)]);
    return h("dl", { class: "facts" }, rows.map(function (r) { return [h("dt", { text: r[0] }), h("dd", null, r[1])]; }));
  }

  function editForm(rec, done) {
    var d = rec.details;
    var err = errorLine();
    var status = select("status", KIND[rec.kind].statuses, rec.status);
    var amount = h("input", { name: "amount", inputmode: "decimal", value: pounds(rec.amount), placeholder: "Not agreed" });
    var extra = [];
    if (rec.kind === "booking") {
      extra.push(field("Arrives", h("input", { type: "date", name: "arrival", value: d.arrival })), field("Leaves", h("input", { type: "date", name: "departure", value: d.departure })),
        field("Guests", h("input", { type: "number", name: "guests", min: 1, max: 30, value: d.guests })), field("Dogs", h("input", { type: "number", name: "dogs", min: 0, max: 6, value: d.dogs })));
    } else if (rec.kind === "firewood") {
      extra.push(field("Booked in for", h("input", { type: "date", name: "scheduledFor", value: d.scheduledFor || "" })), field("Bags", h("input", { type: "number", name: "bags", min: 1, max: 50, value: d.bags })));
    } else {
      extra.push(field("Tracking", h("input", { name: "tracking", value: d.tracking || "" })));
    }
    var notify = h("input", { type: "checkbox", name: "notify" });
    var force = h("input", { type: "checkbox", name: "force" });
    var form = h("form", { class: "panel" },
      h("h3", { text: "Update" }),
      h("div", { class: "grid" }, field("Status", status), field("Agreed amount (£)", amount), extra),
      h("br"),
      h("label", { class: "check" }, notify, "Email the customer about this change"),
      h("p", { class: "small muted", text: emailHint(rec.kind) }),
      rec.kind === "booking" ? h("label", { class: "check" }, force, "Confirm even if the dates overlap another booking") : null,
      h("br"), h("button", { type: "submit", text: "Save" }), err);
    submitter(form, err, function () {
      var p = toPence(amount.value);
      if (isNaN(p)) throw new Error("The amount is not a number.");
      var payload = { status: status.value, amount: p, notify: notify.checked, force: force.checked };
      var el = form.elements;
      if (rec.kind === "booking") payload.details = { arrival: el.arrival.value, departure: el.departure.value, guests: Number(el.guests.value), dogs: Number(el.dogs.value), };
      // Dates changed by hand: it is no longer a standard week or weekend.
      if (rec.kind === "booking" && (d.arrival !== el.arrival.value || d.departure !== el.departure.value)) { payload.details.stay = null; payload.details.stayLabel = ""; }
      if (rec.kind === "firewood") payload.details = { scheduledFor: el.scheduledFor.value || "", bags: Number(el.bags.value) };
      if (rec.kind === "shop") payload.details = { tracking: el.tracking.value };
      return api("PATCH", "record", { kind: rec.kind, id: rec.id }, payload).then(function (res) {
        toast(res.emailed ? "Saved. Customer email: " + res.emailed + "." : "Saved.");
        done();
      });
    });
    return form;
  }

  function emailHint(kind) {
    if (kind === "booking") return "Emails go out when a booking is confirmed (with the price and balance) or declined.";
    if (kind === "firewood") return "An email goes out when an order is booked in with a date.";
    return "An email goes out when a collection order is packed, or a delivery is sent (with tracking).";
  }

  function paymentsPanel(rec, done) {
    var err = errorLine();
    var form = h("form", null,
      h("div", { class: "row" },
        field("Amount (£)", h("input", { name: "amount", inputmode: "decimal", required: true, value: rec.balance > 0 ? pounds(rec.balance) : "" })),
        field("How", select("method", METHODS, "bacs")),
        field("Date received", h("input", { type: "date", name: "date", value: todayIso(), required: true })),
        field("Reference", h("input", { name: "reference", placeholder: "Optional" })),
        h("button", { type: "submit", text: "Record payment" })), err);
    submitter(form, err, function () {
      var p = toPence(form.elements.amount.value);
      if (!p || isNaN(p)) throw new Error("Please give the amount received.");
      return api("POST", "payment", { kind: rec.kind, id: rec.id }, { amount: p, method: form.elements.method.value, date: form.elements.date.value, reference: form.elements.reference.value }).then(function () {
        toast("Payment recorded.");
        done();
      });
    });
    var rows = rec.payments.map(function (p) {
      return h("tr", null, h("td", { text: date(p.date) }), h("td", { text: methodName(p.method) + (p.reference ? " (" + p.reference + ")" : "") }), h("td", { class: "num", text: money(p.amount) }),
        h("td", null, h("button", { type: "button", class: "link", text: "Remove", onclick: function () {
          if (!confirm("Remove this payment of " + money(p.amount) + "?")) return;
          api("DELETE", "payment", { kind: rec.kind, id: rec.id, payment: p.id }).then(function () { toast("Payment removed."); done(); }).catch(function (e) { toast(e.message); });
        } })));
    });
    return h("section", { class: "panel" },
      h("h3", { text: "Money" }),
      h("div", { class: "stats" }, stat(rec.amount === null ? "Not set" : money(rec.amount), "agreed"), stat(money(rec.paid), "received"),
        h("div", { class: "stat" + (rec.balance > 0 ? " alert" : "") }, h("b", { text: rec.balance === null ? "-" : money(rec.balance) }), h("span", { text: rec.balance < 0 ? "overpaid" : "balance" }))),
      rows.length ? h("table", null, h("tbody", null, rows)) : h("p", { class: "small muted", text: "No payments recorded." }),
      h("br"), form);
  }

  function notesPanel(rec, done) {
    var err = errorLine();
    var form = h("form", null, field("Add a note", h("textarea", { name: "text", required: true })), h("br"), h("button", { type: "submit", class: "secondary", text: "Add note" }), err);
    submitter(form, err, function () {
      return api("POST", "note", { kind: rec.kind, id: rec.id }, { text: form.elements.text.value }).then(done);
    });
    return h("section", { class: "panel" }, h("h3", { text: "Notes" }),
      rec.notes.length ? h("ul", { class: "log" }, rec.notes.slice().reverse().map(function (n) { return h("li", null, h("time", { text: when(n.at) + ", " + n.by }), n.text); })) : h("p", { class: "small muted", text: "No notes yet." }),
      h("br"), form);
  }

  function historyPanel(rec) {
    return h("section", { class: "panel" }, h("h3", { text: "History" }),
      h("ul", { class: "log" }, rec.history.slice().reverse().map(function (x) {
        return h("li", null, h("time", { text: when(x.at) + ", " + x.by }), cap(x.action) + (x.detail ? ": " + x.detail : ""));
      })));
  }

  function drawRecord(kind, rec, clashes) {
    var reload = function () { recordPage(kind, rec.id); };
    var del = me.role === "owner" ? h("button", { type: "button", class: "danger", text: "Delete record", onclick: function () {
      if (!confirm("Delete " + rec.id + " for " + rec.customer.name + " for good? Use this for test entries or a data deletion request. For anything else, cancel it instead.")) return;
      api("DELETE", "record", { kind: kind, id: rec.id }).then(function () { toast("Deleted."); location.hash = "#/" + KIND[kind].path; }).catch(function (e) { toast(e.message); });
    } }) : null;
    show(
      h("p", { class: "small" }, h("a", { href: "#/" + KIND[kind].path, text: "Back to " + BUSINESS[KIND[kind].business].plural.toLowerCase() })),
      h("div", { class: "bar" }, h("h1", null, rec.customer.name + " ", h("span", { class: "muted small", text: rec.id })), pill(rec.status)),
      clashes.length ? h("div", { class: "alert-box" }, "These dates overlap confirmed booking" + (clashes.length > 1 ? "s " : " "),
        clashes.map(function (c, i) { return [i ? ", " : "", h("a", { href: "#/bookings/" + c.id, text: c.id + " (" + c.name + ", " + date(c.arrival) + " to " + date(c.departure) + ")" })]; }), ".") : null,
      rec.kind === "booking" && rec.status === "requested" ? h("div", { class: "info-box", text: "Check the diary, agree the price with the guest, then set the status to confirmed and tick \"Email the customer\". Remember to add confirmed stays to the diary too." }) : null,
      h("div", { class: "detail" },
        h("div", null, h("section", { class: "panel" }, h("h3", { text: "Details" }), facts(rec)), paymentsPanel(rec, reload), editForm(rec, reload)),
        h("div", null, notesPanel(rec, reload), historyPanel(rec), del)));
  }

  // ------------------------------------------------------------------------
  // Adding a record by hand (phone bookings, orders at the yard)
  // ------------------------------------------------------------------------

  function newRecord(kind) {
    var business = KIND[kind].business;
    show(h("p", { class: "muted", text: "Loading…" }));
    api("GET", "settings", { business: business }).then(function (res) { drawNew(kind, res.live); }).catch(function (e) { show(h("p", { class: "error", text: e.message })); });
  }

  function drawNew(kind, config) {
    var err = errorLine();
    var parts = [];
    if (kind === "booking") {
      parts.push(field("Arrives", h("input", { type: "date", name: "arrival", required: true })), field("Leaves", h("input", { type: "date", name: "departure", required: true })),
        field("Guests", h("input", { type: "number", name: "guests", min: 1, max: config.maxGuests, value: 2 })), field("Dogs", h("input", { type: "number", name: "dogs", min: 0, max: 6, value: 0 })),
        field("Status", select("status", [["confirmed", "Confirmed"], ["requested", "Requested"]], "confirmed")));
    } else if (kind === "firewood") {
      parts.push(field("Product", select("product", config.products.map(function (p) { return [p.id, p.label]; }))), field("Bags", h("input", { type: "number", name: "bags", min: 1, max: 50, value: 1 })),
        field("How", select("method", [["delivery", "Delivery"], ["collect", "Collection"]])), field("Postcode", h("input", { name: "postcode" })), field("Booked in for", h("input", { type: "date", name: "scheduledFor" })));
    } else {
      config.products.forEach(function (p) { parts.push(field(p.name + " (qty)", h("input", { type: "number", name: "qty-" + p.id, min: 0, max: 500, value: 0 }))); });
      parts.push(field("How", select("fulfilment", config.fulfilment.map(function (f) { return [f.id, f.label]; }))));
    }
    var form = h("form", { class: "panel" },
      h("h3", { text: "Customer" }),
      h("div", { class: "grid" }, field("Name", h("input", { name: "name", required: true })), field("Email", h("input", { type: "email", name: "email" })), field("Phone", h("input", { name: "phone" }))),
      h("h3", { text: kind === "booking" ? "Stay" : "Order" }),
      h("div", { class: "grid" }, parts, field("Agreed amount (£)", h("input", { name: "amount", inputmode: "decimal", placeholder: "Work it out from prices" }))),
      kind === "firewood" ? [h("br"), field("Address", h("textarea", { name: "address" }))] : null,
      kind === "shop" ? [h("br"), field("Send to", h("textarea", { name: "shipping" }))] : null,
      h("br"), field("Note", h("textarea", { name: "note" })),
      h("br"), h("button", { type: "submit", text: "Save" }), err);
    submitter(form, err, function () {
      var el = form.elements;
      var amount = toPence(el.amount.value);
      if (isNaN(amount)) throw new Error("The amount is not a number.");
      var payload = { customer: { name: el.name.value, email: el.email.value, phone: el.phone.value }, note: el.note.value };
      if (amount !== null) payload.amount = amount;
      if (kind === "booking") {
        payload.status = el.status.value;
        payload.details = { arrival: el.arrival.value, departure: el.departure.value, guests: Number(el.guests.value), dogs: Number(el.dogs.value) };
      } else if (kind === "firewood") {
        payload.details = { product: el.product.value, bags: Number(el.bags.value), method: el.method.value, postcode: el.postcode.value, address: el.address.value, scheduledFor: el.scheduledFor.value };
        if (el.scheduledFor.value) payload.status = "scheduled";
      } else {
        payload.details = {
          items: config.products.map(function (p) { return { id: p.id, qty: Number(el["qty-" + p.id].value) }; }).filter(function (l) { return l.qty > 0; }),
          fulfilment: el.fulfilment.value,
          shipping: el.shipping.value,
        };
      }
      return api("POST", "records", { kind: kind }, payload).then(function (res) {
        toast("Saved as " + res.record.id + ".");
        location.hash = "#/" + KIND[kind].path + "/" + res.record.id;
      });
    });
    show(h("p", { class: "small" }, h("a", { href: "#/" + KIND[kind].path, text: "Back" })), h("h1", { text: kind === "booking" ? "Add a booking" : "Add an order" }), form);
    form.elements.name.focus();
  }

  // ------------------------------------------------------------------------
  // Customers
  // ------------------------------------------------------------------------

  function customersPage() {
    var search = h("input", { type: "search", placeholder: "Search by name, email or phone" });
    var holder = h("div", null, h("p", { class: "muted", text: "Loading…" }));
    var all = [];
    function draw() {
      var q = search.value.trim().toLowerCase();
      var rows = all.filter(function (c) { return !q || [c.name, c.email, c.phone].join(" ").toLowerCase().indexOf(q) !== -1; });
      holder.textContent = "";
      append(holder, h("div", { class: "table-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Name", "Email", "Phone", "With us at", "Records", "Paid in total", "Last seen"].map(function (t, i) { return h("th", { class: i === 5 ? "num" : null, text: t }); }))),
        h("tbody", null, rows.length ? rows.map(function (c) {
          return h("tr", null, h("td", { text: c.name }), h("td", { text: c.email || "-" }), h("td", { text: c.phone || "-" }),
            h("td", { text: c.businesses.map(function (b) { return BUSINESS[b].name.replace("Witherslack ", ""); }).join(", ") }),
            h("td", { text: String(c.records) }), h("td", { class: "num", text: money(c.spent) }), h("td", { text: date(c.last) }));
        }) : h("tr", null, h("td", { colspan: "7", class: "empty", text: "No customers found." }))))));
    }
    search.addEventListener("input", draw);
    show(h("h1", { text: "Customers" }), h("p", { class: "muted", text: "Everyone who has booked or ordered, matched on email address. Use it to spot returning guests and regular firewood customers." }), field("Search", search), h("br"), holder);
    api("GET", "customers").then(function (res) { all = res.customers; draw(); }).catch(function (e) { holder.textContent = e.message; });
  }

  // ------------------------------------------------------------------------
  // Settings
  // ------------------------------------------------------------------------

  function settingsPage(business) {
    var mine = Object.keys(BUSINESS).filter(canSee);
    if (mine.indexOf(business) === -1) business = mine[0];
    if (!business) return show(h("h1", { text: "Settings" }), h("p", { text: "You don't have access to any business." }));
    var tabs = h("nav", { class: "tabs" }, mine.map(function (b) { return h("a", { href: "#/settings/" + b, "aria-current": b === business ? "page" : null, text: BUSINESS[b].name }); }));
    show(h("h1", { text: "Settings" }), tabs, h("p", { class: "muted", text: "Loading…" }));
    api("GET", "settings", { business: business }).then(function (res) {
      var form = SETTINGS[business](res);
      var reset = me.role === "owner" ? h("button", { type: "button", class: "danger", text: "Go back to the defaults", onclick: function () {
        if (!confirm("Clear every change made here and go back to the prices and dates in the website files?")) return;
        api("DELETE", "settings", { business: business }).then(function () { toast("Back to the defaults."); settingsPage(business); }).catch(function (e) { toast(e.message); });
      } }) : null;
      show(h("h1", { text: "Settings" }), tabs,
        h("p", { class: "muted", text: "Changes show on the website within about a minute. Leave a price blank for \"price on request\": the website then takes the order by email or phone instead of card." }),
        form, reset);
    }).catch(function (e) { show(h("h1", { text: "Settings" }), tabs, h("p", { class: "error", text: e.message })); });
  }

  function priceInput(name, value) {
    return h("input", { name: name, inputmode: "decimal", value: value === null || value === undefined ? "" : Number(value).toFixed(2), placeholder: "On request" });
  }
  function poundsOrNull(v, label) {
    var s = String(v).replace(/[£,\s]/g, "");
    if (s === "") return null;
    var n = Number(s);
    if (!isFinite(n) || n < 0) throw new Error(label + " is not a price.");
    return n;
  }
  function settingsForm(business, build, collect) {
    var err = errorLine();
    var form = h("form", null, build(), h("button", { type: "submit", text: "Save changes" }), err);
    submitter(form, err, function () {
      return api("PUT", "settings", { business: business }, collect(form.elements)).then(function () {
        toast("Saved. The website updates within a minute.");
        settingsPage(business);
      });
    });
    return form;
  }

  var SETTINGS = {
    halecat: function (res) {
      var live = res.live;
      var closures = (res.overrides.blocked || []).slice();
      var list = h("tbody");
      function drawClosures() {
        list.textContent = "";
        if (!closures.length) append(list, h("tr", null, h("td", { colspan: "4", class: "empty", text: "No closures set here." })));
        closures.forEach(function (c, i) {
          append(list, h("tr", null, h("td", { text: date(c.start) }), h("td", { text: date(c.end) }), h("td", { text: c.note || "" }),
            h("td", null, h("button", { type: "button", class: "link", text: "Remove", onclick: function () { closures.splice(i, 1); drawClosures(); } }))));
        });
      }
      drawClosures();
      var start = h("input", { type: "date" });
      var end = h("input", { type: "date" });
      var note = h("input", { placeholder: "Private note, for example decorating" });
      return settingsForm("halecat", function () {
        return [
          h("section", { class: "panel" }, h("h3", { text: "Booking rules" }),
            h("div", { class: "grid" },
              field("Days' notice needed", h("input", { type: "number", name: "minNoticeDays", min: 0, max: 60, value: live.minNoticeDays })),
              field("Months ahead bookable", h("input", { type: "number", name: "horizonMonths", min: 1, max: 36, value: live.horizonMonths })),
              field("Most guests", h("input", { type: "number", name: "maxGuests", min: 1, max: 30, value: live.maxGuests })),
              field("Most dogs", h("input", { type: "number", name: "maxDogs", min: 0, max: 6, value: live.maxDogs })))),
          h("section", { class: "panel" }, h("h3", { text: "Usual prices" }),
            h("p", { class: "small muted", text: "Used to fill in the price on new booking requests. Not shown on the website." }),
            h("div", { class: "grid" }, live.stays.map(function (s) { return field(s.label + " (£)", priceInput("stay-" + s.id, s.price)); }))),
          h("section", { class: "panel" }, h("h3", { text: "Closed dates" }),
            h("p", { class: "small muted", text: "Dates the house can't be booked, outside the diary. \"Open again\" is the first free day. Confirmed bookings in this backend close their dates automatically." }),
            h("table", null, h("thead", null, h("tr", null, h("th", { text: "Closed from" }), h("th", { text: "Open again" }), h("th", { text: "Note" }), h("th"))), list),
            h("br"),
            h("div", { class: "row" }, field("Closed from", start), field("Open again", end), field("Note", note),
              h("button", { type: "button", class: "secondary", text: "Add closure", onclick: function () {
                if (!start.value || !end.value || end.value <= start.value) return toast("Pick a start, and an end after it.");
                closures.push({ start: start.value, end: end.value, note: note.value });
                closures.sort(function (a, b) { return a.start.localeCompare(b.start); });
                start.value = end.value = note.value = "";
                drawClosures();
              } })),
            h("p", { class: "small muted", text: "Remember to save changes after adding or removing a closure." })),
        ];
      }, function (el) {
        var prices = {};
        live.stays.forEach(function (s) { prices[s.id] = poundsOrNull(el["stay-" + s.id].value, s.label); });
        return { minNoticeDays: Number(el.minNoticeDays.value), horizonMonths: Number(el.horizonMonths.value), maxGuests: Number(el.maxGuests.value), maxDogs: Number(el.maxDogs.value), stayPrices: prices, blocked: closures };
      });
    },

    woodlands: function (res) {
      var live = res.live;
      var districts = Object.keys(live.deliveryDistricts).sort(function (a, b) { return a.localeCompare(b, "en", { numeric: true }); });
      return settingsForm("woodlands", function () {
        return [
          h("section", { class: "panel" }, h("h3", { text: "Prices per dumpy bag" }),
            h("div", { class: "grid" }, live.products.map(function (p) { return field(p.label + " (£)", priceInput("p-" + p.id, p.pricePerBag)); }),
              field("Most bags per order", h("input", { type: "number", name: "maxBags", min: 1, max: 20, value: live.maxBags })))),
          h("section", { class: "panel" }, h("h3", { text: "Delivery" }),
            field("Free delivery villages (one per line)", h("textarea", { name: "freeAreas", value: live.freeAreas.join("\n") })),
            h("br"),
            field("Delivery note shown on the form", h("input", { name: "deliveryNote", value: live.deliveryNote || "" })),
            h("p", { class: "small muted", text: "Delivery charge by postcode district. Blank means \"we'll quote\". To stop delivering to a district, clear its box and type a dash (-)." }),
            h("div", { class: "grid" }, districts.map(function (d) { return field(d, priceInput("d-" + d, live.deliveryDistricts[d])); }),
              field("Add a district", h("input", { name: "newDistrict", placeholder: "For example LA4" })))),
        ];
      }, function (el) {
        var products = {};
        live.products.forEach(function (p) { products[p.id] = { pricePerBag: poundsOrNull(el["p-" + p.id].value, p.label) }; });
        var dd = {};
        districts.forEach(function (d) { if (el["d-" + d].value.trim() !== "-") dd[d] = poundsOrNull(el["d-" + d].value, d); });
        var extra = el.newDistrict.value.trim().toUpperCase();
        if (extra) dd[extra] = null;
        return {
          products: products,
          maxBags: Number(el.maxBags.value),
          freeAreas: el.freeAreas.value.split("\n").map(function (s) { return s.trim(); }).filter(Boolean),
          deliveryNote: el.deliveryNote.value,
          deliveryDistricts: dd,
        };
      });
    },

    orchards: function (res) {
      var live = res.live;
      return settingsForm("orchards", function () {
        return [
          h("section", { class: "panel" }, h("h3", { text: "Products" }),
            h("table", null, h("thead", null, h("tr", null, h("th", { text: "Product" }), h("th", { text: "Price (£)" }), h("th", { text: "In stock" }))),
              h("tbody", null, live.products.map(function (p) {
                return h("tr", null, h("td", { text: p.name }), h("td", null, priceInput("p-" + p.id, p.price)), h("td", null, h("input", { type: "checkbox", name: "a-" + p.id, checked: p.available })));
              }))),
            h("br"), field("Most of one item per order", h("input", { type: "number", name: "maxPerItem", min: 1, max: 100, value: live.maxPerItem }))),
          h("section", { class: "panel" }, h("h3", { text: "Delivery" }),
            h("div", { class: "grid" }, live.fulfilment.map(function (f) { return field(f.label + " (£)", priceInput("f-" + f.id, f.price)); }))),
          h("section", { class: "panel" }, h("h3", { text: "Christmas" }),
            h("div", { class: "grid" },
              field("Last order for delivery", h("input", { type: "date", name: "lastOrderForDelivery", value: live.christmas.lastOrderForDelivery })),
              field("Last collection", h("input", { type: "date", name: "lastCollection", value: live.christmas.lastCollection })))),
        ];
      }, function (el) {
        var products = {};
        live.products.forEach(function (p) { products[p.id] = { price: poundsOrNull(el["p-" + p.id].value, p.name), available: el["a-" + p.id].checked }; });
        var fulfilment = {};
        live.fulfilment.forEach(function (f) { fulfilment[f.id] = { price: poundsOrNull(el["f-" + f.id].value, f.label) }; });
        return { products: products, fulfilment: fulfilment, maxPerItem: Number(el.maxPerItem.value), christmas: { lastOrderForDelivery: el.lastOrderForDelivery.value, lastCollection: el.lastCollection.value } };
      });
    },
  };

  // ------------------------------------------------------------------------
  // Exports
  // ------------------------------------------------------------------------

  function exportPage() {
    var y = todayIso().slice(0, 4);
    // UK tax year by default: 6 April to 5 April.
    var tyStart = todayIso() >= y + "-04-06" ? y + "-04-06" : (y - 1) + "-04-06";
    var from = h("input", { type: "date", value: tyStart });
    var to = h("input", { type: "date", value: todayIso() });
    var kinds = [["", "All businesses"]].concat(Object.keys(KIND).filter(function (k) { return canSee(KIND[k].business); }).map(function (k) { return [k, BUSINESS[KIND[k].business].name]; }));
    var which = select("kind", kinds, "");
    function link(type, text) {
      return h("button", { type: "button", text: text, onclick: function () { location.href = exportUrl({ type: type, kind: which.value, from: from.value, to: to.value }); } });
    }
    show(h("h1", { text: "Exports" }),
      h("p", { class: "muted", text: "CSV files that open in Excel or import into the bookkeeping. Amounts are in pounds." }),
      h("section", { class: "panel" },
        h("div", { class: "row" }, field("From", from), field("To", to), field("Business", which)),
        h("br"),
        h("h3", { text: "Cash received" }),
        h("p", { class: "small", text: "Every payment recorded, one line each, by the date the money came in. Match it to the bank and Stripe payouts." }),
        link("payments", "Download payments"),
        h("h3", { text: "Bookings and orders" }),
        h("p", { class: "small", text: "Every record received in the period, with its agreed amount, what has been paid and the balance. The balance column at the period end is the debtors list." }),
        link("records", "Download records")));
  }

  // ------------------------------------------------------------------------
  // Team, activity, account
  // ------------------------------------------------------------------------

  // The Team screen lives in assets/js/team.js (EstateAdmin.page("team")).

  // "Require two-step for everyone", owner only.
  function securityPanel() {
    var box = h("div", { class: "panel" }, h("h3", { text: "Two-step sign-in for everyone" }));
    api("GET", "security").then(function (sec) {
      var check = h("input", { type: "checkbox", name: "requireMfa", checked: sec.requireMfa });
      var err = errorLine();
      check.addEventListener("change", function () {
        setError(err, "");
        api("PUT", "security", null, { requireMfa: check.checked }).then(function (s) {
          toast(s.requireMfa ? "Everyone now needs two-step sign-in." : "Two-step sign-in is now optional.");
        }).catch(function (e) { check.checked = !check.checked; setError(err, e.message); });
      });
      append(box, [h("label", { class: "check" }, check, "Require two-step sign-in for everyone"),
        h("p", { class: "small muted", text: "On unless you turn it off. Anyone without it is asked to set it up straight after signing in, and can do nothing else until they have. Turn it on for yourself first, under your name." }), err]);
    }).catch(function (e) { append(box, h("p", { class: "error", text: e.message })); });
    return box;
  }

  function activityPage() {
    show(h("h1", { text: "Activity" }), h("p", { class: "muted", text: "Loading…" }));
    api("GET", "activity").then(function (res) {
      show(h("h1", { text: "Activity" }), h("p", { class: "muted", text: "Who did what in the backend, newest first. The last 300 entries are shown." }),
        h("div", { class: "table-wrap" }, h("table", null, h("thead", null, h("tr", null, ["When", "Who", "What", "Record", "Detail"].map(function (t) { return h("th", { text: t }); }))),
          h("tbody", null, res.activity.length ? res.activity.map(function (a) {
            var refCell = h("td");
            var kind = a.ref && Object.keys(KIND).filter(function (k) { return a.ref.indexOf({ booking: "HC-", firewood: "WF-", shop: "WO-" }[k]) === 0; })[0];
            append(refCell, kind && a.action !== "deleted" ? h("a", { href: "#/" + KIND[kind].path + "/" + a.ref, text: a.ref }) : a.ref || "");
            return h("tr", null, h("td", { text: when(a.at) }), h("td", { text: a.by }), h("td", { text: cap(a.action) }), refCell, h("td", { text: a.detail || "" }));
          }) : h("tr", null, h("td", { colspan: "5", class: "empty", text: "Nothing yet." }))))));
    }).catch(function (e) { show(h("h1", { text: "Activity" }), h("p", { class: "error", text: e.message })); });
  }

  function accountPage() {
    var err = errorLine();
    var form = h("form", { class: "panel" }, h("h3", { text: "Change your password" }),
      field("Current password", h("input", { type: "password", name: "current", autocomplete: "current-password", required: true })), h("br"),
      field("New password (10 or more characters)", h("input", { type: "password", name: "next", autocomplete: "new-password", required: true, minlength: 10 })), h("br"),
      h("button", { type: "submit", text: "Change password" }), err);
    submitter(form, err, function () {
      return api("POST", "password", null, { current: form.elements.current.value, next: form.elements.next.value }).then(function () { form.reset(); toast("Password changed. Other devices are signed out."); });
    });
    var twoStep = h("div", { class: "panel" }, h("h3", { text: "Two-step sign-in" }), h("p", { class: "muted", text: "Loading…" }));
    show(h("h1", { text: me.name || me.email }),
      h("p", { class: "muted", text: me.email + ". " + (me.role === "owner" ? "Owner: you see everything." : accessLine()) }),
      me.fromEnv ? h("p", { class: "info-box", text: "Your password is set in Vercel as ESTATE_OWNER_PASSWORD_HASH. Run npm run hash-password to make a new one." }) : form,
      h("br"), twoStep);
    drawTwoStep(twoStep);
  }

  // "You can change Lettings and Maintenance. You can see Compliance."
  function accessLine() {
    var p = permissionsOf(me), edit = [], view = [];
    FALLBACK_META.groups.forEach(function (g) {
      if (p[g.key] === "edit") edit.push(g.label);
      else if (p[g.key] === "view") view.push(g.label);
    });
    if (!edit.length && !view.length) return "Nothing has been shared with you yet.";
    return (edit.length ? "You can change " + listWords(edit) + ". " : "") + (view.length ? "You can see " + listWords(view) + "." : "");
  }
  function listWords(list) {
    return list.length < 2 ? list.join("") : list.slice(0, -1).join(", ") + " and " + list[list.length - 1];
  }

  function drawTwoStep(box) {
    api("GET", "mfastatus").then(function (st) {
      box.textContent = "";
      append(box, h("h3", { text: "Two-step sign-in" }));
      if (!st.on) {
        append(box, h("p", { text: "Off. With it on, signing in needs your password and a six-digit code from an app on your phone, so a stolen password alone is not enough." }),
          h("button", { type: "button", text: "Turn on two-step sign-in", onclick: function () { mfaSetupPage(false); } }));
        return;
      }
      var err = errorLine();
      var form = h("form", null, field("Current code from your app", h("input", { name: "code", inputmode: "numeric", autocomplete: "one-time-code", required: true, maxlength: 20 })), h("br"),
        st.required ? null : h("button", { type: "submit", name: "off", class: "danger", text: "Turn off" }), " ",
        h("button", { type: "button", class: "secondary", text: "Make new recovery codes", onclick: function () {
          setError(err, "");
          api("POST", "mfacodes", null, { code: form.elements.code.value }).then(function (b) { showRecoveryCodes(b.recoveryCodes, function () { accountPage(); }); }).catch(function (e) { setError(err, e.message); });
        } }), err);
      submitter(form, err, function () {
        if (!confirm("Turn off two-step sign-in?")) return null;
        return api("POST", "mfadisable", null, { code: form.elements.code.value }).then(function (b) { me = b.user; toast("Two-step sign-in is off."); accountPage(); });
      });
      append(box, h("p", { text: "On" + (st.since ? " since " + date(st.since) : "") + ". " + st.recoveryLeft + " of 8 recovery codes left." + (st.required ? " The owner requires it for everyone." : "") }), form);
    }).catch(function (e) { box.textContent = ""; append(box, h("p", { class: "error", text: e.message })); });
  }

  // Set-up: a key to type into the app, then a code to prove it works.
  // `forced` is true when the owner requires it and nothing else is allowed yet.
  function mfaSetupPage(forced) {
    show(h("h1", { text: "Turn on two-step sign-in" }), h("p", { class: "muted", text: "Loading…" }));
    api("POST", "mfabegin").then(function (k) {
      var err = errorLine();
      var form = h("form", { class: "panel" },
        h("h3", { text: "2. Type the six-digit code it shows" }),
        field("Code", h("input", { name: "code", inputmode: "numeric", autocomplete: "one-time-code", required: true, maxlength: 7 })), h("br"),
        h("button", { type: "submit", text: "Turn on" }), forced ? null : [" ", h("a", { href: "#/account", class: "button secondary", text: "Cancel" })], err);
      submitter(form, err, function () {
        return api("POST", "mfaenable", null, { code: form.elements.code.value }).then(function (b) {
          me = b.user;
          showRecoveryCodes(b.recoveryCodes, function () { location.hash = forced ? "#/" : "#/account"; render(); });
        });
      });
      var key = h("p", null, h("code", { text: k.grouped }));
      key.style.fontSize = "1.3em";
      key.style.letterSpacing = "0.05em";
      var uri = h("p", { class: "small muted" }, "Or, if your app takes a link: ", h("code", { text: k.uri }));
      uri.style.wordBreak = "break-all";
      show(h("h1", { text: "Turn on two-step sign-in" }),
        forced ? h("p", { class: "alert-box", text: "The owner asks everyone to use two-step sign-in. Please set it up to carry on." }) : null,
        h("div", { class: "panel" }, h("h3", { text: "1. Add this key to your authenticator app" }),
          h("p", { text: "Open Microsoft Authenticator or Google Authenticator on your phone, choose to add an account, then enter this key by hand. Choose a time-based key if asked." }),
          field("Account name", h("input", { value: "Witherslack Hall Estate (" + me.email + ")", readonly: true })), key, uri),
        h("br"), form);
      form.elements.code.focus();
    }).catch(function (e) { show(h("h1", { text: "Two-step sign-in" }), h("p", { class: "error", text: e.message })); });
  }

  function showRecoveryCodes(codes, done) {
    var list = h("ol", null, codes.map(function (c) { return h("li", null, h("code", { text: c })); }));
    show(h("h1", { text: "Your recovery codes" }),
      h("div", { class: "alert-box" }, h("p", { text: "Write these down or keep them in a password manager. They are shown only now. If you lose your phone, each code lets you sign in once instead of a six-digit code." })),
      h("div", { class: "panel" }, list),
      h("br"), h("button", { type: "button", text: "I have kept them safe", onclick: done }));
  }

  // ------------------------------------------------------------------------
  // Backups (owner)
  // ------------------------------------------------------------------------

  function size(bytes) {
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + " MB";
    return Math.max(1, Math.round(bytes / 1024)) + " KB";
  }

  function backupsPage() {
    if (me.role !== "owner") return show(h("h1", { text: "Backups" }), h("p", { class: "error", text: "Only the owner can see backups." }));
    show(h("h1", { text: "Backups" }), h("p", { class: "muted", text: "Loading…" }));
    api("GET", "backups").then(function (res) {
      var listPart;
      if (!res.configured) {
        listPart = h("div", { class: "info-box" }, h("p", { text: "Nightly backups are not set up yet. In Vercel, connect a Blob store (Storage, Blob) and set these: " + res.missing.join(", ") + "." }),
          h("p", { class: "small", text: "BACKUP_KEY encrypts each backup. Keep a copy of it in a password manager as well: without it a backup cannot be opened." }));
      } else {
        listPart = h("div", { class: "table-wrap" }, h("table", null,
          h("thead", null, h("tr", null, ["Backup", "Taken", "Size", ""].map(function (t, i) { return h("th", { class: i === 2 ? "num" : null, text: t }); }))),
          h("tbody", null, res.backups.length ? res.backups.map(function (b) {
            return h("tr", null, h("td", { text: b.pathname.replace("backups/", "") }), h("td", { text: when(b.uploadedAt) }), h("td", { class: "num", text: size(b.size) }),
              h("td", null, h("button", { type: "button", class: "link", text: "Restore this", onclick: function () { restoreForm({ pathname: b.pathname }, b.pathname.replace("backups/", "")); } })));
          }) : h("tr", null, h("td", { colspan: "4", class: "empty", text: "None yet. The first is taken tonight." })))));
      }
      var fileInput = h("input", { type: "file", accept: "application/json,.json" });
      var fileErr = errorLine();
      show(h("h1", { text: "Backups" }),
        h("p", { class: "muted", text: "Everything in the estate database is backed up every night, encrypted, and kept for " + res.keepDays + " days." }),
        h("div", { class: "panel" }, h("h3", { text: "Download a copy now" }),
          h("p", { class: "small", text: "A full copy as a JSON file, not encrypted. It holds everything, including sign-in details, so keep it somewhere safe." }),
          h("a", { class: "button", href: "/api/admin/?r=backupdownload", text: "Download backup" })),
        h("br"), h("h2", { text: "Nightly backups" }), listPart,
        h("br"), h("div", { class: "panel" }, h("h3", { text: "Restore from a file" }),
          h("p", { class: "small", text: "A file downloaded here, or a nightly backup file (needs BACKUP_KEY to be set). Files over about 4 MB need the restore script instead: node scripts/restore.js <file>." }),
          fileInput, " ", h("button", { type: "button", class: "secondary", text: "Check file", onclick: function () {
            setError(fileErr, "");
            var f = fileInput.files[0];
            if (!f) return setError(fileErr, "Choose a file first.");
            f.text().then(function (text) {
              var snap;
              try { snap = JSON.parse(text); } catch (e) { return setError(fileErr, "That file is not JSON."); }
              restoreForm({ snapshot: snap }, f.name + (snap.takenAt ? ", taken " + when(snap.takenAt) : ""));
            });
          } }), fileErr));
    }).catch(function (e) { show(h("h1", { text: "Backups" }), h("p", { class: "error", text: e.message })); });
  }

  function restoreForm(source, label) {
    var err = errorLine();
    var form = h("form", { class: "panel" },
      h("div", { class: "alert-box" }, h("p", { text: "This replaces everything in the estate database with the backup: every record, setting, user and log. Anything added since the backup was taken is lost." + (ready.backups ? " A copy of things as they are now is saved first." : "") })),
      h("p", null, "Backup: ", h("b", { text: label })),
      field("Type RESTORE to confirm", h("input", { name: "confirm", required: true, autocomplete: "off" })), h("br"),
      h("button", { type: "submit", class: "danger", text: "Restore" }), " ", h("a", { href: "#/backups", class: "button secondary", text: "Cancel", onclick: function (e) { e.preventDefault(); backupsPage(); } }), err);
    submitter(form, err, function () {
      if (form.elements.confirm.value !== "RESTORE") throw new Error("Type RESTORE in capitals to confirm.");
      var payload = { confirm: "RESTORE" };
      if (source.pathname) payload.pathname = source.pathname; else payload.snapshot = source.snapshot;
      return api("POST", "restore", null, payload).then(function (b) {
        toast("Restored " + b.counts.records + " records.");
        // Users may have changed; check the session again.
        return api("GET", "session").then(function (s) { me = s.user; location.hash = "#/"; render(); });
      });
    });
    show(h("h1", { text: "Restore a backup" }), form);
  }

  // ------------------------------------------------------------------------
  // Start
  // ------------------------------------------------------------------------

  // ------------------------------------------------------------------------
  // Extension points for the estate registers (assets/js/estate-*.js)
  // ------------------------------------------------------------------------

  var ext = { pages: {}, nav: [] };
  window.EstateAdmin = {
    // append(el, child, child, ...): takes any number of children, like h().
    h: h, append: function (el) { for (var i = 1; i < arguments.length; i++) append(el, arguments[i]); return el; }, show: show, toast: toast, money: money, toPence: toPence, pounds: pounds,
    date: date, when: when, todayIso: todayIso, cap: cap, field: field, select: select,
    errorLine: errorLine, setError: setError, submitter: submitter, stat: stat,
    canSee: canSee, me: function () { return me; },
    // can("lettings") or can("lettings", "edit"): owners can do everything.
    can: function (group, level) { return can(group, level || "view"); },
    canAny: function (groups, level) { return canAny(groups, level || "view"); },
    permissionsOf: permissionsOf, permissionsMeta: permissionsMeta, listWords: listWords,
    estateGroups: ESTATE_GROUPS.slice(), businessGroups: BUSINESS_GROUPS.slice(),
    // For assets/js/team.js: /api/admin calls, the sign-in layout, the
    // two-step setting, and starting a session after an invitation.
    adminApi: function (method, route, params, payload) { return api(method, route, params, payload); },
    loginBox: loginBox, securityPanel: securityPanel, pill: pill,
    signedIn: function (user) { me = user; },
    ready: function () { return ready; },
    // Calls /api/estate the same way api() calls /api/admin.
    api: function (method, route, params, payload) { return estateApi(method, route, params, payload); },
    exportUrl: function (route, params) {
      var qs = "r=" + encodeURIComponent(route);
      Object.keys(params || {}).forEach(function (k) { if (params[k]) qs += "&" + encodeURIComponent(k) + "=" + encodeURIComponent(params[k]); });
      return "/api/estate/?" + qs;
    },
    page: function (name, fn) { ext.pages[name] = fn; },
    nav: function (href, text, area) { ext.nav.push({ href: href, text: text, area: area }); },
    render: function () { render(); },
    // Redraws the header and sidebar only, such as once estate meta arrives.
    redrawNav: function () { if (me) drawFrame(); },
  };

  function estateApi(method, route, params, payload) {
    var saved = api;
    return saved(method, route, params, payload, "/api/estate/");
  }

  window.addEventListener("hashchange", render);
  api("GET", "session").then(function (res) {
    me = res.user;
    ready = res.ready;
    render();
  }).catch(function () {
    show(h("h1", { text: "Can't reach the estate backend" }), h("p", { text: "The /api/admin function did not answer. Run npm run dev locally, or check the Vercel deployment." }));
  });
})();
