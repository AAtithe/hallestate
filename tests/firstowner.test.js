// First run: the first owner account, made from the sign-in page.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert");

const admin = () => require("../api/admin");
const CODE = "a long set-up phrase 42";

// These tests are about an estate office nobody owns yet: no owner in Vercel.
const envOwner = { email: process.env.ESTATE_OWNER_EMAIL, hash: process.env.ESTATE_OWNER_PASSWORD_HASH };
function noEnvOwner() {
  delete process.env.ESTATE_OWNER_EMAIL;
  delete process.env.ESTATE_OWNER_PASSWORD_HASH;
}
function restoreEnvOwner() {
  process.env.ESTATE_OWNER_EMAIL = envOwner.email;
  process.env.ESTATE_OWNER_PASSWORD_HASH = envOwner.hash;
}

const claim = (body, extra = {}) => H.call(admin(), { method: "POST", query: { r: "firstowner" }, body, ...extra });
const good = { code: CODE, name: "First Owner", email: "First@Example.com", password: "first-owner-pass" };

test("first run: locked without a code, refused with a wrong one, then makes a signed-in owner once", async () => {
  noEnvOwner();
  try {
    delete process.env.ESTATE_SETUP_CODE;
    let s = await H.call(admin(), { query: { r: "session" } });
    assert.equal(s.body.ready.firstRun, true);
    assert.equal(s.body.ready.setupCode, false);
    let r = await claim(good);
    assert.equal(r.status, 503, "no code set: locked");

    process.env.ESTATE_SETUP_CODE = "short";
    r = await claim({ ...good, code: "short" });
    assert.equal(r.status, 503, "a code under 12 characters does not unlock it");

    process.env.ESTATE_SETUP_CODE = CODE;
    s = await H.call(admin(), { query: { r: "session" } });
    assert.equal(s.body.ready.setupCode, true);
    r = await claim({ ...good, code: "not the code at all" });
    assert.equal(r.status, 401);
    r = await claim({ ...good, password: "short" });
    assert.equal(r.status, 400);
    r = await claim({ ...good, name: "" });
    assert.equal(r.status, 400);

    r = await claim(good);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.user.email, "first@example.com");
    assert.equal(r.body.user.role, "owner");
    // Signed in straight away, then held on two-step set-up (required by default).
    const cookie = String(r.headers["set-cookie"]).split(";")[0];
    assert.match(cookie, /=/);
    assert.equal(r.body.user.mfaSetupRequired, true);
    const me = await H.call(admin(), { query: { r: "session" }, cookie });
    assert.equal(me.body.user.email, "first@example.com");

    // Closed for good: the right code, a new email, still refused.
    r = await claim({ ...good, email: "second@example.com" });
    assert.equal(r.status, 409);
    s = await H.call(admin(), { query: { r: "session" } });
    assert.equal(s.body.ready.firstRun, false);

    // The owner signs in with the password chosen, like anyone else.
    const login = await H.call(admin(), { method: "POST", query: { r: "login" }, body: { email: "first@example.com", password: "first-owner-pass" } });
    assert.equal(login.status, 200, JSON.stringify(login.body));
  } finally {
    restoreEnvOwner();
    delete process.env.ESTATE_SETUP_CODE;
  }
});

test("first run is closed whenever an owner is set in Vercel", async () => {
  restoreEnvOwner();
  process.env.ESTATE_SETUP_CODE = CODE;
  try {
    const s = await H.call(admin(), { query: { r: "session" } });
    assert.equal(s.body.ready.firstRun, false);
    const r = await claim({ ...good, email: "third@example.com" });
    assert.equal(r.status, 409);
  } finally {
    delete process.env.ESTATE_SETUP_CODE;
  }
});
