// /api/estate?r=<route>
// The estate registers behind /admin/: property and tenancies, compliance,
// grants and people. Same sign-in and safeguards as /api/admin.
//
// Access: every register and module belongs to a permission group
// (api/_lib/permissions.js). Reading needs view, changing needs edit, deleting
// is owner only. Documents are checked one by one: a document is visible only
// to people who can view every record it is attached to.

const { store, isStoreConfigured } = require("./_lib/store");
const auth = require("./_lib/auth");
const P = require("./_lib/permissions");
const core = require("./_lib/estate/core");
const E = require("./_lib/estate");
const importer = require("./_lib/estate/importer");
const { InputError } = require("./_lib/records");

const ACTIVITY_KEEP = 2000;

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

const DOCS = "docs";
function docs() {
  return require("./_lib/estate/documents");
}

function registerFor(q, user, level = "view") {
  const reg = E.REGISTERS[q.reg];
  if (!reg) deny(400, "Unknown register.");
  if (!P.canRegister(user, reg.name, "view")) deny(403, "You don't have access to that register.");
  if (!P.canRegister(user, reg.name, level)) deny(403, "You can view this register but not change it.");
  return reg;
}

// A document record is checked on its own links as well as the register.
async function loadItem(q, user, level, ctx) {
  const reg = registerFor(q, user, level);
  const rec = await store.get(E.collection(reg.name), String(q.id || ""));
  if (!rec) deny(404, "Record not found.");
  if (reg.name === DOCS) {
    if (!docs().canOpen(user, rec, ctx)) deny(403, "This document is attached to a record you don't have access to.");
    if (level === "edit" && !docs().canEdit(user, rec, ctx)) deny(403, "You can view this document but not change it.");
  }
  return { reg, rec };
}

function visibleModules(user) {
  return E.MODULES.filter((m) => P.canModule(user, m.name, "view"));
}

// A record page's related panels, minus any named after a register the person
// cannot view (a property's tenancies for someone with maintenance only, say).
const RELATED_ALIASES = { receipts: "rentReceipts", otherRepairs: "repairs", repair: "repairs", otherInspections: "inspections", jobs: "workOrders", otherJobs: "workOrders", plan: "maintenancePlans", grant: "grants", earlier: "certificates" };
function visibleRelated(user, related) {
  if (!related || typeof related !== "object" || Array.isArray(related)) return related;
  const out = {};
  for (const [k, v] of Object.entries(related)) {
    const regName = E.REGISTERS[k] ? k : RELATED_ALIASES[k];
    if (regName && regName !== DOCS && !P.canRegister(user, regName, "view")) continue;
    out[k] = v;
  }
  return out;
}

// Calendar items that point at a record the person cannot view are left out.
async function visibleItem(user, item, ctx) {
  const ref = item && item.ref;
  if (!ref || !ref.reg || P.isOwner(user)) return true;
  if (!E.REGISTERS[ref.reg]) return true;
  if (!P.canRegister(user, ref.reg, "view")) return false;
  if (ref.reg === DOCS) {
    const rec = (await ctx.load(DOCS)).find((d) => d.id === ref.id);
    return Boolean(rec) && docs().canOpen(user, rec, ctx);
  }
  return true;
}

function matches(reg, rec, needle) {
  const text = reg.fields
    .filter((f) => ["text", "textarea", "email", "select", "list", "ref"].includes(f.type))
    .map((f) => rec[f.key])
    .concat([rec.id, E.title(reg, rec)])
    .join(" ")
    .toLowerCase();
  return text.includes(needle);
}

// Every dated obligation the person may see, soonest first.
async function calendar(ctx, user, from, to) {
  const items = [];
  for (const mod of visibleModules(user)) {
    if (!mod.obligations) continue;
    try {
      for (const o of await mod.obligations(ctx)) {
        if (await visibleItem(user, o, ctx)) items.push({ ...o, module: mod.name, urgency: core.urgency(o.date, ctx.today) });
      }
    } catch (err) {
      console.error("Obligations failed", mod.name, err);
      items.push({ date: ctx.today, title: `The ${mod.name} register could not be checked`, kind: "error", module: mod.name, urgency: "due" });
    }
  }
  return items
    .filter((o) => !o.date || ((!from || o.date >= from) && (!to || o.date <= to)) || o.urgency === "overdue")
    .sort((a, b) => String(a.date || "9999").localeCompare(String(b.date || "9999")));
}

// Show linked records by name: a tenancy's property field gets _property = "Spa House".
async function withRefNames(reg, records, ctx) {
  const refs = reg.fields.filter((f) => f.type === "ref");
  if (!refs.length) return records;
  const names = {};
  for (const f of refs) {
    if (names[f.ref]) continue;
    const target = E.REGISTERS[f.ref];
    names[f.ref] = new Map((await ctx.load(f.ref)).map((r) => [r.id, E.title(target, r)]));
  }
  return records.map((r) => {
    const out = { ...r };
    for (const f of refs) if (r[f.key]) out[`_${f.key}`] = names[f.ref].get(r[f.key]) || `${r[f.key]} (missing)`;
    return out;
  });
}

const routes = {
  "GET meta": async ({ user }) => ({
    registers: Object.values(E.REGISTERS)
      .filter((r) => P.canRegister(user, r.name, "view"))
      .map((r) => ({ ...core.describe(r), canEdit: P.canRegister(user, r.name, "edit") })),
    modules: visibleModules(user).map((m) => m.name),
  }),

  "GET list": async ({ user, q, ctx }) => {
    const reg = registerFor(q, user);
    let list = await ctx.load(reg.name);
    if (reg.name === DOCS) list = list.filter((d) => docs().canOpen(user, d, ctx));
    if (q.archived !== "1") list = list.filter((r) => !r.archived);
    if (q.q) {
      const needle = String(q.q).toLowerCase();
      list = list.filter((r) => matches(reg, r, needle));
    }
    for (const [k, v] of Object.entries(q)) {
      if (k.startsWith("f.") && v !== "") list = list.filter((r) => String(r[k.slice(2)] ?? "") === v);
    }
    const out = [];
    for (const rec of list) out.push({ ...(await E.derived(reg, rec, ctx)), _title: E.title(reg, rec) });
    out.sort((a, b) => String(a._title).localeCompare(String(b._title), "en", { numeric: true }));
    return { records: await withRefNames(reg, out, ctx) };
  },

  "GET item": async ({ user, q, ctx }) => {
    const { reg, rec } = await loadItem(q, user, "view", ctx);
    const mod = E.MODULES.find((m) => m.name === reg.module);
    const related = visibleRelated(user, mod.related ? await mod.related(reg.name, rec, ctx) : undefined);
    const [record] = await withRefNames(reg, [{ ...(await E.derived(reg, rec, ctx)), _title: E.title(reg, rec) }], ctx);
    return { record, related };
  },

  "POST item": async ({ user, q, body, ctx }) => {
    const reg = registerFor(q, user, "edit");
    // Documents are added by uploading, which checks each attached record.
    if (reg.name === DOCS && !P.isOwner(user)) deny(403, "Upload documents from the record they belong to.");
    const rec = core.create(reg, body, { by: user.email, ctx });
    if (reg.validateAsync) await reg.validateAsync(rec, ctx);
    await store.put(E.collection(reg.name), rec);
    await audit(user, `added ${reg.singular.toLowerCase()}`, rec.id, E.title(reg, rec));
    return { record: rec };
  },

  "PATCH item": async ({ user, q, body, ctx }) => {
    const { reg, rec } = await loadItem(q, user, "edit", ctx);
    const next = core.update(reg, rec, body, user.email, { ctx });
    if (reg.validateAsync) await reg.validateAsync(next, ctx);
    if (next.updatedAt !== rec.updatedAt) {
      await store.put(E.collection(reg.name), next);
      await audit(user, `changed ${reg.singular.toLowerCase()}`, rec.id, next.history[next.history.length - 1].detail);
    }
    return { record: next };
  },

  "POST archive": async ({ user, q, body, ctx }) => {
    const { reg, rec } = await loadItem(q, user, "edit", ctx);
    const next = core.setArchived(rec, body.archived !== false, user.email);
    await store.put(E.collection(reg.name), next);
    await audit(user, next.archived ? "archived" : "restored", rec.id, E.title(reg, rec));
    return { record: next };
  },

  "DELETE item": async ({ user, q, ctx }) => {
    if (user.role !== "owner") deny(403, "Only the owner can delete. Archive it instead.");
    const { reg, rec } = await loadItem(q, user, "edit", ctx);
    // A document's file lives in SharePoint or Blob; its own delete removes both.
    if (reg.name === "docs") deny(400, "Use \"Delete document and file\" on the document's page.");
    await store.remove(E.collection(reg.name), rec.id);
    await audit(user, "deleted", rec.id, `${reg.singular}: ${E.title(reg, rec)}`);
    return { ok: true };
  },

  "POST note": async ({ user, q, body, ctx }) => {
    const { reg, rec } = await loadItem(q, user, "edit", ctx);
    const next = core.addNote(rec, body.text, user.email);
    await store.put(E.collection(reg.name), next);
    return { record: next };
  },

  "GET calendar": async ({ user, q, ctx }) => ({ today: ctx.today, items: await calendar(ctx, user, q.from, q.to) }),

  "GET summary": async ({ user, ctx }) => {
    const out = { today: ctx.today };
    for (const mod of visibleModules(user)) {
      if (!mod.summary) continue;
      try {
        out[mod.name] = await mod.summary(ctx);
      } catch (err) {
        console.error("Summary failed", mod.name, err);
        out[mod.name] = { error: "Could not be worked out." };
      }
    }
    const cal = await calendar(ctx, user, null, core.addMonthsExact(ctx.today, 3));
    out.calendar = { overdue: cal.filter((o) => o.urgency === "overdue").length, due: cal.filter((o) => o.urgency === "due").length, next: cal.slice(0, 15) };
    return out;
  },

  "GET export": async ({ req, res, user, q, ctx }) => {
    const reg = registerFor(q, user);
    let list = await ctx.load(reg.name);
    if (reg.name === DOCS) list = list.filter((d) => docs().canOpen(user, d, ctx));
    await audit(user, "exported", null, reg.label);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="estate-${reg.name}-${ctx.today}.csv"`);
    res.status(200).end("\ufeff" + core.toCsv(reg, list));
    return undefined;
  },

  "GET template": async ({ res, user, q }) => {
    const reg = registerFor(q, user);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="template-${reg.name}.csv"`);
    res.status(200).end("\ufeff" + importer.template(reg));
    return undefined;
  },

  // body: { csv: "text" } or { rows: [{...}] }, and commit: true to save.
  "POST import": async ({ user, q, body, ctx }) => {
    const reg = registerFor(q, user, "edit");
    if (reg.name === DOCS && !P.isOwner(user)) deny(403, "Upload documents from the record they belong to.");
    const result = await importer.run(reg, body, { ctx, by: user.email, commit: body.commit === true });
    if (body.commit === true && result.saved) await audit(user, "imported", null, `${result.saved} ${reg.label.toLowerCase()}`);
    return result;
  },
};

// Module routes are added under their own names; a clash is a programming error.
for (const mod of E.MODULES) {
  for (const [key, fn] of Object.entries(mod.routes || {})) {
    if (routes[key]) throw new Error(`Route ${key} from ${mod.name} clashes`);
    const [method] = key.split(" ");
    routes[key] = async (call) => {
      if (!P.canRoute(call.user, method, key, mod.name)) {
        deny(403, method !== "GET" && P.canRoute(call.user, "GET", key, mod.name) ? "You can view this but not change it." : "You don't have access to that.");
      }
      return fn(call);
    };
  }
}

const publicRoutes = {};
for (const mod of E.MODULES) {
  for (const [key, fn] of Object.entries(mod.publicRoutes || {})) {
    if (routes[key] || publicRoutes[key]) throw new Error(`Public route ${key} from ${mod.name} clashes`);
    publicRoutes[key] = fn;
  }
}

// Weekly digest for Vercel Cron: GET /api/estate?r=digest with the cron secret.
async function digest(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: "Not allowed." });
  const compliance = E.MODULES.find((m) => m.name === "compliance");
  if (!compliance || !compliance.sendDigest) return res.status(200).json({ sent: false, reason: "No digest yet." });
  const ctx = E.context();
  // Before the email: check last night's backup and take this week's data
  // health snapshot, so the scorecard's week-on-week change is real.
  const health = E.MODULES.find((m) => m.name === "health");
  try {
    const bc = require("./_lib/backupcheck");
    if (bc.isConfigured()) await bc.verify();
    if (health && health.snapshot) await health.snapshot(ctx);
  } catch (err) {
    console.error("Health snapshot failed", err);
  }
  // Each module with a digest adds its lines, in this order. Tax stays out:
  // the digest goes to the office list, and inheritance tax is for owners.
  const extras = ["health", "finance", "directdebit", "contractors", "maillog", "natcap", "field", "programme", "woodcondition"]
    .map((name) => E.MODULES.find((m) => m.name === name))
    .filter((m) => m && typeof m.digest === "function");
  const extra = async (c) => {
    const out = [];
    for (const m of extras) {
      try {
        const lines = await m.digest(c);
        if (Array.isArray(lines) && lines.length) out.push(...lines, "");
      } catch (err) {
        console.error(`Digest lines from ${m.name} failed`, err);
      }
    }
    return out;
  };
  const result = await compliance.sendDigest(ctx, { calendar: async (c) => (await calendar(c, { role: "owner" }, null, core.addMonthsExact(c.today, 2))).filter((o) => o.module !== "tax"), extra });
  return res.status(200).json(result);
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  const q = query(req);
  if (q.r === "maillog" && req.method === "GET") {
    const maillog = E.MODULES.find((m) => m.name === "maillog");
    if (maillog && maillog.cron) return maillog.cron(req, res);
  }
  if (q.r === "digest" && req.method === "GET") return digest(req, res).catch((err) => {
    console.error("Digest failed", err);
    res.status(500).json({ error: "Digest failed." });
  });
  const route = `${req.method} ${String(q.r || "")}`;
  // Routes a module marks public run without a session, for callbacks such as
  // Xero's OAuth redirect, which arrives without our SameSite=Strict cookie.
  // They must check their own signed state.
  const open = publicRoutes[route];
  if (open) {
    try {
      if (!isStoreConfigured()) deny(503, "The estate database is not connected yet.");
      const out = await open({ req, res, q, ctx: E.context() });
      if (out !== undefined) res.status(200).json(out);
    } catch (err) {
      if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
      if (err instanceof InputError) return res.status(400).json({ error: err.message });
      console.error("Estate public route error", route, err);
      return res.status(500).json({ error: "Something went wrong." });
    }
    return undefined;
  }
  const handler = routes[route];
  try {
    if (!handler) deny(404, "Not found.");
    if (req.method !== "GET" && req.headers["x-estate-admin"] !== "1") deny(403, "Missing admin header.");
    if (!isStoreConfigured()) deny(503, "The estate database is not connected yet.");
    const user = auth.isAuthConfigured() ? await auth.currentUser(req) : null;
    if (!user) deny(401, "Please sign in.");
    const ctx = E.context({ user });
    const out = await handler({ req, res, user, q, body: req.method === "GET" ? {} : body(req), ctx });
    if (out !== undefined) res.status(200).json(out);
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err instanceof InputError) return res.status(400).json({ error: err.message });
    console.error("Estate API error", route, err);
    return res.status(500).json({ error: "Something went wrong. Please try again." });
  }
};
