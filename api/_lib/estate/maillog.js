// Outlook email logging: every email between the estate office's shared
// mailbox and a tenant is copied into the communications register, so the
// record of contact is complete without anyone remembering to log it.
//
// How it works: Vercel Cron calls GET /api/estate?r=maillog every 15 minutes
// with the cron secret. Each run asks Microsoft Graph for what has changed in
// the mailbox's Inbox and Sent Items since the last run (a delta query; the
// delta links are kept in the store as the doc "maillog:state"). For each
// message the other party's address is matched to a tenant: a live tenancy's
// tenant email, or an address in the tenant portal's access list. A match is
// logged as a comms entry (direction, subject, the first 2,000 characters of
// the text, when it was sent or received). If the tenant has exactly one open
// case it goes on that case; otherwise it is logged against the tenancy and
// waits on the "Unfiled emails" screen to be filed to a case or ignored.
// Mail to or from anyone who is not a tenant is not stored at all.
//
// Each logged message has a mailItems record whose id is made from the Graph
// message id, inserted atomically, so a message seen twice (a re-run, a delta
// that repeats) is logged once. Graph is asked for immutable ids, which do
// not change when a message is moved between folders.
//
// Setting up (Microsoft Entra): give the app registration the Graph
// application permission Mail.Read, grant admin consent, and limit it to the
// one shared mailbox with an Exchange application access policy (or RBAC for
// Applications), so it cannot read anyone else's mail. Environment:
//   MAILLOG_MAILBOX         the shared mailbox, e.g. office@witherslackestate.co.uk
//   MAILLOG_TENANT_ID, MAILLOG_CLIENT_ID, MAILLOG_CLIENT_SECRET
//                           the app; each falls back to the SHAREPOINT_ one,
//                           so one app registration can do both jobs
//   MAILLOG_SINCE_DAYS      how far back the first run looks (default 30)

const crypto = require("crypto");
const core = require("./core");
const { store } = require("../store");

const GRAPH = "https://graph.microsoft.com/v1.0";
const STATE_DOC = "maillog:state";
const LOCK_DOC = "maillog:lock";
const BODY_CHARS = 2000;
const MAX_PAGES = 20; // per folder per run; the rest waits for the next run
const LOCK_MINUTES = 10;
const UNFILED_DAYS = 2; // unfiled this long shows on the calendar
const FOLDERS = [
  ["inbox", "in"],
  ["sentitems", "out"],
];
const BY = "Outlook email log";

// Everything that goes over the network, so tests can stand in for Graph.
const http = {
  fetch: (...args) => fetch(...args),
  now: () => Date.now(),
};

function M(name) {
  return require(`./${name}`);
}
function E() {
  return require("./index");
}

// --------------------------------------------------------------------------
// Configuration and Graph
// --------------------------------------------------------------------------

function env() {
  const e = process.env;
  return {
    mailbox: String(e.MAILLOG_MAILBOX || "").trim().toLowerCase(),
    tenant: e.MAILLOG_TENANT_ID || e.SHAREPOINT_TENANT_ID,
    clientId: e.MAILLOG_CLIENT_ID || e.SHAREPOINT_CLIENT_ID,
    secret: e.MAILLOG_CLIENT_SECRET || e.SHAREPOINT_CLIENT_SECRET,
    sinceDays: Math.max(1, Math.min(365, Number(e.MAILLOG_SINCE_DAYS) || 30)),
  };
}

function isConfigured() {
  const e = env();
  return Boolean(e.mailbox && e.tenant && e.clientId && e.secret);
}

// App-only token, copied from docstore.js's so this module stands alone. One
// per app, reused until five minutes before it expires.
const tokenCache = new Map();
async function graphToken() {
  const e = env();
  const cacheKey = `${e.tenant}|${e.clientId}`;
  const hit = tokenCache.get(cacheKey);
  const now = http.now();
  if (hit && hit.expiresAt - 5 * 60 * 1000 > now) return hit.token;
  const res = await http.fetch(`https://login.microsoftonline.com/${encodeURIComponent(e.tenant)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: e.clientId, client_secret: e.secret, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }).toString(),
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new Error(`Microsoft sign-in failed (${res.status}): ${String(body.error_description || body.error || "").slice(0, 200)}`);
  tokenCache.set(cacheKey, { token: body.access_token, expiresAt: now + Number(body.expires_in || 3600) * 1000 });
  return body.access_token;
}

async function graphGet(url) {
  const token = await graphToken();
  const res = await http.fetch(url, {
    headers: {
      authorization: `Bearer ${token}`,
      // Plain text bodies, ids that survive a move, pages of 50.
      prefer: 'outlook.body-content-type="text", IdType="ImmutableId", odata.maxpagesize=50',
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    const err = new Error(`Graph HTTP ${res.status}: ${detail.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function firstUrl(folder, now) {
  const e = env();
  const since = new Date(now - e.sinceDays * 86400000).toISOString().slice(0, 19) + "Z";
  const select = "subject,from,toRecipients,ccRecipients,receivedDateTime,sentDateTime,body,webLink,internetMessageId,isDraft";
  const qs = `$select=${select}&$filter=${encodeURIComponent(`receivedDateTime ge ${since}`)}`;
  return `${GRAPH}/users/${encodeURIComponent(e.mailbox)}/mailFolders/${folder}/messages/delta?${qs}`;
}

// --------------------------------------------------------------------------
// Register: logged emails
// --------------------------------------------------------------------------

const STATUSES = [["filed", "Filed on a case"], ["unfiled", "Unfiled"], ["ignored", "Ignored"]];

const mailItems = {
  name: "mailItems",
  label: "Logged emails",
  singular: "Logged email",
  prefix: "ML",
  tab: false,
  columns: ["at", "direction", "counterpart", "subject", "tenancy", "status"],
  help: "Emails between the estate office mailbox and tenants, copied from Outlook into the communications register.",
  title: (r) => `${String(r.at || "").replace("T", " ")} ${r.subject || "(no subject)"}`,
  fields: [
    { key: "status", label: "Status", type: "select", options: STATUSES, default: "unfiled" },
    { key: "tenancy", label: "Tenancy", type: "ref", ref: "tenancies" },
    { key: "case", label: "Case", type: "ref", ref: "cases" },
    { key: "comms", label: "Contact", type: "ref", ref: "comms" },
    { key: "direction", label: "Direction", type: "select", options: [["in", "In"], ["out", "Out"]] },
    { key: "at", label: "When", type: "text", max: 16 },
    { key: "counterpart", label: "With", type: "email" },
    { key: "subject", label: "Subject", type: "text" },
    { key: "webLink", label: "Open in Outlook", type: "url", max: 2000 },
    { key: "messageId", label: "Graph message id", type: "text", max: 400, hideOnRecord: true },
    { key: "internetMessageId", label: "Internet message id", type: "text", max: 400, hideOnRecord: true },
    { key: "candidates", label: "Other tenancies for this address", type: "list" },
  ],
  derive(rec) {
    return { _flag: rec.status === "unfiled" ? "Unfiled" : undefined };
  },
};

// --------------------------------------------------------------------------
// Matching
// --------------------------------------------------------------------------

function itemId(messageId) {
  const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = crypto.createHash("sha256").update(String(messageId)).digest();
  let out = "";
  for (let i = 0; i < 14; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return `ML-${out}`;
}

async function loadLive(ctx, regName) {
  if (!ctx.registers[regName]) return [];
  return (await ctx.load(regName)).filter((r) => !r.archived);
}

// address -> [tenancy ids], from tenancy emails and portal access entries.
async function addressBook(ctx) {
  const P = M("properties");
  const live = (await loadLive(ctx, "tenancies")).filter((t) => P.isLive(t, ctx.today));
  const ids = new Set(live.map((t) => t.id));
  const book = new Map();
  const add = (addr, id) => {
    const a = String(addr || "").trim().toLowerCase();
    if (!a || !ids.has(id)) return;
    if (!book.has(a)) book.set(a, []);
    if (!book.get(a).includes(id)) book.get(a).push(id);
  };
  for (const t of live) add(t.tenantEmail, t.id);
  for (const a of await loadLive(ctx, "portalAccess")) if (!a.revoked) add(a.email, a.tenancy);
  return { book, tenancies: new Map(live.map((t) => [t.id, t])) };
}

function addressesOf(list) {
  return (list || []).map((r) => String((r && r.emailAddress && r.emailAddress.address) || "").trim().toLowerCase()).filter(Boolean);
}

// The tenant addresses a message is with, by direction.
function counterparts(msg, direction, mailbox) {
  const raw = direction === "in" ? addressesOf([msg.from]) : addressesOf(msg.toRecipients).concat(addressesOf(msg.ccRecipients));
  return [...new Set(raw)].filter((a) => a !== mailbox);
}

function clip(text) {
  const t = String(text || "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return t.length > BODY_CHARS ? `${t.slice(0, BODY_CHARS)}…` : t;
}

// --------------------------------------------------------------------------
// Logging one message
// --------------------------------------------------------------------------

async function logMessage(msg, direction, ctx, book, tally) {
  if (!msg || msg["@removed"] || msg.isDraft || !msg.id) return;
  const e = env();
  const addrs = counterparts(msg, direction, e.mailbox);
  let matched = null;
  let tenancyIds = [];
  for (const a of addrs) {
    if (book.book.has(a)) {
      matched = matched || a;
      for (const id of book.book.get(a)) if (!tenancyIds.includes(id)) tenancyIds.push(id);
    }
  }
  if (!matched) {
    tally.notTenant++;
    return;
  }
  const id = itemId(msg.id);
  if (await store.get(E().collection("mailItems"), id)) {
    tally.duplicate++;
    return;
  }
  // The same email can show in both folders (a copy to ourselves).
  const items = await loadLive(ctx, "mailItems");
  if (msg.internetMessageId && items.some((x) => x.internetMessageId === msg.internetMessageId && x.direction === direction)) {
    tally.duplicate++;
    return;
  }
  tenancyIds = tenancyIds.sort();
  const cases = M("cases");
  const openCases = (await loadLive(ctx, "cases")).filter((c) => tenancyIds.includes(c.tenancy) && ["new", "acknowledged", "in-progress", "waiting-tenant", "waiting-contractor"].includes(c.status || "new"));
  const target = openCases.length === 1 ? openCases[0] : null;
  const tenancy = book.tenancies.get(target ? target.tenancy : tenancyIds[0]);
  const when = msg.receivedDateTime || msg.sentDateTime || new Date(http.now()).toISOString();
  const at = cases.londonNow(new Date(when));
  const subject = String(msg.subject || "").trim().slice(0, 300) || "(no subject)";
  const text = clip(msg.body && msg.body.content);

  // Claim the message first: insert is atomic, so two runs at once log it once.
  const item = core.create(mailItems, {
    status: target ? "filed" : "unfiled",
    tenancy: tenancy.id,
    case: target ? target.id : null,
    direction,
    at,
    counterpart: matched,
    subject,
    webLink: msg.webLink || null,
    messageId: String(msg.id).slice(0, 400),
    internetMessageId: msg.internetMessageId ? String(msg.internetMessageId).slice(0, 400) : null,
    candidates: tenancyIds.filter((x) => x !== tenancy.id),
  }, { id, by: BY, ctx });
  if (!(await store.insert(E().collection("mailItems"), item))) {
    tally.duplicate++;
    return;
  }
  const fields = { direction, channel: "email", at, who: e.mailbox, withWhom: matched, subject, body: text || "(no text)", emailId: `graph:${String(msg.id).slice(-200)}` };
  let entry;
  if (target) {
    // Through the cases module, so a reply from the tenant moves a case
    // waiting on them, and our email acknowledges a new one.
    const out = await cases.routes["POST commslog"]({ user: { email: BY, name: e.mailbox }, ctx, body: { case: target.id, ...fields } });
    entry = out.comms;
    tally.filed++;
  } else {
    entry = core.create(ctx.registers.comms, { tenancy: tenancy.id, property: tenancy.property, ...fields }, { by: BY, ctx });
    await store.put(E().collection("comms"), entry);
    ctx.forget("comms");
    tally.unfiled++;
  }
  item.comms = entry.id;
  await store.put(E().collection("mailItems"), item);
  ctx.forget("mailItems");
}

// --------------------------------------------------------------------------
// A run
// --------------------------------------------------------------------------

async function syncFolder(folder, direction, state, ctx, book, tally) {
  const s = state[folder] || {};
  let url = s.next || s.delta || firstUrl(folder, http.now());
  for (let page = 0; page < MAX_PAGES; page++) {
    let data;
    try {
      data = await graphGet(url);
    } catch (err) {
      // 410: the delta token is too old; start again from the look-back.
      if (err.status === 410 && (s.delta || s.next)) {
        state[folder] = {};
        return syncFolder(folder, direction, state, ctx, book, tally);
      }
      throw err;
    }
    for (const msg of data.value || []) {
      try {
        await logMessage(msg, direction, ctx, book, tally);
      } catch (err) {
        tally.errors++;
        console.error("Mail log: message failed", err.message);
      }
      tally.seen++;
    }
    if (data["@odata.nextLink"]) {
      url = data["@odata.nextLink"];
      state[folder] = { delta: s.delta || null, next: url };
      continue;
    }
    state[folder] = { delta: data["@odata.deltaLink"] || s.delta || null, next: null };
    return;
  }
}

async function sync(ctx) {
  if (!isConfigured()) return { ran: false, reason: "Email logging is not set up (MAILLOG_MAILBOX and the Microsoft app)." };
  const now = http.now();
  const lock = await store.getDoc(LOCK_DOC);
  if (lock && lock.until > now) return { ran: false, reason: "A run is already in progress." };
  await store.setDoc(LOCK_DOC, { until: now + LOCK_MINUTES * 60000 });
  const state = (await store.getDoc(STATE_DOC)) || {};
  const tally = { seen: 0, filed: 0, unfiled: 0, duplicate: 0, notTenant: 0, errors: 0 };
  let error = null;
  try {
    const book = await addressBook(ctx);
    for (const [folder, direction] of FOLDERS) {
      await syncFolder(folder, direction, state, ctx, book, tally);
      // Saved after each folder so a failure later keeps the progress made.
      await store.setDoc(STATE_DOC, { ...state, lastRun: new Date(now).toISOString() });
    }
  } catch (err) {
    error = err.message.slice(0, 300);
    console.error("Mail log run failed", err.message);
  } finally {
    await store.setDoc(LOCK_DOC, null);
  }
  const result = { ran: true, at: new Date(now).toISOString(), ...tally, error };
  await store.setDoc(STATE_DOC, { ...state, lastRun: result.at, lastResult: result });
  return result;
}

function secretMatches(given, secret) {
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Vercel Cron: GET /api/estate?r=maillog with Authorization: Bearer CRON_SECRET.
async function cron(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret || !secretMatches(req.headers.authorization, secret)) return res.status(401).json({ error: "Not allowed." });
  try {
    return res.status(200).json(await sync(E().context()));
  } catch (err) {
    console.error("Mail log failed", err);
    return res.status(500).json({ error: "Mail log failed." });
  }
}

// --------------------------------------------------------------------------
// Office routes
// --------------------------------------------------------------------------

async function unfiled(ctx) {
  const items = (await loadLive(ctx, "mailItems")).filter((x) => x.status === "unfiled");
  const comms = new Map((await loadLive(ctx, "comms")).map((c) => [c.id, c]));
  const tenancies = new Map((await ctx.load("tenancies")).map((t) => [t.id, t]));
  const props = new Map((await ctx.load("properties")).map((p) => [p.id, p]));
  const allCases = await loadLive(ctx, "cases");
  const OPEN = ["new", "acknowledged", "in-progress", "waiting-tenant", "waiting-contractor"];
  return items
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .map((x) => {
      const t = tenancies.get(x.tenancy);
      const c = comms.get(x.comms);
      const ids = [x.tenancy, ...(x.candidates || [])];
      const cases = allCases
        .filter((k) => ids.includes(k.tenancy))
        .map((k) => ({ id: k.id, title: k.title, status: k.status || "new", open: OPEN.includes(k.status || "new"), opened: k.opened }))
        .sort((a, b) => Number(b.open) - Number(a.open) || String(b.opened).localeCompare(String(a.opened)));
      return {
        id: x.id,
        at: x.at,
        direction: x.direction,
        counterpart: x.counterpart,
        subject: x.subject,
        webLink: x.webLink || null,
        tenancy: x.tenancy,
        tenant: t ? t.tenant : null,
        property: t && props.get(t.property) ? props.get(t.property).name : null,
        comms: x.comms || null,
        body: c ? c.body : null,
        cases,
      };
    });
}

async function getItem(id, ctx) {
  const x = (await loadLive(ctx, "mailItems")).find((r) => r.id === String(id || ""));
  if (!x) core.fail("That email was not found.");
  return x;
}

async function status(ctx) {
  const s = (await store.getDoc(STATE_DOC)) || {};
  const items = await loadLive(ctx, "mailItems");
  return {
    configured: isConfigured(),
    mailbox: env().mailbox || null,
    lastRun: s.lastRun || null,
    lastResult: s.lastResult || null,
    unfiled: items.filter((x) => x.status === "unfiled").length,
    logged: items.length,
  };
}

const routes = {
  "GET mailstatus": async ({ ctx }) => status(ctx),

  "GET mailunfiled": async ({ ctx }) => ({ status: await status(ctx), items: await unfiled(ctx) }),

  // body: { id, case } Puts an unfiled email on one of the tenant's cases.
  "POST mailfile": async ({ user, body, ctx }) => {
    const x = await getItem(body.id, ctx);
    if (x.status === "filed") core.fail("That email is already filed.");
    const caseRec = (await loadLive(ctx, "cases")).find((c) => c.id === String(body.case || ""));
    if (!caseRec) core.fail("Choose a case.");
    if (![x.tenancy, ...(x.candidates || [])].includes(caseRec.tenancy)) core.fail("That case belongs to a different tenancy.");
    const entry = x.comms ? (await ctx.load("comms")).find((c) => c.id === x.comms) : null;
    if (entry) {
      let next = core.update(ctx.registers.comms, entry, { case: caseRec.id, tenancy: caseRec.tenancy, property: caseRec.property }, user.email, { ctx });
      if (next.archived) next = core.setArchived(next, false, user.email);
      await store.put(E().collection("comms"), next);
    }
    const item = core.update(mailItems, x, { status: "filed", case: caseRec.id, tenancy: caseRec.tenancy }, user.email, { ctx });
    await store.put(E().collection("mailItems"), item);
    return { record: item };
  },

  // body: { id } Not about the tenancy (a newsletter, a personal note): the
  // contact entry is archived, not deleted, and can be restored.
  "POST mailignore": async ({ user, body, ctx }) => {
    const x = await getItem(body.id, ctx);
    const entry = x.comms ? (await ctx.load("comms")).find((c) => c.id === x.comms) : null;
    if (entry && !entry.archived) await store.put(E().collection("comms"), core.setArchived(entry, true, user.email));
    const item = core.update(mailItems, x, { status: "ignored" }, user.email, { ctx });
    await store.put(E().collection("mailItems"), item);
    return { record: item };
  },

  "POST mailsync": async ({ ctx }) => sync(ctx),
};

async function obligations(ctx) {
  const old = (await loadLive(ctx, "mailItems")).filter((x) => x.status === "unfiled" && core.daysBetween(String(x.at).slice(0, 10), ctx.today) >= UNFILED_DAYS);
  if (!old.length) return [];
  const oldest = old.map((x) => String(x.at).slice(0, 10)).sort()[0];
  return [{ date: oldest, title: `${old.length} tenant email${old.length === 1 ? "" : "s"} not yet filed to a case`, kind: "comms", note: "Open Unfiled emails to file or ignore them." }];
}

async function summary(ctx) {
  const s = await status(ctx);
  return { configured: s.configured, unfiled: s.unfiled, lastRun: s.lastRun, lastError: s.lastResult ? s.lastResult.error : null };
}

async function digest(ctx) {
  const s = await status(ctx);
  if (!s.configured) return [];
  return [`Tenant emails: ${s.unfiled} waiting to be filed to a case.${s.lastResult && s.lastResult.error ? " The last Outlook run failed." : ""}`];
}

module.exports = {
  area: "estate",
  registers: [mailItems],
  routes,
  obligations,
  summary,
  digest,
  cron,
  sync,
  // For tests.
  http,
  itemId,
  isConfigured,
  STATE_DOC,
  _resetTokenCache: () => tokenCache.clear(),
};
