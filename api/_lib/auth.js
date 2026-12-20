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

// The signed-in person, or null.
async function currentUser(req) {
  const session = unsign(readCookie(req, COOKIE));
  if (!session) return null;
  const user = await findUserById(session.sub);
  if (!user || !user.active || (user.sessionVersion || 0) !== session.v) return null;
  return user;
}

function canSee(user, business) {
  return Boolean(user) && (user.role === "owner" || (user.businesses || []).includes(business));
}

function publicUser(user) {
  if (!user) return null;
  const { passwordHash, ...rest } = user;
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
  findUserByEmail,
  findUserById,
  normaliseEmail,
  canSee,
  publicUser,
  sign,
  unsign,
};
