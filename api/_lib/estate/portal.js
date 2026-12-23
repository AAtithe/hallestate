// The tenant portal at /portal: a tenant signs in with a link sent to their
// email and can report a repair, follow their requests and messages, download
// the certificates for their home, see their rent statement and their
// tenancy's key dates.
//
// Who may sign in: the email on a live tenancy (tenancies.tenantEmail), or an
// address the office has added in the portalAccess register (a second tenant,
// say). A portalAccess entry marked "Access stopped" blocks that address for
// that tenancy even when it is the tenancy's own email. Set
// ESTATE_PORTAL_INVITE_ONLY=1 to let in only addresses the office has invited.
//
// Signing in:
//   1. POST portallink {email}: always the same answer, whether or not the
//      address is known, so the form cannot be used to find out who is a
//      tenant. A known address gets an email with a link to
//      /portal/#t=<token>. The token is HMAC-signed (ESTATE_SESSION_SECRET,
//      a key derived for this purpose only), lasts 30 minutes, and can be
//      used once. It sits after # so it never reaches a server log, and the
//      page posts it back rather than the email linking straight to the API,
//      because mail scanners open links in emails and would use it up.
//   2. POST portalverify {token}: marks the token used and sets the portal
//      cookie: a random session id, HttpOnly, SameSite=Strict, Path
//      /api/estate, 30 days. It is a different cookie from the office's and
//      the office routes never read it. Only its hash is stored, so a copy of
//      the database cannot be used to sign in.
//   Every request looks the session up and works out the person's tenancies
//   afresh, so stopping access, ending a tenancy or the office signing a
//   tenant out takes effect at once.
//
// Tenants only ever see their own tenancy: every route takes the tenancy and
// checks it is one of the signed-in person's, and every case, certificate and
// statement is checked against that tenancy.

const crypto = require("crypto");
const core = require("./core");
const email = require("../email");
const limit = require("../limit");
const docstore = require("../docstore");
const { store } = require("../store");

const COOKIE = "estate_portal";
const COOKIE_PATH = "/api/estate";
const LINK_MINUTES = 30;
const SESSION_DAYS = 30;
const SESSIONS = "portal:sessions";
const USED = "portal:usedlinks";
const MAX_PHOTOS = 5;
const MAX_PHOTO_BYTES = 3 * 1000 * 1000; // all photos together, after the browser has shrunk them
const SHOWN_CERTS = ["gas", "eicr", "epc"];
const CERT_LABEL = { gas: "Gas safety certificate", eicr: "Electrical safety report (EICR)", epc: "Energy performance certificate (EPC)" };

// The answer to every sign-in request.
const LINK_SENT = "If that address belongs to a tenant of the estate, we have sent a sign-in link to it. The link works once, for 30 minutes.";

// Things the tests replace: sending email and the clock.
const deps = {
  sendEmail: (msg) => email.sendEmail(msg),
  isEmailConfigured: () => email.isEmailConfigured(),
  now: () => Date.now(),
};

function M(name) {
  return require(`./${name}`);
}
function E() {
  return require("./index");
}

// --------------------------------------------------------------------------
// Register: who may use the portal
// --------------------------------------------------------------------------

const portalAccess = {
  name: "portalAccess",
  label: "Tenant portal access",
  singular: "Portal access",
  prefix: "PA",
  tab: false,
  columns: ["tenancy", "email", "revoked", "lastSignIn", "invitedAt"],
  help: "Who can sign in to the tenant portal. A tenancy's own email can sign in without an entry here; add an entry for anyone else, or to stop an address.",
  title: (r) => r.email,
  fields: [
    { key: "tenancy", label: "Tenancy", type: "ref", ref: "tenancies", required: true },
    { key: "email", label: "Email", type: "email", required: true },
    { key: "name", label: "Name", type: "text", help: "Who this is, if not the named tenant." },
    { key: "revoked", label: "Access stopped", type: "bool", help: "Stops this address signing in for this tenancy, even if it is the tenancy's own email." },
    { key: "lastSignIn", label: "Last signed in", type: "text", computed: true },
    { key: "invitedAt", label: "Invited", type: "text", computed: true },
    { key: "invitedBy", label: "Invited by", type: "text", computed: true },
  ],
  derive(rec) {
    let flag;
    if (rec.revoked) flag = "Stopped";
    else if (!rec.lastSignIn) flag = rec.invitedAt ? "Invited" : "Never signed in";
    return { _flag: flag };
  },
};

// --------------------------------------------------------------------------
// Small helpers
// --------------------------------------------------------------------------

function normEmail(v) {
  return String(v || "").trim().toLowerCase().slice(0, 254);
}

function sha(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

function nowIso() {
  return new Date(deps.now()).toISOString();
}

function today(ctx) {
  return ctx.today;
}

async function loadLive(ctx, regName) {
  if (!ctx.registers[regName]) return [];
  return (await ctx.load(regName)).filter((r) => !r.archived);
}

function siteUrl(req) {
  const fixed = process.env.ESTATE_PORTAL_URL || process.env.ESTATE_SITE_URL;
  if (fixed) return fixed.replace(/\/+$/, "").replace(/\/portal$/, "");
  const host = String((req && req.headers && req.headers.host) || "");
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return `http://${host}`;
  return "https://witherslackestate.co.uk";
}

function officePhone() {
  return String(process.env.ESTATE_OFFICE_PHONE || "").trim() || null;
}

function body(req) {
  let b = req.body;
  if (typeof b === "string" && b) {
    try {
      b = JSON.parse(b);
    } catch {
      return {};
    }
  }
  return b && typeof b === "object" && !Array.isArray(b) ? b : {};
}

function refuse(res, status, message) {
  res.status(status).json({ error: message });
  return undefined;
}

async function logActivity(by, action, ref, detail) {
  try {
    await store.log("activity", { at: nowIso(), by, action, ref: ref || undefined, detail: detail || undefined }, 2000);
  } catch (err) {
    console.error("Activity log failed", err);
  }
}

// --------------------------------------------------------------------------
// Signed links
// --------------------------------------------------------------------------

// A key for portal links only, so nothing signed for the office can pass.
function linkKey() {
  const s = process.env.ESTATE_SESSION_SECRET;
  if (!s || s.length < 32) return null;
  return crypto.createHmac("sha256", s).update("tenant-portal-link-v1").digest();
}

function signLink(addr) {
  const key = linkKey();
  if (!key) throw new Error("ESTATE_SESSION_SECRET is not set");
  const payload = { p: "portal-link", e: addr, n: crypto.randomBytes(16).toString("base64url"), exp: deps.now() + LINK_MINUTES * 60000 };
  const b = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const mac = crypto.createHmac("sha256", key).update(b).digest("base64url");
  return `${b}.${mac}`;
}

// The payload of a good, unexpired portal link, or null.
function readLink(token) {
  const key = linkKey();
  if (!key || typeof token !== "string" || token.length > 1000) return null;
  const [b, mac] = token.split(".");
  if (!b || !mac) return null;
  const expected = crypto.createHmac("sha256", key).update(b).digest();
  const given = Buffer.from(mac, "base64url");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(b, "base64url").toString("utf8"));
    if (p.p !== "portal-link" || !p.n || !p.e || !(p.exp > deps.now())) return null;
    return p;
  } catch {
    return null;
  }
}

// Marks a link used. Returns false if it already was. store.insert is atomic
// (HSETNX in Redis), so two clicks at once cannot both get in.
async function useLink(p) {
  const ok = await store.insert(USED, { id: sha(p.n), exp: p.exp });
  // Tidy away records of links that have expired anyway.
  if (ok && Math.random() < 0.2) {
    try {
      for (const r of await store.list(USED)) if (r.exp < deps.now()) await store.remove(USED, r.id);
    } catch (err) {
      console.error("Portal link tidy failed", err);
    }
  }
  return ok;
}

// --------------------------------------------------------------------------
// Sessions
// --------------------------------------------------------------------------

function readCookie(req) {
  const header = String((req.headers && req.headers.cookie) || "");
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function isLocal(req) {
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(String((req.headers && req.headers.host) || ""));
}

function cookieHeader(req, value, maxAge) {
  return [`${COOKIE}=${encodeURIComponent(value)}`, `Path=${COOKIE_PATH}`, "HttpOnly", "SameSite=Strict", isLocal(req) ? null : "Secure", `Max-Age=${maxAge}`].filter(Boolean).join("; ");
}

async function startSession(req, res, addr) {
  const token = crypto.randomBytes(32).toString("base64url");
  const at = nowIso();
  await store.put(SESSIONS, { id: sha(token), email: addr, createdAt: at, lastSeen: at, exp: deps.now() + SESSION_DAYS * 86400000 });
  res.setHeader("Set-Cookie", cookieHeader(req, token, SESSION_DAYS * 86400));
}

async function sessionOf(req) {
  const token = readCookie(req);
  if (!token || token.length > 200) return null;
  const s = await store.get(SESSIONS, sha(token));
  if (!s || !(s.exp > deps.now())) return null;
  // Note when it was last used, at most once an hour.
  if (Date.parse(s.lastSeen || 0) < deps.now() - 3600000) {
    s.lastSeen = nowIso();
    await store.put(SESSIONS, s);
  }
  return s;
}

async function endSessionsFor(addr) {
  let n = 0;
  for (const s of await store.list(SESSIONS)) {
    if (s.email === addr || s.exp < deps.now()) {
      await store.remove(SESSIONS, s.id);
      if (s.email === addr) n++;
    }
  }
  return n;
}

// --------------------------------------------------------------------------
// Who may see what
// --------------------------------------------------------------------------

function inviteOnly() {
  return process.env.ESTATE_PORTAL_INVITE_ONLY === "1";
}

// The live tenancies an address may use, with any access entry for each.
async function tenanciesFor(addr, ctx) {
  const P = M("properties");
  if (!addr) return [];
  const tenancies = (await loadLive(ctx, "tenancies")).filter((t) => P.isLive(t, today(ctx)));
  const access = await loadLive(ctx, "portalAccess");
  const out = [];
  for (const t of tenancies) {
    const entries = access.filter((a) => a.tenancy === t.id && a.email === addr);
    if (entries.some((a) => a.revoked)) continue;
    const invited = entries.find((a) => !a.revoked);
    const own = !inviteOnly() && normEmail(t.tenantEmail) === addr;
    if (invited || own) out.push({ tenancy: t, access: invited || null });
  }
  return out;
}

// The signed-in tenant, or null after answering 401.
async function signedIn(req, res, ctx) {
  const s = await sessionOf(req);
  if (!s) return refuse(res, 401, "Please sign in.");
  const list = await tenanciesFor(s.email, ctx);
  if (!list.length) return refuse(res, 401, "Your access to the portal has ended. Please contact the estate office.");
  return { session: s, email: s.email, list };
}

// The one tenancy a request is about, checked against the person's own.
function pick(who, q, res) {
  const want = q.tenancy ? String(q.tenancy) : null;
  if (!want && who.list.length === 1) return who.list[0].tenancy;
  const hit = who.list.find((x) => x.tenancy.id === want);
  if (!hit) {
    refuse(res, 404, "Not found.");
    return null;
  }
  return hit.tenancy;
}

function tooMany(req, res, bucket, max, windowMs) {
  if (limit.tooMany(req, bucket, max, windowMs)) {
    refuse(res, 429, "Too many requests. Please wait a few minutes and try again.");
    return true;
  }
  return false;
}

// POSTs must carry this header: a form on another site cannot set it.
function badPost(req, res) {
  if (req.headers["x-estate-portal"] !== "1") {
    refuse(res, 403, "Missing portal header.");
    return true;
  }
  return false;
}

// The person the case and comms registers record as having acted.
function actor(addr) {
  return { email: `${addr} (tenant portal)`, name: "Tenant portal", role: "tenant" };
}

// Per-address limit on sign-in emails, kept in memory beside limit.js's
// per-address one, so one inbox cannot be flooded from many addresses.
const sentTo = new Map();
function tooManyFor(addr, max = 3, windowMs = 60 * 60 * 1000) {
  const now = deps.now();
  const hits = (sentTo.get(addr) || []).filter((t) => now - t < windowMs);
  hits.push(now);
  sentTo.set(addr, hits);
  return hits.length > max;
}

// --------------------------------------------------------------------------
// Sign-in emails
// --------------------------------------------------------------------------

function linkEmail(req, addr, { invite = false, tenant, property } = {}) {
  const url = `${siteUrl(req)}/portal/#t=${signLink(addr)}`;
  const phone = officePhone();
  const lines = [
    `Dear ${tenant || "tenant"},`,
    "",
    invite
      ? `The estate office has set up the tenant portal for ${property || "your home"}. You can use it to report a repair, follow your requests and messages, download your safety certificates and see your rent statement.`
      : "Here is your link to sign in to the Witherslack Hall Estate tenant portal.",
    "",
    url,
    "",
    `The link works once, for ${LINK_MINUTES} minutes. ${invite ? "After that you can ask for a new one at any time from the portal's sign-in page." : "If you did not ask for it, you can ignore this email."}`,
    "",
    "Witherslack Hall Estate office",
    phone,
  ].filter((x) => x !== null);
  return { to: addr, subject: invite ? "Your tenant portal for Witherslack Hall Estate" : "Your sign-in link for the tenant portal", text: lines.join("\n"), from: process.env.ESTATE_FROM_EMAIL || undefined, replyTo: process.env.ESTATE_REPLY_TO || undefined };
}

// Tells the office about something a tenant did, if an address is set.
async function tellOffice(subject, text) {
  const to = process.env.ESTATE_PORTAL_NOTIFY || process.env.ESTATE_REPLY_TO;
  if (!to || !deps.isEmailConfigured()) return;
  try {
    await deps.sendEmail({ to, subject, text, from: process.env.ESTATE_FROM_EMAIL || undefined });
  } catch (err) {
    console.error("Portal office email failed", err.message);
  }
}

// --------------------------------------------------------------------------
// What a tenant sees
// --------------------------------------------------------------------------

const STATUS_WORDS = {
  new: "Received",
  acknowledged: "Acknowledged",
  "in-progress": "In hand",
  "waiting-tenant": "Waiting for you",
  "waiting-contractor": "Waiting for a contractor",
  resolved: "Put right",
  closed: "Closed",
};
const OPEN = ["new", "acknowledged", "in-progress", "waiting-tenant", "waiting-contractor"];
const CASE_STEP = { acknowledge: "We will reply by", update: "Next update by", complaintResponse: "Written reply by" };
const REPAIR_STEP = { madeSafe: "Made safe by", investigated: "Inspected by", tenantUpdated: "Written findings by", workStarted: "Work started by", completed: "Finished by" };
const CHANNEL_WORDS = { phone: "Phone call", visit: "Visit", meeting: "Meeting", letter: "Letter", email: "Email", text: "Text message" };
const WRITTEN = ["email", "portal", "letter", "text"];

function tenancyOut(t, propsById) {
  const p = propsById.get(t.property) || {};
  return { id: t.id, tenant: t.tenant, property: p.name || null, address: [p.address, p.postcode].filter(Boolean).join(", ") || null };
}

// The next promise on a request, from its repair if it has one, else the case.
function nextStep(caseRec, derived, repair, ctx) {
  const R = M("repairs");
  if (repair && R.isOpen(repair)) {
    const pending = R.deadlinesFor(repair, ctx.today).filter((d) => !d.done && d.state !== "not-recorded").sort((a, b) => a.due.localeCompare(b.due));
    if (pending.length) return { label: REPAIR_STEP[pending[0].key] || "Next step by", due: pending[0].due };
  }
  if (OPEN.includes(caseRec.status || "new") && derived.nextTarget) return { label: CASE_STEP[(derived.targets.find((x) => x.due === derived.nextTarget && !x.done) || {}).key] || "Next update by", due: derived.nextTarget };
  return null;
}

async function requestsFor(t, ctx) {
  const cases = (await loadLive(ctx, "cases")).filter((c) => c.tenancy === t.id);
  const repairs = new Map((await loadLive(ctx, "repairs")).map((r) => [r.id, r]));
  const comms = await loadLive(ctx, "comms");
  const yearAgo = core.addMonthsExact(ctx.today, -12);
  const out = [];
  for (const c of cases) {
    const open = OPEN.includes(c.status || "new");
    if (!open && (c.resolved || c.opened || "") < yearAgo) continue;
    const derived = await ctx.registers.cases.derive(c, ctx);
    const mine = comms.filter((x) => x.case === c.id && x.direction !== "internal" && x.channel !== "note").sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const last = mine[mine.length - 1];
    out.push({
      id: c.id,
      title: c.title,
      category: c.category,
      status: c.status || "new",
      statusText: STATUS_WORDS[c.status || "new"] || c.status,
      open,
      opened: c.opened,
      resolved: c.resolved || null,
      next: nextStep(c, derived, c.repair ? repairs.get(c.repair) : null, ctx),
      messages: mine.length,
      lastMessage: last ? { at: last.at, fromUs: last.direction === "out" } : null,
    });
  }
  out.sort((a, b) => Number(b.open) - Number(a.open) || String(b.opened).localeCompare(String(a.opened)));
  return out;
}

function certDocs(certId, docs) {
  const DOC = M("documents");
  return docs
    .filter((d) => d.key && DOC.linksOf(d).includes(`certificates:${certId}`) && ["application/pdf", "image/jpeg", "image/png"].includes(d.contentType))
    .sort((a, b) => String(b.date || b.createdAt).localeCompare(String(a.date || a.createdAt)));
}

// The latest certificate of each kind for the tenant's home.
async function certificatesFor(t, ctx) {
  const certs = (await loadLive(ctx, "certificates")).filter((c) => c.property === t.property && (!c.tenancy || c.tenancy === t.id) && SHOWN_CERTS.includes(c.certType));
  const docs = await loadLive(ctx, "docs");
  const latest = {};
  for (const c of certs) {
    const d = await E().derived(ctx.registers.certificates, c, ctx);
    const prev = latest[c.certType];
    if (!prev || String(d.issued || "") > String(prev.issued || "")) latest[c.certType] = d;
  }
  return SHOWN_CERTS.filter((k) => latest[k]).map((k) => {
    const c = latest[k];
    const expires = c.expiresOn || c.expires || null;
    return { id: c.id, certType: k, label: CERT_LABEL[k], issued: c.issued || null, expires, current: !expires || expires >= ctx.today, rating: k === "epc" ? c.rating || null : null, hasFile: certDocs(c.id, docs).length > 0 };
  });
}

function rentFor(t, receipts, ctx) {
  const P = M("properties");
  const d = P.rentDetail(t, receipts, ctx.today);
  return {
    rent: t.rent || null,
    frequency: t.rentFrequency || null,
    position: d.position,
    dues: d.dues,
    receipts: d.receipts.map((r) => ({ date: r.date, amount: r.amount, method: r.method || null })),
    howToPay: String(process.env.ESTATE_RENT_PAYMENT_DETAILS || "").replace(/\\n/g, "\n").trim() || null,
    reference: t.id,
  };
}

function keyDates(t, certs, rent) {
  const P = M("properties");
  const out = [];
  const add = (label, date, note) => date && out.push({ label, date, note: note || undefined });
  add("Tenancy started", t.startDate);
  add("Fixed term ends", t.endDate || P.termEnd(t));
  add("Next rent review", t.reviewDate);
  add("Break date", t.breakDate);
  add("Next rent due", rent.position && rent.position.nextRentDue);
  for (const c of certs) if (c.expires && c.certType !== "epc") add(`${c.label} renewal`, c.expires);
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

async function home(t, ctx) {
  const P = M("properties");
  const props = new Map((await loadLive(ctx, "properties")).map((p) => [p.id, p]));
  const receipts = await loadLive(ctx, "rentReceipts");
  const certs = await certificatesFor(t, ctx);
  const rent = rentFor(t, receipts, ctx);
  return {
    today: ctx.today,
    tenancy: {
      ...tenancyOut(t, props),
      type: P.typeLabel(t.tenancyType),
      startDate: t.startDate || null,
      endDate: t.endDate || null,
      reviewDate: t.reviewDate || null,
      depositAmount: t.depositAmount || null,
      depositScheme: t.depositScheme || null,
      tenantEmail: t.tenantEmail || null,
      tenantPhone: t.tenantPhone || null,
    },
    requests: await requestsFor(t, ctx),
    certificates: certs,
    rent,
    keyDates: keyDates(t, certs, rent),
    office: { phone: officePhone() },
  };
}

// One request and its messages. Written messages are shown in full; calls
// and visits as a dated line, because their record is the office's summary,
// not something the tenant wrote or was sent. Internal notes never show.
async function requestDetail(t, id, ctx) {
  const c = (await loadLive(ctx, "cases")).find((x) => x.id === id && x.tenancy === t.id);
  if (!c) return null;
  const derived = await ctx.registers.cases.derive(c, ctx);
  const repair = c.repair ? (await loadLive(ctx, "repairs")).find((r) => r.id === c.repair) : null;
  const messages = (await loadLive(ctx, "comms"))
    .filter((x) => x.case === c.id && x.direction !== "internal" && x.channel !== "note")
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
    .map((x) => {
      const written = WRITTEN.includes(x.channel);
      return { at: x.at, fromUs: x.direction === "out", kind: CHANNEL_WORDS[x.channel] || "Contact", subject: written ? x.subject || null : null, body: written ? x.body || null : null };
    });
  const docs = (await loadLive(ctx, "docs")).filter((d) => M("documents").linksOf(d).includes(`cases:${c.id}`) && d.docType === "photo");
  return {
    id: c.id,
    title: c.title,
    status: c.status || "new",
    statusText: STATUS_WORDS[c.status || "new"] || c.status,
    open: OPEN.includes(c.status || "new"),
    opened: c.opened,
    resolved: c.resolved || null,
    summary: c.summary || null,
    next: nextStep(c, derived, repair, ctx),
    photos: docs.length,
    messages,
  };
}

// --------------------------------------------------------------------------
// Reporting a repair
// --------------------------------------------------------------------------

function repairCategories() {
  const reg = E().REGISTERS.repairs;
  const f = reg && reg.fields.find((x) => x.key === "category");
  return (f && f.options) || [["other", "Other"]];
}

function photoKey(provider, caseId, n, ctx) {
  const name = docstore.sanitiseName(`${ctx.today} photo ${n}.jpg`);
  if (provider === "sharepoint") return `Cases/${caseId}/${name}`;
  if (provider === "blob") return `docs/cases/${caseId}/${crypto.randomBytes(8).toString("hex")}-photo-${n}.jpg`;
  return `${caseId}-${crypto.randomBytes(4).toString("hex")}-photo-${n}.jpg`;
}

// Checks the photos before anything is saved. Returns buffers.
function readPhotos(list) {
  const DOC = M("documents");
  const photos = Array.isArray(list) ? list : [];
  if (photos.length > MAX_PHOTOS) core.fail(`Up to ${MAX_PHOTOS} photos, please.`);
  let total = 0;
  return photos.map((p, i) => {
    let b64 = String((p && p.dataBase64) || "");
    const comma = b64.indexOf(",");
    if (b64.startsWith("data:") && comma > 0) b64 = b64.slice(comma + 1);
    if (b64.length > Math.ceil(MAX_PHOTO_BYTES / 3) * 4 + 8) core.fail("The photos are too large together. Try fewer.");
    const buffer = Buffer.from(b64, "base64");
    total += buffer.length;
    if (!buffer.length) core.fail(`Photo ${i + 1} is empty.`);
    if (total > MAX_PHOTO_BYTES) core.fail("The photos are too large together. Try fewer.");
    const png = buffer[0] === 0x89;
    DOC.checkMagic(png ? "png" : "jpg", buffer);
    return { buffer, type: png ? "image/png" : "image/jpeg", ext: png ? "png" : "jpg" };
  });
}

async function savePhotos(photos, caseRec, repair, t, by, ctx) {
  const provider = docstore.configured();
  if (!photos.length) return { saved: 0 };
  if (!provider) return { saved: 0, failed: photos.length };
  const reg = ctx.registers.docs;
  let saved = 0;
  for (let i = 0; i < photos.length; i++) {
    const ph = photos[i];
    try {
      const rec = core.create(reg, { title: `Photo ${i + 1} from tenant: ${caseRec.title}`.slice(0, 300), docType: "photo", property: t.property, tenancy: t.id, date: ctx.today }, { by, ctx });
      const stored = await docstore.put({ storage: provider, key: photoKey(provider, caseRec.id, i + 1, ctx).replace(/\.jpg$/, `.${ph.ext}`), buffer: ph.buffer, contentType: ph.type });
      Object.assign(rec, {
        links: [`cases:${caseRec.id}`, repair ? `repairs:${repair.id}` : null, `tenancies:${t.id}`, `properties:${t.property}`].filter(Boolean),
        filename: `photo-${i + 1}.${ph.ext}`,
        uploadedBy: by,
        storage: stored.storage,
        key: stored.key,
        size: stored.size,
        contentType: ph.type,
        sha256: stored.sha256,
      });
      if (stored.iv) Object.assign(rec, { iv: stored.iv, tag: stored.tag, salt: stored.salt });
      if (stored.url) rec.webUrl = stored.url;
      await store.put(E().collection("docs"), rec);
      saved++;
    } catch (err) {
      console.error("Portal photo failed", err.message);
    }
  }
  ctx.forget("docs");
  return { saved, failed: photos.length - saved };
}

async function reportRepair(who, t, input, req, ctx) {
  const cases = M("cases");
  const cats = repairCategories();
  const cat = cats.find((c) => c[0] === input.category);
  if (!cat) core.fail("Choose what kind of repair it is.");
  const description = String(input.description || "").trim().slice(0, 4000);
  if (description.length < 5) core.fail("Tell us what is wrong.");
  const location = String(input.location || "").trim().slice(0, 120);
  const accessNotes = String(input.accessNotes || "").trim().slice(0, 1000);
  const consent = input.consent === true;
  const emergency = input.emergency === true;
  const photos = readPhotos(input.photos);

  const reportedAt = new Date(deps.now());
  const summary = [
    description,
    location ? `Where in the home: ${location}.` : null,
    consent ? "The tenant agrees to the estate or its contractor coming in to inspect and do the work, with notice." : "The tenant has not yet agreed to access. Ask before arranging a visit.",
    accessNotes ? `Access notes: ${accessNotes}` : null,
    photos.length ? `${photos.length} photo${photos.length === 1 ? "" : "s"} sent with the report.` : null,
    `Reported through the tenant portal by ${who.email} at ${cases.londonNow(reportedAt).replace("T", " ")}.`,
  ].filter(Boolean).join("\n\n");
  const user = actor(who.email);
  const opened = await cases.routes["POST caseopen"]({
    user,
    ctx,
    body: {
      title: `${cat[1]}${location ? `, ${location.toLowerCase()}` : ""}`.slice(0, 300),
      category: input.category === "damp-mould" ? "damp-mould" : "repair",
      repairCategory: input.category,
      tenancy: t.id,
      raisedBy: t.tenant,
      raisedHow: "portal",
      priority: emergency ? "emergency" : "normal",
      summary,
      firstContact: { at: cases.londonNow(reportedAt), direction: "in", channel: "portal", who: "Tenant portal", withWhom: `${t.tenant} (${who.email})`, subject: "Repair reported through the tenant portal", body: summary },
    },
  });
  const caseRec = opened.record;
  const photoResult = await savePhotos(photos, caseRec, opened.repair, t, user.email, ctx);

  // The acknowledgement, sent and logged like any email from the office, so
  // it counts towards the case's and the repair's acknowledgement targets.
  let acknowledged = false;
  if (deps.isEmailConfigured()) {
    try {
      const property = (await loadLive(ctx, "properties")).find((p) => p.id === t.property);
      const rendered = cases.renderTemplate("acknowledgement", { caseRec, tenancy: t, property, repair: opened.repair, input: {}, today: ctx.today });
      const sentId = await deps.sendEmail({ to: who.email, subject: rendered.subject, text: rendered.text, from: process.env.ESTATE_FROM_EMAIL || undefined, replyTo: process.env.ESTATE_REPLY_TO || undefined });
      await cases.routes["POST commslog"]({ user: { email: "tenant portal", name: "Tenant portal (automatic)" }, ctx, body: { case: caseRec.id, direction: "out", channel: "email", withWhom: who.email, subject: rendered.subject, body: rendered.text, emailId: sentId || core.newId("EM") } });
      acknowledged = true;
    } catch (err) {
      console.error("Portal acknowledgement failed", err.message);
    }
  }
  await tellOffice(`${emergency ? "EMERGENCY repair" : "Repair"} reported through the tenant portal: ${caseRec.title} (${caseRec.id})`, `${t.tenant}, tenancy ${t.id}.\n\n${summary}\n\nOpen case ${caseRec.id} in the estate office to respond.`);
  return { case: caseRec.id, repair: opened.repair ? opened.repair.id : null, acknowledged, photos: photoResult, emergency, officePhone: officePhone() };
}

// --------------------------------------------------------------------------
// Public routes (the tenant's side)
// --------------------------------------------------------------------------

const publicRoutes = {
  // body: { email }
  "POST portallink": async ({ req, res, ctx }) => {
    if (badPost(req, res)) return undefined;
    if (tooMany(req, res, "portal-link", 5, 10 * 60 * 1000)) return undefined;
    const addr = normEmail(body(req).email);
    if (!email.isValidEmail(addr)) core.fail("Enter your email address.");
    // From here the answer is the same whatever happens, and takes the same
    // time: sending the email for a known address must not be measurable,
    // or the page would tell a stranger who is a tenant.
    const started = Date.now();
    try {
      if (!tooManyFor(addr)) {
        const list = await tenanciesFor(addr, ctx);
        if (list.length && deps.isEmailConfigured()) {
          await deps.sendEmail(linkEmail(req, addr, { tenant: list[0].tenancy.tenant }));
        }
      }
    } catch (err) {
      console.error("Portal link failed", err.message);
    }
    // At least this long for every request (tests set ESTATE_PORTAL_ANSWER_MS=0).
    const floor = Number(process.env.ESTATE_PORTAL_ANSWER_MS ?? 1800);
    const wait = floor - (Date.now() - started);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait + Math.floor(Math.random() * 150)));
    return { ok: true, message: LINK_SENT };
  },

  // body: { token }
  "POST portalverify": async ({ req, res, ctx }) => {
    if (badPost(req, res)) return undefined;
    if (tooMany(req, res, "portal-verify", 10, 10 * 60 * 1000)) return undefined;
    const bad = "That sign-in link has expired or has already been used. Ask for a new one below.";
    const p = readLink(body(req).token);
    if (!p) return refuse(res, 400, bad);
    if (!(await useLink(p))) return refuse(res, 400, bad);
    const addr = normEmail(p.e);
    const list = await tenanciesFor(addr, ctx);
    if (!list.length) return refuse(res, 400, bad);
    // Note the sign-in on each tenancy's access entry, adding one for a
    // tenancy's own email so the office can see who uses the portal.
    const at = nowIso();
    for (const { tenancy, access } of list) {
      const rec = access || core.create(ctx.registers.portalAccess, { tenancy: tenancy.id, email: addr, name: tenancy.tenant }, { by: "tenant portal", ctx });
      rec.lastSignIn = at;
      await store.put(E().collection("portalAccess"), rec);
    }
    ctx.forget("portalAccess");
    await startSession(req, res, addr);
    await logActivity(`${addr} (tenant portal)`, "signed in to the tenant portal", list[0].tenancy.id);
    return { ok: true };
  },

  "POST portalout": async ({ req, res }) => {
    if (badPost(req, res)) return undefined;
    const token = readCookie(req);
    if (token) await store.remove(SESSIONS, sha(token));
    res.setHeader("Set-Cookie", cookieHeader(req, "", 0));
    return { ok: true };
  },

  "GET portalme": async ({ req, res, ctx }) => {
    if (tooMany(req, res, "portal-read", 300, 10 * 60 * 1000)) return undefined;
    const who = await signedIn(req, res, ctx);
    if (!who) return undefined;
    const props = new Map((await loadLive(ctx, "properties")).map((p) => [p.id, p]));
    return {
      email: who.email,
      tenancies: who.list.map((x) => tenancyOut(x.tenancy, props)),
      categories: repairCategories(),
      maxPhotos: MAX_PHOTOS,
      maxPhotoBytes: MAX_PHOTO_BYTES,
      office: { phone: officePhone() },
    };
  },

  "GET portalhome": async ({ req, res, q, ctx }) => {
    if (tooMany(req, res, "portal-read", 300, 10 * 60 * 1000)) return undefined;
    const who = await signedIn(req, res, ctx);
    if (!who) return undefined;
    const t = pick(who, q, res);
    if (!t) return undefined;
    return home(t, ctx);
  },

  "GET portalcase": async ({ req, res, q, ctx }) => {
    if (tooMany(req, res, "portal-read", 300, 10 * 60 * 1000)) return undefined;
    const who = await signedIn(req, res, ctx);
    if (!who) return undefined;
    const t = pick(who, q, res);
    if (!t) return undefined;
    const out = await requestDetail(t, String(q.id || ""), ctx);
    if (!out) return refuse(res, 404, "Not found.");
    return out;
  },

  // body: { tenancy, case, text }
  "POST portalreply": async ({ req, res, ctx }) => {
    if (badPost(req, res)) return undefined;
    if (tooMany(req, res, "portal-reply", 30, 60 * 60 * 1000)) return undefined;
    const who = await signedIn(req, res, ctx);
    if (!who) return undefined;
    const b = body(req);
    const t = pick(who, { tenancy: b.tenancy }, res);
    if (!t) return undefined;
    const c = (await loadLive(ctx, "cases")).find((x) => x.id === String(b.case || "") && x.tenancy === t.id);
    if (!c) return refuse(res, 404, "Not found.");
    const text = String(b.text || "").replace(/\r\n/g, "\n").trim().slice(0, 4000);
    if (!text) core.fail("Write your message.");
    const cases = M("cases");
    await cases.routes["POST commslog"]({ user: actor(who.email), ctx, body: { case: c.id, direction: "in", channel: "portal", who: "Tenant portal", withWhom: `${t.tenant} (${who.email})`, subject: "Message through the tenant portal", body: text } });
    await tellOffice(`Tenant message on ${c.id}: ${c.title}`, `${t.tenant} wrote through the tenant portal${OPEN.includes(c.status || "new") ? "" : " on a case that is closed"}:\n\n${text}`);
    return requestDetail(t, c.id, ctx);
  },

  // body: { tenancy, category, location, description, emergency, consent, accessNotes, photos: [{ dataBase64 }] }
  "POST portalrepair": async ({ req, res, ctx }) => {
    if (badPost(req, res)) return undefined;
    if (tooMany(req, res, "portal-repair", 10, 60 * 60 * 1000)) return undefined;
    const who = await signedIn(req, res, ctx);
    if (!who) return undefined;
    const b = body(req);
    const t = pick(who, { tenancy: b.tenancy }, res);
    if (!t) return undefined;
    return reportRepair(who, t, b, req, ctx);
  },

  // A certificate for the tenant's home, streamed through here after checks.
  "GET portalcert": async ({ req, res, q, ctx }) => {
    if (tooMany(req, res, "portal-cert", 30, 10 * 60 * 1000)) return undefined;
    const who = await signedIn(req, res, ctx);
    if (!who) return undefined;
    const t = pick(who, q, res);
    if (!t) return undefined;
    const shown = await certificatesFor(t, ctx);
    const cert = shown.find((c) => c.id === String(q.id || ""));
    if (!cert) return refuse(res, 404, "Not found.");
    const doc = certDocs(cert.id, await loadLive(ctx, "docs"))[0];
    if (!doc) return refuse(res, 404, "The estate office has not put a copy of this certificate online yet. Please ask them for one.");
    const file = await docstore.get({ storage: doc.storage, key: doc.key, iv: doc.iv, tag: doc.tag, salt: doc.salt });
    const ext = doc.contentType === "application/pdf" ? "pdf" : doc.contentType === "image/png" ? "png" : "jpg";
    await logActivity(`${who.email} (tenant portal)`, "downloaded certificate", cert.id, `${cert.label}, ${t.id}`);
    res.setHeader("Content-Type", doc.contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${cert.certType}-certificate-${cert.issued || ctx.today}.${ext}"`);
    res.setHeader("Content-Length", String(file.buffer.length));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).end(file.buffer);
    return undefined;
  },
};

// --------------------------------------------------------------------------
// Office routes
// --------------------------------------------------------------------------

async function accessList(ctx) {
  const tenancies = new Map((await loadLive(ctx, "tenancies")).map((t) => [t.id, t]));
  const props = new Map((await loadLive(ctx, "properties")).map((p) => [p.id, p]));
  const sessions = (await store.list(SESSIONS)).filter((s) => s.exp > deps.now());
  return (await loadLive(ctx, "portalAccess")).map((a) => {
    const t = tenancies.get(a.tenancy);
    const p = t ? props.get(t.property) : null;
    return { ...a, _title: a.email, tenant: t ? t.tenant : null, property: p ? p.name : null, tenancyLive: Boolean(t) && M("properties").isLive(t, ctx.today), signedIn: sessions.filter((s) => s.email === a.email).length };
  }).sort((a, b) => String(b.lastSignIn || "").localeCompare(String(a.lastSignIn || "")) || String(a.property || "").localeCompare(String(b.property || "")));
}

const routes = {
  "GET portaladmin": async ({ ctx }) => {
    const P = M("properties");
    const access = await accessList(ctx);
    const props = new Map((await loadLive(ctx, "properties")).map((p) => [p.id, p]));
    const live = (await loadLive(ctx, "tenancies")).filter((t) => P.isLive(t, ctx.today));
    return {
      emailConfigured: deps.isEmailConfigured(),
      secretConfigured: Boolean(linkKey()),
      inviteOnly: inviteOnly(),
      portalUrl: `${siteUrl(null)}/portal/`,
      notify: process.env.ESTATE_PORTAL_NOTIFY || process.env.ESTATE_REPLY_TO || null,
      paymentDetails: Boolean(process.env.ESTATE_RENT_PAYMENT_DETAILS),
      access,
      tenancies: live.map((t) => ({ id: t.id, tenant: t.tenant, property: (props.get(t.property) || {}).name || null, tenantEmail: t.tenantEmail || null, invited: access.some((a) => a.tenancy === t.id && !a.revoked) })).sort((a, b) => String(a.property).localeCompare(String(b.property))),
    };
  },

  // The tenancy's portal state, for its record page.
  "GET portaltenancy": async ({ q, ctx }) => {
    const t = (await loadLive(ctx, "tenancies")).find((x) => x.id === String(q.tenancy || ""));
    if (!t) core.fail("That tenancy was not found.");
    const access = (await accessList(ctx)).filter((a) => a.tenancy === t.id);
    return { tenancy: t.id, tenantEmail: t.tenantEmail || null, live: M("properties").isLive(t, ctx.today), emailConfigured: deps.isEmailConfigured(), inviteOnly: inviteOnly(), access };
  },

  // body: { tenancy, email? } Adds or restarts access and emails a sign-in link.
  "POST portalinvite": async ({ req, user, body: b, ctx }) => {
    const t = (await loadLive(ctx, "tenancies")).find((x) => x.id === String(b.tenancy || ""));
    if (!t) core.fail("That tenancy was not found.");
    if (!M("properties").isLive(t, ctx.today)) core.fail("That tenancy has ended. Only current tenants can use the portal.");
    const addr = normEmail(b.email || t.tenantEmail);
    if (!addr) core.fail("Add the tenant's email on the tenancy first, or type an address.");
    if (!email.isValidEmail(addr)) core.fail("That is not an email address.");
    const all = await loadLive(ctx, "portalAccess");
    let rec = all.find((a) => a.tenancy === t.id && a.email === addr);
    const reg = ctx.registers.portalAccess;
    if (!rec) rec = core.create(reg, { tenancy: t.id, email: addr, name: addr === normEmail(t.tenantEmail) ? t.tenant : b.name || null }, { by: user.email, ctx });
    else if (rec.revoked) rec = core.update(reg, rec, { revoked: false }, user.email, { ctx });
    rec.invitedAt = nowIso();
    rec.invitedBy = user.email;
    await store.put(E().collection("portalAccess"), rec);
    ctx.forget("portalAccess");
    await logActivity(user.email, "invited to tenant portal", rec.id, `${addr} for ${t.id}`);
    if (!deps.isEmailConfigured()) return { record: rec, sent: false, reason: "Email is not set up on this server (RESEND_API_KEY), so no invitation was sent. Access is recorded: the tenant can ask for a link once email is working." };
    const props = await loadLive(ctx, "properties");
    const p = props.find((x) => x.id === t.property);
    await deps.sendEmail(linkEmail(req, addr, { invite: true, tenant: t.tenant, property: p ? p.name : null }));
    return { record: rec, sent: true };
  },

  // body: { id } Stops an address and signs it out everywhere.
  "POST portalrevoke": async ({ user, body: b, ctx }) => {
    const rec = (await loadLive(ctx, "portalAccess")).find((a) => a.id === String(b.id || ""));
    if (!rec) core.fail("That access entry was not found.");
    const next = core.update(ctx.registers.portalAccess, rec, { revoked: true }, user.email, { ctx });
    await store.put(E().collection("portalAccess"), next);
    const ended = await endSessionsFor(rec.email);
    await logActivity(user.email, "stopped tenant portal access", rec.id, rec.email);
    return { record: next, signedOut: ended };
  },

  // body: { id } Lets a stopped address back in (it signs in again by email).
  "POST portalrestore": async ({ user, body: b, ctx }) => {
    const rec = (await loadLive(ctx, "portalAccess")).find((a) => a.id === String(b.id || ""));
    if (!rec) core.fail("That access entry was not found.");
    const next = core.update(ctx.registers.portalAccess, rec, { revoked: false }, user.email, { ctx });
    await store.put(E().collection("portalAccess"), next);
    return { record: next };
  },

  // body: { id } Signs an address out of every device without stopping it.
  "POST portalsignout": async ({ user, body: b, ctx }) => {
    const rec = (await loadLive(ctx, "portalAccess")).find((a) => a.id === String(b.id || ""));
    if (!rec) core.fail("That access entry was not found.");
    const ended = await endSessionsFor(rec.email);
    await logActivity(user.email, "signed tenant out of the portal", rec.id, rec.email);
    return { signedOut: ended };
  },
};

async function related(regName, rec, ctx) {
  if (regName !== "portalAccess") return undefined;
  const t = (await loadLive(ctx, "tenancies")).find((x) => x.id === rec.tenancy);
  return { tenancy: t ? { id: t.id, tenant: t.tenant, tenantEmail: t.tenantEmail || null } : null };
}

async function summary(ctx) {
  const access = await loadLive(ctx, "portalAccess");
  const since = new Date(Date.parse(`${ctx.today}T00:00:00Z`) - 30 * 86400000).toISOString();
  const active = access.filter((a) => !a.revoked);
  return {
    configured: deps.isEmailConfigured() && Boolean(linkKey()),
    withAccess: new Set(active.map((a) => a.tenancy)).size,
    signedInLast30Days: active.filter((a) => a.lastSignIn && a.lastSignIn >= since).length,
    neverSignedIn: active.filter((a) => !a.lastSignIn).length,
  };
}

module.exports = {
  area: "estate",
  registers: [portalAccess],
  routes,
  publicRoutes,
  related,
  summary,
  // For tests.
  deps,
  signLink,
  readLink,
  tenanciesFor,
  COOKIE,
  COOKIE_PATH,
  LINK_SENT,
  LINK_MINUTES,
  SESSIONS,
  _resetLimits: () => sentTo.clear(),
};
