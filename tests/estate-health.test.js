// node --test tests/estate-health.test.js
// Data health: the checks and the score, owners and targets, the weekly
// snapshot and the scorecard with its week-on-week change, the spreadsheets
// register, who may see what, and the backup check (backupcheck.js) against
// the local file store with Vercel Blob stubbed.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");

delete process.env.BLOB_READ_WRITE_TOKEN;
delete process.env.BACKUP_KEY;

const HE = require("../api/_lib/estate/health");
const E = require("../api/_lib/estate");
const Perm = require("../api/_lib/permissions");
const core = require("../api/_lib/estate/core");
const backup = require("../api/_lib/backup");
const BC = require("../api/_lib/backupcheck");
const { store } = require("../api/_lib/store");
const { today: todayFn } = require("../assets/js/stays");

// Until the lead adds "health" to index.js MODULES and the permission maps,
// put it in place here the same way, before the router is first loaded.
if (!E.MODULES.some((m) => m.name === "health")) {
  E.MODULES.push({ name: "health", ...HE });
  for (const reg of HE.registers) E.REGISTERS[reg.name] = { ...reg, area: reg.area || HE.area, module: "health" };
}
if (!Perm.REGISTER_GROUP.healthTargets) Perm.REGISTER_GROUP.healthTargets = "governance";
if (!Perm.REGISTER_GROUP.spreadsheets) Perm.REGISTER_GROUP.spreadsheets = "governance";
if (!Perm.MODULE_GROUP.health) Perm.MODULE_GROUP.health = "governance";
if (Perm.ROUTE_GROUP["POST backupverify"] === undefined) Perm.ROUTE_GROUP["POST backupverify"] = "owner";

const admin = require("../api/admin");

const today = todayFn();
const ago = (months) => core.addMonthsExact(today, -months);
const daysAgo = (n) => new Date(Date.parse(today) - n * 86400000).toISOString().slice(0, 10);

let owner;
test.before(async () => { owner = await H.signIn(); });
const api = (r, opts = {}) => H.estate(r, { ...opts, cookie: owner });

async function add(reg, body) {
  const res = await api("item", { method: "POST", query: { reg }, body });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.record;
}

let n = 0;
async function member(permissions) {
  n += 1;
  const email = `health${n}@example.com`;
  const res = await H.call(admin, { method: "POST", query: { r: "users" }, cookie: owner, body: { name: `Health ${n}`, email, password: "member-password-1", permissions } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return H.signIn(email, "member-password-1");
}

const SQUARE = JSON.stringify({ type: "Polygon", coordinates: [[[-2.87, 54.25], [-2.869, 54.25], [-2.869, 54.251], [-2.87, 54.251], [-2.87, 54.25]]] });

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test("weeks start on Monday; the score weighs each check by its share", () => {
  assert.equal(HE.weekOf("2026-12-23"), "2026-12-21"); // a Wednesday
  assert.equal(HE.weekOf("2026-12-21"), "2026-12-21");
  assert.equal(HE.weekOf("2026-12-27"), "2026-12-21"); // Sunday
  assert.equal(HE.weekOf("2027-01-01"), "2026-12-28");
  // Two checks: weight 4 with half missing, weight 2 all present: (2 + 2) / 6.
  assert.equal(HE.scoreOf([{ total: 10, weight: 4, points: 2 }, { total: 5, weight: 2, points: 2 }]), 67);
  // A check with nothing to look at is left out, not counted as perfect.
  assert.equal(HE.scoreOf([{ total: 0, weight: 4, points: 0 }, { total: 5, weight: 2, points: 1 }]), 50);
  assert.equal(HE.scoreOf([]), null);
  assert.equal(HE.targetState({ targetCount: 0, targetDate: "2026-01-01" }, 3, "2026-02-01"), "late");
  assert.equal(HE.targetState({ targetCount: 5, targetDate: "2026-01-01" }, 3, "2026-02-01"), "met");
  assert.equal(HE.targetState({ targetCount: 0 }, 1, "2026-02-01"), "no-date");
  assert.equal(HE.targetState({ targetCount: 0, targetDate: "2026-12-01" }, 1, "2026-02-01"), "on-track");
});

test("backup check: picks the newest nightly file and flags real shortfalls only", () => {
  const list = [
    { pathname: "backups/estate-2026-12-20.json", uploadedAt: "2026-12-20T02:00:00Z" },
    { pathname: "backups/estate-2026-12-22-before-restore-1.json", uploadedAt: "2026-12-22T09:00:00Z" },
    { pathname: "backups/estate-2026-12-21.json", uploadedAt: "2026-12-21T02:00:00Z" },
  ];
  assert.equal(BC.pickLatest(list).pathname, "backups/estate-2026-12-21.json");
  assert.equal(BC.pickLatest([]), null);
  const c = (o) => ({ collections: o, records: Object.values(o).reduce((a, b) => a + b, 0) });
  // A few records added since the backup: a difference, not a problem.
  let r = BC.compare(c({ "reg:properties": 95, users: 4 }), c({ "reg:properties": 97, users: 4 }));
  assert.deepEqual(r.differences, [{ collection: "reg:properties", backup: 95, live: 97, diff: 2 }]);
  assert.deepEqual(r.problems, []);
  // A collection missing from the backup is.
  r = BC.compare(c({ users: 4 }), c({ users: 4, "reg:tenancies": 84 }));
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /not in the backup/);
  // An empty backup of a full database.
  r = BC.compare(c({}), c({ users: 4 }));
  assert.match(r.problems[0], /no records/);
});

// ---------------------------------------------------------------------------
// The checks against seeded records
// ---------------------------------------------------------------------------

const ids = {};

test("seed an invented estate", async () => {
  ids.oak = (await add("properties", { name: "Oak Cottage", kind: "dwelling", heating: "oil", lat: 54.25, lng: -2.87 })).id;
  ids.ash = (await add("properties", { name: "Ash Cottage", kind: "dwelling" })).id; // no pin, heating unknown so gas assumed
  ids.unit = (await add("properties", { name: "Unit 3 Moss Howe", kind: "commercial", lat: 54.26, lng: -2.86 })).id;
  ids.t1 = (await add("tenancies", { property: ids.oak, tenant: "A. Tester", tenancyType: "ast", status: "current", startDate: ago(14), rent: 1200000, rentFrequency: "monthly", rentTrackedFrom: ago(3), depositAmount: 100000 })).id;
  ids.t2 = (await add("tenancies", { property: ids.ash, tenant: "B. Sample", tenancyType: "ast", status: "current", toConfirm: true })).id;
  ids.t3 = (await add("tenancies", { property: ids.unit, tenant: "Example Joinery Ltd", tenancyType: "business-1954-out", status: "current", startDate: ago(13), rent: 600000, rentFrequency: "monthly", rentTrackedFrom: ago(4) })).id;
  await add("rentReceipts", { tenancy: ids.t1, date: daysAgo(10), amount: 100000 });
  await add("certificates", { property: ids.oak, certType: "eicr", issued: ago(12) });
  await add("certificates", { property: ids.oak, tenancy: ids.t1, certType: "deposit", issued: ago(13) });
  ids.l1 = (await add("parcels", { name: "Low Meadow", hectaresStated: 5, tenancy: ids.t1, geometry: SQUARE })).id;
  ids.l2 = (await add("parcels", { name: "Moss Field", hectaresStated: 10 })).id;
  ids.rep = (await add("repairs", { property: ids.ash, title: "Leaking gutter", priority: "routine", reported: daysAgo(60), status: "open" })).id;
});

test("GET health: counts, workings and the records behind each check", async () => {
  const res = await api("health");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const h = res.body;
  const by = Object.fromEntries(h.checks.map((c) => [c.key, c]));
  const keys = (c) => c.items.map((i) => i.id).sort();

  assert.equal(by["tenancy-start"].count, 1);
  assert.equal(by["tenancy-start"].total, 3);
  assert.deepEqual(keys(by["tenancy-start"]), [ids.t2]);
  assert.deepEqual(keys(by["tenancy-rent"]), [ids.t2]);
  // Gas comes from compliance: oil-heated Oak Cottage does not need it.
  assert.deepEqual(keys(by.gas), [ids.ash]);
  assert.equal(by.gas.total, 3);
  assert.deepEqual(keys(by.eicr), [ids.ash, ids.unit].sort());
  assert.deepEqual(keys(by["tenancy-deposit"]), [ids.t2]);
  assert.equal(by["tenancy-deposit"].total, 2);
  // The joinery has had no receipts since recording began four months ago.
  assert.deepEqual(keys(by["rent-receipts"]), [ids.t3]);
  assert.equal(by["rent-receipts"].total, 2);
  assert.equal(by["rent-tracking"].count, 0);
  // Land by hectares: 10 of 15 ha held by nobody.
  assert.deepEqual(keys(by["land-holding"]), [ids.l2]);
  assert.equal(by["land-holding"].measure, "hectares");
  assert.equal(by["land-holding"].hectares, 10);
  assert.ok(by["land-holding"].totalHectares > 10);
  assert.equal(by["land-holding"].ratio, Math.round((10 / by["land-holding"].totalHectares) * 100) / 100);
  assert.deepEqual(keys(by["parcel-boundary"]), [ids.l2]);
  assert.deepEqual(keys(by["property-location"]), [ids.ash]);
  assert.deepEqual(keys(by["confirm-tenancies"]), [ids.t2]);
  // Confirm checks for registers with nothing in them are left out.
  assert.equal(by["confirm-grants"], undefined);
  for (const c of h.checks) for (const i of c.items) assert.ok(i.reg && i.id && i.title, JSON.stringify(i));

  // The score follows the stated formula from the checks returned.
  const counted = h.checks.filter((c) => c.total);
  const got = counted.reduce((s, c) => s + c.weight * (1 - (c.measure === "hectares" ? 10 / c.totalHectares : c.count / c.total)), 0);
  const possible = counted.reduce((s, c) => s + c.weight, 0);
  assert.equal(h.score, Math.round((100 * got) / possible));
  assert.ok(h.score > 0 && h.score < 100);
  assert.equal(h.weights, possible);
  const lost = h.checks.reduce((s, c) => s + c.lost, 0);
  assert.ok(Math.abs(100 - h.score - lost) <= 1.5, `${lost} points lost against a score of ${h.score}`);
  assert.equal(h.backup.configured, false);
  assert.ok(h.backup.missing.includes("BACKUP_KEY"));
});

test("health targets: an owner, a count and a date per check", async () => {
  const bad = await api("item", { method: "POST", query: { reg: "healthTargets" }, body: { check: "gas", targetDate: ago(1) } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /owner/);
  const wrong = await api("item", { method: "POST", query: { reg: "healthTargets" }, body: { check: "not-a-check", owner: "Kate" } });
  assert.equal(wrong.status, 400);
  const kate = await add("people", { name: "Kate Example", role: "Lettings" });
  await add("healthTargets", { check: "gas", ownerPerson: kate.id, targetDate: ago(1), targetCount: 0 });
  await add("healthTargets", { check: "parcel-boundary", owner: "Laura", targetDate: core.addMonthsExact(today, 3), targetCount: 0 });
  const h = (await api("health")).body;
  const by = Object.fromEntries(h.checks.map((c) => [c.key, c]));
  assert.equal(by.gas.target.owner, "Kate Example");
  assert.equal(by.gas.target.state, "late");
  assert.equal(by["parcel-boundary"].target.owner, "Laura");
  assert.equal(by["parcel-boundary"].target.state, "on-track");
  assert.equal(by.eicr.target, null);
});

test("scorecard: four numbers, the lists behind them and the change on last week", async () => {
  const lastWeek = HE.weekOf(daysAgo(7));
  await store.setDoc(HE.HISTORY_KEY, { weeks: [{ week: lastWeek, at: new Date().toISOString(), score: 50, checks: {}, scorecard: { arrears: 0, arrearsCount: 0, complianceOverdue: 1, repairsOverdue: 3 } }] });
  const res = await api("scorecard");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const s = res.body;
  assert.equal(s.comparedWith, lastWeek);
  const by = Object.fromEntries(s.numbers.map((x) => [x.key, x]));

  const roll = (await api("rentroll")).body;
  assert.ok(roll.totals.arrears > 0);
  assert.equal(by.arrears.value, roll.totals.arrears);
  assert.equal(by.arrears.change, roll.totals.arrears);
  assert.equal(by.arrears.count, roll.rows.filter((r) => r.arrears > 0).length);
  assert.ok(by.arrears.items.some((i) => i.id === ids.t3));

  assert.ok(by.compliance.value >= 4, JSON.stringify(by.compliance.items)); // Ash gas, EICR, deposit; the unit's EICR, fire risk, asbestos...
  assert.equal(by.compliance.change, by.compliance.value - 1);
  assert.equal(new Set(by.compliance.items.map((i) => `${i.reg}:${i.id}:${i.title}`)).size, by.compliance.items.length);

  assert.equal(by.repairs.value, 1);
  assert.equal(by.repairs.items[0].id, ids.rep);
  assert.match(by.repairs.items[0].detail, /Complete was due/);
  assert.equal(by.repairs.change, -2);

  const h = (await api("health")).body;
  assert.equal(by.health.value, h.score);
  assert.equal(by.health.change, h.score - 50);
  for (const x of s.numbers) assert.ok(x.link.startsWith("#/"));
});

test("snapshots: one per week, kept for the trend", async () => {
  const first = await api("healthsnapshot", { method: "POST" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.snapshot.week, HE.weekOf(today));
  assert.equal(first.body.snapshot.scorecard.repairsOverdue, 1);
  assert.equal(first.body.snapshot.checks.gas, 1);
  await api("healthsnapshot", { method: "POST" });
  const weeks = await HE.readHistory();
  assert.equal(weeks.length, 2);
  assert.equal(weeks.filter((w) => w.week === HE.weekOf(today)).length, 1);
  const h = (await api("health")).body;
  assert.equal(h.history.length, 2);
  assert.equal(h.history[0].score, 50);
  // This week's snapshot does not become "last week".
  assert.equal((await api("scorecard")).body.comparedWith, HE.weekOf(daysAgo(7)));
});

test("spreadsheets register: status, retirement date and the scorecard footer", async () => {
  const bad = await api("item", { method: "POST", query: { reg: "spreadsheets" }, body: { name: "Old rent roll.xlsx", status: "retired" } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /retired/);
  const badLink = await api("item", { method: "POST", query: { reg: "spreadsheets" }, body: { name: "X.xlsx", replacedByLink: "javascript:alert(1)" } });
  assert.equal(badLink.status, 400);
  await add("spreadsheets", { name: "Old rent roll.xlsx", status: "retired", retiredOn: ago(1), replacedBy: "Rent roll", replacedByLink: "#/rentroll" });
  await add("spreadsheets", { name: "Gas certs.xlsx", status: "parallel-run", parallelFrom: ago(5), replacedBy: "Compliance gaps" });
  const cert = await add("spreadsheets", { name: "Repairs log.xlsx" });
  assert.equal(cert.status, null); // no status saved reads as in use
  const item = (await api("item", { query: { reg: "spreadsheets", id: cert.id } })).body.record;
  assert.ok(item._warnings.some((w) => /No screen/.test(w)));
  const list = (await api("list", { query: { reg: "spreadsheets" } })).body.records;
  const gas = list.find((r) => r.name === "Gas certs.xlsx");
  assert.ok(gas._warnings.some((w) => /parallel run since/.test(w)));
  const s = (await api("scorecard")).body;
  assert.deepEqual(s.spreadsheets, { total: 3, inUse: 1, parallel: 1, retired: 1 });
});

test("overview summary and digest lines carry the scorecard without the lists", async () => {
  const sum = (await api("summary")).body;
  assert.ok(sum.health, JSON.stringify(Object.keys(sum)));
  assert.equal(sum.health.numbers.length, 4);
  for (const x of sum.health.numbers) assert.equal(x.items, undefined);
  assert.ok(sum.health.trend.length >= 1);
  assert.equal(sum.health.backup.configured, false);
  const lines = await HE.digest(E.context());
  assert.equal(lines[0], "Weekly scorecard");
  assert.ok(lines.some((l) => /Rent arrears: £[\d,.]+ across \d+ tenanc(y|ies), up £/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /Spreadsheets: 1 in use, 1 in parallel run, 1 retired/.test(l)));
});

test("access: governance sees the health pages, only the owner checks backups", async () => {
  const board = await member({ governance: "view" });
  assert.equal((await H.estate("scorecard", { cookie: board })).status, 200);
  assert.equal((await H.estate("health", { cookie: board })).status, 200);
  assert.equal((await H.estate("healthsnapshot", { method: "POST", cookie: board })).status, 403);
  assert.equal((await H.estate("backupverify", { method: "POST", cookie: board })).status, 403);
  const editor = await member({ governance: "edit" });
  assert.equal((await H.estate("healthsnapshot", { method: "POST", cookie: editor })).status, 200);
  assert.equal((await H.estate("backupverify", { method: "POST", cookie: editor })).status, 403);
  const lettings = await member({ lettings: "edit" });
  assert.equal((await H.estate("scorecard", { cookie: lettings })).status, 403);
  assert.equal((await H.estate("list", { query: { reg: "spreadsheets" }, cookie: lettings })).status, 403);
});

// ---------------------------------------------------------------------------
// Backup check
// ---------------------------------------------------------------------------

test("backupverify without Blob or BACKUP_KEY says it is not set up and stores nothing", async () => {
  const res = await api("backupverify", { method: "POST" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.configured, false);
  assert.equal(res.body.ok, false);
  assert.ok(res.body.missing.includes("BLOB_READ_WRITE_TOKEN"));
  assert.equal(await BC.latest(), null);
});

// Vercel Blob stood in for by a fetch stub that serves one encrypted file.
function stubBlob(files) {
  const real = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://blob.vercel-storage.com?")) {
      return new Response(JSON.stringify({ blobs: files.map((f) => ({ pathname: f.pathname, url: f.url, downloadUrl: f.url, uploadedAt: f.uploadedAt, size: f.body.length })), hasMore: false }), { status: 200 });
    }
    const f = files.find((x) => x.url === u);
    if (f) return new Response(f.body, { status: 200 });
    return new Response("not found", { status: 404 });
  };
  return () => { global.fetch = real; };
}

test("backupverify opens the latest backup, compares counts and keeps the result", async (t) => {
  process.env.BLOB_READ_WRITE_TOKEN = "test-token";
  process.env.BACKUP_KEY = "a-test-backup-key-0123456789";
  t.after(() => { delete process.env.BLOB_READ_WRITE_TOKEN; delete process.env.BACKUP_KEY; });
  const snap = await backup.snapshot();
  const body = JSON.stringify(backup.encrypt(snap));
  const now = new Date();
  const files = [
    { pathname: `backups/estate-${today}.json`, url: "https://example.public.blob.vercel-storage.com/backups/latest.json", uploadedAt: now.toISOString(), body },
    { pathname: "backups/estate-2020-01-01.json", url: "https://example.public.blob.vercel-storage.com/backups/old.json", uploadedAt: "2020-01-01T02:00:00Z", body: "{}" },
  ];
  const restore = stubBlob(files);
  t.after(restore);

  const res = await api("backupverify", { method: "POST" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const r = res.body;
  assert.equal(r.configured, true);
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.equal(r.backup.pathname, `backups/estate-${today}.json`);
  assert.ok(r.counts.backup.collections["reg:tenancies"] >= 3);
  assert.equal(r.counts.backup.collections["reg:tenancies"], r.counts.live.collections["reg:tenancies"]);
  // Only the activity log and users may have moved since; no problems.
  assert.deepEqual(r.problems, []);
  const kept = await BC.latest();
  assert.equal(kept.ok, true);
  assert.equal(kept.at, r.at);
  const h = (await api("health")).body;
  assert.equal(h.backup.configured, true);
  assert.equal(h.backup.last.ok, true);
  assert.equal((await api("summary")).body.health.backup.ok, true);

  // Twenty records written after the backup: the check notices.
  for (let i = 0; i < 20; i++) await store.put("reg:spreadsheets", { id: `SS-EXTRA${i}`, reg: "spreadsheets", name: `Extra ${i}.xlsx`, archived: false, notes: [], history: [] });
  const short = await BC.verify();
  assert.equal(short.ok, false);
  assert.ok(short.problems.some((p) => /reg:spreadsheets/.test(p)), JSON.stringify(short.problems));
  assert.ok(short.differences.some((d) => d.collection === "reg:spreadsheets" && d.diff >= 20));

  // The wrong key: the backup cannot be opened, and the result says so.
  process.env.BACKUP_KEY = "a-different-key-0123456789";
  const wrong = await BC.verify();
  assert.equal(wrong.ok, false);
  assert.match(wrong.problems.join(" "), /could not be opened/i);
  assert.ok(!JSON.stringify(wrong).includes("a-different-key"));
  process.env.BACKUP_KEY = "a-test-backup-key-0123456789";

  // A stale backup: the nightly job has stopped.
  files[0].uploadedAt = new Date(now.getTime() - 5 * 86400000).toISOString();
  const stale = await BC.verify({ now });
  assert.ok(stale.problems.some((p) => /5 days old/.test(p)), JSON.stringify(stale.problems));
});

test("backupcheck takes stubbed helpers too, for callers outside the router", async () => {
  const memory = {};
  const fake = {
    backup: {
      isBlobConfigured: () => true,
      listBackups: async () => [{ pathname: "backups/estate-2026-12-22.json", uploadedAt: "2026-12-22T02:00:00Z", size: 10 }],
      loadFromBlob: async () => ({ version: 1, takenAt: "2026-12-22T02:00:00Z", kind: "file", collections: { users: { a: {}, b: {} } }, docs: {}, logs: {} }),
    },
    store: {
      dump: async () => ({ version: 1, collections: { users: { a: {}, b: {}, c: {} } }, docs: {}, logs: {} }),
      setDoc: async (k, v) => { memory[k] = v; },
      getDoc: async (k) => memory[k] || null,
    },
  };
  const r = await BC.verify({ ...fake, now: new Date("2026-12-22T12:00:00Z") });
  assert.equal(r.ok, true);
  assert.deepEqual(r.differences, [{ collection: "users", backup: 2, live: 3, diff: 1 }]);
  assert.equal((await BC.latest(fake)).ok, true);
  // A file that is not an estate backup fails the same shape check as a restore.
  fake.backup.loadFromBlob = async () => ({ hello: "world" });
  const bad = await BC.verify({ ...fake, now: new Date("2026-12-22T12:00:00Z") });
  assert.equal(bad.ok, false);
  assert.match(bad.problems[0], /not an estate backup/);
});
