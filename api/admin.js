// /api/admin?r=<route>
// Everything the estate backend at /admin/ does. One function keeps the
// Vercel project small; the route is a query parameter so it works the same on
// every domain and in `npm run dev`.
//
// Every route except session and login needs a signed-in person. Each route
// checks a permission group (api/_lib/permissions.js): reading needs view,
// changing needs edit, and team, activity, backups and security are owner only.

const { store, isStoreConfigured } = require("./_lib/store");
const auth = require("./_lib/auth");
const P = require("./_lib/permissions");
const settings = require("./_lib/settings");
const R = require("./_lib/records");
const { notifyCustomer } = require("./_lib/notify");
const { isEmailConfigured, isValidEmail, sendEmail } = require("./_lib/email");
const totp = require("./_lib/totp");
const backup = require("./_lib/backup");
const crypto = require("crypto");
const { tooMany } = require("./_lib/limit");
const { today } = require("../assets/js/stays");

const ACTIVITY_KEEP = 2000;
// Businesses with website settings (the estate and people areas have none).
const SETTINGS_BUSINESSES = ["halecat", "woodlands", "orchards"];
let dummyHash;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function deny(status, message) {
  throw new HttpError(status, message);
}

function query(req) {
  if (req.query && typeof req.query === "object") return req.query;
  return Object.fromEntries(new URL(req.url, "http://x").searchParams);
}
function body(req) {
  let b = req.body;
  if (typeof b === "string" && b) {
    try {
      b = JSON.parse(b);
    } catch {
      deny(400, "Invalid request.");
    }
  }
  return b && typeof b === "object" ? b : {};
}

async function audit(user, action, ref, detail) {
  try {
    await store.log("activity", { at: new Date().toISOString(), by: user.email, action, ref: ref || undefined, detail: detail || undefined }, ACTIVITY_KEEP);
  } catch (err) {
    console.error("Activity log failed", err);
  }
}

// The permission group for a trading business: halecat -> bookings and so on.
function groupOf(business) {
  return P.AREA_GROUP[business] || "owner";
}

function needs(user, group, level) {
  if (!P.can(user, group, level)) deny(403, level === "edit" ? "You can view this but not change it." : "You don't have access to that.");
}

function kindOf(q, user, level = "view") {
  const kind = q.kind;
  if (!R.KINDS[kind]) deny(400, "Unknown record type.");
  if (!P.can(user, groupOf(R.KINDS[kind].business), "view")) deny(403, "You don't have access to that business.");
  needs(user, groupOf(R.KINDS[kind].business), level);
  return kind;
}

async function loadRecord(q, user, level = "view") {
  const kind = kindOf(q, user, level);
  const rec = await store.get(R.KINDS[kind].collection, String(q.id || ""));
  if (!rec) deny(404, "Record not found.");
  return rec;
}

async function allRecords(user) {
  const out = [];
  for (const kind of Object.keys(R.KINDS)) {
    if (!P.can(user, groupOf(R.KINDS[kind].business), "view")) continue;
    out.push(...(await store.list(R.KINDS[kind].collection)));
  }
  return out;
}

function withTotals(rec) {
  return { ...rec, paid: R.paid(rec), balance: R.balance(rec) };
}

function requireOwner(user) {
  if (user.role !== "owner") deny(403, "Only the owner can do that.");
}

// The person as the browser sees them, with their two-step state, role and
// effective permissions (publicUser adds those two).
async function describeUser(user, setupRequired) {
  if (!user) return null;
  return { ...auth.publicUser(user), mfaOn: auth.mfaOn(await auth.getMfa(user)), mfaSetupRequired: Boolean(setupRequired) };
}

const DAY = 24 * 3600 * 1000;
const INACTIVE_DAYS = 90;

function statusOf(u) {
  if (u.status === "invited") return "invited";
  return u.active ? "active" : "switched-off";
}

// One row of the Team screen. Flags are only raised for people who can sign
// in: an invited person has not signed in by definition.
async function teamRow(u) {
  const pub = auth.publicUser(u);
  const mfaEnabled = auth.mfaOn(await auth.getMfa(u));
  const lastSignIn = await auth.lastSignIn(u);
  const status = statusOf(u);
  const inactiveDays = lastSignIn ? Math.floor((Date.now() - Date.parse(lastSignIn)) / DAY) : null;
  const flags = [];
  if (status === "active") {
    if (inactiveDays !== null && inactiveDays >= INACTIVE_DAYS) flags.push("inactive-90-days");
    if (!mfaEnabled) flags.push("no-two-step");
    if (!lastSignIn) flags.push("never-signed-in");
  }
  return {
    ...pub,
    mfaOn: mfaEnabled,
    status,
    mfaEnabled,
    lastSignIn,
    createdAt: u.createdAt || null,
    invitedAt: u.invitedAt || null,
    inviteExpires: u.inviteExpires || null,
    inactiveDays,
    flags,
  };
}

// What the owner asked for: a preset, a permissions map, or (from older
// screens) a list of businesses. Returns undefined when none was given.
function permissionsFrom(b) {
  if (b.preset !== undefined && b.preset !== null && b.preset !== "" && b.preset !== "custom") {
    const p = P.preset(String(b.preset));
    if (!p) deny(400, "Please choose a role from the list.");
    return p;
  }
  if (b.permissions !== undefined) {
    try {
      return P.clean(b.permissions);
    } catch (err) {
      deny(400, err.message);
    }
  }
  if (b.businesses !== undefined) return P.clean(P.effective({ role: "member", businesses: cleanBusinesses(b.businesses) }));
  if (b.preset === "custom") return {};
  return undefined;
}

function describePermissions(perms) {
  const list = Object.entries(perms).filter(([, v]) => v !== "none").map(([k, v]) => `${k} ${v}`);
  return list.length ? list.join(", ") : "no access";
}

async function signedIn(req, res, user, how) {
  auth.startSession(req, res, user);
  await auth.noteSignIn(user);
  await audit(user, "signed in", null, how);
  const sec = await auth.securitySettings();
  const mfaOn = auth.mfaOn(await auth.getMfa(user));
  return { user: await describeUser(user, sec.requireMfa === true && !mfaOn) };
}

// A wrong code counts against the person (in the store) and the address (in
// memory), so neither guessing from many places nor at one person works.
async function secondFactor(req, user, code) {
  if (tooMany(req, "mfa", 10, 15 * 60 * 1000)) deny(429, "Too many attempts. Please wait a few minutes.");
  if (await auth.mfaLocked(user.id)) deny(429, "Too many wrong codes. Please wait 15 minutes and try again.");
  const how = await auth.checkSecondFactor(user, code);
  if (!how) {
    await auth.noteMfaFail(user.id);
    deny(400, "That code is not right. Codes change every 30 seconds.");
  }
  await auth.clearMfaFails(user.id);
  return how;
}

const PENDING_MINUTES = 15;
const RESET_MINUTES = 30;
const RESET_MESSAGE = "If that email has an account here, we have sent it a link to set a new password. The link works for 30 minutes.";

function sha256(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

// Reset links go to the estate's own address, never to whatever Host header a
// request carried, so a forged request cannot point the link elsewhere.
function siteUrl(req) {
  const fixed = process.env.ESTATE_ADMIN_URL || process.env.ESTATE_SITE_URL;
  if (fixed) return fixed.replace(/\/+$/, "");
  const host = String(req.headers.host || "");
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return `http://${host}`;
  return "https://witherslackestate.co.uk";
}

async function pendingResets() {
  const now = Date.now();
  const all = (await store.getDoc("password-resets")) || {};
  // Expired links are dropped whenever the list is touched.
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v && v.exp > now));
}

function cronAllowed(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const given = Buffer.from(String(req.headers.authorization || ""));
  const want = Buffer.from(`Bearer ${secret}`);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

function stamp(now = new Date()) {
  return now.toISOString().slice(11, 19).replace(/:/g, "");
}

// --------------------------------------------------------------------------
// First run: the first owner
// --------------------------------------------------------------------------
//
// Until anyone owns the backend, the sign-in page offers "Set up the estate
// office": name, email, password and the set-up code. The site is public, so
// the code is what stops a stranger who finds the page first from claiming
// it: ESTATE_SETUP_CODE is set in Vercel, which only the estate's own people
// can read. The account made is a stored owner with every permission, signed
// in at once and then taken through two-step set-up. Once one owner exists
// the route is closed for good, whatever the code; the claim is atomic, so
// two people racing for it cannot both win.

const SETUP_CLAIM = { col: "setup", id: "first-owner" };

async function hasOwner() {
  if (auth.ownerFromEnv()) return true;
  const users = await store.list("users");
  return users.some((u) => u.role === "owner" && u.active !== false);
}

function setupCodeMatches(given) {
  const want = String(process.env.ESTATE_SETUP_CODE || "").trim();
  if (want.length < 12) return false;
  // Compare digests, so neither length nor content leaks through timing.
  const a = crypto.createHash("sha256").update(String(given || "").trim()).digest();
  const b = crypto.createHash("sha256").update(want).digest();
  return crypto.timingSafeEqual(a, b);
}

async function firstRunState() {
  if (!isStoreConfigured()) return { firstRun: false, setupCode: false };
  const open = !(await hasOwner()) && !(await store.get(SETUP_CLAIM.col, SETUP_CLAIM.id));
  return { firstRun: open, setupCode: String(process.env.ESTATE_SETUP_CODE || "").trim().length >= 12 };
}

// --------------------------------------------------------------------------
// Routes
// --------------------------------------------------------------------------

const routes = {
  "GET session": async (req, res, user, state) => ({
    user: user ? await describeUser(user, state && state.setupRequired) : null,
    ready: { database: isStoreConfigured(), signIn: auth.isAuthConfigured(), email: isEmailConfigured(), databaseKind: store.kind, backups: backup.isBlobConfigured(), ...(user ? {} : await firstRunState()) },
  }),

  // body: { code, name, email, password }
  "POST firstowner": async (req, res) => {
    if (!auth.isAuthConfigured()) deny(503, "Sign-in is not set up yet. Set ESTATE_SESSION_SECRET in Vercel.");
    if (!isStoreConfigured()) deny(503, "The estate database is not connected yet.");
    if (tooMany(req, "firstowner", 5, 15 * 60 * 1000)) deny(429, "Too many attempts. Please wait a few minutes.");
    if (await hasOwner()) deny(409, "The estate office is already set up. Sign in instead.");
    if (String(process.env.ESTATE_SETUP_CODE || "").trim().length < 12) deny(503, "Set-up is locked: ESTATE_SETUP_CODE (12 characters or more) is not set in Vercel.");
    const b = body(req);
    if (!setupCodeMatches(b.code)) deny(401, "That set-up code is not right.");
    const email = auth.normaliseEmail(b.email);
    if (!isValidEmail(email)) deny(400, "Please check the email address.");
    checkPassword(b.password);
    const name = String(b.name || "").trim().slice(0, 100);
    if (!name) deny(400, "Please give your name.");
    // One winner only, even if two requests arrive together.
    if (!(await store.insert(SETUP_CLAIM.col, { id: SETUP_CLAIM.id, email, at: new Date().toISOString() }))) {
      deny(409, "The estate office is already set up. Sign in instead.");
    }
    const permissions = Object.fromEntries(P.GROUP_KEYS.map((k) => [k, "edit"]));
    const created = {
      id: `u_${crypto.randomBytes(6).toString("hex")}`,
      email,
      name,
      role: "owner",
      permissions,
      businesses: P.businessesFor(permissions),
      passwordHash: auth.hashPassword(b.password),
      active: true,
      status: "active",
      sessionVersion: 0,
      createdAt: new Date().toISOString(),
      firstOwner: true,
    };
    await store.put("users", created);
    await audit(created, "set up the estate office", created.email, "first owner, every permission");
    return signedIn(req, res, created, "first-run set-up");
  },

  "POST login": async (req, res) => {
    if (!auth.isAuthConfigured()) deny(503, "Sign-in is not set up yet. Set ESTATE_SESSION_SECRET in Vercel.");
    if (!isStoreConfigured()) deny(503, "The estate database is not connected yet.");
    if (tooMany(req, "login", 8, 15 * 60 * 1000)) deny(429, "Too many attempts. Please wait a few minutes.");
    const b = body(req);
    const user = await auth.findUserByEmail(b.email);
    // Check a password even for an unknown email, so timing gives nothing away.
    dummyHash = dummyHash || auth.hashPassword("not-a-real-password");
    const ok = auth.verifyPassword(String(b.password || ""), user ? user.passwordHash : dummyHash);
    // Invited people have no password until they accept, so they cannot sign in.
    if (!user || !ok || !auth.mayUse(user)) deny(401, "That email and password don't match.");
    // With two-step on, the password only earns a five-minute ticket; the
    // session starts once the code is right.
    if (auth.mfaOn(await auth.getMfa(user))) return { mfa: true, ticket: auth.mfaTicket(user) };
    return signedIn(req, res, user);
  },

  "POST mfa": async (req, res) => {
    if (!auth.isAuthConfigured()) deny(503, "Sign-in is not set up yet.");
    const b = body(req);
    const user = await auth.userFromTicket(b.ticket);
    if (!user) deny(401, "That took too long. Please sign in again.");
    const how = await secondFactor(req, user, b.code);
    return signedIn(req, res, user, how === "recovery" ? "with a recovery code" : "with two-step code");
  },

  "POST mfabegin": async (req, res, user) => {
    const mfa = await auth.getMfa(user);
    if (auth.mfaOn(mfa)) deny(400, "Two-step sign-in is already on.");
    const secret = totp.newSecret();
    await auth.saveMfa(user, { pendingSecret: secret, pendingAt: Date.now() });
    return { secret, grouped: totp.groupSecret(secret), uri: totp.otpauthUri(secret, user.email) };
  },

  "POST mfaenable": async (req, res, user) => {
    const mfa = await auth.getMfa(user);
    if (auth.mfaOn(mfa)) deny(400, "Two-step sign-in is already on.");
    if (!mfa.pendingSecret || Date.now() - mfa.pendingAt > PENDING_MINUTES * 60 * 1000) deny(400, "Please start again: the key has expired.");
    if (tooMany(req, "mfa", 10, 15 * 60 * 1000)) deny(429, "Too many attempts. Please wait a few minutes.");
    const step = totp.verify(mfa.pendingSecret, body(req).code);
    if (step === null) deny(400, "That code is not right. Check the time on your phone is set automatically.");
    const rc = auth.newRecoveryCodes();
    await auth.saveMfa(user, { enabled: true, secret: mfa.pendingSecret, lastStep: step, recovery: rc.hashes, enabledAt: new Date().toISOString() });
    await audit(user, "turned on two-step sign-in");
    return { recoveryCodes: rc.codes, user: await describeUser(user, false) };
  },

  "POST mfadisable": async (req, res, user) => {
    if ((await auth.securitySettings()).requireMfa === true) deny(400, "Two-step sign-in is required for everyone, so it cannot be turned off.");
    await secondFactor(req, user, body(req).code);
    await auth.saveMfa(user, {});
    await audit(user, "turned off two-step sign-in");
    return { user: await describeUser(user, false) };
  },

  "POST mfacodes": async (req, res, user) => {
    await secondFactor(req, user, body(req).code);
    const rc = auth.newRecoveryCodes();
    await auth.saveMfa(user, { ...(await auth.getMfa(user)), recovery: rc.hashes });
    await audit(user, "made new recovery codes");
    return { recoveryCodes: rc.codes };
  },

  "GET mfastatus": async (req, res, user) => {
    const mfa = await auth.getMfa(user);
    return { on: auth.mfaOn(mfa), recoveryLeft: (mfa.recovery || []).length, since: mfa.enabledAt || null, required: (await auth.securitySettings()).requireMfa === true };
  },

  "POST mfareset": async (req, res, user) => {
    requireOwner(user);
    const id = String(query(req).id || "");
    if (id === user.id || id === "owner") deny(400, "Use your own Account screen for your own two-step sign-in.");
    const existing = await store.get("users", id);
    if (!existing) deny(404, "User not found.");
    // Signs them out too, so they set it up again at their next sign-in.
    await store.put("users", { ...existing, mfa: {}, sessionVersion: (existing.sessionVersion || 0) + 1 });
    await auth.clearMfaFails(id);
    await audit(user, "reset two-step sign-in", existing.email);
    return { ok: true };
  },

  "GET security": async (req, res, user) => {
    requireOwner(user);
    return auth.securitySettings();
  },

  "PUT security": async (req, res, user) => {
    requireOwner(user);
    const requireMfa = body(req).requireMfa === true;
    if (requireMfa && !auth.mfaOn(await auth.getMfa(user))) deny(400, "Turn on two-step sign-in for yourself first.");
    const next = { ...(await auth.securitySettings()), requireMfa };
    await store.setDoc("settings:security", next);
    await audit(user, requireMfa ? "required two-step sign-in for everyone" : "stopped requiring two-step sign-in");
    return next;
  },

  "POST resetrequest": async (req) => {
    if (tooMany(req, "reset", 5, 15 * 60 * 1000)) deny(429, "Too many attempts. Please wait a few minutes.");
    const email = auth.normaliseEmail(body(req).email);
    const user = isValidEmail(email) ? await auth.findUserByEmail(email) : null;
    // The owner's password lives in Vercel (npm run hash-password), so no link
    // is sent for it. The answer is the same either way, so it reveals nothing.
    if (user && user.active && !user.fromEnv) {
      const token = crypto.randomBytes(32).toString("base64url");
      const resets = await pendingResets();
      resets[sha256(token)] = { userId: user.id, exp: Date.now() + RESET_MINUTES * 60 * 1000 };
      await store.setDoc("password-resets", resets);
      const link = `${siteUrl(req)}/admin/#/reset/${token}`;
      try {
        if (!isEmailConfigured()) throw new Error("RESEND_API_KEY is not set");
        await sendEmail({
          to: user.email,
          from: process.env.ESTATE_FROM_EMAIL || process.env.RESEND_FROM_EMAIL || undefined,
          subject: "Set a new password for the estate backend",
          text: `Hello ${user.name || ""},\n\nSomeone asked to set a new password for your Witherslack Hall Estate sign-in. If it was you, open this link within 30 minutes:\n\n${link}\n\nIt works once. If you did not ask, ignore this email and your password stays as it is.\n`,
        });
        await audit(user, "asked for a password reset link");
      } catch (err) {
        console.error("Password reset email failed", err.message);
      }
    }
    return { ok: true, message: RESET_MESSAGE };
  },

  "POST resetpassword": async (req, res) => {
    if (tooMany(req, "resetpassword", 10, 15 * 60 * 1000)) deny(429, "Too many attempts. Please wait a few minutes.");
    const b = body(req);
    const key = sha256(String(b.token || ""));
    const resets = await pendingResets();
    const entry = resets[key];
    if (!entry || typeof b.token !== "string" || !b.token) deny(400, "That link has expired or has been used. Please ask for a new one.");
    checkPassword(b.password);
    // Struck off before the password changes, so a link can never work twice.
    delete resets[key];
    await store.setDoc("password-resets", resets);
    const user = await store.get("users", entry.userId);
    if (!user || !user.active) deny(400, "That link has expired or has been used. Please ask for a new one.");
    await store.put("users", { ...user, passwordHash: auth.hashPassword(b.password), sessionVersion: (user.sessionVersion || 0) + 1 });
    await audit(user, "set a new password from an email link");
    return { ok: true };
  },

  // Vercel Cron, nightly. Allowed only with the cron secret, never a session.
  "GET backup": async (req, res) => {
    if (!cronAllowed(req)) deny(401, "Not allowed.");
    if (!isStoreConfigured()) deny(503, "The estate database is not connected yet.");
    try {
      return await backup.nightly();
    } catch (err) {
      console.error("Backup failed", err.message);
      deny(500, `Backup failed: ${err.message}`);
    }
    return undefined;
  },

  "GET backupdownload": async (req, res, user) => {
    requireOwner(user);
    const snap = await backup.snapshot();
    const name = `estate-backup-${today()}.json`;
    await audit(user, "downloaded a backup", null, name);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
    res.status(200).end(JSON.stringify(snap, null, 1));
    return undefined;
  },

  "GET backups": async (req, res, user) => {
    requireOwner(user);
    if (!backup.isBlobConfigured()) {
      return { configured: false, keepDays: backup.KEEP_DAYS, backups: [], missing: [!require("./_lib/blob").configured() && "BLOB_READ_WRITE_TOKEN", !(process.env.BACKUP_KEY && process.env.BACKUP_KEY.length >= 16) && "BACKUP_KEY", !process.env.CRON_SECRET && "CRON_SECRET"].filter(Boolean) };
    }
    try {
      return { configured: true, keepDays: backup.KEEP_DAYS, backups: await backup.listBackups() };
    } catch (err) {
      deny(502, `Could not list the backups: ${err.message}`);
    }
    return undefined;
  },

  "POST restore": async (req, res, user) => {
    requireOwner(user);
    const b = body(req);
    if (b.confirm !== "RESTORE") deny(400, "Type RESTORE to confirm.");
    let snap;
    let from;
    try {
      if (b.pathname) {
        snap = await backup.loadFromBlob(String(b.pathname));
        from = String(b.pathname);
      } else {
        snap = backup.open(b.snapshot);
        from = "an uploaded file";
      }
    } catch (err) {
      deny(400, err.message);
    }
    try {
      require("./_lib/store").checkSnapshot(snap);
    } catch (err) {
      deny(400, err.message);
    }
    // A copy of things as they are now, in case the restore was a mistake.
    let safety = null;
    if (backup.isBlobConfigured()) {
      try {
        safety = (await backup.saveToBlob(null, { suffix: `before-restore-${stamp()}` })).pathname;
      } catch (err) {
        deny(502, `Could not take a safety copy first, so nothing was changed: ${err.message}`);
      }
    }
    const counts = await store.restore(snap);
    await audit(user, "restored a backup", null, `${from}, taken ${snap.takenAt || "at an unknown time"}; ${counts.records} records${safety ? `; safety copy ${safety}` : ""}`);
    return { ok: true, counts, safety };
  },

  "POST logout": async (req, res) => {
    auth.endSession(req, res);
    return { ok: true };
  },

  "GET summary": async (req, res, user) => {
    const s = R.summary(await allRecords(user), today());
    for (const b of SETTINGS_BUSINESSES) if (!P.can(user, groupOf(b), "view")) delete s[b];
    // Takings are money: finance only.
    if (!P.can(user, "finance", "view")) delete s.takings;
    return s;
  },

  "GET permissions": async () => P.meta(),

  "GET records": async (req, res, user) => {
    const q = query(req);
    const kind = kindOf(q, user);
    let list = await store.list(R.KINDS[kind].collection);
    if (q.status === "open") list = list.filter(R.isOpen);
    else if (q.status === "owed") list = list.filter((r) => (R.balance(r) || 0) > 0 && !["declined", "cancelled", "refunded"].includes(r.status));
    else if (q.status) list = list.filter((r) => r.status === q.status);
    if (q.q) {
      const needle = String(q.q).toLowerCase();
      list = list.filter((r) => [r.id, r.customer.name, r.customer.email, r.customer.phone, R.describe(r)].join(" ").toLowerCase().includes(needle));
    }
    // Bookings by arrival, orders newest first.
    if (kind === "booking") list.sort((a, b) => a.details.arrival.localeCompare(b.details.arrival));
    else list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { records: list.map(withTotals) };
  },

  "POST records": async (req, res, user) => {
    const q = query(req);
    const kind = kindOf(q, user, "edit");
    const config = await settings.load(R.KINDS[kind].business);
    const rec = R.create(kind, body(req), config, { by: user.email, source: "manual" });
    if (kind === "booking" && rec.status === "confirmed") {
      const clash = R.clashes(rec, await store.list("bookings"));
      if (clash.length && body(req).force !== true) deny(409, `Those dates overlap confirmed booking ${clash.map((c) => c.id).join(", ")}.`);
    }
    await store.put(R.KINDS[kind].collection, rec);
    await audit(user, "created", rec.id, R.describe(rec));
    return { record: withTotals(rec) };
  },

  "GET record": async (req, res, user) => {
    const rec = await loadRecord(query(req), user);
    const out = { record: withTotals(rec) };
    if (rec.kind === "booking") out.clashes = R.clashes(rec, await store.list("bookings")).map((c) => ({ id: c.id, name: c.customer.name, arrival: c.details.arrival, departure: c.details.departure }));
    return out;
  },

  "PATCH record": async (req, res, user) => {
    const rec = await loadRecord(query(req), user, "edit");
    const b = body(req);
    const config = await settings.load(rec.business);
    const next = R.update(rec, b, config, user.email);
    if (next.kind === "booking" && next.status === "confirmed" && b.force !== true) {
      const clash = R.clashes(next, await store.list("bookings"));
      if (clash.length) deny(409, `Those dates overlap confirmed booking ${clash.map((c) => c.id).join(", ")}. Tick "confirm anyway" if that is intended.`);
    }
    await store.put(R.KINDS[rec.kind].collection, next);
    const last = next.history[next.history.length - 1];
    if (next.updatedAt !== rec.updatedAt) await audit(user, "updated", next.id, last.detail);
    let emailed = null;
    if (b.notify === true) {
      try {
        emailed = await notifyCustomer(next, R.balance(next));
      } catch (err) {
        console.error("Customer email failed", err);
        emailed = "the email could not be sent";
      }
      if (emailed === "sent") {
        const withNote = R.addNote(next, `Emailed the customer (${next.status}).`, user.email);
        await store.put(R.KINDS[rec.kind].collection, withNote);
        return { record: withTotals(withNote), emailed };
      }
    }
    return { record: withTotals(next), emailed };
  },

  "DELETE record": async (req, res, user) => {
    requireOwner(user);
    const rec = await loadRecord(query(req), user);
    await store.remove(R.KINDS[rec.kind].collection, rec.id);
    await audit(user, "deleted", rec.id, `${R.describe(rec)}, ${rec.customer.name}`);
    return { ok: true };
  },

  "POST payment": async (req, res, user) => {
    const rec = await loadRecord(query(req), user, "edit");
    const next = R.addPayment(rec, body(req), user.email);
    await store.put(R.KINDS[rec.kind].collection, next);
    await audit(user, "payment", rec.id, next.history[next.history.length - 1].detail);
    return { record: withTotals(next) };
  },

  "DELETE payment": async (req, res, user) => {
    const q = query(req);
    const rec = await loadRecord(q, user, "edit");
    const next = R.removePayment(rec, String(q.payment || ""), user.email);
    await store.put(R.KINDS[rec.kind].collection, next);
    await audit(user, "payment removed", rec.id, next.history[next.history.length - 1].detail);
    return { record: withTotals(next) };
  },

  "POST note": async (req, res, user) => {
    const rec = await loadRecord(query(req), user, "edit");
    const next = R.addNote(rec, body(req).text, user.email);
    await store.put(R.KINDS[rec.kind].collection, next);
    return { record: withTotals(next) };
  },

  "GET customers": async (req, res, user) => {
    needs(user, "finance", "view");
    return { customers: R.customers(await allRecords(user)) };
  },

  "GET export": async (req, res, user) => {
    needs(user, "finance", "view");
    const q = query(req);
    let list = await allRecords(user);
    // Checked before filtering, so an empty list cannot skip the check.
    if (q.kind) {
      const kind = kindOf(q, user);
      list = list.filter((r) => r.kind === kind);
    }
    const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from || "") ? q.from : null;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to || "") ? q.to : null;
    let text;
    let name;
    if (q.type === "payments") {
      text = R.paymentsCsv(list, from, to);
      name = `estate-payments-${from || "all"}-to-${to || today()}.csv`;
    } else {
      if (from) list = list.filter((r) => r.createdAt.slice(0, 10) >= from);
      if (to) list = list.filter((r) => r.createdAt.slice(0, 10) <= to);
      list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      text = R.recordsCsv(list);
      name = `estate-${q.kind || "records"}-${today()}.csv`;
    }
    await audit(user, "exported", null, name);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
    res.setHeader("Cache-Control", "no-store");
    res.status(200).end("\ufeff" + text);
    return undefined;
  },

  "GET settings": async (req, res, user) => {
    const business = query(req).business;
    if (!SETTINGS_BUSINESSES.includes(business)) deny(400, "Unknown business.");
    if (!P.can(user, groupOf(business), "view")) deny(403, "You don't have access to that business.");
    const overrides = (await store.getDoc(`settings:${business}`)) || {};
    return { defaults: settings.defaults(business), overrides, live: settings.merge(business, settings.defaults(business), overrides) };
  },

  "PUT settings": async (req, res, user) => {
    const business = query(req).business;
    if (!SETTINGS_BUSINESSES.includes(business)) deny(400, "Unknown business.");
    if (!P.can(user, groupOf(business), "view")) deny(403, "You don't have access to that business.");
    needs(user, groupOf(business), "edit");
    let saved;
    try {
      saved = await settings.save(business, body(req));
    } catch (err) {
      deny(400, err.message);
    }
    await audit(user, "changed settings", business, Object.keys(body(req)).join(", "));
    return { overrides: saved, live: settings.merge(business, settings.defaults(business), saved) };
  },

  "DELETE settings": async (req, res, user) => {
    requireOwner(user);
    const business = query(req).business;
    if (!SETTINGS_BUSINESSES.includes(business)) deny(400, "Unknown business.");
    await settings.reset(business);
    await audit(user, "reset settings", business);
    return { ok: true };
  },

  "POST password": async (req, res, user) => {
    if (user.fromEnv) deny(400, "The owner's password is set in Vercel (ESTATE_OWNER_PASSWORD_HASH). Run npm run hash-password to make a new one.");
    const b = body(req);
    if (!auth.verifyPassword(String(b.current || ""), user.passwordHash)) deny(400, "Your current password is not right.");
    checkPassword(b.next);
    const next = { ...user, passwordHash: auth.hashPassword(b.next), sessionVersion: (user.sessionVersion || 0) + 1 };
    await store.put("users", next);
    auth.startSession(req, res, next);
    await audit(user, "changed own password");
    return { ok: true };
  },

  "GET users": async (req, res, user) => {
    requireOwner(user);
    const users = await store.list("users");
    const owner = await auth.findUserById("owner");
    const out = [];
    if (owner) out.push(await teamRow(owner));
    for (const u of users) out.push(await teamRow(u));
    return { users: out };
  },

  "POST users": async (req, res, user) => {
    requireOwner(user);
    const b = body(req);
    const email = auth.normaliseEmail(b.email);
    if (!isValidEmail(email)) deny(400, "Please check the email address.");
    if (await auth.findUserByEmail(email)) deny(409, "Someone already uses that email.");
    checkPassword(b.password);
    const perms = permissionsFrom(b) || {};
    const created = {
      id: `u_${require("crypto").randomBytes(6).toString("hex")}`,
      email,
      name: String(b.name || "").trim().slice(0, 100) || email,
      role: b.role === "owner" ? "owner" : "member",
      permissions: perms,
      // Old-style areas, for anything that still reads them.
      businesses: P.businessesFor(perms),
      passwordHash: auth.hashPassword(b.password),
      active: true,
      status: "active",
      sessionVersion: 0,
      createdAt: new Date().toISOString(),
    };
    await store.put("users", created);
    await audit(user, "added user", created.email, `${created.role}: ${created.role === "owner" ? "everything" : describePermissions(perms)}`);
    return { user: await teamRow(created) };
  },

  "PATCH user": async (req, res, user) => {
    requireOwner(user);
    const id = String(query(req).id || "");
    if (id === "owner") deny(400, "The main owner account is set in Vercel.");
    const existing = await store.get("users", id);
    if (!existing) deny(404, "User not found.");
    const b = body(req);
    // An owner cannot lock themselves out by mistake.
    if (id === user.id && b.role !== undefined && b.role !== "owner") deny(400, "You cannot remove your own owner role. Ask another owner.");
    if (id === user.id && b.active === false) deny(400, "You cannot switch off your own account.");
    const next = { ...existing };
    if (b.name !== undefined) next.name = String(b.name).trim().slice(0, 100) || existing.name;
    if (b.role !== undefined) next.role = b.role === "owner" ? "owner" : "member";
    else if (next.role === "manager") next.role = "member";
    const perms = permissionsFrom(b);
    if (perms !== undefined) {
      next.permissions = perms;
      next.businesses = P.businessesFor(perms);
    } else if (!next.permissions) {
      // Saved before groups existed: write the groups their areas meant.
      next.permissions = P.clean(P.effective({ role: "member", businesses: existing.businesses || [] }));
    }
    if (b.active !== undefined) next.active = b.active === true;
    if (b.password) {
      checkPassword(b.password);
      next.passwordHash = auth.hashPassword(b.password);
      // A password set by the owner stands in for accepting an invitation.
      if (next.status === "invited") next.status = "active";
    }
    // Any change to access or password signs that person out everywhere.
    next.sessionVersion = (existing.sessionVersion || 0) + 1;
    await store.put("users", next);
    await audit(user, "changed user", next.email, [b.role !== undefined && `role ${next.role}`, perms !== undefined && `access ${describePermissions(perms)}`, b.active !== undefined && (next.active ? "active" : "switched off"), b.password && "password reset"].filter(Boolean).join("; "));
    return { user: await teamRow(next) };
  },

  "GET activity": async (req, res, user) => {
    requireOwner(user);
    return { activity: await store.readLog("activity", 300) };
  },
};

function checkPassword(pw) {
  if (typeof pw !== "string" || pw.length < 10) deny(400, "Passwords need at least 10 characters.");
  if (pw.length > 200) deny(400, "That password is too long.");
}
function cleanBusinesses(list) {
  return (Array.isArray(list) ? list : []).filter((b) => auth.BUSINESSES.includes(b));
}

// Routes that need no session (each checks what it needs itself).
// Invitations and other team routes live in api/_lib/team.js. Its
// publicRoutes run without a session (accepting an invitation).
const team = require("./_lib/team");
for (const [key, fn] of Object.entries(team.routes || {})) {
  if (routes[key]) throw new Error(`Team route ${key} clashes`);
  routes[key] = fn;
}
for (const [key, fn] of Object.entries(team.publicRoutes || {})) {
  if (routes[key]) throw new Error(`Team route ${key} clashes`);
  routes[key] = fn;
}

const OPEN = new Set(["GET session", "POST firstowner", "POST login", "POST logout", "POST mfa", "POST resetrequest", "POST resetpassword", "GET backup", ...Object.keys(team.publicRoutes || {})]);
// All someone may do while they still have to set up two-step sign-in.
const SETUP_ONLY = new Set(["GET session", "POST logout", "POST mfabegin", "POST mfaenable"]);

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  const route = `${req.method} ${String(query(req).r || "")}`;
  const handler = routes[route];
  try {
    if (!handler) deny(404, "Not found.");
    // A header other sites' forms and links cannot send: stops cross-site changes.
    if (req.method !== "GET" && req.headers["x-estate-admin"] !== "1") deny(403, "Missing admin header.");
    let user = null;
    let state = null;
    if (["POST mfa", "POST resetrequest", "POST resetpassword"].includes(route) && !isStoreConfigured()) deny(503, "The estate database is not connected yet.");
    if (route === "GET session" || !OPEN.has(route)) {
      if (!isStoreConfigured()) {
        if (route === "GET session") return res.status(200).json(await handler(req, res, null, null));
        deny(503, "The estate database is not connected yet.");
      }
      state = auth.isAuthConfigured() ? await auth.sessionState(req) : null;
      user = state ? state.user : null;
      if (!user && !OPEN.has(route)) deny(401, "Please sign in.");
      if (state && state.setupRequired && !SETUP_ONLY.has(route)) deny(403, "Please set up two-step sign-in first.");
    }
    const out = await handler(req, res, user, state);
    if (out !== undefined) res.status(200).json(out);
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err instanceof R.InputError) return res.status(400).json({ error: err.message });
    console.error("Admin API error", route, err);
    return res.status(500).json({ error: "Something went wrong. Please try again." });
  }
};
