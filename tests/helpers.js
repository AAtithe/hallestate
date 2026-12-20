// Shared set-up for the backend tests: a throwaway file database, a signed-in
// owner, and a stand-in for Vercel's request and response. Require this file
// first, before any api/ module, so the environment is in place.
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "estate-"));
process.env.ESTATE_DATA_FILE = path.join(dir, "estate.json");
process.env.ESTATE_SESSION_SECRET = crypto.randomBytes(32).toString("hex");
process.env.ESTATE_OWNER_EMAIL = "owner@example.com";
delete process.env.KV_REST_API_URL;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.RESEND_API_KEY;

const auth = require("../api/_lib/auth");
process.env.ESTATE_OWNER_PASSWORD_HASH = auth.hashPassword("owner-password-1");

function call(handler, { method = "GET", query = {}, body, cookie, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      status(c) { this.statusCode = c; return this; },
      json(data) { resolve({ status: this.statusCode, body: data, headers: this.headers }); },
      end(text) { resolve({ status: this.statusCode, text, headers: this.headers }); },
    };
    const req = {
      method,
      query,
      body,
      rawBody: typeof body === "string" ? body : undefined,
      url: "/api",
      headers: { host: "localhost:8000", "x-forwarded-for": `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`, cookie, ...(method !== "GET" ? { "x-estate-admin": "1" } : {}), ...headers },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

// Two-step sign-in is required for everyone until the owner turns it off (a
// security setting never saved counts as on). Most tests are not about
// two-step, so they start as if the owner had turned it off; the two-step
// tests save the setting themselves, and this never overwrites a saved one.
async function twoStepOffUnlessSet() {
  const { store } = require("../api/_lib/store");
  if (!(await store.getDoc("settings:security"))) await store.setDoc("settings:security", { requireMfa: false });
}

async function signIn(email = "owner@example.com", password = "owner-password-1") {
  await twoStepOffUnlessSet();
  const admin = require("../api/admin");
  const res = await call(admin, { method: "POST", query: { r: "login" }, body: { email, password } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return String(res.headers["set-cookie"]).split(";")[0];
}

// Calls /api/estate as the owner (or the cookie given).
function estate(r, { method = "GET", query = {}, body, cookie } = {}) {
  const handler = require("../api/estate");
  return call(handler, { method, query: { r, ...query }, body, cookie });
}

module.exports = { call, signIn, twoStepOffUnlessSet, estate, dataFile: process.env.ESTATE_DATA_FILE };
