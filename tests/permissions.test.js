// npm test
// Permission groups: the effective map, presets, every register and module
// mapped, view against edit on the estate and admin APIs, documents, the
// board pack and overview, the Team screen's user routes, sign-in records and
// the two-step default.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.DOCS_FILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "estate-perm-docs-"));
delete process.env.VERCEL;
delete process.env.BLOB_READ_WRITE_TOKEN;
for (const k of ["SHAREPOINT_TENANT_ID", "SHAREPOINT_CLIENT_ID", "SHAREPOINT_CLIENT_SECRET", "SHAREPOINT_DRIVE_ID", "SHAREPOINT_FOLDER"]) delete process.env[k];

const P = require("../api/_lib/permissions");
const E = require("../api/_lib/estate");
const auth = require("../api/_lib/auth");
const { store } = require("../api/_lib/store");
const admin = require("../api/admin");

function adminCall(r, { method = "GET", query = {}, body, cookie } = {}) {
  return H.call(admin, { method, query: { r, ...query }, body, cookie });
}

let n = 0;
// Adds a member with a preset (or permissions) and signs them in.
async function member(owner, spec) {
  n += 1;
  const email = `member${n}@example.com`;
  const res = await adminCall("users", { method: "POST", cookie: owner, body: { name: `Member ${n}`, email, password: "member-password-1", ...spec } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { user: res.body.user, cookie: await H.signIn(email, "member-password-1") };
}

// A small PDF that differs each time, so uploads are never duplicates.
function pdf(tag) {
  return Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from(`% ${tag}\n`), Buffer.alloc(120, 0x20), Buffer.from("\n%%EOF")]).toString("base64");
}

// --------------------------------------------------------------------------
// The model
// --------------------------------------------------------------------------

test("effective permissions: owners, legacy areas, managers and saved groups", () => {
  const owner = P.effective({ role: "owner" });
  assert.deepEqual(Object.keys(owner), P.GROUP_KEYS);
  assert.ok(Object.values(owner).every((v) => v === "edit"));

  // Saved before groups: each area becomes edit on its groups.
  const legacy = P.effective({ role: "manager", businesses: ["woodlands", "estate"] });
  assert.equal(legacy.firewood, "edit");
  for (const g of ["lettings", "maintenance", "compliance", "land", "grants", "finance", "governance"]) assert.equal(legacy[g], "edit");
  assert.equal(legacy.bookings, "none");
  assert.equal(legacy.people, "none");
  assert.equal(P.effective({ role: "manager", businesses: ["halecat", "orchards", "people"] }).shop, "edit");

  // `permissions` wins over `businesses` once saved; bad levels mean none.
  const saved = P.effective({ role: "member", businesses: ["estate"], permissions: { lettings: "view", grants: "admin" } });
  assert.equal(saved.lettings, "view");
  assert.equal(saved.grants, "none");
  assert.equal(saved.finance, "none");
  assert.equal(auth.roleOf({ role: "manager" }), "member");

  // can(): edit implies view; nothing for nobody or unknown groups.
  const u = { role: "member", permissions: { lettings: "view", maintenance: "edit" } };
  assert.equal(P.can(u, "lettings"), true);
  assert.equal(P.can(u, "lettings", "edit"), false);
  assert.equal(P.can(u, "maintenance", "view"), true);
  assert.equal(P.can(u, "grants"), false);
  assert.equal(P.can(u, "nonsense"), false);
  assert.equal(P.can(null, "lettings"), false);
  assert.equal(P.can({ role: "owner" }, "people", "edit"), true);

  // The old area check still works, through the groups.
  assert.equal(auth.canSee(u, "estate"), true);
  assert.equal(auth.canSee(u, "people"), false);
  assert.equal(auth.canSee({ role: "member", permissions: { firewood: "view" } }, "woodlands"), true);
  assert.equal(auth.canSee(u, "somewhere"), false);
});

test("presets are as agreed and use only known groups and levels", () => {
  const by = Object.fromEntries(P.PRESETS.map((p) => [p.key, p.permissions]));
  assert.deepEqual(Object.keys(by), ["estate-manager", "lettings", "maintenance", "grants-officer", "woodyard", "halecat", "orchards", "accountant", "board", "hr", "custom"]);
  assert.deepEqual(by["estate-manager"], { lettings: "edit", maintenance: "edit", compliance: "edit", land: "edit", grants: "edit", finance: "edit", governance: "edit", people: "view" });
  assert.deepEqual(by.lettings, { lettings: "edit", maintenance: "edit", compliance: "view", finance: "view" });
  assert.deepEqual(by.maintenance, { maintenance: "edit", lettings: "view", compliance: "view" });
  assert.deepEqual(by["grants-officer"], { grants: "edit", land: "edit", compliance: "view", governance: "view" });
  assert.deepEqual(by.woodyard, { firewood: "edit", maintenance: "view", land: "view" });
  assert.deepEqual(by.halecat, { bookings: "edit", maintenance: "view" });
  assert.deepEqual(by.orchards, { shop: "edit" });
  assert.deepEqual(by.accountant, { finance: "view", lettings: "view", grants: "view", bookings: "view", firewood: "view", shop: "view", governance: "view" });
  assert.equal(by.board.people, undefined);
  assert.ok(P.GROUP_KEYS.filter((k) => k !== "people").every((k) => by.board[k] === "view"));
  assert.deepEqual(by.hr, { people: "edit" });
  assert.deepEqual(by.custom, {});
  for (const p of P.PRESETS) assert.deepEqual(P.clean(p.permissions), p.permissions);
  assert.throws(() => P.clean({ lettings: "admin" }), /not a level/);
  assert.throws(() => P.clean({ stables: "view" }), /no area/);
});

test("every register and every module is mapped to a group; unknown ones are owner only", () => {
  for (const name of Object.keys(E.REGISTERS)) assert.ok(P.REGISTER_GROUP[name] || P.OWNER_ONLY.includes(name), `register ${name} has no permission group`);
  for (const mod of E.MODULES) assert.ok(P.MODULE_GROUP[mod.name] || P.OWNER_ONLY.includes(mod.name), `module ${mod.name} has no permission group`);
  // Owner-only areas really are: no group reaches them.
  for (const name of P.OWNER_ONLY) {
    assert.equal(P.REGISTER_GROUP[name] || P.MODULE_GROUP[name], undefined, name);
    assert.equal(P.canRegister({ role: "member", permissions: Object.fromEntries(P.GROUP_KEYS.map((k) => [k, "edit"])) }, name), false, name);
  }
  for (const g of [...Object.values(P.REGISTER_GROUP), ...Object.values(P.MODULE_GROUP)]) assert.ok(P.GROUP_KEYS.includes(g) || g === P.DOCUMENTS, g);
  const everyone = { role: "member", permissions: P.PRESETS.find((p) => p.key === "board").permissions };
  assert.equal(P.canRegister(everyone, "stables"), false);
  assert.equal(P.canModule(everyone, "stables"), false);
  assert.equal(P.canRoute(everyone, "GET", "GET stableslist", "stables"), false);
  assert.equal(P.canRegister({ role: "owner" }, "stables"), true);
  // Owner-only module routes stay owner only.
  assert.equal(P.canRoute({ role: "member", permissions: { finance: "edit" } }, "GET", "GET xeroconnect", "xero"), false);
  assert.equal(P.canRoute({ role: "member", permissions: { finance: "edit" } }, "POST", "POST xerosync", "xero"), true);
  // The map needs land or lettings.
  assert.equal(P.canRoute({ role: "member", permissions: { lettings: "view" } }, "GET", "GET mapdata", "map"), true);
  assert.equal(P.canRoute({ role: "member", permissions: { land: "view" } }, "GET", "GET mapdata", "map"), true);
  assert.equal(P.canRoute({ role: "member", permissions: { grants: "edit" } }, "GET", "GET mapdata", "map"), false);
});

// --------------------------------------------------------------------------
// Users, session and the permissions route
// --------------------------------------------------------------------------

test("users: presets, validation, list fields, own owner role and the env owner", async () => {
  const owner = await H.signIn();
  const meta = await adminCall("permissions", { cookie: owner });
  assert.equal(meta.status, 200);
  assert.deepEqual(meta.body.levels, ["none", "view", "edit"]);
  assert.deepEqual(meta.body.groups.map((g) => g.key), P.GROUP_KEYS);
  assert.ok(meta.body.groups.every((g) => g.label && g.description));
  assert.equal(meta.body.presets.find((p) => p.key === "hr").permissions.people, "edit");

  const base = { name: "Val Example", email: "val@example.com", password: "val-password-1" };
  assert.equal((await adminCall("users", { method: "POST", cookie: owner, body: { ...base, preset: "wizard" } })).status, 400);
  assert.match((await adminCall("users", { method: "POST", cookie: owner, body: { ...base, permissions: { stables: "view" } } })).body.error, /no area/);
  assert.match((await adminCall("users", { method: "POST", cookie: owner, body: { ...base, permissions: { lettings: "admin" } } })).body.error, /not a level/);

  const made = await adminCall("users", { method: "POST", cookie: owner, body: { ...base, preset: "maintenance" } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(made.body.user.role, "member");
  assert.deepEqual(made.body.user.permissions, { maintenance: "edit", lettings: "view", compliance: "view" });
  assert.equal(made.body.user.passwordHash, undefined);
  const stored = await store.get("users", made.body.user.id);
  assert.deepEqual(stored.permissions, { maintenance: "edit", lettings: "view", compliance: "view" });
  assert.deepEqual(stored.businesses, ["estate"]);

  // Custom permissions replace the preset; "none" entries are dropped.
  const patched = await adminCall("user", { method: "PATCH", query: { id: made.body.user.id }, cookie: owner, body: { permissions: { grants: "edit", land: "view", people: "none" } } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.deepEqual(patched.body.user.permissions, { grants: "edit", land: "view" });
  assert.equal((await adminCall("user", { method: "PATCH", query: { id: made.body.user.id }, cookie: owner, body: { permissions: { land: "everything" } } })).status, 400);
  assert.equal((await adminCall("user", { method: "PATCH", query: { id: made.body.user.id }, cookie: owner, body: { preset: "nope" } })).status, 400);

  // The session says who they are and what they may do.
  const val = await H.signIn("val@example.com", "val-password-1");
  const session = await adminCall("session", { cookie: val });
  assert.equal(session.body.user.role, "member");
  assert.deepEqual(session.body.user.permissions, { grants: "edit", land: "view" });
  assert.equal(session.body.user.can, undefined);
  const ownerSession = await adminCall("session", { cookie: owner });
  assert.equal(ownerSession.body.user.role, "owner");
  assert.equal(ownerSession.body.user.permissions.people, "edit");
  // Members cannot manage the team.
  assert.equal((await adminCall("users", { cookie: val })).status, 403);
  assert.equal((await adminCall("activity", { cookie: val })).status, 403);
  assert.equal((await adminCall("security", { cookie: val })).status, 403);
  assert.equal((await adminCall("permissions", { cookie: val })).status, 200);

  // The list carries the Team screen's fields.
  const list = await adminCall("users", { cookie: owner });
  const row = list.body.users.find((u) => u.email === "val@example.com");
  for (const k of ["id", "name", "email", "role", "permissions", "active", "status", "mfaEnabled", "lastSignIn", "createdAt", "invitedAt", "inviteExpires", "inactiveDays", "flags"]) assert.ok(k in row, k);
  assert.equal(row.status, "active");
  assert.equal(row.mfaEnabled, false);
  assert.ok(row.lastSignIn);
  assert.equal(row.inactiveDays, 0);
  assert.deepEqual(row.flags, ["no-two-step"]);
  assert.equal(list.body.users[0].id, "owner");
  assert.ok(list.body.users[0].lastSignIn, "the env owner's sign-in is kept in a store doc");
  assert.ok((await store.getDoc("lastsignin:owner")).at);

  // Flags for someone who has never signed in, and someone away 90 days.
  const quiet = await adminCall("users", { method: "POST", cookie: owner, body: { name: "Quiet", email: "quiet@example.com", password: "quiet-password-1", preset: "orchards" } });
  const old = await store.get("users", made.body.user.id);
  await store.put("users", { ...old, lastSignIn: new Date(Date.now() - 100 * 86400000).toISOString() });
  const list2 = (await adminCall("users", { cookie: owner })).body.users;
  assert.deepEqual(list2.find((u) => u.id === quiet.body.user.id).flags, ["no-two-step", "never-signed-in"]);
  const away = list2.find((u) => u.id === made.body.user.id);
  assert.ok(away.inactiveDays >= 99);
  assert.ok(away.flags.includes("inactive-90-days"));
  await adminCall("user", { method: "PATCH", query: { id: quiet.body.user.id }, cookie: owner, body: { active: false } });
  const off = (await adminCall("users", { cookie: owner })).body.users.find((u) => u.id === quiet.body.user.id);
  assert.equal(off.status, "switched-off");
  assert.deepEqual(off.flags, []);

  // A second owner cannot remove their own owner role or switch themselves off.
  const second = await adminCall("users", { method: "POST", cookie: owner, body: { name: "Second Owner", email: "second@example.com", password: "second-password-1", role: "owner" } });
  assert.equal(second.body.user.role, "owner");
  const sec = await H.signIn("second@example.com", "second-password-1");
  assert.match((await adminCall("user", { method: "PATCH", query: { id: second.body.user.id }, cookie: sec, body: { role: "member" } })).body.error, /own owner role/);
  assert.equal((await adminCall("user", { method: "PATCH", query: { id: second.body.user.id }, cookie: sec, body: { active: false } })).status, 400);
  // The env owner cannot be edited from here.
  assert.equal((await adminCall("user", { method: "PATCH", query: { id: "owner" }, cookie: sec, body: { role: "member" } })).status, 400);
  // Another owner can make them a member.
  assert.equal((await adminCall("user", { method: "PATCH", query: { id: second.body.user.id }, cookie: owner, body: { role: "member", preset: "board" } })).body.user.role, "member");
});

test("a legacy manager keeps their areas and is saved with groups when edited", async () => {
  const owner = await H.signIn();
  await store.put("users", { id: "u_legacy1", email: "legacy@example.com", name: "Legacy", role: "manager", businesses: ["halecat"], passwordHash: auth.hashPassword("legacy-password-1"), active: true, sessionVersion: 0, createdAt: new Date().toISOString() });
  const legacy = await H.signIn("legacy@example.com", "legacy-password-1");
  const s = await adminCall("session", { cookie: legacy });
  assert.equal(s.body.user.role, "member");
  assert.deepEqual(s.body.user.permissions, { bookings: "edit" });
  assert.equal((await adminCall("records", { query: { kind: "booking" }, cookie: legacy })).status, 200);
  const saved = await adminCall("user", { method: "PATCH", query: { id: "u_legacy1" }, cookie: owner, body: { name: "Legacy Renamed" } });
  assert.equal(saved.body.user.role, "member");
  const stored = await store.get("users", "u_legacy1");
  assert.deepEqual(stored.permissions, { bookings: "edit" });
  assert.equal(stored.role, "member");
});

test("invited people cannot sign in until they accept", async () => {
  await H.signIn();
  await store.put("users", { id: "u_invited1", email: "invited@example.com", name: "Invited", role: "member", permissions: { shop: "edit" }, status: "invited", passwordHash: null, active: true, sessionVersion: 0, createdAt: new Date().toISOString(), invitedAt: new Date().toISOString() });
  const res = await adminCall("login", { method: "POST", body: { email: "invited@example.com", password: "" } });
  assert.equal(res.status, 401);
  // Even with a password somehow set, "invited" still blocks sign-in.
  await store.put("users", { ...(await store.get("users", "u_invited1")), passwordHash: auth.hashPassword("invited-password-1") });
  assert.equal((await adminCall("login", { method: "POST", body: { email: "invited@example.com", password: "invited-password-1" } })).status, 401);
});

test("two-step is required by default when the setting was never saved, and the owner can turn it off", async () => {
  const owner = await H.signIn();
  await store.setDoc("settings:security", null);
  assert.equal((await adminCall("security", { cookie: owner })).status, 403, "the owner must now set up two-step first");
  const login = await adminCall("login", { method: "POST", body: { email: "owner@example.com", password: "owner-password-1" } });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.mfaSetupRequired, true);
  assert.equal((await auth.securitySettings()).requireMfa, true);
  // Saved off, it stays off.
  await store.setDoc("settings:security", { requireMfa: false });
  const again = await H.signIn();
  assert.equal((await adminCall("security", { cookie: again })).body.requireMfa, false);
  const put = await adminCall("security", { method: "PUT", cookie: again, body: { requireMfa: false } });
  assert.equal(put.status, 200);
  assert.equal(put.body.requireMfa, false);
});

// --------------------------------------------------------------------------
// Admin records
// --------------------------------------------------------------------------

test("admin: booking, firewood and shop routes check their group, view against edit", async () => {
  const owner = await H.signIn();
  const halecat = await member(owner, { preset: "halecat" });
  const accountant = await member(owner, { preset: "accountant" });
  const booking = { customer: { name: "Guest One", email: "guest1@example.com" }, details: { arrival: "2027-06-04", departure: "2027-06-06", guests: 2 } };

  const made = await adminCall("records", { method: "POST", query: { kind: "booking" }, cookie: halecat.cookie, body: booking });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const id = made.body.record.id;
  assert.equal((await adminCall("records", { query: { kind: "firewood" }, cookie: halecat.cookie })).status, 403);
  assert.equal((await adminCall("settings", { query: { business: "halecat" }, cookie: halecat.cookie })).status, 200);
  assert.equal((await adminCall("settings", { query: { business: "orchards" }, cookie: halecat.cookie })).status, 403);

  // The accountant can read bookings but not change them.
  assert.equal((await adminCall("records", { query: { kind: "booking" }, cookie: accountant.cookie })).status, 200);
  assert.equal((await adminCall("record", { query: { kind: "booking", id }, cookie: accountant.cookie })).status, 200);
  assert.equal((await adminCall("records", { method: "POST", query: { kind: "booking" }, cookie: accountant.cookie, body: booking })).status, 403);
  assert.equal((await adminCall("record", { method: "PATCH", query: { kind: "booking", id }, cookie: accountant.cookie, body: { status: "confirmed" } })).status, 403);
  assert.equal((await adminCall("payment", { method: "POST", query: { kind: "booking", id }, cookie: accountant.cookie, body: { amount: 1000, method: "bank" } })).status, 403);
  assert.equal((await adminCall("note", { method: "POST", query: { kind: "booking", id }, cookie: accountant.cookie, body: { text: "hello" } })).status, 403);
  assert.equal((await adminCall("settings", { method: "PUT", query: { business: "halecat" }, cookie: accountant.cookie, body: {} })).status, 403);
  // Only owners delete.
  assert.equal((await adminCall("record", { method: "DELETE", query: { kind: "booking", id }, cookie: halecat.cookie })).status, 403);

  // Customers and exports are finance.
  assert.equal((await adminCall("customers", { cookie: halecat.cookie })).status, 403);
  assert.equal((await adminCall("export", { cookie: halecat.cookie })).status, 403);
  assert.equal((await adminCall("customers", { cookie: accountant.cookie })).status, 200);
  assert.equal((await adminCall("export", { query: { kind: "booking" }, cookie: accountant.cookie })).status, 200);
  const financeOnly = await member(owner, { permissions: { finance: "view" } });
  assert.equal((await adminCall("export", { query: { kind: "booking" }, cookie: financeOnly.cookie })).status, 403);

  // The overview shows only the businesses they can view, and takings to finance.
  const hs = await adminCall("summary", { cookie: halecat.cookie });
  assert.deepEqual(["halecat", "woodlands", "orchards"].filter((k) => k in hs.body), ["halecat"]);
  assert.equal(hs.body.takings, undefined);
  const as = await adminCall("summary", { cookie: accountant.cookie });
  assert.deepEqual(["halecat", "woodlands", "orchards"].filter((k) => k in as.body), ["halecat", "woodlands", "orchards"]);
  assert.ok(Array.isArray(as.body.takings));
});

// --------------------------------------------------------------------------
// Estate registers, documents, board pack and overview
// --------------------------------------------------------------------------

test("estate: view lists but cannot add; edit can; other groups are closed", async () => {
  const owner = await H.signIn();
  const maint = await member(owner, { preset: "maintenance" });
  const prop = await H.estate("item", { method: "POST", query: { reg: "properties" }, cookie: owner, body: { name: "Perm Cottage", kind: "dwelling" } });
  const pid = prop.body.record.id;

  assert.equal((await H.estate("list", { query: { reg: "properties" }, cookie: maint.cookie })).status, 200);
  assert.equal((await H.estate("item", { query: { reg: "properties", id: pid }, cookie: maint.cookie })).status, 200);
  const add = await H.estate("item", { method: "POST", query: { reg: "properties" }, cookie: maint.cookie, body: { name: "Nope", kind: "dwelling" } });
  assert.equal(add.status, 403);
  assert.equal((await H.estate("item", { method: "PATCH", query: { reg: "properties", id: pid }, cookie: maint.cookie, body: { name: "Renamed" } })).status, 403);
  assert.equal((await H.estate("archive", { method: "POST", query: { reg: "properties", id: pid }, cookie: maint.cookie, body: {} })).status, 403);
  assert.equal((await H.estate("import", { method: "POST", query: { reg: "properties" }, cookie: maint.cookie, body: { rows: [] } })).status, 403);

  const rep = await H.estate("item", { method: "POST", query: { reg: "repairs" }, cookie: maint.cookie, body: { property: pid, title: "Leaking gutter", category: "other", priority: "routine", reported: "2026-12-01", reportedHow: "phone", status: "open" } });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  assert.equal((await H.estate("item", { method: "DELETE", query: { reg: "repairs", id: rep.body.record.id }, cookie: maint.cookie })).status, 403);

  assert.equal((await H.estate("list", { query: { reg: "grants" }, cookie: maint.cookie })).status, 403);
  assert.equal((await H.estate("list", { query: { reg: "people" }, cookie: maint.cookie })).status, 403);
  // Module routes: GET needs view, POST edit.
  assert.equal((await H.estate("repairsboard", { cookie: maint.cookie })).status, 200);
  assert.equal((await H.estate("rentroll", { cookie: maint.cookie })).status, 200);
  assert.equal((await H.estate("mapdata", { cookie: maint.cookie })).status, 200);
  assert.equal((await H.estate("mapmove", { method: "POST", cookie: maint.cookie, body: { id: pid, lat: 54.25, lng: -2.85 } })).status, 403);
  assert.equal((await H.estate("grantincome", { cookie: maint.cookie })).status, 403);
  assert.equal((await H.estate("xeroconnect", { cookie: maint.cookie })).status, 403);

  // Meta lists only what they can view, and says where they can edit.
  const meta = await H.estate("meta", { cookie: maint.cookie });
  const regs = Object.fromEntries(meta.body.registers.map((r) => [r.name, r]));
  assert.ok(regs.properties && regs.repairs && regs.certificates);
  assert.equal(regs.grants, undefined);
  assert.equal(regs.people, undefined);
  assert.equal(regs.properties.canEdit, false);
  assert.equal(regs.repairs.canEdit, true);
  assert.ok(!meta.body.modules.includes("governance"));
  assert.ok(meta.body.modules.includes("repairs"));

  // A property page leaves out panels from registers they cannot view.
  const hr = await member(owner, { permissions: { lettings: "view" } });
  const ten = await H.estate("item", { method: "POST", query: { reg: "tenancies" }, cookie: owner, body: { property: pid, tenant: "A. Tenant", tenancyType: "ast", status: "current" } });
  const asOwner = await H.estate("item", { query: { reg: "tenancies", id: ten.body.record.id }, cookie: owner });
  assert.ok("receipts" in asOwner.body.related);
  const item = await H.estate("item", { query: { reg: "tenancies", id: ten.body.record.id }, cookie: hr.cookie });
  assert.equal(item.status, 200);
  assert.ok(!("receipts" in item.body.related), "rent received is finance");
  assert.ok("rent" in item.body.related);
});

test("documents: visible only with view on every linked record's group; upload needs edit", async () => {
  const owner = await H.signIn();
  const maint = await member(owner, { preset: "maintenance" });
  const prop = (await H.estate("item", { method: "POST", query: { reg: "properties" }, cookie: owner, body: { name: "Doc Perm Farm", kind: "farm" } })).body.record;
  const rep = (await H.estate("item", { method: "POST", query: { reg: "repairs" }, cookie: owner, body: { property: prop.id, title: "Barn roof", category: "other", priority: "routine", reported: "2026-12-01", reportedHow: "phone", status: "open" } })).body.record;
  const grant = (await H.estate("item", { method: "POST", query: { reg: "grants" }, cookie: owner, body: { title: "Perm Wood", status: "active", starts: "2025-01-01", ends: "2029-12-31" } })).body.record;

  const up = (cookie, tag, links) => H.estate("docupload", { method: "POST", cookie, body: { filename: `${tag}.pdf`, dataBase64: pdf(tag), links } });
  const both = await up(owner, "repair-quote", [`properties:${prop.id}`, `repairs:${rep.id}`]);
  assert.equal(both.status, 200, JSON.stringify(both.body));
  const mixed = await up(owner, "grant-map", [`properties:${prop.id}`, `grants:${grant.id}`]);
  assert.equal(mixed.status, 200, JSON.stringify(mixed.body));

  const lib = await H.estate("doclibrary", { cookie: maint.cookie });
  assert.equal(lib.status, 200);
  const ids = lib.body.documents.map((d) => d.id);
  assert.ok(ids.includes(both.body.record.id));
  assert.ok(!ids.includes(mixed.body.record.id), "a document also attached to a grant is hidden");
  assert.equal((await H.estate("docdownload", { query: { id: mixed.body.record.id }, cookie: maint.cookie })).status, 403);
  assert.equal((await H.estate("docdownload", { query: { id: both.body.record.id }, cookie: maint.cookie })).status, 200);
  const regList = await H.estate("list", { query: { reg: "docs" }, cookie: maint.cookie });
  assert.ok(!regList.body.records.some((d) => d.id === mixed.body.record.id));
  assert.equal((await H.estate("item", { query: { reg: "docs", id: mixed.body.record.id }, cookie: maint.cookie })).status, 403);
  const forProp = await H.estate("docsfor", { query: { reg: "properties", id: prop.id }, cookie: maint.cookie });
  assert.deepEqual(forProp.body.documents.map((d) => d.id), [both.body.record.id]);

  // Uploading to a repair (maintenance edit) works; to the property (view only) does not.
  assert.equal((await up(maint.cookie, "gutter-photo", [`repairs:${rep.id}`])).status, 200);
  assert.equal((await up(maint.cookie, "deeds", [`properties:${prop.id}`])).status, 403);
  // Editing a document attached to a property they can only view is refused.
  assert.equal((await H.estate("item", { method: "PATCH", query: { reg: "docs", id: both.body.record.id }, cookie: maint.cookie, body: { title: "Changed" } })).status, 403);
  // Someone with no estate group at all cannot open the library.
  const shop = await member(owner, { preset: "orchards" });
  assert.equal((await H.estate("doclibrary", { cookie: shop.cookie })).status, 403);
});

test("board pack and the estate overview show only groups the person can view", async () => {
  const owner = await H.signIn();
  const officer = await member(owner, { preset: "grants-officer" });
  const pack = await H.estate("boardpack", { cookie: officer.cookie });
  assert.equal(pack.status, 200, JSON.stringify(pack.body));
  const mods = Object.keys(pack.body.modules);
  assert.ok(mods.includes("grants") && mods.includes("governance") && mods.includes("compliance"));
  for (const m of ["properties", "people", "xero", "repairs"]) assert.ok(!mods.includes(m), m);
  assert.ok(pack.body.calendar.overdueItems.every((o) => !["properties", "people", "repairs"].includes(o.module)));

  const board = await member(owner, { preset: "board" });
  const bp = await H.estate("boardpack", { cookie: board.cookie });
  assert.ok("properties" in bp.body.modules);
  assert.ok(!("people" in bp.body.modules));

  const maint = await member(owner, { preset: "maintenance" });
  assert.equal((await H.estate("boardpack", { cookie: maint.cookie })).status, 403);
  const summary = await H.estate("summary", { cookie: maint.cookie });
  assert.equal(summary.status, 200);
  assert.ok("repairs" in summary.body);
  for (const m of ["grants", "governance", "people", "xero"]) assert.ok(!(m in summary.body), m);
  const cal = await H.estate("calendar", { cookie: maint.cookie });
  assert.ok(cal.body.items.every((o) => !["grants", "governance", "people", "xero"].includes(o.module)));
});
