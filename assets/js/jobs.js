// The contractor's job sheet: /jobs/?t=<link token>. No sign-in; the token
// opens one job. Built for a phone on site: big targets, one thing at a time,
// photos shrunk before sending so a mobile signal copes.
(function () {
  "use strict";

  var main = document.getElementById("main");
  var toastEl = document.querySelector("[data-toast]");
  var token = new URLSearchParams(location.search).get("t") || "";
  var state = null;
  var busy = false;

  var STEPS = [["sent", "Sent"], ["accepted", "Accepted"], ["booked", "Booked"], ["on-site", "On site"], ["done", "Done"], ["invoiced", "Invoiced"]];
  var ORDER = { sent: 0, viewed: 0, accepted: 1, booked: 2, "on-site": 3, done: 4, invoiced: 5 };
  var MAX_SIDE = 2000; // photos are scaled to this many pixels on the long side
  var KIND_LABEL = { before: "Before photo", after: "After photo", invoice: "Invoice", certificate: "Certificate" };

  // ------------------------------------------------------------------------
  // Small DOM helpers (text only, never innerHTML)
  // ------------------------------------------------------------------------

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === "text") el.textContent = v;
        else if (k === "class") el.className = v;
        else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
        else if (k === "value") el.value = v;
        else if (k === "checked") el.checked = Boolean(v);
        else el.setAttribute(k, v === true ? "" : v);
      });
    }
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, child) {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) return child.forEach(function (c) { add(el, c); });
    el.appendChild(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
  }
  function show() {
    main.textContent = "";
    for (var i = 0; i < arguments.length; i++) add(main, arguments[i]);
  }
  var toastTimer;
  function toast(text) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 3200);
  }

  function money(p) {
    if (p === null || p === undefined) return "-";
    return "£" + (p / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }
  function toPence(text) {
    var clean = String(text || "").replace(/[£,\s]/g, "");
    if (clean === "") return null;
    if (!/^\d+(\.\d{1,2})?$/.test(clean)) return NaN;
    return Math.round(parseFloat(clean) * 100);
  }
  function longDate(iso) {
    if (!iso) return "-";
    return new Date(iso + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" });
  }
  function shortDate(iso) {
    if (!iso) return "-";
    return new Date(iso + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Europe/London" });
  }
  function when(iso) {
    return new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
  }
  function todayIso() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
  }
  function daysFrom(today, iso) {
    return Math.round((Date.parse(iso) - Date.parse(today)) / 86400000);
  }

  // ------------------------------------------------------------------------
  // Talking to the estate
  // ------------------------------------------------------------------------

  function call(method, route, payload) {
    var url = "/api/estate/?r=" + route + (method === "GET" ? "&t=" + encodeURIComponent(token) : "");
    var opts = { method: method, headers: { Accept: "application/json" }, credentials: "omit", cache: "no-store" };
    if (payload) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(Object.assign({ t: token }, payload));
    }
    return fetch(url, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var e = new Error(data.error || (res.status === 413 ? "That file is too large." : "Something went wrong. Please try again."));
          e.status = res.status;
          e.reason = data.reason;
          throw e;
        }
        return data;
      });
    }, function () { throw new Error("No connection. Check your signal and try again."); });
  }

  // Runs one update, keeping the button busy until the page is redrawn.
  function act(button, promise, message) {
    if (busy) return;
    busy = true;
    var label = button ? button.textContent : "";
    if (button) { button.disabled = true; button.classList.add("is-busy"); button.textContent = "Sending…"; }
    return promise().then(function (data) {
      busy = false;
      state = data;
      render();
      if (message) toast(message);
    }).catch(function (e) {
      busy = false;
      if (button) { button.disabled = false; button.classList.remove("is-busy"); button.textContent = label; }
      if (e.status === 404 || e.status === 410) return fatal(e.message);
      toast(e.message);
      var err = button && button.form && button.form.querySelector(".j-err");
      if (err) { err.textContent = e.message; err.hidden = false; }
    });
  }

  function update(button, payload, message) {
    return act(button, function () { return call("POST", "jobsheetupdate", payload); }, message);
  }

  // ------------------------------------------------------------------------
  // Files
  // ------------------------------------------------------------------------

  function readDataUrl(blob) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result)); };
      r.onerror = function () { reject(new Error("Could not read the file.")); };
      r.readAsDataURL(blob);
    });
  }

  // Phone photos are often 4 to 8 MB. Scale to MAX_SIDE and re-encode as
  // JPEG so they fit the 3.2 MB limit and send quickly on a weak signal.
  function shrink(file) {
    if (!/^image\/(jpeg|png|heic|heif|webp)$/i.test(file.type) || typeof document.createElement("canvas").toBlob !== "function") return Promise.resolve(file);
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        var scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
        if (scale === 1 && file.size < 2500000 && /jpeg|png/i.test(file.type)) { URL.revokeObjectURL(url); return resolve(file); }
        var c = document.createElement("canvas");
        c.width = Math.round(img.naturalWidth * scale);
        c.height = Math.round(img.naturalHeight * scale);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        c.toBlob(function (blob) {
          if (!blob) return resolve(file);
          blob.name = file.name.replace(/\.[^.]+$/, "") + ".jpg";
          resolve(blob);
        }, "image/jpeg", 0.82);
      };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    });
  }

  function sendFile(file, kind, extra) {
    var limit = state.limits.maxBytes;
    var step = /^image\//.test(file.type) ? shrink(file) : Promise.resolve(file);
    return step.then(function (f) {
      if (f.size > limit) throw new Error("That file is over " + (limit / 1e6).toFixed(1) + " MB. Send a smaller photo, or a PDF.");
      return readDataUrl(f).then(function (data) {
        return call("POST", "jobsheetupload", Object.assign({ kind: kind, filename: f.name || file.name, dataBase64: data }, extra || {}));
      });
    });
  }

  // ------------------------------------------------------------------------
  // Pieces of the page
  // ------------------------------------------------------------------------

  function pill(text, tone) {
    return h("span", { class: "j-pill" + (tone ? " j-pill--" + tone : ""), text: text });
  }

  function progress(status) {
    if (status === "declined") return h("div", { class: "j-declined" }, pill("Declined", "bad"), state.sheet.declineReason ? h("p", { text: "You said: " + state.sheet.declineReason }) : null);
    var at = ORDER[status] || 0;
    return h("ol", { class: "j-steps", "aria-label": "Progress" }, STEPS.map(function (s, i) {
      var cls = i < at ? "is-done" : i === at ? "is-now" : "";
      return h("li", { class: cls, "aria-current": i === at ? "step" : null }, h("span", { class: "j-steps__dot" }), h("span", { class: "j-steps__label", text: s[1] }));
    }));
  }

  function fact(label, value, extra) {
    if (value === null || value === undefined || value === "") return null;
    return h("div", { class: "j-fact" }, h("dt", { text: label }), h("dd", null, value, extra || null));
  }

  function mapsLink(p) {
    var q = [p.name, p.address, p.postcode].filter(Boolean).join(", ");
    return h("a", { class: "j-link", href: "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(q), target: "_blank", rel: "noopener noreferrer", text: "Open in maps" });
  }

  // Phone numbers in the tenant contact become tap-to-call links.
  function contactLine(text) {
    var out = [];
    var re = /(\+?\d[\d ]{8,}\d)/g;
    var last = 0;
    var m;
    while ((m = re.exec(text))) {
      out.push(text.slice(last, m.index));
      out.push(h("a", { class: "j-link", href: "tel:" + m[1].replace(/\s/g, ""), text: m[1] }));
      last = m.index + m[1].length;
    }
    out.push(text.slice(last));
    return out;
  }

  function hero() {
    var s = state.sheet;
    var p = state.property;
    var today = state.today;
    var target = s.targetDate ? daysFrom(today, s.targetDate) : null;
    return h("section", { class: "j-hero" },
      h("p", { class: "j-eyebrow" }, s.kind, s.ref ? " · " + s.ref : ""),
      h("h1", { text: s.title }),
      h("div", { class: "j-tags" },
        s.priority ? pill(s.priority, s.priority === "Emergency" ? "bad" : s.priority === "Urgent" ? "warn" : null) : null,
        s.category ? pill(s.category) : null,
        s.hazard ? pill("Hazard to health", "bad") : null),
      p ? h("p", { class: "j-where" }, h("strong", { text: p.name }), p.address || p.postcode ? h("span", { text: [p.address, p.postcode].filter(Boolean).join(", ") }) : null, mapsLink(p)) : null,
      progress(s.status),
      h("dl", { class: "j-facts" },
        fact("Target date", s.targetDate ? longDate(s.targetDate) : null, target !== null && !["done", "invoiced", "declined"].includes(s.status) ? h("span", { class: "j-sub" + (target < 0 ? " is-late" : ""), text: target < 0 ? (-target) + " days ago" : target === 0 ? "Today" : "in " + target + " day" + (target === 1 ? "" : "s") }) : null),
        fact("Booked for", s.bookedFor ? longDate(s.bookedFor) : null),
        fact("Done on", s.doneOn ? longDate(s.doneOn) : null),
        fact("Cost limit", s.costLimit ? money(s.costLimit) : null, s.costLimit ? h("span", { class: "j-sub", text: "Call the office before going over this." }) : null)));
  }

  function block(title, body, cls) {
    return h("section", { class: "j-card" + (cls ? " " + cls : "") }, title ? h("h2", { text: title }) : null, body);
  }

  function details() {
    var s = state.sheet;
    var parts = [];
    if (s.instructions) parts.push(block("What to do", h("p", { class: "j-pre", text: s.instructions })));
    if (s.access || s.tenantContact) {
      parts.push(block("Access", [
        s.access ? h("p", { class: "j-pre", text: s.access }) : null,
        s.tenantContact ? h("p", { class: "j-contact" }, h("span", { class: "j-label", text: "Tenant" }), contactLine(s.tenantContact)) : null,
      ]));
    }
    return parts;
  }

  function errLine() {
    return h("p", { class: "j-err", role: "alert", hidden: true });
  }

  // The one thing to do next, as large buttons, with forms that open in place.
  function actions() {
    var next = state.next || [];
    if (!next.length) return null;
    var holder = h("div", { class: "j-actions" });
    var panel = h("div");
    function open(fn) {
      return function () {
        panel.textContent = "";
        add(panel, fn());
        var first = panel.querySelector("input, textarea, select");
        if (first) first.focus();
      };
    }
    var btns = [];
    if (next.indexOf("accept") !== -1) {
      btns.push(h("button", { type: "button", class: "j-btn j-btn--primary", text: "Accept the job", onclick: function (e) { update(e.currentTarget, { action: "accept" }, "Accepted. Thank you."); } }));
    }
    if (next.indexOf("book") !== -1) btns.push(h("button", { type: "button", class: "j-btn" + (next.indexOf("accept") === -1 ? " j-btn--primary" : ""), text: state.sheet.bookedFor ? "Change the date" : "Book a date", onclick: open(bookForm) }));
    if (next.indexOf("onsite") !== -1) btns.push(h("button", { type: "button", class: "j-btn j-btn--primary", text: "I'm on site", onclick: function (e) { update(e.currentTarget, { action: "onsite" }, "Marked on site."); } }));
    if (next.indexOf("done") !== -1) btns.push(h("button", { type: "button", class: "j-btn" + (state.sheet.status === "on-site" ? " j-btn--primary" : ""), text: "Mark the job done", onclick: open(doneForm) }));
    if (next.indexOf("decline") !== -1) btns.push(h("button", { type: "button", class: "j-btn j-btn--quiet", text: "I can't do this job", onclick: open(declineForm) }));
    add(holder, btns);
    return block(headline(), [holder, panel], "j-card--act");
  }

  function headline() {
    var st = state.sheet.status;
    if (st === "sent" || st === "viewed") return "Can you take this job?";
    if (st === "accepted") return "Book a date";
    if (st === "booked") return "On the day";
    if (st === "on-site") return "When you finish";
    return "Next";
  }

  function bookForm() {
    var date = h("input", { type: "date", name: "date", required: true, min: state.today, value: state.sheet.bookedFor || "" });
    var note = h("textarea", { name: "note", rows: 2, placeholder: "Time of day, anything the office should tell the tenant" });
    var btn = h("button", { type: "submit", class: "j-btn j-btn--primary", text: "Book" });
    var f = h("form", { class: "j-form" }, field("Date", date), field("Note (optional)", note), btn, errLine());
    f.addEventListener("submit", function (e) {
      e.preventDefault();
      update(btn, { action: "book", date: date.value, note: note.value }, "Booked for " + shortDate(date.value) + ".");
    });
    return f;
  }

  function doneForm() {
    var date = h("input", { type: "date", name: "date", required: true, max: state.today, value: state.today });
    var note = h("textarea", { name: "note", rows: 4, required: true, placeholder: "What you found and did. Anything still needing attention." });
    var cost = h("input", { type: "text", name: "cost", inputmode: "decimal", placeholder: "£ (optional, if you know it)" });
    var btn = h("button", { type: "submit", class: "j-btn j-btn--primary", text: "Mark done" });
    var f = h("form", { class: "j-form" }, field("Date finished", date), field("What was done", note), field("Total cost", cost, "You can send the invoice next."), btn, errLine());
    f.addEventListener("submit", function (e) {
      e.preventDefault();
      var p = toPence(cost.value);
      if (isNaN(p)) return toast("The cost is not an amount.");
      update(btn, { action: "done", date: date.value, note: note.value, cost: p }, "Marked done. Please send photos, any certificate and your invoice.");
    });
    return f;
  }

  function declineForm() {
    var reason = h("input", { type: "text", name: "reason", required: true, maxlength: "300", placeholder: "Not our trade, too busy before the target date…" });
    var btn = h("button", { type: "submit", class: "j-btn j-btn--danger", text: "Decline the job" });
    var f = h("form", { class: "j-form" }, field("Reason", reason), btn, errLine());
    f.addEventListener("submit", function (e) {
      e.preventDefault();
      update(btn, { action: "decline", reason: reason.value }, "Declined. The office will find someone else.");
    });
    return f;
  }

  function field(label, input, hint) {
    var id = "f" + Math.random().toString(36).slice(2, 8);
    input.id = id;
    return h("div", { class: "j-field" }, h("label", { for: id, text: label }), input, hint ? h("span", { class: "j-hint", text: hint }) : null);
  }

  // ------------------------------------------------------------------------
  // Uploads
  // ------------------------------------------------------------------------

  function accepts(kind) {
    return state.limits.kinds[kind].map(function (e) { return "." + e; }).join(",") + (kind === "before" || kind === "after" ? ",image/*" : "");
  }

  function photoPicker(kind) {
    var input = h("input", { type: "file", accept: accepts(kind), multiple: true, class: "j-file" });
    var label = h("label", { class: "j-drop" }, input, h("span", { class: "j-drop__title", text: KIND_LABEL[kind] + "s" }), h("span", { class: "j-drop__hint", text: "Tap to take or choose" }));
    input.addEventListener("change", function () {
      var files = Array.prototype.slice.call(input.files || []);
      if (!files.length || busy) return;
      busy = true;
      label.classList.add("is-busy");
      var done = 0;
      var chain = Promise.resolve();
      files.forEach(function (f) {
        chain = chain.then(function () {
          label.querySelector(".j-drop__hint").textContent = "Sending " + (done + 1) + " of " + files.length + "…";
          return sendFile(f, kind).then(function (data) { state = data; done++; });
        });
      });
      chain.then(function () {
        busy = false;
        render();
        toast(done === 1 ? "Photo sent." : done + " photos sent.");
      }).catch(function (e) {
        busy = false;
        if (e.status === 404 || e.status === 410) return fatal(e.message);
        render();
        toast(e.message);
      });
    });
    return label;
  }

  function photos() {
    var c = state.canUpload;
    if (!c.photos) return null;
    var count = { before: 0, after: 0 };
    state.uploads.forEach(function (u) { if (count[u.kind] !== undefined) count[u.kind]++; });
    return block("Photos", [
      h("p", { class: "j-muted", text: "Before and after photos are the estate's record of the work. Take them from the same spot if you can." }),
      h("div", { class: "j-drops" }, photoPicker("before"), photoPicker("after")),
      count.before || count.after ? h("p", { class: "j-muted j-small", text: count.before + " before, " + count.after + " after sent." }) : null,
    ]);
  }

  function fileField(kind) {
    return h("input", { type: "file", accept: accepts(kind), required: true, class: "j-file-plain" });
  }

  function certificate() {
    if (!state.canUpload.certificate) return null;
    var type = h("select", { name: "certType", required: true }, h("option", { value: "", text: "Choose" }), state.certTypes.map(function (o) { return h("option", { value: o[0], text: o[1] }); }));
    var issued = h("input", { type: "date", name: "issued", required: true, max: state.today, value: state.today });
    var expires = h("input", { type: "date", name: "expires" });
    var ref = h("input", { type: "text", name: "reference", required: true, maxlength: "80", placeholder: "Serial or certificate number" });
    var file = fileField("certificate");
    var btn = h("button", { type: "submit", class: "j-btn", text: "Send certificate" });
    var f = h("form", { class: "j-form" },
      field("Type", type), h("div", { class: "j-two" }, field("Issued", issued), field("Expires", expires, "Leave blank if it has no set expiry.")),
      field("Reference", ref), field("File", file, "PDF or a clear photo of every page."), btn, errLine());
    f.addEventListener("submit", function (e) {
      e.preventDefault();
      if (!file.files[0]) return toast("Choose the file.");
      act(btn, function () { return sendFile(file.files[0], "certificate", { certType: type.value, issued: issued.value, expires: expires.value, reference: ref.value }); }, "Certificate sent. The office will check it.");
    });
    return h("details", { class: "j-card j-more", open: state.sheet.status === "done" ? true : null }, h("summary", null, h("h2", { text: "Certificate" }), h("span", { class: "j-muted j-small", text: "Gas safety, EICR, EPC and the rest" })), f);
  }

  function invoice() {
    if (!state.canUpload.invoice) return null;
    var s = state.sheet;
    var net = h("input", { type: "text", name: "net", inputmode: "decimal", required: true, placeholder: "£" });
    var vat = h("input", { type: "text", name: "vat", inputmode: "decimal", placeholder: "£0.00" });
    var total = h("p", { class: "j-total", text: "Total -" });
    var ref = h("input", { type: "text", name: "invoiceRef", maxlength: "60", placeholder: "Your invoice number" });
    var file = fileField("invoice");
    var vatBtn = h("button", { type: "button", class: "j-link j-btnlink", text: "Add VAT at 20%", onclick: function () {
      var n = toPence(net.value);
      if (n === null || isNaN(n)) return toast("Enter the net amount first.");
      vat.value = (Math.round(n * 0.2) / 100).toFixed(2);
      sum();
    } });
    function sum() {
      var n = toPence(net.value);
      var v = toPence(vat.value) || 0;
      if (n === null || isNaN(n) || isNaN(v)) { total.textContent = "Total -"; total.classList.remove("is-over"); return; }
      var over = s.costLimit && n + v > s.costLimit;
      total.textContent = "Total " + money(n + v) + (over ? ", over the " + money(s.costLimit) + " limit" : "");
      total.classList.toggle("is-over", Boolean(over));
    }
    net.addEventListener("input", sum);
    vat.addEventListener("input", sum);
    var btn = h("button", { type: "submit", class: "j-btn j-btn--primary", text: "Send invoice" });
    var f = h("form", { class: "j-form" },
      h("div", { class: "j-two" }, field("Net", net), field("VAT", vat)), vatBtn, total,
      field("Invoice number", ref), field("File", file, "PDF, or a photo of the invoice."), btn, errLine());
    f.addEventListener("submit", function (e) {
      e.preventDefault();
      var n = toPence(net.value);
      var v = toPence(vat.value) || 0;
      if (n === null || isNaN(n)) return toast("Enter the net amount.");
      if (isNaN(v)) return toast("The VAT is not an amount.");
      if (!file.files[0]) return toast("Choose the invoice file.");
      act(btn, function () { return sendFile(file.files[0], "invoice", { net: n, vat: v, invoiceRef: ref.value }); }, "Invoice sent. Thank you.");
    });
    var already = Number.isInteger(s.invoiceNet) ? h("p", { class: "j-muted", text: "Invoiced so far: " + money(s.invoiceNet) + " net, " + money(s.invoiceVat || 0) + " VAT" + (s.invoiceRef ? ", " + s.invoiceRef : "") + ". Send another only for extra work." }) : null;
    return h("details", { class: "j-card j-more", open: s.status === "done" ? true : null }, h("summary", null, h("h2", { text: Number.isInteger(s.invoiceNet) ? "Another invoice" : "Invoice" }), h("span", { class: "j-muted j-small", text: "Net, VAT and the file" })), already, f);
  }

  function note() {
    if (state.sheet.status === "declined") return null;
    var text = h("textarea", { name: "note", rows: 3, required: true, placeholder: "A question, a delay, parts on order…" });
    var btn = h("button", { type: "submit", class: "j-btn", text: "Send note" });
    var f = h("form", { class: "j-form" }, field("Message to the estate office", text), btn, errLine());
    f.addEventListener("submit", function (e) {
      e.preventDefault();
      update(btn, { action: "note", note: text.value }, "Note sent.");
    });
    return h("details", { class: "j-card j-more" }, h("summary", null, h("h2", { text: "Send a note" }), h("span", { class: "j-muted j-small", text: "Goes on the job's record" })), f);
  }

  function timeline() {
    var ev = state.events.filter(function (e) { return e.note || e.statusLabel; }).slice().reverse();
    var files = state.uploads.slice().reverse();
    return block("History", [
      ev.length ? h("ol", { class: "j-timeline" }, ev.map(function (e) {
        return h("li", null, h("time", { text: when(e.at) + " · " + e.by }), h("p", { text: e.note || e.statusLabel }));
      })) : h("p", { class: "j-muted", text: "Nothing yet." }),
      files.length ? h("div", null, h("h3", { text: "Files sent" }), h("ul", { class: "j-files" }, files.map(function (u) {
        return h("li", null, h("span", { class: "j-files__kind", text: u.label }), h("span", { class: "j-files__name", text: u.filename }), h("time", { text: when(u.at) }));
      }))) : null,
    ]);
  }

  function footer() {
    return h("footer", { class: "j-foot" },
      h("p", { text: "This link is for this job only and works until " + longDate(state.sheet.linkExpires) + ". Please don't forward it." }),
      state.uploadsLeft < 10 ? h("p", { text: state.uploadsLeft + " more files can be sent on this job." }) : null,
      h("p", { text: "Questions: reply to the email this link came in, or call the estate office." }));
  }

  // ------------------------------------------------------------------------
  // Page states
  // ------------------------------------------------------------------------

  function render() {
    var c = state.contractor;
    document.title = state.sheet.title + " | Job sheet";
    show(
      c && c.name ? h("p", { class: "j-hello", text: "For " + c.name }) : null,
      hero(),
      actions(),
      details(),
      photos(),
      certificate(),
      invoice(),
      note(),
      timeline(),
      footer());
  }

  function fatal(message) {
    show(h("section", { class: "j-card j-card--empty" },
      h("h1", { text: "This link can't be opened" }),
      h("p", { text: message }),
      h("p", { class: "j-muted", text: "Reply to the email the link came in, or call the estate office." })));
  }

  if (!token) {
    fatal("The link is missing its code. Open it again from the email, in full.");
    return;
  }
  call("GET", "jobsheet").then(function (data) {
    state = data;
    render();
  }).catch(function (e) { fatal(e.message); });
})();
