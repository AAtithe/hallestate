// Estate documents: a Documents panel on every record page, the document
// library (#/library), a preview on each document's page, and an overview card.
//
// Files go to the backend as base64 JSON (up to 3.2 MB, the most a Vercel
// request can carry). Larger files go straight from the browser to SharePoint
// through a short-lived upload session the backend opens, when SharePoint is
// set up. Files are only ever opened through /api/estate/?r=docdownload, which
// checks the person may see every record the document is attached to.
(function () {
  "use strict";
  var A = window.EstateAdmin;
  var UI = window.EstateUI;
  if (!A || !UI) return;
  var h = A.h;

  var MAX_DIRECT = 3.2 * 1000 * 1000;
  var RESIZE_OVER = 3 * 1000 * 1000;
  var MAX_SIDE = 2400;

  var config = null;
  function loadConfig() {
    if (!config) config = A.api("GET", "docconfig").catch(function (e) { config = null; throw e; });
    return config;
  }

  function docTypes(cfg) {
    return (cfg && cfg.docTypes) || [["other", "Other"]];
  }
  function typeLabel(cfg, v) {
    var t = docTypes(cfg).filter(function (o) { return o[0] === v; })[0];
    return t ? t[1] : v || "-";
  }

  function downloadUrl(id, inline) {
    return A.exportUrl("docdownload", { id: id, inline: inline ? "1" : "" });
  }

  function sizeText(n) {
    if (!n && n !== 0) return "-";
    if (n >= 1000000) return (n / 1000000).toFixed(1) + " MB";
    return Math.max(1, Math.round(n / 1000)) + " KB";
  }

  function canInline(type) {
    return ["application/pdf", "image/jpeg", "image/png"].indexOf(type) !== -1;
  }

  function openLinks(d) {
    return [
      canInline(d.contentType) ? h("a", { href: downloadUrl(d.id, true), target: "_blank", rel: "noopener", text: "Open" }) : null,
      canInline(d.contentType) ? " " : null,
      h("a", { href: downloadUrl(d.id, false), text: "Download" }),
    ];
  }

  function recordHref(l) {
    return "#/reg/" + l.reg + "/" + encodeURIComponent(l.id);
  }

  // ------------------------------------------------------------------------
  // Uploading
  // ------------------------------------------------------------------------

  // Phone photos are often 4 to 8 MB. A 2400 pixel JPEG is plenty for a
  // condition record and fits through the backend in one request.
  function shrinkImage(file) {
    if (!/^image\/(jpeg|png)$/.test(file.type) || file.size <= RESIZE_OVER) return Promise.resolve(file);
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        var scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
        var canvas = document.createElement("canvas");
        canvas.width = Math.round(img.naturalWidth * scale);
        canvas.height = Math.round(img.naturalHeight * scale);
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        canvas.toBlob(function (blob) {
          if (!blob) return resolve(file);
          var name = file.name.replace(/\.[^.]+$/, "") + ".jpg";
          try { resolve(new File([blob], name, { type: "image/jpeg" })); } catch (e) { blob.name = name; resolve(blob); }
        }, "image/jpeg", 0.85);
      };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    });
  }

  function readBase64(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result)); };
      r.onerror = function () { reject(new Error("Could not read " + file.name + ".")); };
      r.readAsDataURL(file);
    });
  }

  // Sends a large file to SharePoint in the chunk size the backend gave
  // (a multiple of 320 KiB), then tells the backend it has arrived.
  function largeUpload(file, meta, progress) {
    return A.api("POST", "docuploadsession", null, {
      filename: file.name, size: file.size, contentType: file.type, links: meta.links,
      title: meta.title, docType: meta.docType,
    }).then(function (s) {
      var chunk = s.chunkSize;
      function send(start) {
        var end = Math.min(start + chunk, file.size);
        progress(Math.round((start / file.size) * 100));
        return fetch(s.uploadUrl, {
          method: "PUT",
          headers: { "Content-Range": "bytes " + start + "-" + (end - 1) + "/" + file.size },
          body: file.slice(start, end),
        }).then(function (r) {
          if (!r.ok) throw new Error("SharePoint refused the upload (" + r.status + ").");
          if (end < file.size) return send(end);
          return r.json();
        });
      }
      return send(0).then(function (item) {
        return A.api("POST", "docuploadcomplete", null, { sessionKey: s.sessionKey, itemId: item.id });
      });
    });
  }

  function uploadOne(file, meta, progress) {
    return Promise.all([loadConfig(), shrinkImage(file)]).then(function (both) {
      var cfg = both[0];
      var f = both[1];
      if (f.size > MAX_DIRECT) {
        if (cfg.largeUploads) return largeUpload(f, meta, progress);
        throw new Error(f.name + " is " + sizeText(f.size) + ". Files over 3.2 MB need SharePoint set up for large uploads. Compress the PDF or split it, or keep it in SharePoint and add a link.");
      }
      progress(0);
      return readBase64(f).then(function (data) {
        progress(50);
        return A.api("POST", "docupload", null, {
          filename: f.name, contentType: f.type, dataBase64: data, links: meta.links,
          title: meta.title, docType: meta.docType, expires: meta.expires,
        });
      });
    });
  }

  // Uploads several files one after another, reporting each on the line.
  function uploadAll(files, meta, line) {
    var list = Array.prototype.slice.call(files);
    var done = 0;
    var dupes = 0;
    var errors = [];
    function next(i) {
      if (i >= list.length) return Promise.resolve();
      var f = list[i];
      var m = { links: meta.links, docType: meta.docType || undefined, expires: meta.expires || undefined, title: list.length === 1 ? meta.title : undefined };
      return uploadOne(f, m, function (pct) {
        line.textContent = "Uploading " + (i + 1) + " of " + list.length + ": " + f.name + " (" + pct + "%)";
      }).then(function (res) {
        done++;
        if (res && res.duplicate) dupes++;
      }).catch(function (e) {
        errors.push(f.name + ": " + e.message);
      }).then(function () { return next(i + 1); });
    }
    return next(0).then(function () {
      line.textContent = done + " uploaded" + (dupes ? ", " + dupes + " already here" : "") + (errors.length ? ". Not uploaded: " + errors.join(" ") : ".");
      line.className = errors.length ? "small error" : "small muted";
      return done;
    });
  }

  function uploadForm(links, onDone) {
    var fileInput = h("input", { type: "file", multiple: true });
    var title = h("input", { type: "text", placeholder: "From the file name" });
    var typeSel = h("select", { name: "docType" }, h("option", { value: "", text: "Guess from the name" }));
    var expires = h("input", { type: "date" });
    var line = h("p", { class: "small muted", "aria-live": "polite", text: "Drop files here, or choose them." });
    loadConfig().then(function (cfg) {
      docTypes(cfg).forEach(function (o) { typeSel.appendChild(h("option", { value: o[0], text: o[1] })); });
      if (!cfg.provider) line.textContent = "No document store is set up yet. See the document library for how.";
    }).catch(function () {});
    function go(files) {
      if (!files || !files.length) return;
      uploadAll(files, { links: links, title: title.value.trim(), docType: typeSel.value, expires: expires.value }, line).then(function (n) {
        fileInput.value = "";
        title.value = "";
        if (n) onDone();
      });
    }
    var form = h("form", null,
      A.field("Files", fileInput), A.field("Title", title), A.field("Type", typeSel), A.field("Expires", expires),
      h("button", { type: "submit", class: "secondary", text: "Upload" }), line);
    form.addEventListener("submit", function (e) { e.preventDefault(); go(fileInput.files); });
    return { form: form, drop: go };
  }

  function dropTarget(el, onFiles) {
    el.addEventListener("dragover", function (e) { e.preventDefault(); el.style.outline = "2px dashed currentColor"; });
    el.addEventListener("dragleave", function () { el.style.outline = ""; });
    el.addEventListener("drop", function (e) {
      e.preventDefault();
      el.style.outline = "";
      if (e.dataTransfer && e.dataTransfer.files.length) onFiles(e.dataTransfer.files);
    });
  }

  // ------------------------------------------------------------------------
  // Documents panel on every record page
  // ------------------------------------------------------------------------

  function docTable(list, cfg, opts) {
    opts = opts || {};
    if (!list.length) return h("p", { class: "small muted", text: "No documents yet." });
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, h("th", { text: "Document" }), h("th", { text: "Type" }), h("th", { text: "Date" }),
        opts.links ? h("th", { text: "Attached to" }) : null, h("th", { class: "num", text: "Size" }), h("th", { text: "" }))),
      h("tbody", null, list.map(function (d) {
        return h("tr", null,
          h("td", null, h("a", { href: "#/reg/docs/" + d.id, text: d.title || d.filename }), d._flag ? [" ", h("span", { class: "pill declined", text: d._flag })] : null),
          h("td", { text: typeLabel(cfg, d.docType) }),
          h("td", { text: d.date ? A.date(d.date) : A.date(String(d.createdAt).slice(0, 10)) }),
          opts.links ? h("td", null, (d._links || []).map(function (l, i) {
            return [i ? ", " : null, l.hidden ? h("span", { class: "muted", text: l.title }) : h("a", { href: recordHref(l), text: l.title })];
          })) : null,
          h("td", { class: "num", text: sizeText(d.size) }),
          h("td", null, d.size ? openLinks(d) : h("span", { class: "muted small", text: "No file" })));
      }))));
  }

  UI.recordPanels.push(function (r, rec) {
    var me = A.me();
    // Documents need view on some estate group; the server then checks each
    // document against every record it is attached to.
    if (r.name === "docs" || !me || !A.canAny(A.estateGroups)) return null;
    var link = r.name + ":" + rec.id;
    var holder = h("div", null, h("p", { class: "small muted", text: "Loading…" }));
    function load() {
      A.api("GET", "docsfor", { reg: r.name, id: rec.id }).then(function (res) {
        holder.textContent = "";
        A.append(holder, docTable(res.documents, res.config));
      }).catch(function (e) { holder.textContent = e.message; });
    }
    var up = uploadForm([link], load);
    var details = h("details", null, h("summary", { text: "Upload documents" }), up.form);
    var panel = h("section", { class: "panel" }, h("h3", { text: "Documents" }), holder, details);
    dropTarget(panel, function (files) { details.open = true; up.drop(files); });
    load();
    return panel;
  });

  // ------------------------------------------------------------------------
  // A document's own page
  // ------------------------------------------------------------------------

  function regOptions() {
    return ((UI.meta && UI.meta.registers) || []).filter(function (r) { return r.name !== "docs"; }).map(function (r) { return [r.name, r.singular]; });
  }

  function linkForm(rec, reload) {
    var regSel = A.select("reg", [["", "Choose a register"]].concat(regOptions()), "");
    var recSel = h("select", { name: "rec" }, h("option", { value: "", text: "-" }));
    regSel.addEventListener("change", function () {
      recSel.textContent = "";
      recSel.appendChild(h("option", { value: "", text: regSel.value ? "Loading…" : "-" }));
      if (!regSel.value) return;
      A.api("GET", "list", { reg: regSel.value }).then(function (res) {
        recSel.textContent = "";
        recSel.appendChild(h("option", { value: "", text: "Choose" }));
        res.records.forEach(function (x) { recSel.appendChild(h("option", { value: x.id, text: x._title + " (" + x.id + ")" })); });
      }).catch(function (e) { recSel.textContent = ""; recSel.appendChild(h("option", { value: "", text: e.message })); });
    });
    var err = A.errorLine();
    var form = h("form", null, h("div", { class: "row" }, A.field("Register", regSel), A.field("Record", recSel)), h("br"),
      h("button", { type: "submit", class: "secondary", text: "Attach" }), err);
    A.submitter(form, err, function () {
      if (!regSel.value || !recSel.value) throw new Error("Choose a record.");
      return A.api("POST", "doclink", null, { id: rec.id, link: regSel.value + ":" + recSel.value }).then(function () { A.toast("Attached."); reload(); });
    });
    return form;
  }

  UI.detail.docs = function (rec, related, reload) {
    related = related || {};
    var links = related.links || [];
    var preview = null;
    if (rec.size && related.canOpen !== false) {
      if (rec.contentType === "application/pdf") {
        preview = h("iframe", { src: downloadUrl(rec.id, true), title: rec.title });
        preview.style.width = "100%";
        preview.style.height = "70vh";
        preview.style.border = "1px solid #E7E3DD";
      } else if (/^image\/(jpeg|png)$/.test(rec.contentType)) {
        preview = h("img", { src: downloadUrl(rec.id, true), alt: rec.title });
        preview.style.maxWidth = "100%";
        preview.style.height = "auto";
      }
    }
    var cfg = related.config;
    return [
      h("section", { class: "panel" },
        h("div", { class: "bar" }, h("h3", { text: "File" }), rec.size && related.canOpen !== false ? h("div", null, openLinks(rec)) : null),
        rec.size ? h("dl", { class: "facts" },
          h("dt", { text: "File" }), h("dd", { text: rec.filename || "-" }),
          h("dt", { text: "Size" }), h("dd", { text: sizeText(rec.size) }),
          h("dt", { text: "Stored in" }), h("dd", { text: { sharepoint: "SharePoint", blob: "Vercel Blob (encrypted)", file: "This computer (development)" }[rec.storage] || rec.storage || "-" }),
          h("dt", { text: "Uploaded by" }), h("dd", { text: rec.uploadedBy || "-" }),
          rec.sha256 ? [h("dt", { text: "Fingerprint" }), h("dd", { class: "small", text: rec.sha256.slice(0, 16) + "…" })] : null)
          : h("p", { class: "small muted", text: "No file stored." }),
        related.canOpen === false ? h("p", { class: "small error", text: "This document is attached to a record you don't have access to, so it can't be opened." }) : null,
        preview ? [h("br"), preview] : null,
        cfg && !cfg.provider ? h("p", { class: "small muted", text: "No document store is set up." }) : null),
      h("section", { class: "panel" }, h("h3", { text: "Attached to" }),
        links.length ? h("ul", null, links.map(function (l) {
          return h("li", null,
            l.hidden ? h("span", { class: "muted", text: l.title + " (no access)" }) : [h("a", { href: recordHref(l), text: l.title }), h("span", { class: "muted small", text: " " + (l.regLabel || l.reg) })],
            " ",
            l.hidden ? null : h("button", { type: "button", class: "link", text: "Detach", onclick: function () {
              if (!confirm("Detach this document from " + l.title + "?")) return;
              A.api("POST", "docunlink", null, { id: rec.id, link: l.link }).then(reload).catch(function (e) { A.toast(e.message); });
            } }));
        })) : h("p", { class: "small muted", text: "Not attached to any record." }),
        h("details", null, h("summary", { text: "Attach to another record" }), linkForm(rec, reload))),
    ];
  };

  // The generic delete would leave the file behind, so the owner gets this.
  UI.actions.docs = function (rec) {
    var me = A.me();
    if (!me || me.role !== "owner") return null;
    return h("section", { class: "panel" }, h("h3", { text: "Remove" }),
      h("p", { class: "small muted", text: "Deletes the stored file and this record. Archive instead to keep it." }),
      h("button", { type: "button", class: "danger", text: "Delete document and file", onclick: function () {
        if (!confirm("Delete " + (rec.title || rec.id) + " and its file for good?")) return;
        A.api("POST", "docdelete", null, { id: rec.id }).then(function () { A.toast("Deleted."); location.hash = "#/library"; }).catch(function (e) { A.toast(e.message); });
      } }));
  };

  // ------------------------------------------------------------------------
  // Document library
  // ------------------------------------------------------------------------

  var SETUP = [
    "SharePoint (preferred): register an app in Microsoft Entra, give it the Graph application permission Sites.Selected, grant it write on the estate's SharePoint site only, then set SHAREPOINT_TENANT_ID, SHAREPOINT_CLIENT_ID, SHAREPOINT_CLIENT_SECRET and SHAREPOINT_DRIVE_ID in Vercel. Files then appear in the site's document library under \"Estate backend\".",
    "Vercel Blob (fallback): connect a Blob store to the project and set DOCS_KEY to a long random secret. Files are encrypted before upload. Keep DOCS_KEY in a password manager too: without it no document can be opened.",
  ];

  function providerBox(cfg) {
    if (cfg.provider === "sharepoint") return h("p", { class: "small muted", text: "Files are kept in SharePoint. Large files, up to 250 MB, upload straight to SharePoint." });
    if (cfg.provider === "blob" && !cfg.needsKey) return h("p", { class: "small muted", text: "Files are kept in Vercel Blob, encrypted. Files over 3.2 MB can't be uploaded until SharePoint is set up." });
    return h("div", { class: cfg.provider === "file" ? "info-box" : "alert-box" },
      h("p", { text: cfg.provider === "file" ? "Development: files are kept on this computer in .data/docs." : cfg.needsKey ? "Vercel Blob is connected but DOCS_KEY is not set, so nothing can be uploaded." : "No document store is set up, so files can't be uploaded." }),
      h("ul", { class: "small" }, SETUP.map(function (s) { return h("li", { text: s }); })));
  }

  function libraryPage() {
    var search = h("input", { type: "search", placeholder: "Title, file name, record" });
    var typeSel = A.select("docType", [["", "All"]], "");
    var regSel = A.select("reg", [["", "All"]], "");
    var holder = h("div", null, h("p", { class: "muted", text: "Loading…" }));
    var expiring = h("div");
    var provider = h("div");
    var uploadHolder = h("div");
    var cfg = null;
    function load() {
      A.api("GET", "doclibrary", { q: search.value.trim(), docType: typeSel.value, reg: regSel.value }).then(function (res) {
        holder.textContent = "";
        A.append(holder, docTable(res.documents, cfg || res.config, { links: true }),
          h("p", { class: "small muted", text: res.total + " document" + (res.total === 1 ? "" : "s") + (res.total > res.documents.length ? ", first " + res.documents.length + " shown" : "") }));
      }).catch(function (e) { holder.textContent = e.message; });
      A.api("GET", "docexpiring").then(function (res) {
        expiring.textContent = "";
        if (!res.documents.length) return A.append(expiring, h("p", { class: "small muted", text: "Nothing expires in the next 60 days." }));
        A.append(expiring, h("ul", null, res.documents.map(function (d) {
          return h("li", null, UI.pill(d.urgency), " ", h("a", { href: "#/reg/docs/" + d.id, text: d.title }), ", " + A.date(d.expires),
            (d._links || []).filter(function (l) { return !l.hidden; }).map(function (l) { return [", ", h("a", { href: recordHref(l), text: l.title })]; }));
        })));
      }).catch(function (e) { expiring.textContent = e.message; });
    }
    var t;
    search.addEventListener("input", function () { clearTimeout(t); t = setTimeout(load, 250); });
    typeSel.addEventListener("change", load);
    regSel.addEventListener("change", load);
    UI.load().then(function () { return loadConfig(); }).then(function (c) {
      cfg = c;
      docTypes(c).forEach(function (o) { typeSel.appendChild(h("option", { value: o[0], text: o[1] })); });
      regOptions().forEach(function (o) { regSel.appendChild(h("option", { value: o[0], text: o[1] })); });
      A.append(provider, providerBox(c));
      var up = uploadForm([], load);
      A.append(uploadHolder, h("details", null, h("summary", { text: "Upload documents not tied to a record" }), up.form));
      A.show(
        h("div", { class: "bar" }, h("h1", { text: "Document library" }),
          h("a", { class: "button secondary", href: "#/reg/docs", text: "All document records" })),
        UI.tabs("library"),
        h("p", { class: "muted", text: "Every lease, licence, certificate, plan, photo and notice on the estate. To attach a file to a property, tenancy, parcel or grant, open that record and use its Documents panel." }),
        provider,
        h("section", { class: "panel" }, h("h2", { text: "Expiring soon" }), expiring),
        h("div", { class: "row" }, A.field("Search", search), A.field("Type", typeSel), A.field("Attached to", regSel)),
        h("br"), holder, uploadHolder);
      load();
    }).catch(function (e) { A.show(h("h1", { text: "Document library" }), h("p", { class: "error", text: e.message })); });
  }

  A.page("library", libraryPage);
  UI.extraTabs.push(["#/library", "Document library", "library"]);
  // The docs register's own list sits on the Data row too.
  UI.extraTabs.push(["#/reg/docs", "All documents", "documents"]);

  // ------------------------------------------------------------------------
  // Overview card
  // ------------------------------------------------------------------------

  var PROVIDER = { sharepoint: "SharePoint", blob: "Vercel Blob, encrypted", file: "this computer (development)" };

  UI.cards.documents = function (s) {
    var types = Object.keys(s.byType || {}).sort(function (a, b) { return s.byType[b] - s.byType[a]; }).slice(0, 4);
    return h("section", { class: "card" },
      h("h3", null, h("a", { href: "#/library", text: "Documents" })),
      h("div", { class: "stats" },
        A.stat(s.documents || 0, "documents"),
        A.stat(sizeText(s.totalSize || 0), "stored"),
        A.stat(s.expiring || 0, "expire within 60 days", true),
        A.stat(s.expired || 0, "expired", true)),
      types.length ? h("p", { class: "small", text: types.map(function (k) { return s.byType[k] + " " + k.replace(/-/g, " "); }).join(", ") }) : null,
      h("p", { class: s.provider && s.provider !== "file" ? "small muted" : "small error", text: s.provider ? "Kept in " + PROVIDER[s.provider] + "." : "No document store is set up." }));
  };
})();
