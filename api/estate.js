// /api/estate?r=<route>
// The estate registers behind /admin/: property and tenancies, compliance,
// grants and people. Same sign-in and safeguards as /api/admin.
//
// Access: a person needs the "estate" area for property, compliance and
// grants, and the "people" area for the people register. Owners see all.

const { store, isStoreConfigured } = require("./_lib/store");
const auth = require("./_lib/auth");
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

function registerFor(q, user) {
  const reg = E.REGISTERS[q.reg];
  if (!reg) deny(400, "Unknown register.");
  if (!auth.canSee(user, reg.area)) deny(403, "You don't have access to that register.");
  return reg;
}

async function loadItem(q, user) {
  const reg = registerFor(q, user);
  const rec = await store.get(E.collection(reg.name), String(q.id || ""));
  if (!rec) deny(404, "Record not found.");
  return { reg, rec };
}

function visibleModules(user) {
  return E.MODULES.filter((m) => auth.canSee(user, m.area));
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
      for (const o of await mod.obligations(ctx)) items.push({ ...o, module: mod.name, urgency: core.urgency(o.date, ctx.today) });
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
      .filter((r) => auth.canSee(user, r.area))
      .map(core.describe),
    modules: visibleModules(user).map((m) => m.name),
  }),

  "GET list": async ({ user, q, ctx }) => {
    const reg = registerFor(q, user);
    let list = await ctx.load(reg.name);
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
    const { reg, rec } = await loadItem(q, user);
    const mod = E.MODULES.find((m) => m.name === reg.module);
    const related = mod.related ? await mod.related(reg.name, rec, ctx) : undefined;
    const [record] = await withRefNames(reg, [{ ...(await E.derived(reg, rec, ctx)), _title: E.title(reg, rec) }], ctx);
    return { record, related };
  },

  "POST item": async ({ user, q, body, ctx }) => {
    const reg = registerFor(q, user);
    const rec = core.create(reg, body, { by: user.email, ctx });
    if (reg.validateAsync) await reg.validateAsync(rec, ctx);
    await store.put(E.collection(reg.name), rec);
    await audit(user, `added ${reg.singular.toLowerCase()}`, rec.id, E.title(reg, rec));
    return { record: rec };
  },

  "PATCH item": async ({ user, q, body, ctx }) => {
    const { reg, rec } = await loadItem(q, user);
    const next = core.update(reg, rec, body, user.email, { ctx });
    if (reg.validateAsync) await reg.validateAsync(next, ctx);
    if (next.updatedAt !== rec.updatedAt) {
      await store.put(E.collection(reg.name), next);
      await audit(user, `changed ${reg.singular.toLowerCase()}`, rec.id, next.history[next.history.length - 1].detail);
    }
    return { record: next };
  },

  "POST archive": async ({ user, q, body }) => {
    const { reg, rec } = await loadItem(q, user);
    const next = core.setArchived(rec, body.archived !== false, user.email);
    await store.put(E.collection(reg.name), next);
    await audit(user, next.archived ? "archived" : "restored", rec.id, E.title(reg, rec));
    return { record: next };
  },

  "DELETE item": async ({ user, q }) => {
    if (user.role !== "owner") deny(403, "Only the owner can delete. Archive it instead.");
    const { reg, rec } = await loadItem(q, user);
    // A document's file lives in SharePoint or Blob; its own delete removes both.
    if (reg.name === "docs") deny(400, "Use \"Delete document and file\" on the document's page.");
    await store.remove(E.collection(reg.name), rec.id);
    await audit(user, "deleted", rec.id, `${reg.singular}: ${E.title(reg, rec)}`);
    return { ok: true };
  },

  "POST note": async ({ user, q, body }) => {
    const { reg, rec } = await loadItem(q, user);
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
    const list = await ctx.load(reg.name);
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
    const reg = registerFor(q, user);
    const result = await importer.run(reg, body, { ctx, by: user.email, commit: body.commit === true });
    if (body.commit === true && result.saved) await audit(user, "imported", null, `${result.saved} ${reg.label.toLowerCase()}`);
    return result;
  },
};

// Module routes are added under their own names; a clash is a programming error.
for (const mod of E.MODULES) {
  for (const [key, fn] of Object.entries(mod.routes || {})) {
    if (routes[key]) throw new Error(`Route ${key} from ${mod.name} clashes`);
    routes[key] = async (call) => {
      if (!auth.canSee(call.user, mod.area)) deny(403, "You don't have access to that.");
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
  const result = await compliance.sendDigest(E.context(), { calendar: (ctx) => calendar(ctx, { role: "owner" }, null, core.addMonthsExact(ctx.today, 2)) });
  return res.status(200).json(result);
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  const q = query(req);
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
