// Sign-in for the estate backend.
//
// Passwords are stored only as scrypt hashes. A signed-in person holds a
// session cookie signed with ESTATE_SESSION_SECRET; it is HttpOnly, so page
// scripts cannot read it, and SameSite=Strict, so other sites cannot use it.
// Every change also needs the X-Estate-Admin header, which a plain form post
// from another site cannot send.
//
// The owner account comes from the environment (ESTATE_OWNER_EMAIL and
// ESTATE_OWNER_PASSWORD_HASH), so there is always a way in even with an empty
// database. Everyone else is added by the owner from the Team screen.

const crypto = require("crypto");
const { store } = require("./store");
const totp = require("./totp");
const permissions = require("./permissions");

const COOKIE = "estate_admin";
const SESSION_HOURS = 12;
// Trading businesses, then the estate registers and the people register.
const BUSINESSES = ["halecat", "woodlands", "orchards", "estate", "people"];
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "scrypt") return false;
  const N = Number(parts[1]);
  const salt = Buffer.from(parts[2], "base64url");
  const expected = Buffer.from(parts[3], "base64url");
  if (!(N >= 1024 && N <= 1 << 20) || !expected.length) return false;
  const actual = crypto.scryptSync(String(password), salt, expected.length, { N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 256 * N * SCRYPT.r });
  return crypto.timingSafeEqual(actual, expected);
}

function secret() {
  const s = process.env.ESTATE_SESSION_SECRET;
  return s && s.length >= 32 ? s : null;
}

function isAuthConfigured() {
  return Boolean(secret());
}

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const mac = crypto.createHmac("sha256", secret()).update(body).digest("base64url");
  return `${body}.${mac}`;
}

function unsign(token) {
  if (!secret() || typeof token !== "string") return null;
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const expected = crypto.createHmac("sha256", secret()).update(body).digest();
  const given = Buffer.from(mac, "base64url");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return payload.exp > Date.now() ? payload : null;
  } catch {
    return null;
  }
}

function readCookie(req, name) {
  const header = String(req.headers.cookie || "");
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function isLocal(req) {
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(String(req.headers.host || ""));
}

function cookie(req, value, maxAgeSeconds) {
  return [
    `${COOKIE}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    isLocal(req) ? null : "Secure",
    `Max-Age=${maxAgeSeconds}`,
  ]
    .filter(Boolean)
    .join("; ");
}

function startSession(req, res, user) {
  const exp = Date.now() + SESSION_HOURS * 3600 * 1000;
  // `v` changes when the password changes, which signs out every other device.
  res.setHeader("Set-Cookie", cookie(req, sign({ sub: user.id, v: user.sessionVersion || 0, exp }), SESSION_HOURS * 3600));
}

function endSession(req, res) {
  res.setHeader("Set-Cookie", cookie(req, "", 0));
}

function normaliseEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function ownerFromEnv() {
  const email = normaliseEmail(process.env.ESTATE_OWNER_EMAIL);
  const hash = process.env.ESTATE_OWNER_PASSWORD_HASH;
  if (!email || !hash) return null;
  return {
    id: "owner",
    email,
    name: process.env.ESTATE_OWNER_NAME || "Estate owner",
    role: "owner",
    businesses: BUSINESSES.slice(),
    passwordHash: hash,
    active: true,
    fromEnv: true,
  };
}

async function findUserByEmail(email) {
  const wanted = normaliseEmail(email);
  const owner = ownerFromEnv();
  if (owner && owner.email === wanted) return owner;
  const users = await store.list("users");
  return users.find((u) => u.email === wanted) || null;
}

async function findUserById(id) {
  if (id === "owner") return ownerFromEnv();
  return store.get("users", id);
}

// ---------------------------------------------------------------------------
// Two-step sign-in
//
// A person's TOTP secret and the hashes of their recovery codes live on their
// user record under `mfa`. The env owner has no record, so theirs is the store
// doc "mfa:owner". The owner can require two-step for everyone (doc
// "settings:security"); anyone without it is then held on the set-up screen.
// ---------------------------------------------------------------------------

const MFA_FAILS_MAX = 5;
const MFA_FAILS_WINDOW = 15 * 60 * 1000;
const TICKET_MINUTES = 5;

// Two-step is required for everyone until the owner says otherwise: a setting
// that has never been saved counts as on.
async function securitySettings() {
  return { requireMfa: true, ...((await store.getDoc("settings:security")) || {}) };
}

async function getMfa(user) {
  if (!user) return {};
  if (user.fromEnv) return (await store.getDoc("mfa:owner")) || {};
  const fresh = await store.get("users", user.id);
  return (fresh && fresh.mfa) || {};
}

async function saveMfa(user, mfa) {
  if (user.fromEnv) return store.setDoc("mfa:owner", mfa);
  const fresh = await store.get("users", user.id);
  if (!fresh) throw new Error("User not found");
  await store.put("users", { ...fresh, mfa });
}

function mfaOn(mfa) {
  return Boolean(mfa && mfa.enabled && mfa.secret);
}

function hashCode(code) {
  return crypto.createHash("sha256").update(normaliseCode(code)).digest("hex");
}
function normaliseCode(code) {
  return String(code || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Eight single-use codes like "k3m9p-x2c7d". Only their hashes are kept.
function newRecoveryCodes() {
  const codes = [];
  for (let i = 0; i < 8; i++) {
    const raw = totp.base32Encode(crypto.randomBytes(7)).slice(0, 10).toLowerCase();
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  return { codes, hashes: codes.map(hashCode) };
}

// Too many wrong codes for one person locks code entry for a while, on every
// server instance (the count is in the store, not memory).
async function mfaLocked(userId) {
  const f = await store.getDoc(`mfa-fails:${userId}`);
  return Boolean(f && f.n >= MFA_FAILS_MAX && Date.now() - f.since < MFA_FAILS_WINDOW);
}
async function noteMfaFail(userId) {
  const f = await store.getDoc(`mfa-fails:${userId}`);
  const fresh = !f || Date.now() - f.since >= MFA_FAILS_WINDOW;
  await store.setDoc(`mfa-fails:${userId}`, fresh ? { n: 1, since: Date.now() } : { n: f.n + 1, since: f.since });
}
async function clearMfaFails(userId) {
  await store.setDoc(`mfa-fails:${userId}`, null);
}

// Checks a six-digit code or a recovery code. A code from the app is refused a
// second time (same 30 second step); a recovery code is struck off once used.
// Returns "code", "recovery" or null.
async function checkSecondFactor(user, given) {
  const mfa = await getMfa(user);
  if (!mfaOn(mfa)) return null;
  const text = String(given || "").trim();
  if (/^\d{3}\s?\d{3}$/.test(text)) {
    const step = totp.verify(mfa.secret, text.replace(/\s/g, ""));
    if (step === null || step <= (mfa.lastStep || -1)) return null;
    await saveMfa(user, { ...mfa, lastStep: step });
    return "code";
  }
  const h = hashCode(text);
  const list = mfa.recovery || [];
  const i = list.findIndex((x) => x.length === h.length && crypto.timingSafeEqual(Buffer.from(x), Buffer.from(h)));
  if (i === -1) return null;
  await saveMfa(user, { ...mfa, recovery: list.filter((_, j) => j !== i) });
  return "recovery";
}

// A short-lived token that says "this password was right"; the code finishes
// the sign-in. Typed, so it can never stand in for a session cookie.
function mfaTicket(user) {
  return sign({ t: "mfa", sub: user.id, v: user.sessionVersion || 0, exp: Date.now() + TICKET_MINUTES * 60 * 1000 });
}
async function userFromTicket(ticket) {
  const p = unsign(ticket);
  if (!p || p.t !== "mfa") return null;
  const user = await findUserById(p.sub);
  if (!mayUse(user) || (user.sessionVersion || 0) !== p.v) return null;
  return user;
}

// Switched-off people, and invited people who have not yet set a password,
// cannot sign in or hold a session.
function mayUse(user) {
  return Boolean(user) && user.active === true && user.status !== "invited" && Boolean(user.passwordHash);
}

// When someone last signed in. The env owner has no record, so theirs is the
// store doc "lastsignin:owner".
async function noteSignIn(user) {
  const at = new Date().toISOString();
  try {
    if (user.fromEnv) await store.setDoc("lastsignin:owner", { at });
    else {
      const fresh = await store.get("users", user.id);
      if (fresh) await store.put("users", { ...fresh, lastSignIn: at });
    }
  } catch (err) {
    console.error("Could not record sign-in", err.message);
  }
  return at;
}

async function lastSignIn(user) {
  if (!user) return null;
  if (user.fromEnv) return ((await store.getDoc("lastsignin:owner")) || {}).at || null;
  return user.lastSignIn || null;
}

// The signed-in person and whether they still have to set up two-step, or null.
async function sessionState(req) {
  const session = unsign(readCookie(req, COOKIE));
  // Typed tokens (sign-in tickets) are not sessions.
  if (!session || session.t) return null;
  const user = await findUserById(session.sub);
  if (!mayUse(user) || (user.sessionVersion || 0) !== session.v) return null;
  const sec = await securitySettings();
  const setupRequired = sec.requireMfa === true && !mfaOn(await getMfa(user));
  return { user, setupRequired };
}

// The signed-in person, or null. Someone who must still set up two-step sign-in
// counts as not signed in everywhere except the few /api/admin routes that let
// them do it.
async function currentUser(req) {
  const s = await sessionState(req);
  return s && !s.setupRequired ? s.user : null;
}

// Old area check, kept for any caller not yet moved to permissions.can: each
// area now means view on one group. Unknown areas are owner only.
function canSee(user, area) {
  const group = permissions.AREA_GROUP[area];
  if (!group) return permissions.isOwner(user);
  return permissions.can(user, group, "view");
}

// "manager" is the old name for a member.
function roleOf(user) {
  return user && user.role === "owner" ? "owner" : "member";
}

function publicUser(user) {
  if (!user) return null;
  const { passwordHash, mfa, ...rest } = user;
  if (!user.fromEnv) rest.mfaOn = mfaOn(mfa);
  rest.role = roleOf(user);
  // Effective levels, with "none" left out (missing means none).
  rest.permissions = Object.fromEntries(Object.entries(permissions.effective(user)).filter(([, v]) => v !== "none"));
  return rest;
}

module.exports = {
  BUSINESSES,
  hashPassword,
  verifyPassword,
  isAuthConfigured,
  startSession,
  endSession,
  currentUser,
  sessionState,
  securitySettings,
  getMfa,
  saveMfa,
  mfaOn,
  newRecoveryCodes,
  checkSecondFactor,
  mfaLocked,
  noteMfaFail,
  clearMfaFails,
  mfaTicket,
  userFromTicket,
  findUserByEmail,
  findUserById,
  normaliseEmail,
  ownerFromEnv,
  canSee,
  roleOf,
  mayUse,
  noteSignIn,
  lastSignIn,
  publicUser,
  sign,
  unsign,
};
