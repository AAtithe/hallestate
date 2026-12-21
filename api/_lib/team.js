// Team routes for /api/admin: invitations.
//
// The owner invites someone by email instead of choosing a password for them.
// The person gets a single-use link that lasts 72 hours, sets their own
// password, and is signed in (then held on the two-step set-up screen when
// two-step is required). Only a sha256 of the link's token is stored, so a copy
// of the database cannot be used to accept an invitation.
//
// Store docs:
//   "invite:<sha256 of token>" = { userId, expires }   the live link
//   "invite-for:<userId>"      = "<sha256 of token>"   so resend and revoke can kill it
//
// Routes follow admin.js: async (req, res, user). A 400 is thrown as
// records.InputError (admin.js turns it into a 400); other refusals set the
// status here and return undefined.

const crypto = require("crypto");
const { store } = require("./store");
const auth = require("./auth");
const { InputError } = require("./records");
const { sendEmail, isEmailConfigured, isValidEmail } = require("./email");
const { tooMany } = require("./limit");

const INVITE_HOURS = 72;
const ACTIVITY_KEEP = 2000;
const LEVELS = ["view", "edit"];

// Local copy of the permission groups from the shared contract, used only when
// api/_lib/permissions.js is not there.
const FALLBACK_GROUPS = [
  { key: "bookings", label: "Halecat House bookings" },
  { key: "firewood", label: "Woodlands firewood orders" },
  { key: "shop", label: "Orchards shop orders" },
  { key: "lettings", label: "Lettings, tenants and their cases" },
  { key: "maintenance", label: "Repairs and maintenance" },
  { key: "compliance", label: "Certificates, obligations and insurance" },
  { key: "land", label: "Land and the map" },
  { key: "grants", label: "Grants and evidence" },
  { key: "finance", label: "Rent received, Xero and takings" },
  { key: "governance", label: "Risks, decisions and the board pack" },
  { key: "people", label: "Staff and tickets" },
];

// Required lazily: the permissions module is built alongside this one.
function permissionsModule() {
  try {
    return require("./permissions");
  } catch {
    return null;
  }
}

function groups() {
  const p = permissionsModule();
  const list = p && (p.GROUPS || p.groups);
  if (Array.isArray(list) && list.length) return list.map((g) => ({ key: g.key, label: g.label || g.key }));
  if (list && typeof list === "object") return Object.entries(list).map(([key, g]) => ({ key, label: (g && g.label) || (typeof g === "string" ? g : key) }));
  return FALLBACK_GROUPS;
}

function findPreset(key) {
  const p = permissionsModule();
  const presets = p && p.PRESETS;
  if (!presets) return null;
  const found = Array.isArray(presets) ? presets.find((x) => x.key === key) : presets[key];
  if (!found) return null;
  return found.permissions || found;
}

// Keeps only known groups at "view" or "edit"; anything else means none.
function cleanPermissions(given) {
  const keys = new Set(groups().map((g) => g.key));
  const out = {};
  for (const [k, v] of Object.entries(given && typeof given === "object" ? given : {})) {
    if (keys.has(k) && LEVELS.includes(v)) out[k] = v;
  }
  return out;
}

function sha256(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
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
      throw new InputError("Invalid request.");
    }
  }
  return b && typeof b === "object" ? b : {};
}

function refuse(res, status, message) {
  res.status(status).json({ error: message });
  return undefined;
}

async function audit(by, action, ref, detail) {
  try {
    await store.log("activity", { at: new Date().toISOString(), by, action, ref: ref || undefined, detail: detail || undefined }, ACTIVITY_KEEP);
  } catch (err) {
    console.error("Activity log failed", err);
  }
}

// Links always use the estate's own address, never the request's Host header.
function siteUrl() {
  return String(process.env.ESTATE_ADMIN_URL || "https://witherslackestate.co.uk").replace(/\/+$/, "");
}

// Two-step is required for everyone unless the owner has turned it off.
async function twoStepRequired() {
  const doc = await store.getDoc("settings:security");
  return !(doc && doc.requireMfa === false);
}

// A fresh link for an invited user. Any older link for them stops working.
async function newToken(userId) {
  const old = await store.getDoc(`invite-for:${userId}`);
  if (old) await store.setDoc(`invite:${old}`, null);
  const token = crypto.randomBytes(32).toString("base64url");
  const hash = sha256(token);
  const expires = new Date(Date.now() + INVITE_HOURS * 3600 * 1000).toISOString();
  await store.setDoc(`invite:${hash}`, { userId, expires });
  await store.setDoc(`invite-for:${userId}`, hash);
  return { token, expires, link: `${siteUrl()}/admin/#/invite/${token}` };
}

async function dropToken(userId) {
  const hash = await store.getDoc(`invite-for:${userId}`);
  if (hash) await store.setDoc(`invite:${hash}`, null);
  await store.setDoc(`invite-for:${userId}`, null);
}

function accessLines(invited) {
  if (invited.role === "owner") return ["- everything, as an owner, including the team and security settings"];
  const perms = invited.permissions || {};
  const lines = groups()
    .filter((g) => perms[g.key])
    .map((g) => `- ${g.label}: ${perms[g.key] === "edit" ? "see and change" : "see only"}`);
  return lines.length ? lines : ["- nothing yet. The owner will set what you can see."];
}

function inviteText(invited, inviter, link) {
  return [
    `Hello ${invited.name},`,
    "",
    `${inviter.name || inviter.email} has invited you to the Witherslack Hall Estate office system.`,
    "",
    "You will be able to:",
    ...accessLines(invited),
    "",
    "To accept, open this link:",
    "",
    link,
    "",
    `The link works once and lasts ${INVITE_HOURS} hours. You will choose your own password, then set up two-step sign-in with an authenticator app on your phone.`,
    "",
    "If you were not expecting this, ignore this email and nothing will happen.",
    "",
    "Witherslack Hall Estate office",
    "",
  ].join("\n");
}

// Emails the link. Returns true when sent; on false the owner gets the link.
async function emailInvite(invited, inviter, link) {
  if (!isEmailConfigured()) return false;
  try {
    await sendEmail({
      to: invited.email,
      from: process.env.ESTATE_FROM_EMAIL || process.env.RESEND_FROM_EMAIL || undefined,
      subject: "You are invited to the Witherslack Hall Estate office system",
      text: inviteText(invited, inviter, link),
    });
    return true;
  } catch (err) {
    console.error("Invitation email failed", err.message);
    return false;
  }
}

// The link is only handed back when it could not be emailed, so the owner can
// pass it on themselves.
function handBack(invited, sent, issued) {
  const out = { user: auth.publicUser(invited), emailed: sent, expires: issued.expires };
  if (!sent) out.link = issued.link;
  return out;
}

async function invitedUser(res, id) {
  const found = id ? await store.get("users", String(id)) : null;
  if (!found) return refuse(res, 404, "User not found.");
  if (found.status !== "invited" || found.acceptedAt || found.passwordHash) return refuse(res, 409, "That person has already accepted their invitation.");
  return found;
}

const routes = {
  "POST invite": async (req, res, user) => {
    if (user.role !== "owner") return refuse(res, 403, "Only the owner can do that.");
    const b = body(req);
    const name = String(b.name || "").trim().slice(0, 100);
    const email = auth.normaliseEmail(b.email);
    if (!name) throw new InputError("Please give their name.");
    if (!isValidEmail(email)) throw new InputError("Please check the email address.");
    if (await auth.findUserByEmail(email)) return refuse(res, 409, "Someone already uses that email.");
    let permissions = b.permissions;
    if (b.preset && b.preset !== "custom") {
      permissions = findPreset(String(b.preset));
      if (!permissions) throw new InputError("Please choose a role from the list.");
    }
    const now = new Date().toISOString();
    const invited = {
      id: `u_${crypto.randomBytes(6).toString("hex")}`,
      email,
      name,
      role: b.role === "owner" ? "owner" : "member",
      permissions: cleanPermissions(permissions),
      active: true,
      status: "invited",
      passwordHash: null,
      sessionVersion: 0,
      createdAt: now,
      invitedAt: now,
      inviteExpires: null,
      invitedBy: user.email,
    };
    const issued = await newToken(invited.id);
    invited.inviteExpires = issued.expires;
    await store.put("users", invited);
    const sent = await emailInvite(invited, user, issued.link);
    await audit(user.email, "invited", invited.email, sent ? "emailed" : "link given to the owner");
    return handBack(invited, sent, issued);
  },

  "POST inviteresend": async (req, res, user) => {
    if (user.role !== "owner") return refuse(res, 403, "Only the owner can do that.");
    const invited = await invitedUser(res, body(req).id);
    if (!invited) return undefined;
    const issued = await newToken(invited.id);
    const next = { ...invited, inviteExpires: issued.expires, invitedAt: new Date().toISOString() };
    await store.put("users", next);
    const sent = await emailInvite(next, user, issued.link);
    await audit(user.email, "resent invitation", next.email, sent ? "emailed" : "link given to the owner");
    return handBack(next, sent, issued);
  },

  "POST inviterevoke": async (req, res, user) => {
    if (user.role !== "owner") return refuse(res, 403, "Only the owner can do that.");
    const invited = await invitedUser(res, body(req).id);
    if (!invited) return undefined;
    await dropToken(invited.id);
    await store.remove("users", invited.id);
    await audit(user.email, "withdrew invitation", invited.email);
    return { ok: true };
  },
};

// Looks up a link. Returns { entry, hash, user } or sends the refusal.
async function lookup(res, token, { forget } = {}) {
  const hash = typeof token === "string" && token ? sha256(token) : null;
  const entry = hash ? await store.getDoc(`invite:${hash}`) : null;
  const invited = entry ? await store.get("users", entry.userId) : null;
  if (!entry || !invited || invited.status !== "invited") return refuse(res, 404, "That invitation link is not valid. It may have been used already.");
  if (Date.parse(entry.expires) <= Date.now()) {
    // An expired link is dead for good; the owner can send a fresh one.
    if (forget) await dropToken(invited.id);
    return refuse(res, 410, "That invitation has expired. Please ask the estate office to send a new one.");
  }
  return { entry, hash, invited };
}

const publicRoutes = {
  "GET inviteinfo": async (req, res) => {
    if (tooMany(req, "inviteinfo", 20, 15 * 60 * 1000)) return refuse(res, 429, "Too many attempts. Please wait a few minutes.");
    const found = await lookup(res, query(req).token);
    if (!found) return undefined;
    return { name: found.invited.name, email: found.invited.email, twoStepRequired: await twoStepRequired() };
  },

  "POST inviteaccept": async (req, res) => {
    if (tooMany(req, "inviteaccept", 10, 15 * 60 * 1000)) return refuse(res, 429, "Too many attempts. Please wait a few minutes.");
    if (!auth.isAuthConfigured()) return refuse(res, 503, "Sign-in is not set up yet.");
    const b = body(req);
    const pw = b.password;
    if (typeof pw !== "string" || pw.length < 10) throw new InputError("Passwords need at least 10 characters.");
    if (pw.length > 200) throw new InputError("That password is too long.");
    const found = await lookup(res, b.token, { forget: true });
    if (!found) return undefined;
    // Struck off before the password is set, so the link can never work twice.
    await dropToken(found.invited.id);
    const accepted = {
      ...found.invited,
      passwordHash: auth.hashPassword(pw),
      status: "active",
      acceptedAt: new Date().toISOString(),
      inviteExpires: null,
      sessionVersion: (found.invited.sessionVersion || 0) + 1,
    };
    await store.put("users", accepted);
    auth.startSession(req, res, accepted);
    await audit(accepted.email, "accepted invitation", accepted.email);
    return { user: auth.publicUser(accepted), mustSetUpTwoStep: (await twoStepRequired()) && !auth.mfaOn(accepted.mfa) };
  },
};

module.exports = { routes, publicRoutes, INVITE_HOURS };
