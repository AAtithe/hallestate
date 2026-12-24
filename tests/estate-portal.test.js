process.env.ESTATE_PORTAL_ANSWER_MS = "0";
// node --test tests/estate-portal.test.js
// The tenant portal: sign-in links (single use, expiry, the same answer for
// unknown addresses), the portal cookie kept apart from the office's, tenants
// kept to their own tenancy, reporting a repair (case, repair, comms, photos,
// acknowledgement), replies, certificate downloads, and the office's invite
// and stop-access routes.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.DOCS_FILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "estate-portal-docs-"));
delete process.env.VERCEL;
delete process.env.BLOB_READ_WRITE_TOKEN;
for (const k of ["SHAREPOINT_TENANT_ID", "SHAREPOINT_CLIENT_ID", "SHAREPOINT_CLIENT_SECRET", "SHAREPOINT_DRIVE_ID"]) delete process.env[k];
delete process.env.ESTATE_PORTAL_INVITE_ONLY;

const PT = require("../api/_lib/estate/portal");
const E = require("../api/_lib/estate");
const Perm = require("../api/_lib/permissions");
const docstore = require("../api/_lib/docstore");
const { store } = require("../api/_lib/store");

// These scenarios are written around fixed dates, so the clock stands still.
test.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T10:00:00Z") });

// Until the lead adds "portal" to index.js MODULES and the permission maps.
if (!E.MODULES.some((m) => m.name === "portal")) {
  E.MODULES.push({ name: "portal", ...PT });
  for (const reg of PT.registers) E.REGISTERS[reg.name] = { ...reg, area: reg.area || PT.area, module: "portal" };
}
if (!Perm.REGISTER_GROUP.portalAccess) Perm.REGISTER_GROUP.portalAccess = "lettings";
if (!Perm.MODULE_GROUP.portal) Perm.MODULE_GROUP.portal = "lettings";

const estate = require("../api/estate");

// Email goes to this list instead of Resend.
const sent = [];
PT.deps.isEmailConfigured = () => true;
PT.deps.sendEmail = async (msg) => {
  sent.push(msg);
  return `re_${sent.length}`;
};
let clock = null;
PT.deps.now = () => (clock === null ? Date.now() : clock);

let owner;
const api = (r, opts = {}) => H.estate(r, { ...opts, cookie: owner });
function portal(r, { method = "GET", query = {}, body, cookie, headers = {} } = {}) {
  return H.call(estate, { method, query: { r, ...query }, body, cookie, headers: { ...(method !== "GET" ? { "x-estate-portal": "1" } : {}), ...headers } });
}
async function make(reg, body) {
  const res = await api("item", { method: "POST", query: { reg }, body });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.record;
}
function tokenFrom(msg) {
  const m = /\/portal\/#t=([A-Za-z0-9_.-]+)/.exec(msg.text);
  assert.ok(m, "the email carries a portal link");
  return m[1];
}
async function signInAs(addr) {
  sent.length = 0;
  PT._resetLimits();
  const r = await portal("portallink", { method: "POST", body: { email: addr } });
  assert.equal(r.status, 200);
  assert.equal(sent.length, 1, "one email sent");
  const v = await portal("portalverify", { method: "POST", body: { token: tokenFrom(sent[0]) } });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  return String(v.headers["set-cookie"]).split(";")[0];
}

const W = {};
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
const PDF = Buffer.from("%PDF-1.4\n% test certificate\n");

test.before(async () => {
  owner = await H.signIn();
  W.home = await make("properties", { name: "Keeper's Cottage", kind: "dwelling", address: "Witherslack", postcode: "LA11 6RS" });
  W.other = await make("properties", { name: "Mill Barn", kind: "dwelling" });
  W.a = await make("tenancies", { property: W.home.id, tenant: "Ann Example", status: "current", tenantEmail: "ann@example.com", rent: 1200000, rentFrequency: "monthly", startDate: "2025-01-01", rentTrackedFrom: "2026-01-01" });
  W.b = await make("tenancies", { property: W.other.id, tenant: "Bob Sample", status: "current", tenantEmail: "bob@example.com" });
  W.ended = await make("tenancies", { property: W.other.id, tenant: "Old Tenant", status: "ended", tenantEmail: "old@example.com" });
  await make("rentReceipts", { tenancy: W.a.id, date: "2026-01-02", amount: 100000 });
  W.certA = await make("certificates", { property: W.home.id, certType: "gas", issued: "2026-03-01" });
  W.certB = await make("certificates", { property: W.other.id, certType: "gas", issued: "2026-03-01" });
  for (const [cert, prop] of [[W.certA, W.home], [W.certB, W.other]]) {
    const stored = await docstore.put({ storage: "file", key: "gas.pdf", buffer: PDF });
    const doc = { id: `DOC-T${cert.id.slice(-5)}`, reg: "docs", title: "Gas safety", docType: "certificate", property: prop.id, links: [`certificates:${cert.id}`], storage: "file", key: stored.key, size: stored.size, contentType: "application/pdf", archived: false, notes: [], history: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await store.put(E.collection("docs"), doc);
  }
  W.caseB = (await api("caseopen", { method: "POST", body: { title: "Gate sticks", category: "general-enquiry", tenancy: W.b.id } })).body.record;
});

test("a sign-in request gets the same answer for known and unknown addresses", async () => {
  sent.length = 0;
  PT._resetLimits();
  const known = await portal("portallink", { method: "POST", body: { email: "Ann@Example.com" } });
  const unknown = await portal("portallink", { method: "POST", body: { email: "nobody@example.com" } });
  const ended = await portal("portallink", { method: "POST", body: { email: "old@example.com" } });
  assert.equal(known.status, 200);
  assert.deepEqual(known.body, unknown.body);
  assert.deepEqual(known.body, ended.body);
  assert.equal(known.body.message, PT.LINK_SENT);
  assert.equal(sent.length, 1, "only the live tenant is emailed");
  assert.equal(sent[0].to, "ann@example.com");
  // No header, no link: a form on another site cannot ask for one.
  const bare = await H.call(estate, { method: "POST", query: { r: "portallink" }, body: { email: "ann@example.com" } });
  assert.equal(bare.status, 403);
});

test("a sign-in link works once, and not after 30 minutes", async () => {
  sent.length = 0;
  PT._resetLimits();
  await portal("portallink", { method: "POST", body: { email: "ann@example.com" } });
  const token = tokenFrom(sent[0]);
  const first = await portal("portalverify", { method: "POST", body: { token } });
  assert.equal(first.status, 200);
  const again = await portal("portalverify", { method: "POST", body: { token } });
  assert.equal(again.status, 400);
  assert.match(again.body.error, /expired or has already been used/);

  // A link used after its 30 minutes is refused.
  PT._resetLimits();
  await portal("portallink", { method: "POST", body: { email: "ann@example.com" } });
  const late = tokenFrom(sent[1]);
  clock = Date.now() + (PT.LINK_MINUTES + 1) * 60000;
  try {
    assert.equal((await portal("portalverify", { method: "POST", body: { token: late } })).status, 400);
  } finally {
    clock = null;
  }
  // A changed token is refused.
  const [b, mac] = tokenFrom(sent[1]).split(".");
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b, "base64url").toString()), e: "bob@example.com" })).toString("base64url");
  assert.equal((await portal("portalverify", { method: "POST", body: { token: `${forged}.${mac}` } })).status, 400);
  // Signing in noted the access entry.
  const list = (await api("portaladmin")).body.access;
  assert.ok(list.some((a) => a.email === "ann@example.com" && a.tenancy === W.a.id && a.lastSignIn));
});

test("the portal cookie is its own: scoped, strict and no use to the office routes", async () => {
  const cookie = await signInAs("ann@example.com");
  sent.length = 0;
  PT._resetLimits();
  await portal("portallink", { method: "POST", body: { email: "ann@example.com" } });
  const v = await portal("portalverify", { method: "POST", body: { token: tokenFrom(sent[0]) } });
  const header = String(v.headers["set-cookie"]);
  assert.match(header, new RegExp(`^${PT.COOKIE}=`));
  assert.match(header, /Path=\/api\/estate(;|$)/);
  assert.match(header, /HttpOnly/);
  assert.match(header, /SameSite=Strict/);
  assert.match(header, /Max-Age=2592000/);
  // The portal cookie does not open the office's routes...
  assert.equal((await H.estate("meta", { cookie })).status, 401);
  assert.equal((await H.estate("list", { query: { reg: "cases" }, cookie })).status, 401);
  // ...and the office cookie does not open the portal.
  assert.equal((await portal("portalhome", { cookie: owner })).status, 401);
  assert.equal((await portal("portalhome")).status, 401);
  const me = await portal("portalme", { cookie });
  assert.equal(me.status, 200);
  assert.equal(me.body.tenancies.length, 1);
  assert.equal(me.body.tenancies[0].id, W.a.id);
  // Signing out ends the session.
  assert.equal((await portal("portalout", { method: "POST", cookie })).status, 200);
  assert.equal((await portal("portalme", { cookie })).status, 401);
});

test("a tenant sees only their own tenancy, cases and certificates", async () => {
  const cookie = await signInAs("ann@example.com");
  const homePage = await portal("portalhome", { cookie });
  assert.equal(homePage.status, 200, JSON.stringify(homePage.body));
  assert.equal(homePage.body.tenancy.id, W.a.id);
  assert.equal(homePage.body.certificates.length, 1);
  assert.equal(homePage.body.certificates[0].id, W.certA.id);
  assert.equal(homePage.body.certificates[0].hasFile, true);
  assert.equal(homePage.body.rent.position.receivedToDate, 100000);
  assert.ok(homePage.body.keyDates.some((d) => d.label === "Next rent due"));
  // Someone else's tenancy, case or certificate: not found.
  assert.equal((await portal("portalhome", { query: { tenancy: W.b.id }, cookie })).status, 404);
  assert.equal((await portal("portalcase", { query: { tenancy: W.a.id, id: W.caseB.id }, cookie })).status, 404);
  assert.equal((await portal("portalcase", { query: { tenancy: W.b.id, id: W.caseB.id }, cookie })).status, 404);
  assert.equal((await portal("portalcert", { query: { tenancy: W.a.id, id: W.certB.id }, cookie })).status, 404);
  assert.equal((await portal("portalreply", { method: "POST", body: { tenancy: W.a.id, case: W.caseB.id, text: "Hello" }, cookie })).status, 404);
  // Their own certificate downloads.
  const file = await portal("portalcert", { query: { tenancy: W.a.id, id: W.certA.id }, cookie });
  assert.equal(file.status, 200);
  assert.equal(file.headers["content-type"], "application/pdf");
  assert.ok(Buffer.from(file.text).toString().startsWith("%PDF"));
});

test("reporting a repair opens a case and repair, logs the report, stores photos and acknowledges", async () => {
  const cookie = await signInAs("ann@example.com");
  sent.length = 0;
  const r = await portal("portalrepair", {
    method: "POST",
    cookie,
    body: { tenancy: W.a.id, category: "damp-mould", location: "Back bedroom", description: "Black mould on the outside wall behind the wardrobe.", consent: true, accessNotes: "Mornings are best.", photos: [{ dataBase64: JPEG.toString("base64") }, { dataBase64: `data:image/jpeg;base64,${JPEG.toString("base64")}` }] },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.photos.saved, 2);
  assert.equal(r.body.acknowledged, true);
  const caseRec = await store.get(E.collection("cases"), r.body.case);
  assert.equal(caseRec.tenancy, W.a.id);
  assert.equal(caseRec.category, "damp-mould");
  assert.equal(caseRec.status, "acknowledged");
  assert.match(caseRec.summary, /agrees to the estate/);
  const repair = await store.get(E.collection("repairs"), r.body.repair);
  assert.equal(repair.case, caseRec.id);
  assert.ok(repair.acknowledged, "the automatic acknowledgement counts");
  const comms = (await store.list(E.collection("comms"))).filter((c) => c.case === caseRec.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  assert.equal(comms.length, 2);
  assert.equal(comms[0].direction, "in");
  assert.match(comms[0].at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.equal(comms[1].direction, "out");
  assert.ok(sent.some((m) => m.to === "ann@example.com" && /We have your report/.test(m.subject)));
  const photos = (await store.list(E.collection("docs"))).filter((d) => (d.links || []).includes(`cases:${caseRec.id}`));
  assert.equal(photos.length, 2);

  // The thread: the tenant sees both messages and can reply.
  const detail = await portal("portalcase", { query: { tenancy: W.a.id, id: caseRec.id }, cookie });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.messages.length, 2);
  assert.ok(detail.body.next && detail.body.next.due);
  const reply = await portal("portalreply", { method: "POST", cookie, body: { tenancy: W.a.id, case: caseRec.id, text: "It has spread to the ceiling." } });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.messages.length, 3);
  assert.equal(reply.body.messages[2].fromUs, false);
  // Bad input saves nothing.
  const bad = await portal("portalrepair", { method: "POST", cookie, body: { tenancy: W.a.id, category: "heating", description: "x" } });
  assert.equal(bad.status, 400);
  const tooMany = await portal("portalrepair", { method: "POST", cookie, body: { tenancy: W.a.id, category: "heating", description: "No hot water", photos: Array(6).fill({ dataBase64: JPEG.toString("base64") }) } });
  assert.equal(tooMany.status, 400);
  const notImage = await portal("portalrepair", { method: "POST", cookie, body: { tenancy: W.a.id, category: "heating", description: "No hot water", photos: [{ dataBase64: Buffer.from("MZ not a photo").toString("base64") }] } });
  assert.equal(notImage.status, 400);
});

test("internal notes and call notes stay in the office", async () => {
  const cookie = await signInAs("bob@example.com");
  await api("commslog", { method: "POST", body: { case: W.caseB.id, direction: "internal", channel: "note", body: "Tenant is difficult" } });
  await api("commslog", { method: "POST", body: { case: W.caseB.id, direction: "out", channel: "phone", body: "Spoke to Bob, private detail" } });
  const d = await portal("portalcase", { query: { id: W.caseB.id }, cookie });
  assert.equal(d.status, 200);
  assert.ok(!JSON.stringify(d.body).includes("difficult"));
  assert.ok(!JSON.stringify(d.body).includes("private detail"));
  assert.ok(d.body.messages.some((m) => m.kind === "Phone call"));
});

test("the office invites, stops and restores access; stopping signs the tenant out", async () => {
  sent.length = 0;
  const inv = await api("portalinvite", { method: "POST", body: { tenancy: W.b.id, email: "carol@example.com" } });
  assert.equal(inv.status, 200, JSON.stringify(inv.body));
  assert.equal(inv.body.sent, true);
  assert.equal(sent[0].to, "carol@example.com");
  const v = await portal("portalverify", { method: "POST", body: { token: tokenFrom(sent[0]) } });
  assert.equal(v.status, 200);
  const cookie = String(v.headers["set-cookie"]).split(";")[0];
  assert.equal((await portal("portalhome", { cookie })).body.tenancy.id, W.b.id);
  const stop = await api("portalrevoke", { method: "POST", body: { id: inv.body.record.id } });
  assert.equal(stop.status, 200);
  assert.ok(stop.body.signedOut >= 1);
  assert.equal((await portal("portalhome", { cookie })).status, 401);
  // A stopped address gets the same answer and no email.
  sent.length = 0;
  PT._resetLimits();
  const again = await portal("portallink", { method: "POST", body: { email: "carol@example.com" } });
  assert.equal(again.body.message, PT.LINK_SENT);
  assert.equal(sent.length, 0);
  // A stop entry on the tenancy's own email blocks it too.
  const own = await make("portalAccess", { tenancy: W.b.id, email: "bob@example.com", revoked: true });
  assert.equal((await PT.tenanciesFor("bob@example.com", E.context())).length, 0);
  await api("portalrestore", { method: "POST", body: { id: own.id } });
  assert.equal((await PT.tenanciesFor("bob@example.com", E.context())).length, 1);
  // Ended tenancies cannot be invited.
  assert.equal((await api("portalinvite", { method: "POST", body: { tenancy: W.ended.id } })).status, 400);
  // A member without lettings cannot use the office routes.
  assert.equal(Perm.canRoute({ role: "member", permissions: { grants: "edit" } }, "POST", "POST portalinvite", "portal"), false);
});

test("sign-in requests are rate limited per address", async () => {
  sent.length = 0;
  PT._resetLimits();
  for (let i = 0; i < 5; i++) {
    const r = await portal("portallink", { method: "POST", body: { email: "ann@example.com" } });
    assert.equal(r.body.message, PT.LINK_SENT);
  }
  assert.equal(sent.length, 3);
});
