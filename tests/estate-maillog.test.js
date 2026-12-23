// node --test tests/estate-maillog.test.js
// Outlook email logging with Microsoft Graph stood in for: the delta query
// across Inbox and Sent Items, matching to tenants, filing on the one open
// case or leaving unfiled, logging each message once, the delta link kept
// for the next run, the cron secret, and filing or ignoring unfiled emails.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.MAILLOG_MAILBOX = "office@estate.example";
process.env.MAILLOG_TENANT_ID = "tenant-id";
process.env.MAILLOG_CLIENT_ID = "client-id";
process.env.MAILLOG_CLIENT_SECRET = "client-secret";
process.env.CRON_SECRET = "cron-secret-for-tests";

const ML = require("../api/_lib/estate/maillog");
const PT = require("../api/_lib/estate/portal");
const E = require("../api/_lib/estate");
const Perm = require("../api/_lib/permissions");
const { store } = require("../api/_lib/store");

for (const [name, mod] of [["portal", PT], ["maillog", ML]]) {
  if (!E.MODULES.some((m) => m.name === name)) {
    E.MODULES.push({ name, ...mod });
    for (const reg of mod.registers) E.REGISTERS[reg.name] = { ...reg, area: reg.area || mod.area, module: name };
  }
}
for (const r of ["portalAccess", "mailItems"]) if (!Perm.REGISTER_GROUP[r]) Perm.REGISTER_GROUP[r] = "lettings";
for (const m of ["portal", "maillog"]) if (!Perm.MODULE_GROUP[m]) Perm.MODULE_GROUP[m] = "lettings";

const estate = require("../api/estate");

let owner;
const api = (r, opts = {}) => H.estate(r, { ...opts, cookie: owner });
async function make(reg, body) {
  const res = await api("item", { method: "POST", query: { reg }, body });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.record;
}

// A pretend Graph: pages per folder, keyed by the URL asked for.
const pages = new Map();
const asked = [];
function json(status, data) {
  return { ok: status < 300, status, json: async () => data, text: async () => JSON.stringify(data) };
}
ML.http.fetch = async (url, opts = {}) => {
  asked.push({ url, opts });
  if (url.startsWith("https://login.microsoftonline.com/")) return json(200, { access_token: "tok", expires_in: 3600 });
  assert.equal(opts.headers.authorization, "Bearer tok");
  assert.match(opts.headers.prefer, /ImmutableId/);
  for (const [key, page] of pages) if (url.includes(key)) return typeof page === "function" ? page(url) : json(200, page);
  return json(404, { error: "no page for " + url });
};
function msg(id, over) {
  return { id, internetMessageId: `<${id}@mail>`, subject: `Subject ${id}`, receivedDateTime: "2026-12-20T10:15:00Z", webLink: `https://outlook.office.com/owa/?ItemID=${id}`, body: { contentType: "text", content: `Body of ${id}` }, ...over };
}
const from = (a) => ({ emailAddress: { address: a } });

const W = {};
test.before(async () => {
  owner = await H.signIn();
  W.p = await make("properties", { name: "Lane End", kind: "dwelling" });
  W.p2 = await make("properties", { name: "Low Fold", kind: "dwelling" });
  W.a = await make("tenancies", { property: W.p.id, tenant: "Ann Example", status: "current", tenantEmail: "ann@example.com" });
  W.b = await make("tenancies", { property: W.p2.id, tenant: "Bob Sample", status: "current", tenantEmail: "bob@example.com" });
  W.case = (await api("caseopen", { method: "POST", body: { title: "Boiler noise", category: "general-enquiry", tenancy: W.a.id, status: "waiting-tenant" } })).body.record;
  // A second named person on Bob's tenancy, through the portal access list.
  await make("portalAccess", { tenancy: W.b.id, email: "bea@example.com" });
});

test("the cron route needs the secret", async () => {
  const no = await H.call(estate, { method: "GET", query: { r: "maillog" }, headers: { authorization: "Bearer wrong" } });
  // Until the lead wires the route in, call the module's handler directly.
  const res = await H.call(ML.cron, { method: "GET", headers: { authorization: "Bearer wrong" } });
  assert.equal(res.status, 401);
  assert.ok([401, 404].includes(no.status));
});

test("a run logs tenant emails once, files on the one open case, and keeps the delta link", async () => {
  pages.set("/mailFolders/inbox/messages/delta?", {
    value: [
      msg("in-1", { from: from("Ann@Example.com") }),
      msg("in-2", { from: from("stranger@example.org") }),
      msg("in-3", { from: from("bea@example.com"), body: { content: "x".repeat(5000) } }),
      { id: "gone", "@removed": { reason: "deleted" } },
    ],
    "@odata.nextLink": "https://graph.microsoft.com/v1.0/inbox-page-2",
  });
  pages.set("inbox-page-2", { value: [msg("in-1", { from: from("ann@example.com") })], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/inbox-delta-1" });
  pages.set("/mailFolders/sentitems/messages/delta?", {
    value: [msg("out-1", { from: from("office@estate.example"), toRecipients: [from("office@estate.example"), from("bob@example.com")], sentDateTime: "2026-12-21T08:00:00Z", receivedDateTime: "2026-12-21T08:00:00Z" })],
    "@odata.deltaLink": "https://graph.microsoft.com/v1.0/sent-delta-1",
  });
  const res = await H.call(ML.cron, { method: "GET", headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.error, null);
  assert.equal(res.body.filed, 1);
  assert.equal(res.body.unfiled, 2);
  assert.equal(res.body.notTenant, 1);
  assert.equal(res.body.duplicate, 1, "in-1 seen on both pages is logged once");
  // The first query only looks back MAILLOG_SINCE_DAYS.
  assert.ok(asked.some((a) => /\$filter=receivedDateTime%20ge%20/.test(a.url)));

  const items = await store.list(E.collection("mailItems"));
  assert.equal(items.length, 3);
  const ann = items.find((x) => x.messageId === "in-1");
  assert.equal(ann.status, "filed");
  assert.equal(ann.case, W.case.id);
  const comms = await store.list(E.collection("comms"));
  const annEntry = comms.find((c) => c.id === ann.comms);
  assert.equal(annEntry.case, W.case.id);
  assert.equal(annEntry.direction, "in");
  assert.equal(annEntry.channel, "email");
  assert.equal(annEntry.at, "2026-12-20T10:15");
  assert.equal(annEntry.subject, "Subject in-1");
  // A reply from the tenant moves a case that was waiting on them.
  assert.equal((await store.get(E.collection("cases"), W.case.id)).status, "in-progress");
  const bea = items.find((x) => x.messageId === "in-3");
  assert.equal(bea.status, "unfiled");
  assert.equal(bea.tenancy, W.b.id);
  const beaEntry = comms.find((c) => c.id === bea.comms);
  assert.equal(beaEntry.case, null);
  assert.ok(beaEntry.body.length <= 2001);
  const sentItem = items.find((x) => x.messageId === "out-1");
  assert.equal(sentItem.direction, "out");
  assert.equal(sentItem.counterpart, "bob@example.com");
  const state = await store.getDoc(ML.STATE_DOC);
  assert.equal(state.inbox.delta, "https://graph.microsoft.com/v1.0/inbox-delta-1");
  assert.equal(state.sentitems.delta, "https://graph.microsoft.com/v1.0/sent-delta-1");

  // The next run asks for the delta links, and a repeat of a message logs nothing.
  asked.length = 0;
  pages.set("inbox-delta-1", { value: [msg("in-1", { from: from("ann@example.com") })], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/inbox-delta-2" });
  pages.set("sent-delta-1", { value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/sent-delta-2" });
  const second = await ML.sync(E.context());
  assert.equal(second.duplicate, 1);
  assert.equal(second.filed + second.unfiled, 0);
  assert.ok(asked.some((a) => a.url.includes("inbox-delta-1")));
  assert.equal((await store.list(E.collection("mailItems"))).length, 3);
  assert.equal((await store.getDoc(ML.STATE_DOC)).inbox.delta, "https://graph.microsoft.com/v1.0/inbox-delta-2");
});

test("a token Graph no longer accepts starts again from the look-back", async () => {
  pages.set("inbox-delta-2", () => json(410, { error: { code: "SyncStateNotFound" } }));
  pages.set("sent-delta-2", { value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/sent-delta-3" });
  pages.set("/mailFolders/inbox/messages/delta?", { value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/inbox-delta-fresh" });
  const r = await ML.sync(E.context());
  assert.equal(r.error, null);
  assert.equal((await store.getDoc(ML.STATE_DOC)).inbox.delta, "https://graph.microsoft.com/v1.0/inbox-delta-fresh");
});

test("unfiled emails can be filed to a case or ignored", async () => {
  const list = await api("mailunfiled");
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.items.length, 2);
  const bea = list.body.items.find((x) => x.counterpart === "bea@example.com");
  assert.equal(bea.property, "Low Fold");
  const bobCase = (await api("caseopen", { method: "POST", body: { title: "Fence", category: "general-enquiry", tenancy: W.b.id } })).body.record;
  // Not a case of this tenancy.
  assert.equal((await api("mailfile", { method: "POST", body: { id: bea.id, case: W.case.id } })).status, 400);
  const filed = await api("mailfile", { method: "POST", body: { id: bea.id, case: bobCase.id } });
  assert.equal(filed.status, 200, JSON.stringify(filed.body));
  assert.equal((await store.get(E.collection("comms"), bea.comms)).case, bobCase.id);
  const other = list.body.items.find((x) => x.id !== bea.id);
  assert.equal((await api("mailignore", { method: "POST", body: { id: other.id } })).status, 200);
  assert.equal((await store.get(E.collection("comms"), other.comms)).archived, true);
  assert.equal((await api("mailunfiled")).body.items.length, 0);
});

test("not set up: a clean answer, nothing asked of Graph", async () => {
  const keep = process.env.MAILLOG_MAILBOX;
  delete process.env.MAILLOG_MAILBOX;
  asked.length = 0;
  try {
    const r = await ML.sync(E.context());
    assert.equal(r.ran, false);
    assert.equal(asked.length, 0);
    assert.equal((await api("mailstatus")).body.configured, false);
  } finally {
    process.env.MAILLOG_MAILBOX = keep;
  }
});
