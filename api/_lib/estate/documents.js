// Estate documents: leases, licences, certificates, plans, photos, notices
// served, grant agreements and valuations, each attached to any record.
//
// The file itself lives in the document store (api/_lib/docstore.js:
// SharePoint preferred, encrypted Vercel Blob as the fallback). This register
// is the index: what the document is, which records it belongs to, and where
// its file is. Files are only ever handed out by GET docdownload, after a
// sign-in and an access check, never by a direct link.
//
// Links are "register:id" strings such as "tenancies:TN-ABC123". They are
// kept as a computed field so the plain edit form and the generic routes
// cannot change them; only doclink and docunlink can, and those check the
// person may see the register they link to. A document linked to a people
// record can then only be opened by someone with the people area.

const crypto = require("crypto");
const core = require("./core");
const docstore = require("../docstore");
const { store } = require("../store");

const REG = "docs";
const MB = 1000 * 1000;
// Vercel refuses request bodies over 4.5 MB, and base64 adds a third, so
// 3.2 MB of file is the most a single JSON upload can carry.
const MAX_DIRECT = 3.2 * 1000 * 1000;
const MAX_LARGE = 250 * MB;
const EXPIRING_DAYS = 60;
const SESSION_HOURS = 24;

const DOC_TYPES = [
  ["lease", "Lease"],
  ["licence", "Licence"],
  ["tenancy-agreement", "Tenancy agreement"],
  ["certificate", "Certificate"],
  ["plan-map", "Plan or map"],
  ["photo", "Photo"],
  ["correspondence", "Correspondence"],
  ["notice-served", "Notice served"],
  ["insurance", "Insurance"],
  ["grant-agreement", "Grant agreement"],
  ["valuation", "Valuation"],
  ["invoice", "Invoice"],
  ["minutes", "Minutes"],
  ["other", "Other"],
];

// Extension -> content type. Anything else is refused.
const TYPES = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  heic: "image/heic",
  tif: "image/tiff",
  tiff: "image/tiff",
  txt: "text/plain",
  csv: "text/csv",
  msg: "application/vnd.ms-outlook",
  eml: "message/rfc822",
  kml: "application/vnd.google-earth.kml+xml",
  geojson: "application/geo+json",
  zip: "application/zip",
};
const INLINE = ["application/pdf", "image/jpeg", "image/png"];

// The first bytes a real file of each kind starts with, so a renamed
// executable cannot pass as a PDF.
const ZIP = [0x50, 0x4b, 0x03, 0x04];
const OLE = [0xd0, 0xcf, 0x11, 0xe0];
const MAGIC = {
  pdf: [[0x25, 0x50, 0x44, 0x46, 0x2d]],
  png: [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  jpg: [[0xff, 0xd8, 0xff]],
  jpeg: [[0xff, 0xd8, 0xff]],
  docx: [ZIP],
  xlsx: [ZIP],
  zip: [ZIP, [0x50, 0x4b, 0x05, 0x06]],
  doc: [OLE],
  xls: [OLE],
  msg: [OLE],
  tif: [[0x49, 0x49, 0x2a, 0x00], [0x4d, 0x4d, 0x00, 0x2a]],
  tiff: [[0x49, 0x49, 0x2a, 0x00], [0x4d, 0x4d, 0x00, 0x2a]],
};

function ext(filename) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(filename || ""));
  return m ? m[1].toLowerCase() : "";
}

function checkType(filename) {
  const e = ext(filename);
  if (!TYPES[e]) core.fail(`Files of type .${e || "?"} can't be stored. Use PDF, Word, Excel, JPEG, PNG, HEIC, TIFF, text, CSV, Outlook email, KML, GeoJSON or zip.`);
  return e;
}

function checkMagic(e, buffer) {
  const sigs = MAGIC[e];
  if (sigs && !sigs.some((sig) => sig.every((b, i) => buffer[i] === b))) {
    core.fail(`That file does not look like a real .${e} file. Save it again from the program that made it.`);
  }
  if (e === "heic" && buffer.subarray(4, 8).toString("latin1") !== "ftyp") core.fail("That file does not look like a real .heic photo.");
}

// A sensible type from words in the file name; the person can change it.
function inferType(filename) {
  const n = ` ${String(filename || "").toLowerCase().replace(/[_\-.]+/g, " ")} `;
  const has = (re) => re.test(n);
  if (["jpg", "jpeg", "png", "heic", "tif", "tiff"].includes(ext(filename)) && !has(/\b(plan|map|epc|certificate)\b/)) return "photo";
  if (has(/\b(notice|s ?25|s ?21|s ?13|s ?8|section (25|21|13|8))\b/)) return "notice-served";
  if (has(/\b(gas|eicr|epc|cp12|certificate|pat|legionella|fire risk|asbestos)\b/)) return "certificate";
  if (has(/\btenancy agreement\b|\bast\b/)) return "tenancy-agreement";
  if (has(/\blicen[cs]e\b/)) return "licence";
  if (has(/\blease\b/)) return "lease";
  if (has(/\b(plan|map|boundary)\b/) || ["kml", "geojson"].includes(ext(filename))) return "plan-map";
  if (has(/\bvaluation\b/)) return "valuation";
  if (has(/\binvoice\b/)) return "invoice";
  if (has(/\bminutes\b/)) return "minutes";
  if (has(/\b(insurance|policy schedule)\b/)) return "insurance";
  if (has(/\b(grant|stewardship|cs agreement|sfi)\b/)) return "grant-agreement";
  if (["msg", "eml"].includes(ext(filename))) return "correspondence";
  return "other";
}

function sizeText(n) {
  if (!n && n !== 0) return "";
  if (n >= MB) return `${(n / MB).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1000))} KB`;
}

// --------------------------------------------------------------------------
// Register
// --------------------------------------------------------------------------

const LINK = /^([a-zA-Z]+):([A-Z0-9][A-Z0-9-]{0,39})$/;

const docsRegister = {
  name: REG,
  label: "Documents",
  singular: "Document",
  prefix: "DOC",
  // The list sits on the Data row as "documents" (see the browser file).
  tab: false,
  help: "Leases, licences, certificates, plans, photos, notices served and grant agreements. Attach files from any record's Documents panel, or from the document library.",
  columns: ["docType", "date", "expires", "size"],
  fields: [
    { key: "title", label: "Title", type: "text", required: true },
    { key: "docType", label: "Type", type: "select", options: DOC_TYPES, default: "other" },
    { key: "property", label: "Property", type: "ref", ref: "properties" },
    { key: "tenancy", label: "Tenancy", type: "ref", ref: "tenancies" },
    { key: "date", label: "Date of document", type: "date" },
    { key: "expires", label: "Expires", type: "date", help: "For certificates, licences and policies. Shows on the calendar." },
    { key: "description", label: "Description", type: "textarea" },
    { key: "links", label: "Attached to", type: "list", computed: true },
    { key: "filename", label: "File name", type: "text", computed: true },
    { key: "uploadedBy", label: "Uploaded by", type: "text", computed: true },
    { key: "storage", label: "Stored in", type: "text", computed: true },
    { key: "key", label: "Storage key", type: "text", computed: true, max: 2000 },
    { key: "size", label: "Size (bytes)", type: "number", computed: true },
    { key: "contentType", label: "File type", type: "text", computed: true },
    { key: "sha256", label: "Fingerprint (SHA-256)", type: "text", computed: true },
    { key: "toConfirm", label: "To confirm", type: "bool" },
  ],
  title: (rec) => rec.title || rec.filename || rec.id,
  derive(rec, ctx) {
    // Record pages show every field; the storage key means nothing to a
    // person (and for Blob is sealed anyway), so pages and lists get a word.
    // The document routes read the stored record, not this.
    const out = { sizeText: sizeText(rec.size), key: rec.key ? "Kept" : null };
    if (rec.sha256) out.sha256 = `${rec.sha256.slice(0, 16)}…`;
    if (rec.toConfirm) out._flag = "To confirm";
    else if (rec.expires && rec.expires < ctx.today) out._flag = "Expired";
    if (!rec.key) out._warnings = ["No file is stored for this document. Upload it from the record it belongs to."];
    return out;
  },
};

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

function isOwner(user) {
  return Boolean(user) && user.role === "owner";
}
// Access to the register a link points at, by its permission group
// (api/_lib/permissions.js). Unknown registers are owner only.
function canReg(user, regName, level = "view") {
  return require("../permissions").canRegister(user, regName, level);
}

// Every record a document belongs to: its links plus its property and tenancy.
function linksOf(rec) {
  const set = new Set(rec.links || []);
  if (rec.property) set.add(`properties:${rec.property}`);
  if (rec.tenancy) set.add(`tenancies:${rec.tenancy}`);
  return [...set];
}

function parseLink(link) {
  const m = LINK.exec(String(link || "").trim());
  return m ? { reg: m[1], id: m[2] } : null;
}

// The person may open a document only if they could see every record it is
// attached to. A link to a register that no longer exists needs the owner.
function canOpen(user, rec, ctx) {
  if (isOwner(user)) return true;
  return linksOf(rec).every((l) => {
    const p = parseLink(l);
    const reg = p && ctx.registers[p.reg];
    return Boolean(reg) && p.reg !== REG && canReg(user, p.reg, "view");
  });
}

// Changing a document's details: the person must be able to open it and edit
// every record it belongs to. An unattached one needs edit somewhere.
function canEdit(user, rec, ctx) {
  if (isOwner(user)) return true;
  if (!canOpen(user, rec, ctx)) return false;
  const links = linksOf(rec);
  if (!links.length) return require("../permissions").canAnyEstate(user, "edit");
  return links.every((l) => {
    const p = parseLink(l);
    return Boolean(p && ctx.registers[p.reg]) && canReg(user, p.reg, "edit");
  });
}

// Checks a link the person wants to add: right shape, known register they
// may see, and a record that exists. Returns the cleaned link and its title.
async function checkLink(link, user, ctx) {
  const p = parseLink(link);
  if (!p) core.fail(`"${String(link).slice(0, 60)}" is not a record link. Use register:id, such as tenancies:TN-ABC123.`);
  const reg = ctx.registers[p.reg];
  if (!reg || p.reg === REG) core.fail(`There is no register called ${p.reg}.`);
  // Attaching a document changes that record's papers, so it needs edit.
  if (!canReg(user, p.reg, "edit")) {
    const err = new Error("You can't add documents to that register.");
    err.status = 403;
    throw err;
  }
  const rec = (await ctx.load(p.reg)).find((r) => r.id === p.id);
  if (!rec) core.fail(`${reg.singular} ${p.id} was not found.`);
  const E = require("./index");
  return { link: `${p.reg}:${p.id}`, reg, rec, title: E.title(reg, rec) };
}

// What the browser gets: no storage keys or encryption details.
function pub(rec) {
  const out = { ...rec };
  for (const k of ["key", "iv", "tag", "salt", "webUrl", "quickXorHash"]) delete out[k];
  return out;
}

async function linkTitles(recs, user, ctx) {
  const E = require("./index");
  const cache = {};
  const out = [];
  for (const rec of recs) {
    const links = [];
    for (const l of linksOf(rec)) {
      const p = parseLink(l);
      const reg = p && ctx.registers[p.reg];
      if (!reg || !canReg(user, p.reg, "view")) {
        links.push({ link: l, reg: p ? p.reg : "", id: p ? p.id : l, title: p ? p.id : l, hidden: true });
        continue;
      }
      if (!cache[p.reg]) cache[p.reg] = new Map((await ctx.load(p.reg)).map((r) => [r.id, r]));
      const target = cache[p.reg].get(p.id);
      links.push({ link: l, reg: p.reg, regLabel: reg.singular, id: p.id, title: target ? E.title(reg, target) : `${p.id} (missing)` });
    }
    out.push({ ...pub(rec), sizeText: sizeText(rec.size), _title: rec.title, _links: links });
  }
  return out;
}

function refuse(res, status, message) {
  res.status(status).json({ error: message });
  return undefined;
}

// Runs a route, turning a 403 thrown by checkLink into a response.
function guarded(fn) {
  return async (call) => {
    try {
      return await fn(call);
    } catch (err) {
      if (err.status === 403) return refuse(call.res, 403, err.message);
      throw err;
    }
  };
}

async function audit(user, action, ref, detail) {
  try {
    await store.log("activity", { at: new Date().toISOString(), by: user.email, action, ref: ref || undefined, detail: detail || undefined }, 2000);
  } catch (err) {
    console.error("Activity log failed", err);
  }
}

// Where the file goes. SharePoint: a readable folder per record, so the
// library makes sense to someone browsing it in SharePoint itself.
// Blob: an opaque path. File: just the name.
async function storageKey(providerName, filename, links, docId, ctx) {
  const today = ctx.today;
  const first = links[0] ? parseLink(links[0]) : null;
  if (providerName === "sharepoint") {
    const name = docstore.sanitiseName(`${today} ${filename}`);
    if (!first) return `Unfiled/${name}`;
    const E = require("./index");
    const reg = ctx.registers[first.reg];
    const rec = (await ctx.load(first.reg)).find((r) => r.id === first.id);
    const folder = docstore.sanitiseName(`${first.id} ${rec ? E.title(reg, rec) : ""}`);
    return `${docstore.sanitiseName(reg.label)}/${folder}/${name}`;
  }
  if (providerName === "blob") {
    const safe = docstore.sanitiseName(filename, 120).replace(/[^A-Za-z0-9._-]/g, "_");
    return `docs/${first ? first.reg : "unfiled"}/${first ? first.id : docId}/${crypto.randomBytes(8).toString("hex")}-${safe}`;
  }
  return filename;
}

function cleanFilename(name) {
  const base = String(name || "").split(/[\\/]/).pop();
  const clean = docstore.sanitiseName(base, 200);
  if (!clean || clean === "untitled") core.fail("The file needs a name.");
  return clean;
}

// The record fields a person may set when uploading.
function recordInput(body, filename, links) {
  const input = {
    title: String(body.title || "").trim() || filename.replace(/\.[^.]+$/, ""),
    docType: body.docType || inferType(filename),
    date: body.date || null,
    expires: body.expires || null,
    description: body.description || null,
    property: body.property || null,
    tenancy: body.tenancy || null,
  };
  // The first property or tenancy link fills the field, so the property page
  // and the tenancy page both find it.
  for (const l of links) {
    const p = parseLink(l);
    if (p.reg === "properties" && !input.property) input.property = p.id;
    if (p.reg === "tenancies" && !input.tenancy) input.tenancy = p.id;
  }
  return input;
}

async function checkLinks(list, user, ctx) {
  const raw = Array.isArray(list) ? list : list ? [list] : [];
  if (raw.length > 50) core.fail("A document can be attached to at most 50 records.");
  const out = [];
  for (const l of raw) {
    const c = await checkLink(l, user, ctx);
    if (!out.includes(c.link)) out.push(c.link);
  }
  return out;
}

async function loadDoc(ctx, id) {
  const rec = (await ctx.load(REG)).find((r) => r.id === String(id || ""));
  if (!rec) core.fail("Document not found.");
  return rec;
}

function save(rec, ctx) {
  ctx.forget(REG);
  return store.put(`reg:${REG}`, rec);
}

function sessionDoc(key) {
  return `docsession:${key}`;
}

// --------------------------------------------------------------------------
// Routes
// --------------------------------------------------------------------------

function providerInfo() {
  const name = docstore.configured();
  return {
    provider: name,
    largeUploads: name === "sharepoint",
    maxDirect: MAX_DIRECT,
    maxLarge: name === "sharepoint" ? MAX_LARGE : MAX_DIRECT,
    needsKey: name === "blob" && !docstore.docsKey(),
    development: name === "file",
    types: Object.keys(TYPES),
    docTypes: DOC_TYPES,
  };
}

const routes = {
  "GET docconfig": async () => providerInfo(),

  // body: { filename, contentType, dataBase64, title?, docType?, links?, date?, expires?, description? }
  "POST docupload": guarded(async ({ user, body, ctx }) => {
    const filename = cleanFilename(body.filename);
    const e = checkType(filename);
    let b64 = String(body.dataBase64 || "");
    const comma = b64.indexOf(",");
    if (b64.startsWith("data:") && comma > 0) b64 = b64.slice(comma + 1);
    if (b64.length > Math.ceil(MAX_DIRECT / 3) * 4 + 8) {
      core.fail("That file is over 3.2 MB. Vercel takes at most 4.5 MB in one request, so larger files go straight to SharePoint with a large upload, which needs SharePoint set up.");
    }
    const buffer = Buffer.from(b64, "base64");
    if (!buffer.length) core.fail("The file is empty.");
    if (buffer.length > MAX_DIRECT) core.fail("That file is over 3.2 MB. Vercel takes at most 4.5 MB in one request, so larger files go straight to SharePoint with a large upload.");
    checkMagic(e, buffer);
    const links = await checkLinks(body.links, user, ctx);

    // The same file already attached to the same record: hand back that one.
    const hash = docstore.sha256(buffer);
    const existing = (await ctx.load(REG)).find((d) => !d.archived && d.sha256 === hash && (linksOf(d).some((l) => links.includes(l)) || (!links.length && !linksOf(d).length)));
    if (existing) return { record: pub(existing), duplicate: true };

    const name = docstore.configured();
    if (!name) core.fail("No document store is set up. Connect SharePoint, or Vercel Blob with DOCS_KEY.");
    const reg = ctx.registers[REG];
    const rec = core.create(reg, recordInput(body, filename, links), { by: user.email, ctx });
    const stored = await docstore.put({ storage: name, key: await storageKey(name, filename, links, rec.id, ctx), buffer, contentType: TYPES[e] });
    Object.assign(rec, {
      links,
      filename,
      uploadedBy: user.email,
      storage: stored.storage,
      key: stored.key,
      size: stored.size,
      contentType: TYPES[e],
      sha256: stored.sha256,
    });
    if (stored.iv) Object.assign(rec, { iv: stored.iv, tag: stored.tag, salt: stored.salt });
    if (stored.url) rec.webUrl = stored.url;
    await save(rec, ctx);
    await audit(user, "uploaded document", rec.id, `${rec.title} (${filename}, ${sizeText(rec.size)})`);
    return { record: pub(rec) };
  }),

  // Large files: the browser sends them straight to SharePoint in chunks.
  // body: { filename, size, contentType, links, title?, docType?, date?, expires?, description? }
  "POST docuploadsession": guarded(async ({ user, body, ctx }) => {
    if (docstore.configured() !== "sharepoint") core.fail("Large uploads need SharePoint. Files over 3.2 MB can't be sent through the backend.");
    const filename = cleanFilename(body.filename);
    const e = checkType(filename);
    const size = Number(body.size);
    if (!Number.isInteger(size) || size <= 0) core.fail("The file size is missing.");
    if (size > MAX_LARGE) core.fail("Files over 250 MB can't be stored here. Put them in SharePoint directly and link to the folder.");
    const links = await checkLinks(body.links, user, ctx);
    const rel = await storageKey("sharepoint", filename, links, null, ctx);
    const session = await docstore.sharepoint.createSession(rel);
    const sessionKey = crypto.randomBytes(16).toString("hex");
    const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600 * 1000).toISOString();
    await store.setDoc(sessionDoc(sessionKey), {
      by: user.email,
      rel,
      filename,
      ext: e,
      size,
      links,
      expiresAt,
      input: recordInput(body, filename, links),
    });
    // The uploadUrl is pre-authenticated and short-lived: it lets this one
    // browser write this one file, and needs no Graph token.
    return { sessionKey, uploadUrl: session.uploadUrl, chunkSize: session.chunkSize, expires: session.expires };
  }),

  // body: { sessionKey, itemId }
  "POST docuploadcomplete": guarded(async ({ user, body, ctx }) => {
    const key = String(body.sessionKey || "");
    if (!/^[a-f0-9]{32}$/.test(key)) core.fail("Unknown upload.");
    const s = await store.getDoc(sessionDoc(key));
    if (!s || s.by !== user.email || s.expiresAt < new Date().toISOString()) core.fail("That upload has expired or belongs to someone else. Upload the file again.");
    const itemId = String(body.itemId || "");
    if (!itemId) core.fail("SharePoint did not return the new file's id.");
    // Check the item is the file this session made: same size, in the folder
    // we chose. Otherwise anyone could index an arbitrary SharePoint file.
    let item;
    try {
      item = await docstore.sharepoint.item(itemId);
    } catch (err) {
      core.fail("SharePoint has no such file. Upload it again.");
    }
    const folder = docstore.sharepoint.folderPath(s.rel).split("/").slice(0, -1).join("/");
    const parent = decodeURIComponent(String((item.parentReference && item.parentReference.path) || ""));
    if (Number(item.size) !== s.size || !parent.endsWith(`/${folder}`)) core.fail("The file in SharePoint does not match this upload.");
    const reg = ctx.registers[REG];
    const rec = core.create(reg, s.input, { by: user.email, ctx });
    Object.assign(rec, {
      links: s.links,
      filename: s.filename,
      uploadedBy: user.email,
      storage: "sharepoint",
      key: item.id,
      size: s.size,
      contentType: TYPES[s.ext],
      sha256: null,
    });
    if (item.webUrl) rec.webUrl = item.webUrl;
    if (item.file && item.file.hashes && item.file.hashes.quickXorHash) rec.quickXorHash = item.file.hashes.quickXorHash;
    await save(rec, ctx);
    await store.setDoc(sessionDoc(key), null);
    await audit(user, "uploaded document", rec.id, `${rec.title} (${s.filename}, ${sizeText(rec.size)}, large upload)`);
    return { record: pub(rec) };
  }),

  "GET docdownload": async ({ res, user, q, ctx }) => {
    const rec = (await ctx.load(REG)).find((r) => r.id === String(q.id || ""));
    if (!rec) return refuse(res, 404, "Document not found.");
    if (!canOpen(user, rec, ctx)) return refuse(res, 403, "This document is attached to a record you don't have access to.");
    if (!rec.storage || !rec.key) return refuse(res, 404, "No file is stored for this document.");
    const file = await docstore.get({ storage: rec.storage, key: rec.key, iv: rec.iv, tag: rec.tag, salt: rec.salt });
    const type = rec.contentType || "application/octet-stream";
    const inline = q.inline === "1" && INLINE.includes(type);
    const name = rec.filename || `${rec.id}.${ext(rec.filename) || "bin"}`;
    const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    await audit(user, inline ? "opened document" : "downloaded document", rec.id, rec.title);
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader("Content-Length", String(file.buffer.length));
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).end(file.buffer);
    return undefined;
  },

  "POST doclink": guarded(async ({ user, body, ctx }) => {
    const rec = await loadDoc(ctx, body.id);
    if (!canOpen(user, rec, ctx)) {
      const err = new Error("This document is attached to a record you don't have access to.");
      err.status = 403;
      throw err;
    }
    const c = await checkLink(body.link, user, ctx);
    if ((rec.links || []).includes(c.link)) return { record: pub(rec) };
    const next = JSON.parse(JSON.stringify(rec));
    next.links = [...(rec.links || []), c.link];
    if (c.reg.name === "properties" && !next.property) next.property = c.rec.id;
    if (c.reg.name === "tenancies" && !next.tenancy) next.tenancy = c.rec.id;
    next.updatedAt = new Date().toISOString();
    next.history.push({ at: next.updatedAt, by: user.email, action: "linked", detail: `${c.reg.singular}: ${c.title}` });
    await save(next, ctx);
    return { record: pub(next) };
  }),

  "POST docunlink": guarded(async ({ user, body, ctx }) => {
    const rec = await loadDoc(ctx, body.id);
    const p = parseLink(body.link);
    if (!p) core.fail("That is not a record link.");
    const reg = ctx.registers[p.reg];
    if (!isOwner(user) && (!reg || !canReg(user, p.reg, "edit") || !canOpen(user, rec, ctx))) {
      const err = new Error("You don't have access to that register.");
      err.status = 403;
      throw err;
    }
    const link = `${p.reg}:${p.id}`;
    const next = JSON.parse(JSON.stringify(rec));
    next.links = (rec.links || []).filter((l) => l !== link);
    if (p.reg === "properties" && next.property === p.id) next.property = null;
    if (p.reg === "tenancies" && next.tenancy === p.id) next.tenancy = null;
    next.updatedAt = new Date().toISOString();
    next.history.push({ at: next.updatedAt, by: user.email, action: "unlinked", detail: link });
    await save(next, ctx);
    return { record: pub(next) };
  }),

  // Documents attached to one record.
  "GET docsfor": guarded(async ({ user, q, ctx }) => {
    const reg = ctx.registers[q.reg];
    if (!reg) core.fail("Unknown register.");
    if (!canReg(user, reg.name, "view")) {
      const err = new Error("You don't have access to that register.");
      err.status = 403;
      throw err;
    }
    const link = `${reg.name}:${q.id}`;
    const list = (await ctx.load(REG)).filter((d) => !d.archived && linksOf(d).includes(link) && canOpen(user, d, ctx));
    list.sort((a, b) => String(b.date || b.createdAt).localeCompare(String(a.date || a.createdAt)));
    return { documents: await linkTitles(list, user, ctx), config: providerInfo() };
  }),

  // Search across every document the person may open.
  "GET doclibrary": async ({ user, q, ctx }) => {
    const needle = String(q.q || "").trim().toLowerCase();
    let list = (await ctx.load(REG)).filter((d) => (q.archived === "1" || !d.archived) && canOpen(user, d, ctx));
    if (q.docType) list = list.filter((d) => d.docType === q.docType);
    if (q.reg) list = list.filter((d) => linksOf(d).some((l) => l.startsWith(`${q.reg}:`)));
    let out = await linkTitles(list, user, ctx);
    if (needle) {
      out = out.filter((d) =>
        [d.id, d.title, d.filename, d.description, d.docType, ...(d.links || []), ...d._links.map((l) => l.title)]
          .join(" ")
          .toLowerCase()
          .includes(needle),
      );
    }
    out.sort((a, b) => String(b.date || b.createdAt).localeCompare(String(a.date || a.createdAt)));
    return { documents: out.slice(0, 500), total: out.length, config: providerInfo() };
  },

  "GET docexpiring": async ({ user, ctx }) => {
    const limit = new Date(Date.parse(ctx.today) + EXPIRING_DAYS * 86400000).toISOString().slice(0, 10);
    const list = (await ctx.load(REG)).filter((d) => !d.archived && d.expires && d.expires <= limit && canOpen(user, d, ctx));
    list.sort((a, b) => a.expires.localeCompare(b.expires));
    const out = await linkTitles(list, user, ctx);
    return { documents: out.map((d) => ({ ...d, urgency: core.urgency(d.expires, ctx.today) })) };
  },

  // The generic delete would leave the file behind, so this removes the file
  // first, then the record.
  "POST docdelete": async ({ res, user, body, ctx }) => {
    if (!isOwner(user)) return refuse(res, 403, "Only the owner can delete a document. Archive it instead.");
    const rec = await loadDoc(ctx, body.id);
    if (rec.storage && rec.key) await docstore.remove({ storage: rec.storage, key: rec.key });
    await store.remove(`reg:${REG}`, rec.id);
    ctx.forget(REG);
    await audit(user, "deleted document", rec.id, `${rec.title} (${rec.filename || "no file"})`);
    return { ok: true };
  },
};

// --------------------------------------------------------------------------
// Calendar, overview and record page
// --------------------------------------------------------------------------

async function obligations(ctx) {
  if (!ctx.registers[REG]) return [];
  return (await ctx.load(REG))
    .filter((d) => !d.archived && d.expires)
    .map((d) => ({ date: d.expires, title: `${d.title} expires`, kind: "document", ref: { reg: REG, id: d.id } }));
}

async function summary(ctx) {
  const list = (await ctx.load(REG)).filter((d) => !d.archived);
  const limit = new Date(Date.parse(ctx.today) + EXPIRING_DAYS * 86400000).toISOString().slice(0, 10);
  const byType = {};
  for (const d of list) byType[d.docType || "other"] = (byType[d.docType || "other"] || 0) + 1;
  return {
    documents: list.length,
    totalSize: list.reduce((s, d) => s + (d.size || 0), 0),
    byType,
    expiring: list.filter((d) => d.expires && d.expires >= ctx.today && d.expires <= limit).length,
    expired: list.filter((d) => d.expires && d.expires < ctx.today).length,
    noFile: list.filter((d) => !d.key).length,
    provider: docstore.configured(),
  };
}

// The record page for a document: the records it belongs to, by name.
async function related(regName, rec, ctx) {
  if (regName !== REG) return undefined;
  const [withLinks] = await linkTitles([rec], ctx.user, ctx);
  return { links: withLinks._links, canOpen: canOpen(ctx.user, rec, ctx), config: providerInfo() };
}

module.exports = {
  area: "estate",
  registers: [docsRegister],
  routes,
  obligations,
  summary,
  related,
  // for tests and other modules
  inferType,
  checkMagic,
  linksOf,
  canOpen,
  canEdit,
  MAX_DIRECT,
  TYPES,
};
