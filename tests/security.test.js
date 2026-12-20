// Two-step sign-in, password reset links, and backups.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");

const totp = require("../api/_lib/totp");
const auth = require("../api/_lib/auth");
const backup = require("../api/_lib/backup");
const { store, counts } = require("../api/_lib/store");
const admin = require("../api/admin");

// Time stands still in these tests unless a test moves it, so codes do not
// cross a 30 second step half way through. It starts in the middle of a step.
const realNow = Date.now;
let clock = Math.floor(realNow() / 30000) * 30000 + 15000;
Date.now = () => clock;
function advance(seconds) {
  clock += seconds * 1000;
}

// One stand-in for every outside service: Resend, Vercel Blob, Upstash Redis.
const sent = [];
let fetchHandler = null;
global.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url === "https://api.resend.com/emails") {
    sent.push(JSON.parse(opts.body));
    return reply(200, { id: "e1" });
  }
  if (fetchHandler) return fetchHandler(url, opts);
  throw new Error(`Unexpected fetch ${url}`);
};
function reply(status, body) {
  return { ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

function adminCall(r, { method = "GET", query = {}, body, cookie, headers } = {}) {
  return H.call(admin, { method, query: { r, ...query }, body, cookie, headers });
}
function cookieOf(res) {
  return res.headers["set-cookie"] ? String(res.headers["set-cookie"]).split(";")[0] : null;
}

// ---------------------------------------------------------------------------
// TOTP
// ---------------------------------------------------------------------------

test("TOTP matches the RFC 6238 SHA-1 test vectors", () => {
  const key = Buffer.from("12345678901234567890");
  const vectors = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ];
  for (const [t, want] of vectors) assert.equal(totp.hotp(key, Math.floor(t / 30), 8), want, `T=${t}`);
  // The same through base32, as an app would hold it, with six digits.
  const secret = totp.base32Encode(key);
  assert.equal(secret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.equal(totp.codeAt(secret, 59000), "287082");
  assert.deepEqual(totp.base32Decode(totp.groupSecret(secret)), key);
});

test("TOTP accepts one step either side and no more", () => {
  const secret = totp.newSecret();
  const t = 1700000015000;
  const step = totp.stepAt(t);
  assert.equal(totp.verify(secret, totp.codeAt(secret, t), t), step);
  assert.equal(totp.verify(secret, totp.codeAt(secret, t - 30000), t), step - 1);
  assert.equal(totp.verify(secret, totp.codeAt(secret, t + 30000), t), step + 1);
  assert.equal(totp.verify(secret, totp.codeAt(secret, t + 90000), t), null);
  assert.equal(totp.verify(secret, "12345", t), null);
  assert.match(totp.otpauthUri(secret, "a@example.com"), /^otpauth:\/\/totp\/Witherslack%20Hall%20Estate%3Aa%40example\.com\?secret=[A-Z2-7]+&issuer=/);
});

// ---------------------------------------------------------------------------
// Two-step sign-in through the admin API
// ---------------------------------------------------------------------------

let ownerCookie;
let secret;
let recovery;

test("a manager turns on two-step and then signs in with a code", async () => {
  ownerCookie = await H.signIn();
  const add = await adminCall("users", { method: "POST", cookie: ownerCookie, body: { name: "Test Manager", email: "manager@example.com", password: "manager-pass-1", businesses: ["estate"] } });
  assert.equal(add.status, 200);

  let res = await adminCall("login", { method: "POST", body: { email: "manager@example.com", password: "manager-pass-1" } });
  assert.equal(res.body.user.mfaOn, false);
  let cookie = cookieOf(res);

  const begin = await adminCall("mfabegin", { method: "POST", cookie });
  assert.equal(begin.status, 200);
  secret = begin.body.secret;
  assert.match(begin.body.grouped, /^[A-Z2-7]{4}( [A-Z2-7]{4})+$/);
  const wrong = await adminCall("mfaenable", { method: "POST", cookie, body: { code: "000000" === totp.codeAt(secret, clock) ? "111111" : "000000" } });
  assert.equal(wrong.status, 400);
  const on = await adminCall("mfaenable", { method: "POST", cookie, body: { code: totp.codeAt(secret, clock - 30000) } });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  recovery = on.body.recoveryCodes;
  assert.equal(recovery.length, 8);
  // Only hashes are kept.
  const stored = (await store.list("users")).find((u) => u.email === "manager@example.com");
  assert.equal(stored.mfa.recovery.length, 8);
  assert.ok(!JSON.stringify(stored).includes(recovery[0]));
  assert.equal((await adminCall("users", { cookie: ownerCookie })).body.users.find((u) => u.email === "manager@example.com").mfaOn, true);
  assert.ok(!JSON.stringify((await adminCall("users", { cookie: ownerCookie })).body).includes(secret));

  // The password alone now earns a ticket, not a session.
  res = await adminCall("login", { method: "POST", body: { email: "manager@example.com", password: "manager-pass-1" } });
  assert.equal(res.body.mfa, true);
  assert.ok(res.body.ticket);
  assert.equal(res.headers["set-cookie"], undefined);
  const ticket = res.body.ticket;

  // A ticket is not a session cookie.
  const forged = await adminCall("summary", { cookie: `estate_admin=${encodeURIComponent(ticket)}` });
  assert.equal(forged.status, 401);

  const bad = await adminCall("mfa", { method: "POST", body: { ticket, code: "12345x" } });
  assert.equal(bad.status, 400);
  const good = await adminCall("mfa", { method: "POST", body: { ticket, code: totp.codeAt(secret, clock) } });
  assert.equal(good.status, 200, JSON.stringify(good.body));
  cookie = cookieOf(good);
  assert.ok(cookie);
  const session = await adminCall("session", { cookie });
  assert.equal(session.body.user.email, "manager@example.com");
  assert.equal(session.body.user.mfaOn, true);
  assert.equal(session.body.user.mfa, undefined);

  // The same code cannot be used twice.
  const again = await adminCall("login", { method: "POST", body: { email: "manager@example.com", password: "manager-pass-1" } });
  const replay = await adminCall("mfa", { method: "POST", body: { ticket: again.body.ticket, code: totp.codeAt(secret, clock) } });
  assert.equal(replay.status, 400);
  await auth.clearMfaFails(stored.id);
});

test("a sign-in ticket lasts five minutes", async () => {
  const res = await adminCall("login", { method: "POST", body: { email: "manager@example.com", password: "manager-pass-1" } });
  advance(301);
  const late = await adminCall("mfa", { method: "POST", body: { ticket: res.body.ticket, code: totp.codeAt(secret, clock) } });
  assert.equal(late.status, 401);
});

test("a recovery code works once", async () => {
  const login = () => adminCall("login", { method: "POST", body: { email: "manager@example.com", password: "manager-pass-1" } });
  const first = await adminCall("mfa", { method: "POST", body: { ticket: (await login()).body.ticket, code: recovery[0].toUpperCase() } });
  assert.equal(first.status, 200);
  const second = await adminCall("mfa", { method: "POST", body: { ticket: (await login()).body.ticket, code: recovery[0] } });
  assert.equal(second.status, 400);
  const status = await adminCall("mfastatus", { cookie: cookieOf(first) });
  assert.equal(status.body.recoveryLeft, 7);
  await auth.clearMfaFails((await auth.findUserByEmail("manager@example.com")).id);
});

test("wrong codes lock code entry for that person", async () => {
  const { ticket } = (await adminCall("login", { method: "POST", body: { email: "manager@example.com", password: "manager-pass-1" } })).body;
  const wrongCode = totp.codeAt(secret, clock + 600000);
  for (let i = 0; i < 5; i++) assert.equal((await adminCall("mfa", { method: "POST", body: { ticket, code: wrongCode } })).status, 400);
  advance(30);
  const locked = await adminCall("mfa", { method: "POST", body: { ticket, code: totp.codeAt(secret, clock) } });
  assert.equal(locked.status, 429);
  advance(15 * 60);
  const { ticket: t2 } = (await adminCall("login", { method: "POST", body: { email: "manager@example.com", password: "manager-pass-1" } })).body;
  assert.equal((await adminCall("mfa", { method: "POST", body: { ticket: t2, code: totp.codeAt(secret, clock) } })).status, 200);
});

test("turning two-step off needs the current code; the owner can reset it", async () => {
  advance(30);
  const { ticket } = (await adminCall("login", { method: "POST", body: { email: "manager@example.com", password: "manager-pass-1" } })).body;
  const cookie = cookieOf(await adminCall("mfa", { method: "POST", body: { ticket, code: totp.codeAt(secret, clock) } }));
  assert.equal((await adminCall("mfadisable", { method: "POST", cookie, body: { code: "999999" === totp.codeAt(secret, clock) ? "888888" : "999999" } })).status, 400);
  const off = await adminCall("mfadisable", { method: "POST", cookie, body: { code: totp.codeAt(secret, clock + 30000) } });
  assert.equal(off.status, 200);
  assert.equal(off.body.user.mfaOn, false);

  // Owner reset: turn it on again, then the owner clears it and signs them out.
  const b = await adminCall("mfabegin", { method: "POST", cookie });
  await adminCall("mfaenable", { method: "POST", cookie, body: { code: totp.codeAt(b.body.secret, clock) } });
  const id = (await auth.findUserByEmail("manager@example.com")).id;
  assert.equal((await adminCall("mfareset", { method: "POST", query: { id }, cookie })).status, 403);
  const reset = await adminCall("mfareset", { method: "POST", query: { id }, cookie: ownerCookie });
  assert.equal(reset.status, 200);
  assert.equal((await adminCall("summary", { cookie })).status, 401);
  const login = await adminCall("login", { method: "POST", body: { email: "manager@example.com", password: "manager-pass-1" } });
  assert.equal(login.body.mfa, undefined);
  assert.equal(login.body.user.mfaOn, false);
});

test("require two-step for everyone holds people on the set-up screen", async () => {
  // The owner must have it first.
  const early = await adminCall("security", { method: "PUT", cookie: ownerCookie, body: { requireMfa: true } });
  assert.equal(early.status, 400);
  const begin = await adminCall("mfabegin", { method: "POST", cookie: ownerCookie });
  const ownerSecret = begin.body.secret;
  assert.equal((await adminCall("mfaenable", { method: "POST", cookie: ownerCookie, body: { code: totp.codeAt(ownerSecret, clock) } })).status, 200);
  // The env owner has no user record, so the secret is in its own doc.
  assert.equal((await store.getDoc("mfa:owner")).secret, ownerSecret);
  const on = await adminCall("security", { method: "PUT", cookie: ownerCookie, body: { requireMfa: true } });
  assert.equal(on.status, 200);
  assert.equal(on.body.requireMfa, true);

  const login = await adminCall("login", { method: "POST", body: { email: "manager@example.com", password: "manager-pass-1" } });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.mfaSetupRequired, true);
  const cookie = cookieOf(login);
  assert.equal((await adminCall("summary", { cookie })).status, 403);
  assert.equal((await adminCall("mfastatus", { cookie })).status, 403);
  assert.equal((await H.estate("meta", { cookie })).status, 401);
  assert.equal((await adminCall("session", { cookie })).body.user.mfaSetupRequired, true);

  const b = await adminCall("mfabegin", { method: "POST", cookie });
  assert.equal(b.status, 200);
  assert.equal((await adminCall("mfaenable", { method: "POST", cookie, body: { code: totp.codeAt(b.body.secret, clock) } })).status, 200);
  assert.equal((await adminCall("summary", { cookie })).status, 200);
  assert.equal((await H.estate("meta", { cookie })).status, 200);

  // While it is required, nobody can turn their own off.
  advance(30);
  assert.equal((await adminCall("mfadisable", { method: "POST", cookie, body: { code: totp.codeAt(b.body.secret, clock) } })).status, 400);

  // The env owner now signs in with a code too.
  const ownerLogin = await adminCall("login", { method: "POST", body: { email: "owner@example.com", password: "owner-password-1" } });
  assert.equal(ownerLogin.body.mfa, true);
  const done = await adminCall("mfa", { method: "POST", body: { ticket: ownerLogin.body.ticket, code: totp.codeAt(ownerSecret, clock) } });
  assert.equal(done.status, 200);
  ownerCookie = cookieOf(done);

  assert.equal((await adminCall("security", { method: "PUT", cookie: ownerCookie, body: { requireMfa: false } })).body.requireMfa, false);
});

// ---------------------------------------------------------------------------
// Password reset by email
// ---------------------------------------------------------------------------

test("a reset link is emailed, works once, and the answer never says who exists", async () => {
  process.env.RESEND_API_KEY = "test-key";
  process.env.ESTATE_FROM_EMAIL = "Estate <office@example.com>";
  sent.length = 0;
  const known = await adminCall("resetrequest", { method: "POST", body: { email: "Manager@Example.com" } });
  const unknown = await adminCall("resetrequest", { method: "POST", body: { email: "nobody@example.com" } });
  const owner = await adminCall("resetrequest", { method: "POST", body: { email: "owner@example.com" } });
  assert.deepEqual(known.body, unknown.body);
  assert.deepEqual(owner.body, unknown.body);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "manager@example.com");
  assert.equal(sent[0].from, "Estate <office@example.com>");
  const token = sent[0].text.match(/\/admin\/#\/reset\/([A-Za-z0-9_-]+)/)[1];
  // Only a hash of the token is stored.
  assert.ok(!JSON.stringify(await store.getDoc("password-resets")).includes(token));

  assert.equal((await adminCall("resetpassword", { method: "POST", body: { token, password: "short" } })).status, 400);
  const ok = await adminCall("resetpassword", { method: "POST", body: { token, password: "a-new-password-2" } });
  assert.equal(ok.status, 200);
  const twice = await adminCall("resetpassword", { method: "POST", body: { token, password: "another-password-3" } });
  assert.equal(twice.status, 400);
  assert.equal((await adminCall("login", { method: "POST", body: { email: "manager@example.com", password: "manager-pass-1" } })).status, 401);
  const login = await adminCall("login", { method: "POST", body: { email: "manager@example.com", password: "a-new-password-2" } });
  assert.equal(login.status, 200);
  assert.equal(login.body.mfa, true);
  const log = await store.readLog("activity", 20);
  assert.ok(log.some((e) => e.action === "set a new password from an email link"));
});

test("a reset link expires after 30 minutes", async () => {
  sent.length = 0;
  await adminCall("resetrequest", { method: "POST", body: { email: "manager@example.com" } });
  const token = sent[0].text.match(/\/admin\/#\/reset\/([A-Za-z0-9_-]+)/)[1];
  advance(31 * 60);
  assert.equal((await adminCall("resetpassword", { method: "POST", body: { token, password: "too-late-password" } })).status, 400);
  delete process.env.RESEND_API_KEY;
});

// ---------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------

test("dump and restore round trip on the file store", async () => {
  await store.put("testthings", { id: "a", n: 1 });
  await store.setDoc("test-doc", { hello: "there" });
  await store.log("test-log", { at: "x" }, 10);
  const snap = await store.dump();
  assert.equal(snap.version, 1);
  assert.equal(snap.kind, "file");
  assert.deepEqual(snap.collections.testthings, { a: { id: "a", n: 1 } });

  await store.put("testthings", { id: "b", n: 2 });
  await store.put("other", { id: "z" });
  await store.restore(JSON.parse(JSON.stringify(snap)));
  assert.deepEqual((await store.list("testthings")).map((r) => r.id), ["a"]);
  assert.deepEqual(await store.list("other"), []);
  assert.deepEqual(await store.getDoc("test-doc"), { hello: "there" });
  assert.deepEqual(await store.readLog("test-log", 5), [{ at: "x" }]);
  assert.deepEqual(await store.dump().then((d) => d.collections), snap.collections);

  await assert.rejects(store.restore({ version: 2 }), /not an estate backup/);
});

test("encryption round trip, wrong key and tampering are refused", () => {
  const snap = { version: 1, collections: { x: { a: { id: "a", secret: "plain words" } } }, docs: {}, logs: {} };
  const file = backup.encrypt(snap, "a-long-backup-key-123");
  assert.equal(file.alg, "aes-256-gcm");
  for (const k of ["iv", "tag", "data"]) assert.equal(typeof file[k], "string");
  assert.ok(!JSON.stringify(file).includes("plain words"));
  assert.deepEqual(backup.decrypt(file, "a-long-backup-key-123"), snap);
  assert.throws(() => backup.decrypt(file, "the-wrong-key-12345"), /wrong BACKUP_KEY/);
  const tampered = { ...file, data: Buffer.from("x" + Buffer.from(file.data, "base64").toString("latin1"), "latin1").toString("base64") };
  assert.throws(() => backup.decrypt(tampered, "a-long-backup-key-123"));
  assert.deepEqual(backup.open(snap), snap);
  assert.throws(() => backup.encrypt(snap, null), /BACKUP_KEY/);
});

// A tiny Vercel Blob that keeps files in memory.
function fakeBlob(now) {
  const files = new Map();
  const calls = [];
  files.set("backups/estate-old.json", { url: "https://x.public.blob.vercel-storage.com/backups/estate-old.json", pathname: "backups/estate-old.json", size: 10, uploadedAt: new Date(now - 100 * 86400000).toISOString(), body: "{}" });
  fetchHandler = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers });
    assert.equal(opts.headers.authorization, "Bearer blob-token");
    if (opts.method === "PUT") {
      const pathname = url.replace("https://blob.vercel-storage.com/", "");
      assert.equal(opts.headers["x-api-version"], "7");
      assert.equal(opts.headers["x-add-random-suffix"], "0");
      assert.equal(opts.headers["content-type"], "application/json");
      const blobUrl = `https://x.public.blob.vercel-storage.com/${pathname}`;
      files.set(pathname, { url: blobUrl, pathname, size: opts.body.length, uploadedAt: new Date(now).toISOString(), body: opts.body });
      return reply(200, { url: blobUrl, pathname });
    }
    if (url.startsWith("https://blob.vercel-storage.com?")) {
      assert.match(url, /prefix=backups\/&limit=1000/);
      return reply(200, { blobs: [...files.values()].map(({ body, ...b }) => b), hasMore: false });
    }
    if (url === "https://blob.vercel-storage.com/delete") {
      for (const u of JSON.parse(opts.body).urls) for (const [k, f] of files) if (f.url === u) files.delete(k);
      return reply(200, {});
    }
    const f = [...files.values()].find((x) => x.url === url);
    if (f) return reply(200, JSON.parse(f.body));
    return reply(404, { error: "not found" });
  };
  return { files, calls };
}

test("the nightly backup needs the cron secret, encrypts, uploads and prunes", async () => {
  process.env.CRON_SECRET = "cron-secret-value";
  process.env.BLOB_READ_WRITE_TOKEN = "blob-token";
  process.env.BACKUP_KEY = "a-long-backup-key-123";
  const blob = fakeBlob(clock);

  assert.equal((await adminCall("backup")).status, 401);
  assert.equal((await adminCall("backup", { headers: { authorization: "Bearer wrong" } })).status, 401);
  // A signed-in owner is not enough either.
  assert.equal((await adminCall("backup", { cookie: ownerCookie })).status, 401);

  const res = await adminCall("backup", { headers: { authorization: "Bearer cron-secret-value" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const day = new Date(clock).toISOString().slice(0, 10);
  assert.equal(res.body.saved, true);
  assert.equal(res.body.pathname, `backups/estate-${day}.json`);
  assert.equal(res.body.deleted, 1);
  assert.ok(res.body.size > 100);
  assert.ok(!blob.files.has("backups/estate-old.json"));
  const stored = JSON.parse(blob.files.get(res.body.pathname).body);
  assert.equal(stored.alg, "aes-256-gcm");
  assert.ok(!blob.files.get(res.body.pathname).body.includes("manager@example.com"));
  const opened = backup.decrypt(stored);
  assert.ok(Object.values(opened.collections.users).some((u) => u.email === "manager@example.com"));

  // Without BACKUP_KEY nothing is uploaded.
  delete process.env.BACKUP_KEY;
  const refused = await adminCall("backup", { headers: { authorization: "Bearer cron-secret-value" } });
  assert.equal(refused.status, 500);
  assert.match(refused.body.error, /BACKUP_KEY/);
  process.env.BACKUP_KEY = "a-long-backup-key-123";
});

test("owner backup screens: list, download and restore", async () => {
  const blob = fakeBlob(clock);
  await adminCall("backup", { headers: { authorization: "Bearer cron-secret-value" } });

  const manager = await adminCall("login", { method: "POST", body: { email: "manager@example.com", password: "a-new-password-2" } });
  assert.equal(manager.body.mfa, true);

  const list = await adminCall("backups", { cookie: ownerCookie });
  assert.equal(list.status, 200);
  assert.equal(list.body.configured, true);
  assert.equal(list.body.backups.length, 1);

  const dl = await adminCall("backupdownload", { cookie: ownerCookie });
  assert.equal(dl.status, 200);
  assert.match(dl.headers["content-disposition"], /attachment; filename="estate-backup-/);
  const snap = JSON.parse(dl.text);
  assert.equal(snap.version, 1);
  assert.equal((await store.readLog("activity", 1))[0].action, "downloaded a backup");

  // Something changes, then the downloaded copy is put back.
  await store.put("testthings", { id: "after", n: 9 });
  assert.equal((await adminCall("restore", { method: "POST", cookie: ownerCookie, body: { snapshot: snap, confirm: "restore" } })).status, 400);
  const restored = await adminCall("restore", { method: "POST", cookie: ownerCookie, body: { snapshot: snap, confirm: "RESTORE" } });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.match(restored.body.safety, /^backups\/estate-\d{4}-\d{2}-\d{2}-before-restore-\d{6}\.json$/);
  assert.ok(blob.files.has(restored.body.safety));
  assert.equal(await store.get("testthings", "after"), null);
  const log = await store.readLog("activity", 5);
  assert.equal(log[0].action, "restored a backup");

  // And from Blob by pathname (encrypted there).
  await store.put("testthings", { id: "after2" });
  const fromBlob = await adminCall("restore", { method: "POST", cookie: ownerCookie, body: { pathname: list.body.backups[0].pathname, confirm: "RESTORE" } });
  assert.equal(fromBlob.status, 200, JSON.stringify(fromBlob.body));
  assert.equal(await store.get("testthings", "after2"), null);
  assert.equal((await adminCall("restore", { method: "POST", cookie: ownerCookie, body: { pathname: "backups/nope.json", confirm: "RESTORE" } })).status, 400);
});

test("managers cannot reach the backup routes", async () => {
  // A manager without two-step, so a cookie is easy to get.
  await adminCall("users", { method: "POST", cookie: ownerCookie, body: { name: "Second", email: "second@example.com", password: "second-pass-1", businesses: ["estate"] } });
  const cookie = cookieOf(await adminCall("login", { method: "POST", body: { email: "second@example.com", password: "second-pass-1" } }));
  for (const r of ["backups", "backupdownload"]) assert.equal((await adminCall(r, { cookie })).status, 403);
  assert.equal((await adminCall("restore", { method: "POST", cookie, body: { snapshot: {}, confirm: "RESTORE" } })).status, 403);
  assert.equal((await adminCall("security", { method: "PUT", cookie, body: { requireMfa: false } })).status, 403);
});

test("restore script dry run reads an encrypted file", () => {
  const { execFileSync } = require("child_process");
  const path = require("path");
  const file = path.join(path.dirname(H.dataFile), "backup.enc.json");
  fs.writeFileSync(file, JSON.stringify(backup.encrypt({ version: 1, takenAt: "2026-01-01T00:00:00Z", collections: { users: { a: {}, b: {} } }, docs: { d: 1 }, logs: {} }, "a-long-backup-key-123")));
  const out = execFileSync(process.execPath, [path.join(__dirname, "../scripts/restore.js"), file, "--dry-run"], { env: { ...process.env, BACKUP_KEY: "a-long-backup-key-123" }, encoding: "utf8" });
  assert.match(out, /2 records, 1 documents/);
  assert.match(out, /Dry run/);
});

test("dump and restore against Redis use SCAN, typed reads and chunked pipelines", async () => {
  // A small in-memory Redis that speaks the Upstash pipeline format.
  const db = new Map();
  const pipelines = [];
  process.env.KV_REST_API_URL = "https://redis.example";
  process.env.KV_REST_API_TOKEN = "t";
  db.set("estate:users", new Map([["u1", JSON.stringify({ id: "u1" })]]));
  db.set("estate:doc:settings:security", JSON.stringify({ requireMfa: false }));
  db.set("estate:log:activity", [JSON.stringify({ a: 1 }), JSON.stringify({ a: 2 })]);
  db.set("other:key", "untouched");
  fetchHandler = async (url, opts) => {
    assert.equal(url, "https://redis.example/pipeline");
    const cmds = JSON.parse(opts.body);
    pipelines.push(cmds);
    assert.ok(cmds.length <= 200);
    return reply(200, cmds.map(([c, ...a]) => ({ result: run(c, a) })));
  };
  function run(c, a) {
    const v = db.get(a[0]);
    switch (c) {
      case "SCAN": return ["0", [...db.keys()].filter((k) => k.startsWith("estate:"))];
      case "TYPE": return v instanceof Map ? "hash" : Array.isArray(v) ? "list" : v === undefined ? "none" : "string";
      case "HGETALL": return [...(v || new Map())].flat();
      case "LRANGE": return v || [];
      case "GET": return v ?? null;
      case "DEL": return db.delete(a[0]) ? 1 : 0;
      case "HSET": { const m = v || new Map(); for (let i = 1; i < a.length; i += 2) m.set(a[i], a[i + 1]); db.set(a[0], m); return 1; }
      case "SET": db.set(a[0], a[1]); return "OK";
      case "RPUSH": { const l = v || []; l.push(...a.slice(1)); db.set(a[0], l); return l.length; }
      default: throw new Error(`Unexpected ${c}`);
    }
  }
  try {
    const snap = await store.dump();
    assert.equal(snap.kind, "redis");
    assert.deepEqual(snap.collections, { users: { u1: { id: "u1" } } });
    assert.deepEqual(snap.docs, { "settings:security": { requireMfa: false } });
    assert.deepEqual(snap.logs, { activity: [{ a: 1 }, { a: 2 }] });

    const big = { version: 1, collections: { things: {} }, docs: { one: { x: 1 } }, logs: { activity: [{ b: 1 }] } };
    for (let i = 0; i < 25000; i++) big.collections.things[`t${i}`] = { id: `t${i}` };
    const c = await store.restore(big);
    assert.equal(c.records, 25000);
    assert.equal(db.has("estate:users"), false);
    assert.equal(db.get("estate:things").size, 25000);
    assert.equal(db.get("other:key"), "untouched");
    assert.deepEqual(JSON.parse(db.get("estate:doc:one")), { x: 1 });
    assert.deepEqual(await store.dump().then((d) => counts(d).records), 25000);
    assert.ok(pipelines.length > 1);
  } finally {
    delete process.env.KV_REST_API_URL;
    delete process.env.KV_REST_API_TOKEN;
  }
});

test.after(() => {
  Date.now = realNow;
});
