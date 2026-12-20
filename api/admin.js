// /api/admin?r=<route>
// Everything the estate backend at /admin/ does. One function keeps the
// Vercel project small; the route is a query parameter so it works the same on
// every domain and in `npm run dev`.
//
// Every route except session and login needs a signed-in person, and every
// record is checked against the businesses that person may see.

const { store, isStoreConfigured } = require("./_lib/store");
const auth = require("./_lib/auth");
const settings = require("./_lib/settings");
const R = require("./_lib/records");
const { notifyCustomer } = require("./_lib/notify");
const { isEmailConfigured, isValidEmail } = require("./_lib/email");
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

function kindOf(q, user) {
  const kind = q.kind;
  if (!R.KINDS[kind]) deny(400, "Unknown record type.");
  if (!auth.canSee(user, R.KINDS[kind].business)) deny(403, "You don't have access to that business.");
  return kind;
}

async function loadRecord(q, user) {
  const kind = kindOf(q, user);
  const rec = await store.get(R.KINDS[kind].collection, String(q.id || ""));
  if (!rec) deny(404, "Record not found.");
  return rec;
}

async function allRecords(user) {
  const out = [];
  for (const kind of Object.keys(R.KINDS)) {
    if (!auth.canSee(user, R.KINDS[kind].business)) continue;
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

// --------------------------------------------------------------------------
// Routes
// --------------------------------------------------------------------------

const routes = {
  "GET session": async (req, res, user) => ({
    user: auth.publicUser(user),
    ready: { database: isStoreConfigured(), signIn: auth.isAuthConfigured(), email: isEmailConfigured(), databaseKind: store.kind },
  }),

  "POST login": async (req, res) => {
    if (!auth.isAuthConfigured()) deny(503, "Sign-in is not set up yet. Set ESTATE_SESSION_SECRET in Vercel.");
    if (!isStoreConfigured()) deny(503, "The estate database is not connected yet.");
    if (tooMany(req, "login", 8, 15 * 60 * 1000)) deny(429, "Too many attempts. Please wait a few minutes.");
    const b = body(req);
    const user = await auth.findUserByEmail(b.email);
    // Check a password even for an unknown email, so timing gives nothing away.
    dummyHash = dummyHash || auth.hashPassword("not-a-real-password");
    const ok = auth.verifyPassword(String(b.password || ""), user ? user.passwordHash : dummyHash);
    if (!user || !ok || !user.active) deny(401, "That email and password don't match.");
    auth.startSession(req, res, user);
    if (isStoreConfigured()) await audit(user, "signed in");
    return { user: auth.publicUser(user) };
  },

  "POST logout": async (req, res) => {
    auth.endSession(req, res);
    return { ok: true };
  },

  "GET summary": async (req, res, user) => {
    const s = R.summary(await allRecords(user), today());
    for (const b of auth.BUSINESSES) if (!auth.canSee(user, b)) delete s[b];
    return s;
  },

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
    const kind = kindOf(q, user);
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
    const rec = await loadRecord(query(req), user);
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
    const rec = await loadRecord(query(req), user);
    const next = R.addPayment(rec, body(req), user.email);
    await store.put(R.KINDS[rec.kind].collection, next);
    await audit(user, "payment", rec.id, next.history[next.history.length - 1].detail);
    return { record: withTotals(next) };
  },

  "DELETE payment": async (req, res, user) => {
    const q = query(req);
    const rec = await loadRecord(q, user);
    const next = R.removePayment(rec, String(q.payment || ""), user.email);
    await store.put(R.KINDS[rec.kind].collection, next);
    await audit(user, "payment removed", rec.id, next.history[next.history.length - 1].detail);
    return { record: withTotals(next) };
  },

  "POST note": async (req, res, user) => {
    const rec = await loadRecord(query(req), user);
    const next = R.addNote(rec, body(req).text, user.email);
    await store.put(R.KINDS[rec.kind].collection, next);
    return { record: withTotals(next) };
  },

  "GET customers": async (req, res, user) => ({ customers: R.customers(await allRecords(user)) }),

  "GET export": async (req, res, user) => {
    const q = query(req);
    let list = await allRecords(user);
    if (q.kind) list = list.filter((r) => r.kind === kindOf(q, user));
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
    if (!auth.canSee(user, business)) deny(403, "You don't have access to that business.");
    const overrides = (await store.getDoc(`settings:${business}`)) || {};
    return { defaults: settings.defaults(business), overrides, live: settings.merge(business, settings.defaults(business), overrides) };
  },

  "PUT settings": async (req, res, user) => {
    const business = query(req).business;
    if (!SETTINGS_BUSINESSES.includes(business)) deny(400, "Unknown business.");
    if (!auth.canSee(user, business)) deny(403, "You don't have access to that business.");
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
    const owner = auth.findUserById("owner");
    return { users: [await owner, ...users].filter(Boolean).map(auth.publicUser) };
  },

  "POST users": async (req, res, user) => {
    requireOwner(user);
    const b = body(req);
    const email = auth.normaliseEmail(b.email);
    if (!isValidEmail(email)) deny(400, "Please check the email address.");
    if (await auth.findUserByEmail(email)) deny(409, "Someone already uses that email.");
    checkPassword(b.password);
    const created = {
      id: `u_${require("crypto").randomBytes(6).toString("hex")}`,
      email,
      name: String(b.name || "").trim().slice(0, 100) || email,
      role: b.role === "owner" ? "owner" : "manager",
      businesses: cleanBusinesses(b.businesses),
      passwordHash: auth.hashPassword(b.password),
      active: true,
      sessionVersion: 0,
      createdAt: new Date().toISOString(),
    };
    await store.put("users", created);
    await audit(user, "added user", created.email, `${created.role}: ${created.businesses.join(", ")}`);
    return { user: auth.publicUser(created) };
  },

  "PATCH user": async (req, res, user) => {
    requireOwner(user);
    const id = String(query(req).id || "");
    if (id === "owner") deny(400, "The main owner account is set in Vercel.");
    const existing = await store.get("users", id);
    if (!existing) deny(404, "User not found.");
    const b = body(req);
    const next = { ...existing };
    if (b.name !== undefined) next.name = String(b.name).trim().slice(0, 100) || existing.name;
    if (b.role !== undefined) next.role = b.role === "owner" ? "owner" : "manager";
    if (b.businesses !== undefined) next.businesses = cleanBusinesses(b.businesses);
    if (b.active !== undefined) next.active = b.active === true;
    if (b.password) {
      checkPassword(b.password);
      next.passwordHash = auth.hashPassword(b.password);
    }
    // Any change to access or password signs that person out everywhere.
    next.sessionVersion = (existing.sessionVersion || 0) + 1;
    await store.put("users", next);
    await audit(user, "changed user", next.email, [b.role !== undefined && `role ${next.role}`, b.businesses !== undefined && `access ${next.businesses.join(", ")}`, b.active !== undefined && (next.active ? "active" : "switched off"), b.password && "password reset"].filter(Boolean).join("; "));
    return { user: auth.publicUser(next) };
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

const OPEN = new Set(["GET session", "POST login", "POST logout"]);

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
    if (route === "GET session" || !OPEN.has(route)) {
      if (!isStoreConfigured()) {
        if (route === "GET session") return res.status(200).json(await handler(req, res, null));
        deny(503, "The estate database is not connected yet.");
      }
      user = auth.isAuthConfigured() ? await auth.currentUser(req) : null;
      if (!user && !OPEN.has(route)) deny(401, "Please sign in.");
    }
    const out = await handler(req, res, user);
    if (out !== undefined) res.status(200).json(out);
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err instanceof R.InputError) return res.status(400).json({ error: err.message });
    console.error("Admin API error", route, err);
    return res.status(500).json({ error: "Something went wrong. Please try again." });
  }
};
