// Invitations: the owner invites someone by email, they accept with their own
// password and are signed in.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");

const auth = require("../api/_lib/auth");
const { store } = require("../api/_lib/store");
const admin = require("../api/admin");

// Resend stand-in. Email counts as configured only while RESEND_API_KEY is set.
const sent = [];
global.fetch = async (url, opts = {}) => {
  if (String(url) === "https://api.resend.com/emails") {
    sent.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ id: "e1" }), text: async () => "" };
  }
  throw new Error(`Unexpected fetch ${url}`);
};
function withEmail() {
  process.env.RESEND_API_KEY = "re_test";
}
function withoutEmail() {
  delete process.env.RESEND_API_KEY;
}

function call(r, opts = {}) {
  return H.call(admin, { ...opts, query: { r, ...(opts.query || {}) } });
}
function cookieOf(res) {
  return res.headers["set-cookie"] ? String(res.headers["set-cookie"]).split(";")[0] : null;
}
function tokenOf(link) {
  return link.split("/admin/#/invite/")[1];
}
function sha256(t) {
  return crypto.createHash("sha256").update(t).digest("hex");
}
async function lastActivity() {
  return (await store.readLog("activity", 1))[0];
}

let owner;
let n = 0;
function nextEmail() {
  n += 1;
  return `person${n}@example.com`;
}
async function invite(body = {}) {
  const res = await call("invite", { method: "POST", cookie: owner, body: { name: "Ann Example", email: nextEmail(), preset: "lettings", ...body } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res;
}

test.before(async () => {
  // Two-step off so the owner and members sign in with a password alone here.
  await store.setDoc("settings:security", { requireMfa: false });
  owner = await H.signIn();
});

test("invite without email configured returns the link for the owner", async () => {
  withoutEmail();
  const res = await invite({ name: "Bea Example" });
  assert.equal(res.body.emailed, false);
  assert.match(res.body.link, /^https:\/\/witherslackestate\.co\.uk\/admin\/#\/invite\/[A-Za-z0-9_-]{43}$/);
  assert.equal(res.body.user.status, "invited");
  assert.equal(res.body.user.role, "member");
  assert.equal(res.body.user.passwordHash, undefined);
  const saved = await store.get("users", res.body.user.id);
  assert.match(saved.id, /^u_[0-9a-f]{12}$/);
  assert.equal(saved.passwordHash, null);
  assert.equal(saved.invitedBy, "owner@example.com");
  assert.equal(saved.inviteExpires, res.body.expires);
  const hours = (Date.parse(res.body.expires) - Date.now()) / 3600000;
  assert.ok(hours > 71.9 && hours <= 72);
  // Only the hash of the token is kept.
  const token = tokenOf(res.body.link);
  assert.deepEqual(await store.getDoc(`invite:${sha256(token)}`), { userId: saved.id, expires: res.body.expires });
  assert.ok(!JSON.stringify(await store.dump()).includes(token));
  const a = await lastActivity();
  assert.equal(a.action, "invited");
  assert.equal(a.ref, saved.email);
});

test("invite with email configured sends it and never returns the link", async () => {
  withEmail();
  process.env.ESTATE_ADMIN_URL = "https://estate.example.com/";
  sent.length = 0;
  try {
    const res = await invite({ name: "Cal Example", preset: "lettings" });
    assert.equal(res.body.emailed, true);
    assert.equal(res.body.link, undefined);
    assert.equal(sent.length, 1);
    const mail = sent[0];
    assert.equal(mail.to, res.body.user.email);
    assert.match(mail.text, /Hello Cal Example/);
    assert.match(mail.text, /https:\/\/estate\.example\.com\/admin\/#\/invite\/[A-Za-z0-9_-]{43}/);
    assert.match(mail.text, /72 hours/);
    assert.match(mail.text, /authenticator app/);
    assert.match(mail.text, /see and change/);
    assert.match(mail.text, /see only/);
    assert.ok(!/\u2014/.test(mail.text), "no em dashes");
    // The emailed link works.
    const token = mail.text.match(/invite\/([A-Za-z0-9_-]{43})/)[1];
    const info = await call("inviteinfo", { query: { token } });
    assert.equal(info.status, 200);
  } finally {
    delete process.env.ESTATE_ADMIN_URL;
    withoutEmail();
  }
});

test("invite refuses a used email, a bad email, a missing name and a non-owner", async () => {
  withoutEmail();
  const first = await invite();
  const dup = await call("invite", { method: "POST", cookie: owner, body: { name: "X", email: first.body.user.email.toUpperCase() } });
  assert.equal(dup.status, 409);
  const ownerDup = await call("invite", { method: "POST", cookie: owner, body: { name: "X", email: "owner@example.com" } });
  assert.equal(ownerDup.status, 409);
  const bad = await call("invite", { method: "POST", cookie: owner, body: { name: "X", email: "not-an-email" } });
  assert.equal(bad.status, 400);
  const noName = await call("invite", { method: "POST", cookie: owner, body: { email: nextEmail() } });
  assert.equal(noName.status, 400);

  await store.put("users", { id: "u_member000001", email: "member@example.com", name: "Mo", role: "member", permissions: { lettings: "edit" }, businesses: ["estate"], passwordHash: auth.hashPassword("member-password-1"), active: true, status: "active", sessionVersion: 0 });
  const member = await H.signIn("member@example.com", "member-password-1");
  for (const [r, b] of [["invite", { name: "Y", email: nextEmail() }], ["inviteresend", { id: first.body.user.id }], ["inviterevoke", { id: first.body.user.id }]]) {
    const res = await call(r, { method: "POST", cookie: member, body: b });
    assert.equal(res.status, 403, r);
  }
});

test("permissions are kept to known groups and levels", async () => {
  withoutEmail();
  const res = await invite({ preset: undefined, permissions: { lettings: "edit", finance: "view", nonsense: "edit", land: "admin" } });
  assert.deepEqual(res.body.user.permissions, { lettings: "edit", finance: "view" });
});

test("invite info: valid, unknown and expired", async () => {
  withoutEmail();
  const res = await invite({ name: "Dee Example" });
  const token = tokenOf(res.body.link);
  const ok = await call("inviteinfo", { query: { token } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { name: "Dee Example", email: res.body.user.email, twoStepRequired: false });
  // With no saved setting two-step is required.
  await store.setDoc("settings:security", null);
  assert.equal((await call("inviteinfo", { query: { token } })).body.twoStepRequired, true);
  await store.setDoc("settings:security", { requireMfa: false });

  assert.equal((await call("inviteinfo", { query: { token: "nope" } })).status, 404);
  assert.equal((await call("inviteinfo", { query: {} })).status, 404);

  const key = `invite:${sha256(token)}`;
  const doc = await store.getDoc(key);
  await store.setDoc(key, { ...doc, expires: new Date(Date.now() - 1000).toISOString() });
  assert.equal((await call("inviteinfo", { query: { token } })).status, 410);
  // Accepting an expired link fails and kills it for good.
  const acc = await call("inviteaccept", { method: "POST", body: { token, password: "a-long-password-1" } });
  assert.equal(acc.status, 410);
  assert.equal(await store.getDoc(key), null);
});

test("accept sets the password, signs in, and the link works once", async () => {
  withoutEmail();
  const res = await invite({ name: "Eve Example" });
  const token = tokenOf(res.body.link);
  const short = await call("inviteaccept", { method: "POST", body: { token, password: "short" } });
  assert.equal(short.status, 400);
  const long = await call("inviteaccept", { method: "POST", body: { token, password: "x".repeat(201) } });
  assert.equal(long.status, 400);

  const acc = await call("inviteaccept", { method: "POST", body: { token, password: "eves-new-password" } });
  assert.equal(acc.status, 200, JSON.stringify(acc.body));
  assert.equal(acc.body.user.status, "active");
  assert.equal(acc.body.user.passwordHash, undefined);
  assert.equal(acc.body.mustSetUpTwoStep, false);
  const cookie = cookieOf(acc);
  assert.ok(cookie);
  const session = await call("session", { cookie });
  assert.equal(session.body.user.email, res.body.user.email);

  const saved = await store.get("users", res.body.user.id);
  assert.ok(auth.verifyPassword("eves-new-password", saved.passwordHash));
  assert.ok(saved.acceptedAt);
  assert.equal(saved.inviteExpires, null);
  assert.equal(saved.sessionVersion, 1);
  const a = await lastActivity();
  assert.equal(a.action, "accepted invitation");
  assert.equal(a.by, saved.email);

  // Single use.
  const again = await call("inviteaccept", { method: "POST", body: { token, password: "another-password-1" } });
  assert.equal(again.status, 404);
  assert.equal((await call("inviteinfo", { query: { token } })).status, 404);
  // Normal password sign-in now works.
  await H.signIn(saved.email, "eves-new-password");
  // Once accepted it can no longer be resent or withdrawn.
  assert.equal((await call("inviteresend", { method: "POST", cookie: owner, body: { id: saved.id } })).status, 409);
  assert.equal((await call("inviterevoke", { method: "POST", cookie: owner, body: { id: saved.id } })).status, 409);
});

test("accept says two-step set-up is needed when it is required", async () => {
  withoutEmail();
  const res = await invite();
  await store.setDoc("settings:security", null);
  try {
    const acc = await call("inviteaccept", { method: "POST", body: { token: tokenOf(res.body.link), password: "a-long-password-1" } });
    assert.equal(acc.status, 200);
    assert.equal(acc.body.mustSetUpTwoStep, true);
  } finally {
    await store.setDoc("settings:security", { requireMfa: false });
  }
});

test("an invited person cannot sign in with a password before accepting", async () => {
  withoutEmail();
  const res = await invite();
  const login = await call("login", { method: "POST", body: { email: res.body.user.email, password: "" } });
  assert.equal(login.status, 401);
});

test("resend makes a new link and kills the old one", async () => {
  withoutEmail();
  const res = await invite();
  const oldToken = tokenOf(res.body.link);
  withEmail();
  sent.length = 0;
  try {
    const again = await call("inviteresend", { method: "POST", cookie: owner, body: { id: res.body.user.id } });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.emailed, true);
    assert.equal(again.body.link, undefined);
    assert.equal(sent.length, 1);
    const newToken = sent[0].text.match(/invite\/([A-Za-z0-9_-]{43})/)[1];
    assert.notEqual(newToken, oldToken);
    assert.equal(await store.getDoc(`invite:${sha256(oldToken)}`), null);
    assert.equal((await call("inviteinfo", { query: { token: oldToken } })).status, 404);
    assert.equal((await call("inviteinfo", { query: { token: newToken } })).status, 200);
    assert.equal((await lastActivity()).action, "resent invitation");
  } finally {
    withoutEmail();
  }
  assert.equal((await call("inviteresend", { method: "POST", cookie: owner, body: { id: "u_missing" } })).status, 404);
});

test("revoke removes the invited person and their link", async () => {
  withoutEmail();
  const res = await invite();
  const token = tokenOf(res.body.link);
  const out = await call("inviterevoke", { method: "POST", cookie: owner, body: { id: res.body.user.id } });
  assert.equal(out.status, 200);
  assert.equal(await store.get("users", res.body.user.id), null);
  assert.equal(await store.getDoc(`invite:${sha256(token)}`), null);
  assert.equal((await call("inviteinfo", { query: { token } })).status, 404);
  assert.equal((await lastActivity()).action, "withdrew invitation");
  // The email is free to invite again.
  const again = await call("invite", { method: "POST", cookie: owner, body: { name: "Again", email: res.body.user.email } });
  assert.equal(again.status, 200);
});

test("invite info and accept are rate limited by address", async () => {
  const headers = { "x-forwarded-for": "10.9.9.9" };
  let info;
  for (let i = 0; i < 21; i++) info = await call("inviteinfo", { query: { token: "nope" }, headers });
  assert.equal(info.status, 429);
  let acc;
  for (let i = 0; i < 11; i++) acc = await call("inviteaccept", { method: "POST", body: { token: "nope", password: "a-long-password-1" }, headers });
  assert.equal(acc.status, 429);
});
