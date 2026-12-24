// The tenant portal (/portal/): sign in with an emailed link, report a
// repair with photos, follow requests and messages, download certificates,
// see the rent statement and the tenancy's key dates. Talks only to the
// portal routes of /api/estate, with the portal's own cookie. Builds every
// element with createElement and textContent, never innerHTML.
(function () {
  "use strict";

  var main = document.querySelector("[data-main]");
  var nav = document.querySelector("[data-nav]");
  var userBox = document.querySelector("[data-user]");
  var toastEl = document.querySelector("[data-toast]");
  var API = "/api/estate/";
  var STORE_KEY = "estatePortalTenancy";

  var state = { me: null, tenancy: null, home: null };

  // ------------------------------------------------------------------------
  // Small helpers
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
    main.classList.remove("pt-enter");
    void main.offsetWidth; // restart the fade
    main.classList.add("pt-enter");
    window.scrollTo(0, 0);
  }
  var toastTimer;
  function toast(text) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 4000);
  }
  function money(p) {
    if (p === null || p === undefined) return "-";
    var s = (Math.abs(p) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return (p < 0 ? "-£" : "£") + s;
  }
  function date(iso) {
    if (!iso) return "-";
    return new Date(iso.slice(0, 10) + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" });
  }
  function shortDate(iso) {
    if (!iso) return "-";
    return new Date(iso.slice(0, 10) + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "Europe/London" });
  }
  // Comms times are "YYYY-MM-DDTHH:MM" in UK time already.
  function stamp(at) {
    if (!at) return "";
    return shortDate(at.slice(0, 10)) + (at.length >= 16 ? ", " + at.slice(11, 16) : "");
  }
  function daysFrom(iso) {
    var today = new Date().toISOString().slice(0, 10);
    return Math.round((Date.parse(iso) - Date.parse(today)) / 86400000);
  }
  function errorLine() { return h("p", { class: "pt-error", role: "alert", hidden: true }); }
  function setError(el, msg) { el.textContent = msg || ""; el.hidden = !msg; }
  function field(label, input, hint) {
    return h("label", { class: "pt-field" }, h("span", { class: "pt-label", text: label }), input, hint ? h("span", { class: "pt-hint", text: hint }) : null);
  }
  function icon(name) {
    var paths = {
      wrench: "M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z",
      chat: "M4 5h16v11H8l-4 4z",
      doc: "M7 3h7l5 5v13H7zM14 3v5h5",
      pound: "M16 7a4 4 0 0 0-8 1c0 3 1 5 0 8h9M7 12h7",
      key: "M14 10a4 4 0 1 1-1.2-2.8L21 15v3h-3v-2h-2v-2z",
      home: "M3 11l9-7 9 7v9H3z",
      arrow: "M5 12h14M13 6l6 6-6 6",
    };
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", "pt-icon");
    var p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", paths[name] || paths.arrow);
    svg.appendChild(p);
    return svg;
  }

  function api(method, route, params, body) {
    var qs = "?r=" + encodeURIComponent(route);
    Object.keys(params || {}).forEach(function (k) {
      if (params[k] !== undefined && params[k] !== null && params[k] !== "") qs += "&" + encodeURIComponent(k) + "=" + encodeURIComponent(params[k]);
    });
    var opts = { method: method, credentials: "same-origin", headers: { Accept: "application/json" } };
    if (method !== "GET") {
      opts.headers["Content-Type"] = "application/json";
      opts.headers["X-Estate-Portal"] = "1";
      opts.body = JSON.stringify(body || {});
    }
    return fetch(API + qs, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401 && route !== "portalverify") {
          state.me = null;
          signInPage(data.error && /ended/.test(data.error) ? data.error : null);
          var stop = new Error(data.error || "Please sign in.");
          stop.silent = true;
          throw stop;
        }
        if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
        return data;
      });
    });
  }
  function failed(err) {
    if (err && err.silent) return;
    show(h("div", { class: "pt-panel" }, h("h2", { text: "Something went wrong" }), h("p", { text: err.message }), h("p", null, h("a", { href: "#/", text: "Back to your home page" }))));
  }

  // ------------------------------------------------------------------------
  // Signing in
  // ------------------------------------------------------------------------

  function signInPage(note) {
    nav.hidden = true;
    userBox.hidden = true;
    var err = errorLine();
    var input = h("input", { type: "email", name: "email", autocomplete: "email", required: true, placeholder: "you@example.com", inputmode: "email" });
    var button = h("button", { type: "submit", class: "pt-btn", text: "Email me a sign-in link" });
    var form = h("form", { class: "pt-form" }, field("Your email address", input, "Use the address the estate office has for you."), button, err);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      setError(err, "");
      button.disabled = true;
      api("POST", "portallink", null, { email: input.value.trim() }).then(function (r) {
        show(h("section", { class: "pt-hero pt-narrow" },
          h("p", { class: "pt-eyebrow", text: "Check your email" }),
          h("h1", { text: "A link is on its way" }),
          h("p", { class: "pt-lede", text: r.message }),
          h("p", { class: "pt-muted", text: "It can take a minute or two. Look in your junk folder if it does not arrive. Open the link on this device." }),
          h("p", null, h("button", { type: "button", class: "pt-btn pt-btn--quiet", text: "Use a different address", onclick: function () { signInPage(); } }))));
      }).catch(function (x) { setError(err, x.message); button.disabled = false; });
    });
    show(h("section", { class: "pt-hero pt-narrow" },
      h("p", { class: "pt-eyebrow", text: "Tenant portal" }),
      h("h1", { text: "Your home, in one place" }),
      h("p", { class: "pt-lede", text: "Report a repair, follow what is happening, download your safety certificates and see your rent statement." }),
      note ? h("p", { class: "pt-alert", text: note }) : null,
      h("div", { class: "pt-panel" }, form),
      h("p", { class: "pt-muted pt-small", text: "No password needed: we email you a link that signs you in. It works once, for 30 minutes." })));
    setTimeout(function () { input.focus(); }, 50);
  }

  function verify(token) {
    show(h("section", { class: "pt-hero pt-narrow" }, h("p", { class: "pt-eyebrow", text: "Signing you in" }), h("h1", { text: "One moment" })));
    // The token leaves the address bar straight away.
    history.replaceState(null, "", location.pathname + "#/");
    api("POST", "portalverify", null, { token: token }).then(function () {
      state.me = null;
      start();
    }).catch(function (e) {
      signInPage(e.message);
    });
  }

  function signOut() {
    api("POST", "portalout").catch(function () { return null; }).then(function () {
      state = { me: null, tenancy: null, home: null };
      signInPage("You have signed out.");
    });
  }

  // ------------------------------------------------------------------------
  // Frame
  // ------------------------------------------------------------------------

  var SECTIONS = [
    ["#/", "Home", "home"],
    ["#/repair", "Report a repair", "wrench"],
    ["#/requests", "My requests", "chat"],
    ["#/certificates", "Certificates", "doc"],
    ["#/rent", "Rent", "pound"],
    ["#/tenancy", "My tenancy", "key"],
  ];

  function drawFrame() {
    var hash = location.hash || "#/";
    nav.textContent = "";
    SECTIONS.forEach(function (s) {
      var here = s[0] === "#/" ? hash === "#/" || hash === "#" : hash.indexOf(s[0]) === 0 || (s[0] === "#/requests" && hash.indexOf("#/request/") === 0);
      nav.appendChild(h("a", { href: s[0], class: here ? "is-here" : null, "aria-current": here ? "page" : null }, icon(s[2]), h("span", { text: s[1] })));
    });
    nav.hidden = false;
    userBox.textContent = "";
    var me = state.me;
    if (me.tenancies.length > 1) {
      var sel = h("select", { "aria-label": "Which home" }, me.tenancies.map(function (t) {
        var o = h("option", { value: t.id, text: t.property || t.id });
        if (t.id === state.tenancy) o.selected = true;
        return o;
      }));
      sel.addEventListener("change", function () {
        state.tenancy = sel.value;
        state.home = null;
        try { localStorage.setItem(STORE_KEY, sel.value); } catch (e) { /* private mode */ }
        route();
      });
      userBox.appendChild(sel);
    }
    userBox.appendChild(h("span", { class: "pt-who", text: me.email }));
    userBox.appendChild(h("button", { type: "button", class: "pt-link", text: "Sign out", onclick: signOut }));
    userBox.hidden = false;
  }

  function loadHome(force) {
    if (state.home && !force) return Promise.resolve(state.home);
    return api("GET", "portalhome", { tenancy: state.tenancy }).then(function (d) {
      state.home = d;
      return d;
    });
  }

  function start() {
    api("GET", "portalme").then(function (me) {
      state.me = me;
      var saved = null;
      try { saved = localStorage.getItem(STORE_KEY); } catch (e) { /* private mode */ }
      var ids = me.tenancies.map(function (t) { return t.id; });
      state.tenancy = ids.indexOf(saved) >= 0 ? saved : ids[0];
      route();
    }).catch(failed);
  }

  function route() {
    if (!state.me) return start();
    drawFrame();
    var parts = (location.hash || "#/").replace(/^#\/?/, "").split("/");
    var page = parts[0] || "";
    if (page === "repair") return repairPage();
    if (page === "requests") return requestsPage();
    if (page === "request" && parts[1]) return requestPage(decodeURIComponent(parts[1]));
    if (page === "certificates") return certificatesPage();
    if (page === "rent") return rentPage();
    if (page === "tenancy") return tenancyPage();
    return homePage();
  }

  function loading(title) {
    show(h("h1", { class: "pt-title", text: title }), h("div", { class: "pt-skeleton" }, h("div"), h("div"), h("div")));
  }

  function pageHead(eyebrow, title, lede) {
    return h("header", { class: "pt-head" }, eyebrow ? h("p", { class: "pt-eyebrow", text: eyebrow }) : null, h("h1", { class: "pt-title", text: title }), lede ? h("p", { class: "pt-lede", text: lede }) : null);
  }

  function statusPill(r) {
    var tone = !r.open ? "done" : r.status === "waiting-tenant" ? "you" : r.status === "new" ? "new" : "moving";
    return h("span", { class: "pt-pill pt-pill--" + tone, text: r.statusText });
  }

  function nextLine(next) {
    if (!next) return null;
    var d = daysFrom(next.due);
    return h("span", { class: "pt-next" + (d < 0 ? " is-late" : "") }, next.label + " " + shortDate(next.due));
  }

  // ------------------------------------------------------------------------
  // Home
  // ------------------------------------------------------------------------

  function greeting() {
    var hr = Number(new Date().toLocaleString("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: "Europe/London" }));
    return hr < 12 ? "Good morning" : hr < 18 ? "Good afternoon" : "Good evening";
  }

  function homePage() {
    loading("Your home");
    loadHome(true).then(function (d) {
      var t = d.tenancy;
      var open = d.requests.filter(function (r) { return r.open; });
      var pos = d.rent.position || {};
      var firstName = String(t.tenant || "").split(/[\s,&]+/)[0];
      var certIssues = d.certificates.filter(function (c) { return !c.current; }).length;
      show(
        h("section", { class: "pt-hero" },
          h("p", { class: "pt-eyebrow", text: greeting() + (firstName ? ", " + firstName : "") }),
          h("h1", { text: t.property || "Your home" }),
          t.address ? h("p", { class: "pt-lede", text: t.address }) : null,
          h("div", { class: "pt-actions" },
            h("a", { class: "pt-btn", href: "#/repair" }, icon("wrench"), " Report a repair"),
            open.length ? h("a", { class: "pt-btn pt-btn--quiet", href: "#/requests", text: "Follow my requests" }) : null)),
        h("div", { class: "pt-tiles" },
          tile("#/requests", "Open requests", String(open.length), open.length ? (open[0].next ? open[0].next.label + " " + shortDate(open[0].next.due) : open[0].statusText) : "Nothing outstanding"),
          tile("#/rent", "Next rent due", pos.nextRentDue ? shortDate(pos.nextRentDue) : "-", pos.tracked ? (pos.arrears ? money(pos.arrears) + " outstanding" : pos.credit ? money(pos.credit) + " in credit" : "Up to date") : "Statement not started yet", pos.arrears > 0),
          tile("#/certificates", "Certificates", String(d.certificates.length), certIssues ? certIssues + " being renewed" : d.certificates.length ? "All current" : "None online yet")),
        open.length ? h("section", { class: "pt-panel" },
          h("div", { class: "pt-bar" }, h("h2", { text: "What is happening" }), h("a", { href: "#/requests", class: "pt-small", text: "All requests" })),
          h("ul", { class: "pt-list" }, open.slice(0, 3).map(requestItem))) : null,
        d.keyDates.length ? h("section", { class: "pt-panel" },
          h("h2", { text: "Coming up" }),
          h("ul", { class: "pt-dates" }, d.keyDates.filter(function (k) { return daysFrom(k.date) >= 0; }).slice(0, 4).map(function (k) {
            return h("li", null, h("time", { text: shortDate(k.date) }), h("span", { text: k.label }));
          }))) : null,
        emergencyNote(d.office));
    }).catch(failed);
  }

  function tile(href, label, value, sub, alert) {
    return h("a", { class: "pt-tile" + (alert ? " is-alert" : ""), href: href },
      h("span", { class: "pt-tile__label", text: label }),
      h("b", { text: value }),
      h("span", { class: "pt-tile__sub", text: sub }));
  }

  function emergencyNote(office) {
    return h("aside", { class: "pt-note" },
      h("h3", { text: "In an emergency" }),
      h("p", { text: "If you smell gas, call the National Gas Emergency Service on 0800 111 999 straight away. For a flood, no heat in cold weather or unsafe electrics, " + (office && office.phone ? "phone the estate office on " + office.phone + " as well as reporting it here." : "phone the estate office as well as reporting it here.") }));
  }

  function requestItem(r) {
    return h("li", null, h("a", { class: "pt-row", href: "#/request/" + encodeURIComponent(r.id) },
      h("span", { class: "pt-row__main" },
        h("b", { text: r.title }),
        h("span", { class: "pt-small pt-muted", text: "Reported " + date(r.opened) + " · ref " + r.id })),
      h("span", { class: "pt-row__side" }, statusPill(r), nextLine(r.next))));
  }

  // ------------------------------------------------------------------------
  // Report a repair
  // ------------------------------------------------------------------------

  // Shrinks a photo to a JPEG no bigger than `budget` bytes, trying smaller
  // sizes and lower quality until it fits.
  function shrink(file, budget) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        var side = 1600;
        var quality = 0.82;
        function attempt(n) {
          var scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
          var canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
          canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
          canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
          canvas.toBlob(function (blob) {
            if (!blob) return reject(new Error("That photo could not be read."));
            if (blob.size <= budget || n >= 6) {
              URL.revokeObjectURL(url);
              return resolve(blob);
            }
            side = Math.round(side * 0.8);
            quality = Math.max(0.5, quality - 0.08);
            attempt(n + 1);
          }, "image/jpeg", quality);
        }
        attempt(0);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("That file is not a photo we can read. Try a JPEG or PNG.")); };
      img.src = url;
    });
  }
  function toBase64(blob) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result).split(",")[1]); };
      r.onerror = function () { reject(new Error("That photo could not be read.")); };
      r.readAsDataURL(blob);
    });
  }

  function repairPage() {
    var me = state.me;
    var max = me.maxPhotos || 5;
    var limit = Math.floor((me.maxPhotoBytes || 3000000) * 0.95);
    var photos = []; // { blob, url }
    var err = errorLine();
    var catWrap = h("div", { class: "pt-chips", role: "radiogroup", "aria-label": "What needs repairing" });
    var category = "";
    (me.categories || []).forEach(function (c) {
      var b = h("button", { type: "button", class: "pt-chip", role: "radio", "aria-checked": "false", text: c[1], onclick: function () {
        category = c[0];
        Array.prototype.forEach.call(catWrap.children, function (x) { x.setAttribute("aria-checked", x === b ? "true" : "false"); });
        dampTip.hidden = category !== "damp-mould";
      } });
      catWrap.appendChild(b);
    });
    var dampTip = h("p", { class: "pt-hint pt-tip", hidden: true, text: "Damp and mould are treated as a possible health hazard. We will arrange to inspect within 10 working days, and tell you in writing what we found." });
    var where = h("input", { type: "text", name: "location", maxlength: "120", placeholder: "Kitchen, back bedroom, outside" });
    var description = h("textarea", { name: "description", rows: "5", maxlength: "4000", placeholder: "What is wrong, when it started, and anything you have tried." });
    var emergency = h("input", { type: "checkbox", name: "emergency" });
    var emergencyHint = h("p", { class: "pt-alert", hidden: true, text: "Please also phone the estate office now" + (me.office && me.office.phone ? " on " + me.office.phone : "") + ", so someone can act today. If you smell gas, call 0800 111 999 first." });
    emergency.addEventListener("change", function () { emergencyHint.hidden = !emergency.checked; });
    var consent = h("input", { type: "checkbox", name: "consent", checked: true });
    var accessNotes = h("input", { type: "text", name: "accessNotes", maxlength: "300", placeholder: "Best days or times, pets, a key safe" });
    var gallery = h("div", { class: "pt-gallery" });
    var fileInput = h("input", { type: "file", accept: "image/*", multiple: true, class: "pt-file" });
    var photoNote = h("span", { class: "pt-hint" });
    function total() { return photos.reduce(function (n, p) { return n + p.blob.size; }, 0); }
    function drawPhotos() {
      gallery.textContent = "";
      photos.forEach(function (p, i) {
        gallery.appendChild(h("figure", null, h("img", { src: p.url, alt: "Photo " + (i + 1) }),
          h("button", { type: "button", class: "pt-remove", "aria-label": "Remove photo " + (i + 1), text: "Remove", onclick: function () {
            URL.revokeObjectURL(p.url);
            photos.splice(i, 1);
            drawPhotos();
          } })));
      });
      if (photos.length < max) gallery.appendChild(h("label", { class: "pt-add" }, fileInput, h("span", { text: photos.length ? "Add another" : "Add photos" }), h("small", { text: "Up to " + max })));
      photoNote.textContent = photos.length ? photos.length + " of " + max + ", " + (total() / 1000000).toFixed(1) + " MB" : "Photos help us send the right person with the right parts.";
    }
    fileInput.addEventListener("change", function () {
      var files = Array.prototype.slice.call(fileInput.files || [], 0, max - photos.length);
      fileInput.value = "";
      setError(err, "");
      var each = Math.floor(limit / max);
      files.reduce(function (p, f) {
        return p.then(function () {
          return shrink(f, each).then(function (blob) { photos.push({ blob: blob, url: URL.createObjectURL(blob) }); drawPhotos(); });
        });
      }, Promise.resolve()).catch(function (x) { setError(err, x.message); });
    });
    drawPhotos();

    var button = h("button", { type: "submit", class: "pt-btn", text: "Send report" });
    var form = h("form", { class: "pt-form" },
      h("fieldset", null, h("legend", { text: "What needs repairing?" }), catWrap, dampTip),
      field("Where in your home", where),
      field("What is wrong", description),
      h("fieldset", null, h("legend", { text: "Photos" }), gallery, photoNote),
      h("label", { class: "pt-check" }, emergency, h("span", null, h("b", { text: "This is an emergency" }), h("small", { text: "A danger to health or the building: a leak you cannot stop, no heating or hot water in cold weather, unsafe electrics." }))),
      emergencyHint,
      h("label", { class: "pt-check" }, consent, h("span", null, h("b", { text: "You may come in to inspect and do the work" }), h("small", { text: "We will always arrange a time with you first." }))),
      field("Access notes (optional)", accessNotes),
      err,
      h("div", { class: "pt-actions" }, button));
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      setError(err, "");
      if (!category) return setError(err, "Choose what needs repairing.");
      if (description.value.trim().length < 5) return setError(err, "Tell us what is wrong.");
      if (total() > limit) return setError(err, "The photos are too large together. Remove one and try again.");
      button.disabled = true;
      button.textContent = "Sending…";
      Promise.all(photos.map(function (p) { return toBase64(p.blob); })).then(function (b64) {
        return api("POST", "portalrepair", null, {
          tenancy: state.tenancy,
          category: category,
          location: where.value.trim(),
          description: description.value.trim(),
          emergency: emergency.checked,
          consent: consent.checked,
          accessNotes: accessNotes.value.trim(),
          photos: b64.map(function (s) { return { dataBase64: s }; }),
        });
      }).then(function (r) {
        photos.forEach(function (p) { URL.revokeObjectURL(p.url); });
        state.home = null;
        reported(r);
      }).catch(function (x) {
        if (x.silent) return;
        setError(err, x.message);
        button.disabled = false;
        button.textContent = "Send report";
      });
    });
    show(pageHead("Report a repair", "What needs fixing?", "Tell us what is wrong and we will take it from there. You will get a reference straight away, and an email to confirm."), h("div", { class: "pt-panel" }, form));
  }

  function reported(r) {
    var steps = [
      ["Now", r.acknowledged ? "We have emailed you a copy with your reference." : "Your report is with the estate office."],
      ["Within 2 working days", "We contact you to arrange the next step."],
      ["Until it is done", "We keep you updated at least every two weeks. You can follow it and reply under My requests."],
    ];
    show(h("section", { class: "pt-hero pt-narrow" },
      h("p", { class: "pt-eyebrow", text: "Report received" }),
      h("h1", { text: "Thank you" }),
      h("p", { class: "pt-lede" }, "Your reference is ", h("b", { class: "pt-ref", text: r.case }), "."),
      r.emergency ? h("p", { class: "pt-alert", text: "You marked this as an emergency. Please phone the estate office now" + (r.officePhone ? " on " + r.officePhone : "") + " so someone can act today." }) : null,
      r.photos && r.photos.failed ? h("p", { class: "pt-alert", text: r.photos.failed + " photo" + (r.photos.failed === 1 ? "" : "s") + " could not be saved. Your report is safe; you can send photos by replying to our email." }) : null,
      h("ol", { class: "pt-steps" }, steps.map(function (s) { return h("li", null, h("b", { text: s[0] }), h("span", { text: s[1] })); })),
      h("div", { class: "pt-actions" },
        h("a", { class: "pt-btn", href: "#/request/" + encodeURIComponent(r.case), text: "See this request" }),
        h("a", { class: "pt-btn pt-btn--quiet", href: "#/", text: "Back to home" }))));
  }

  // ------------------------------------------------------------------------
  // Requests and messages
  // ------------------------------------------------------------------------

  function requestsPage() {
    loading("My requests");
    loadHome(true).then(function (d) {
      var open = d.requests.filter(function (r) { return r.open; });
      var done = d.requests.filter(function (r) { return !r.open; });
      show(pageHead("My requests", "Repairs and requests", "Everything you have raised with the estate in the last year, and where it has got to."),
        h("section", { class: "pt-panel" }, h("h2", { text: "Open" }),
          open.length ? h("ul", { class: "pt-list" }, open.map(requestItem)) : h("p", { class: "pt-muted", text: "Nothing open. " }, h("a", { href: "#/repair", text: "Report a repair" }))),
        done.length ? h("section", { class: "pt-panel" }, h("h2", { text: "Put right" }), h("ul", { class: "pt-list" }, done.map(requestItem))) : null);
    }).catch(failed);
  }

  function requestPage(id) {
    loading("Request");
    api("GET", "portalcase", { tenancy: state.tenancy, id: id }).then(function (c) { drawRequest(c); }).catch(failed);
  }

  function drawRequest(c) {
    var err = errorLine();
    var text = h("textarea", { rows: "3", maxlength: "4000", placeholder: "Write to the estate office about this request" });
    var button = h("button", { type: "submit", class: "pt-btn", text: "Send" });
    var form = h("form", { class: "pt-reply" }, text, h("div", { class: "pt-actions" }, button), err);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (!text.value.trim()) return setError(err, "Write your message.");
      button.disabled = true;
      api("POST", "portalreply", null, { tenancy: state.tenancy, case: c.id, text: text.value }).then(function (next) {
        toast("Sent. The estate office will reply here and by email.");
        drawRequest(next);
      }).catch(function (x) { if (!x.silent) { setError(err, x.message); button.disabled = false; } });
    });
    var thread = h("ol", { class: "pt-thread" }, c.messages.map(function (m) {
      var cls = m.fromUs ? "is-us" : "is-you";
      if (!m.body) return h("li", { class: "pt-event" }, h("span", { text: m.kind + (m.fromUs ? " from the estate office" : " from you") + ", " + stamp(m.at) }));
      return h("li", { class: "pt-msg " + cls },
        h("div", { class: "pt-msg__meta" }, h("b", { text: m.fromUs ? "Estate office" : "You" }), h("span", { text: stamp(m.at) })),
        m.subject ? h("p", { class: "pt-msg__subject", text: m.subject }) : null,
        h("p", { class: "pt-msg__body", text: m.body }));
    }));
    show(
      h("p", { class: "pt-back" }, h("a", { href: "#/requests", text: "All requests" })),
      pageHead("Reference " + c.id, c.title, null),
      h("div", { class: "pt-summary" },
        h("div", null, h("span", { class: "pt-label", text: "Status" }), statusPill(c)),
        h("div", null, h("span", { class: "pt-label", text: "Reported" }), h("span", { text: date(c.opened) })),
        c.next ? h("div", null, h("span", { class: "pt-label", text: c.next.label }), h("span", { text: date(c.next.due) })) : null,
        c.resolved ? h("div", null, h("span", { class: "pt-label", text: "Put right" }), h("span", { text: date(c.resolved) })) : null),
      h("section", { class: "pt-panel" }, h("h2", { text: "Messages" }),
        c.messages.length ? thread : h("p", { class: "pt-muted", text: "No messages yet." }),
        form,
        c.open ? null : h("p", { class: "pt-hint", text: "This request is closed. If the problem has come back, write here or report it again." })));
  }

  // ------------------------------------------------------------------------
  // Certificates
  // ------------------------------------------------------------------------

  function certificatesPage() {
    loading("Certificates");
    loadHome(true).then(function (d) {
      var phone = d.office && d.office.phone;
      show(pageHead("Certificates", "Safety certificates", "The latest certificates for your home. Download a copy whenever you need one."),
        d.certificates.length ? h("div", { class: "pt-certs" }, d.certificates.map(function (c) {
          return h("article", { class: "pt-cert" },
            h("div", { class: "pt-cert__head" }, icon("doc"), h("h3", { text: c.label })),
            h("dl", null,
              h("dt", { text: "Issued" }), h("dd", { text: date(c.issued) }),
              c.certType === "epc" ? [h("dt", { text: "Rating" }), h("dd", { text: c.rating || "-" })] : null,
              h("dt", { text: "Valid until" }), h("dd", { text: c.expires ? date(c.expires) : "-" })),
            h("p", null, h("span", { class: "pt-pill pt-pill--" + (c.current ? "done" : "you"), text: c.current ? "Current" : "Renewal due" })),
            c.hasFile
              ? h("a", { class: "pt-btn pt-btn--quiet", href: API + "?r=portalcert&tenancy=" + encodeURIComponent(state.tenancy) + "&id=" + encodeURIComponent(c.id), download: "" , text: "Download" })
              : h("p", { class: "pt-hint", text: "Not online yet. Ask the estate office for a copy" + (phone ? " on " + phone : "") + "." }));
        })) : h("section", { class: "pt-panel" }, h("p", { class: "pt-muted", text: "No certificates are online for your home yet. The estate office can send you copies." })));
    }).catch(failed);
  }

  // ------------------------------------------------------------------------
  // Rent
  // ------------------------------------------------------------------------

  var FREQ = { monthly: "monthly", quarterly: "quarterly", "half-yearly": "half-yearly", yearly: "yearly", weekly: "weekly", "four-weekly": "every four weeks" };

  function rentPage() {
    loading("Rent");
    loadHome(true).then(function (d) {
      var r = d.rent;
      var pos = r.position || {};
      var rows = [];
      (r.dues || []).forEach(function (x) { rows.push({ date: x.date, what: "Rent due", due: x.amount, paid: null }); });
      (r.receipts || []).forEach(function (x) { rows.push({ date: x.date, what: "Payment received", due: null, paid: x.amount }); });
      var bf = pos.broughtForward || 0;
      rows.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : (a.due ? -1 : 1); });
      if (bf) rows.unshift({ date: pos.rentYearStart, what: bf > 0 ? "Balance brought forward" : "Credit brought forward", due: bf > 0 ? bf : null, paid: bf < 0 ? -bf : null });
      var running = 0;
      var balance;
      if (pos.arrears) balance = h("div", { class: "pt-balance is-owed" }, h("span", { text: "Outstanding" }), h("b", { text: money(pos.arrears) }), pos.arrearsSince ? h("small", { text: "Since " + date(pos.arrearsSince) }) : null);
      else if (pos.credit) balance = h("div", { class: "pt-balance" }, h("span", { text: "In credit" }), h("b", { text: money(pos.credit) }));
      else balance = h("div", { class: "pt-balance is-good" }, h("span", { text: "Balance" }), h("b", { text: "Up to date" }));
      show(pageHead("Rent", "Rent statement", r.rent ? "Your rent is " + money(r.rent) + " a year, paid " + (FREQ[r.frequency] || r.frequency || "monthly") + " in advance." : null),
        pos.tracked ? h("div", { class: "pt-tiles" },
          h("div", { class: "pt-tile" }, h("span", { class: "pt-tile__label", text: "Due this rent year" }), h("b", { text: money(pos.rentDueToDate) }), h("span", { class: "pt-tile__sub", text: "From " + date(pos.rentYearStart) + (bf > 0 ? ", plus " + money(bf) + " brought forward" : bf < 0 ? ", less " + money(-bf) + " credit brought forward" : "") })),
          h("div", { class: "pt-tile" }, h("span", { class: "pt-tile__label", text: "Received" }), h("b", { text: money(pos.receivedToDate) }), h("span", { class: "pt-tile__sub", text: (r.receipts || []).length + " payment" + ((r.receipts || []).length === 1 ? "" : "s") })),
          balance) : h("section", { class: "pt-panel" }, h("p", { class: "pt-muted", text: "The estate has not started keeping your rent statement here yet. Ask the estate office if you need one." })),
        pos.nextRentDue ? h("p", { class: "pt-lede", text: "Next rent due " + date(pos.nextRentDue) + "." }) : null,
        pos.tracked && rows.length ? h("section", { class: "pt-panel" }, h("h2", { text: "This rent year" }),
          h("div", { class: "pt-table" }, h("table", null,
            h("thead", null, h("tr", null, h("th", { text: "Date" }), h("th", { text: "" }), h("th", { class: "num", text: "Due" }), h("th", { class: "num", text: "Paid" }), h("th", { class: "num", text: "Balance" }))),
            h("tbody", null, rows.map(function (x) {
              running += (x.due || 0) - (x.paid || 0);
              return h("tr", null, h("td", { text: shortDate(x.date) }), h("td", { text: x.what }), h("td", { class: "num", text: x.due ? money(x.due) : "" }), h("td", { class: "num", text: x.paid ? money(x.paid) : "" }), h("td", { class: "num", text: running > 0 ? money(running) : running < 0 ? money(-running) + " credit" : "£0.00" }));
            })))),
          h("p", { class: "pt-hint", text: "Payments can take a few days to show here after they reach the estate's bank." })) : null,
        h("section", { class: "pt-panel" }, h("h2", { text: "How to pay" }),
          r.howToPay ? h("p", { class: "pt-pre", text: r.howToPay }) : h("p", { class: "pt-muted", text: "Ask the estate office for the estate's bank details." }),
          h("p", null, "Please use ", h("b", { class: "pt-ref", text: r.reference }), " as your payment reference.")));
    }).catch(failed);
  }

  // ------------------------------------------------------------------------
  // Tenancy
  // ------------------------------------------------------------------------

  function tenancyPage() {
    loading("My tenancy");
    loadHome(true).then(function (d) {
      var t = d.tenancy;
      var facts = [
        ["Home", [t.property, t.address].filter(Boolean).join(", ")],
        ["Tenant", t.tenant],
        ["Type of tenancy", t.type],
        ["Started", t.startDate ? date(t.startDate) : null],
        ["Fixed term ends", t.endDate ? date(t.endDate) : null],
        ["Deposit", t.depositAmount ? money(t.depositAmount) + (t.depositScheme ? ", protected with " + t.depositScheme : "") : null],
        ["Email we hold", t.tenantEmail],
        ["Phone we hold", t.tenantPhone],
      ].filter(function (f) { return f[1]; });
      show(pageHead("My tenancy", "Your tenancy", "The main facts and dates. Tell the estate office if anything here is wrong or your contact details change."),
        h("section", { class: "pt-panel" }, h("dl", { class: "pt-facts" }, facts.map(function (f) { return [h("dt", { text: f[0] }), h("dd", { text: f[1] })]; }))),
        d.keyDates.length ? h("section", { class: "pt-panel" }, h("h2", { text: "Key dates" }),
          h("ul", { class: "pt-dates" }, d.keyDates.map(function (k) {
            var past = daysFrom(k.date) < 0;
            return h("li", { class: past ? "is-past" : null }, h("time", { text: date(k.date) }), h("span", { text: k.label }));
          }))) : null,
        emergencyNote(d.office));
    }).catch(failed);
  }

  // ------------------------------------------------------------------------
  // Start
  // ------------------------------------------------------------------------

  window.addEventListener("hashchange", function () {
    var m = /^#t=([A-Za-z0-9_.-]+)$/.exec(location.hash);
    if (m) return verify(m[1]);
    if (state.me) route();
  });
  var first = /^#t=([A-Za-z0-9_.-]+)$/.exec(location.hash);
  if (first) verify(first[1]);
  else start();
})();
