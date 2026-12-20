// npm test
// Estate documents: the three storage providers (SharePoint through Microsoft
// Graph, encrypted Vercel Blob, local files) with fetch mocked, and the
// upload, download, link, library and calendar routes.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.DOCS_FILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "estate-docs-"));
delete process.env.VERCEL;
delete process.env.BLOB_READ_WRITE_TOKEN;
for (const k of ["SHAREPOINT_TENANT_ID", "SHAREPOINT_CLIENT_ID", "SHAREPOINT_CLIENT_SECRET", "SHAREPOINT_DRIVE_ID", "SHAREPOINT_FOLDER"]) delete process.env[k];

const docstore = require("../api/_lib/docstore");
const docs = require("../api/_lib/estate/documents");

const realFetch = global.fetch;
function mockFetch(handler) {
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    const call = { url: String(url), method: opts.method || "GET", headers: opts.headers || {}, body: opts.body };
    calls.push(call);
    return handler(call, calls);
  };
  return calls;
}
function restoreFetch() {
  global.fetch = realFetch;
}
function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function withSharePoint(fn) {
  return async () => {
    Object.assign(process.env, {
      SHAREPOINT_TENANT_ID: "tenant-1",
      SHAREPOINT_CLIENT_ID: "client-1",
      SHAREPOINT_CLIENT_SECRET: "secret-1",
      SHAREPOINT_DRIVE_ID: "b!drive",
    });
    docstore._resetTokenCache();
    try {
      await fn();
    } finally {
      for (const k of ["SHAREPOINT_TENANT_ID", "SHAREPOINT_CLIENT_ID", "SHAREPOINT_CLIENT_SECRET", "SHAREPOINT_DRIVE_ID"]) delete process.env[k];
      restoreFetch();
    }
  };
}

const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(200, 0x20), Buffer.from("\n%%EOF")]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

// --------------------------------------------------------------------------
// SharePoint
// --------------------------------------------------------------------------

test("sharepoint: token is cached, small files PUT to a sanitised path", withSharePoint(async () => {
  let tokens = 0;
  const calls = mockFetch((c) => {
    if (c.url.startsWith("https://login.microsoftonline.com/")) {
      tokens++;
      return json(200, { access_token: "tok-" + tokens, expires_in: 3600 });
    }
    if (c.method === "PUT") return json(201, { id: "ITEM1", name: "x.pdf", webUrl: "https://example.sharepoint.com/x.pdf" });
    return json(404, {});
  });
  assert.equal(docstore.configured(), "sharepoint");
  const out = await docstore.put({ storage: "sharepoint", key: "Tenancies/TN-AB12 Beck: Cottage?/2026-12-20 lease|v2.pdf", buffer: PDF, contentType: "application/pdf" });
  await docstore.put({ storage: "sharepoint", key: "Unfiled/b.pdf", buffer: PDF });
  assert.equal(tokens, 1, "second call reuses the token");
  assert.equal(out.key, "ITEM1");
  assert.equal(out.sha256, docstore.sha256(PDF));
  const tokenCall = calls[0];
  assert.match(tokenCall.url, /tenant-1\/oauth2\/v2\.0\/token$/);
  assert.match(String(tokenCall.body), /grant_type=client_credentials/);
  assert.match(String(tokenCall.body), /scope=https%3A%2F%2Fgraph\.microsoft\.com%2F\.default/);
  const put = calls[1];
  assert.equal(put.headers.authorization, "Bearer tok-1");
  assert.equal(put.url, "https://graph.microsoft.com/v1.0/drives/b!drive/root:/Estate%20backend/Tenancies/TN-AB12%20Beck%3A%20Cottage%3F/2026-12-20%20lease%7Cv2.pdf:/content?@microsoft.graph.conflictBehavior=rename");

  // The documents module sanitises before it gets that far.
  assert.equal(docstore.sanitiseName('Beck: "Cottage" <1>?/\\|*.'), "Beck- -Cottage- -1------");
  const long = docstore.sanitiseName("a".repeat(300) + ".pdf");
  assert.equal(long.length, 200);
  assert.ok(long.endsWith(".pdf"));
}));

test("sharepoint: token refreshes shortly before expiry", withSharePoint(async () => {
  let tokens = 0;
  mockFetch(() => json(200, { access_token: "t" + ++tokens, expires_in: 3600 }));
  const now = Date.now();
  assert.equal(await docstore.graphToken(now), "t1");
  assert.equal(await docstore.graphToken(now + 50 * 60 * 1000), "t1");
  assert.equal(await docstore.graphToken(now + 56 * 60 * 1000), "t2");
}));

test("sharepoint: large files go through an upload session in 320 KiB multiples", withSharePoint(async () => {
  const big = Buffer.alloc(docstore.SIMPLE_MAX + 1500 * 1024, 7);
  const ranges = [];
  const calls = mockFetch((c) => {
    if (c.url.includes("login.microsoftonline.com")) return json(200, { access_token: "tok", expires_in: 3600 });
    if (c.url.endsWith(":/createUploadSession")) return json(200, { uploadUrl: "https://example.sharepoint.com/upload?tempauth=abc", expirationDateTime: "2026-12-21T00:00:00Z" });
    if (c.url.startsWith("https://example.sharepoint.com/upload")) {
      assert.equal(c.headers.authorization, undefined, "no token on the pre-authenticated URL");
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(c.headers["content-range"]);
      ranges.push([Number(m[1]), Number(m[2]), Number(m[3])]);
      const done = Number(m[2]) + 1 === Number(m[3]);
      return done ? json(201, { id: "BIG1", name: "big.pdf" }) : json(202, { nextExpectedRanges: [`${Number(m[2]) + 1}-`] });
    }
    return json(500, {});
  });
  const out = await docstore.put({ storage: "sharepoint", key: "Plans/big.pdf", buffer: big });
  assert.equal(out.key, "BIG1");
  assert.ok(calls.some((c) => c.url.endsWith("root:/Estate%20backend/Plans/big.pdf:/createUploadSession")));
  assert.ok(ranges.length >= 2);
  for (const [s, e] of ranges.slice(0, -1)) assert.equal((e - s + 1) % docstore.CHUNK_UNIT, 0, "chunk is a multiple of 320 KiB");
  assert.equal(ranges.at(-1)[1] + 1, big.length);
  assert.equal(ranges[0][0], 0);
  for (let i = 1; i < ranges.length; i++) assert.equal(ranges[i][0], ranges[i - 1][1] + 1);
}));

test("sharepoint: download follows the redirect, delete calls Graph", withSharePoint(async () => {
  const calls = mockFetch((c) => {
    if (c.url.includes("login.microsoftonline.com")) return json(200, { access_token: "tok", expires_in: 3600 });
    // fetch follows a 302 itself; the mock answers as the final response would.
    if (c.url.endsWith("/items/ITEM1/content")) {
      const r = new Response(PDF, { status: 200, headers: { "content-type": "application/pdf" } });
      Object.defineProperty(r, "redirected", { value: true });
      return r;
    }
    if (c.method === "DELETE") return new Response(null, { status: 204 });
    return json(404, {});
  });
  const got = await docstore.get({ storage: "sharepoint", key: "ITEM1" });
  assert.deepEqual(got.buffer, PDF);
  assert.equal(got.contentType, "application/pdf");
  await docstore.remove({ storage: "sharepoint", key: "ITEM1" });
  const del = calls.find((c) => c.method === "DELETE");
  assert.equal(del.url, "https://graph.microsoft.com/v1.0/drives/b!drive/items/ITEM1");
}));

// --------------------------------------------------------------------------
// Blob and file
// --------------------------------------------------------------------------

test("blob: files are encrypted, round trip, and refused without DOCS_KEY", async () => {
  process.env.BLOB_READ_WRITE_TOKEN = "blob-token";
  delete process.env.DOCS_KEY;
  const uploaded = {};
  mockFetch((c) => {
    if (c.method === "PUT") {
      uploaded.body = Buffer.from(c.body);
      uploaded.headers = c.headers;
      uploaded.url = c.url;
      return json(200, { url: "https://store.public.blob.vercel-storage.com/docs/x-abc.pdf", pathname: "docs/x-abc.pdf" });
    }
    if (c.url === "https://store.public.blob.vercel-storage.com/docs/x-abc.pdf") return new Response(uploaded.body, { status: 200 });
    if (c.url.endsWith("/delete")) {
      uploaded.deleted = JSON.parse(c.body).urls;
      return json(200, {});
    }
    return json(404, {});
  });
  try {
    assert.equal(docstore.configured(), "blob");
    await assert.rejects(docstore.put({ storage: "blob", key: "docs/properties/PR-1/abc-lease.pdf", buffer: PDF }), /DOCS_KEY/);
    process.env.DOCS_KEY = "a-long-test-key-for-documents";
    const out = await docstore.put({ storage: "blob", key: "docs/properties/PR-1/abc-lease.pdf", buffer: PDF });
    assert.equal(uploaded.headers["x-add-random-suffix"], "1");
    assert.equal(uploaded.url, "https://blob.vercel-storage.com/docs/properties/PR-1/abc-lease.pdf");
    assert.ok(!uploaded.body.includes(Buffer.from("%PDF")), "uploaded bytes are encrypted");
    assert.ok(!out.key.includes("blob.vercel-storage.com"), "the URL is not kept in the clear");
    assert.ok(out.iv && out.tag && out.salt);
    const back = await docstore.get({ storage: "blob", key: out.key, iv: out.iv, tag: out.tag, salt: out.salt });
    assert.deepEqual(back.buffer, PDF);
    await assert.rejects(docstore.get({ storage: "blob", key: out.key, iv: out.iv, tag: Buffer.alloc(16).toString("base64"), salt: out.salt }), /wrong DOCS_KEY|damaged/);
    await docstore.remove({ storage: "blob", key: out.key });
    assert.deepEqual(uploaded.deleted, ["https://store.public.blob.vercel-storage.com/docs/x-abc.pdf"]);
  } finally {
    delete process.env.BLOB_READ_WRITE_TOKEN;
    delete process.env.DOCS_KEY;
    restoreFetch();
  }
});

test("file: round trip, and keys can't escape the folder", async () => {
  assert.equal(docstore.configured(), "file");
  const out = await docstore.put({ storage: "file", key: "../../etc/lease.pdf", buffer: PDF });
  assert.match(out.key, /^[a-f0-9]{32}-lease\.pdf$/);
  assert.deepEqual((await docstore.get({ storage: "file", key: out.key })).buffer, PDF);
  await assert.rejects(docstore.get({ storage: "file", key: "../estate.json" }), /Not a stored document key/);
  await docstore.remove({ storage: "file", key: out.key });
  await assert.rejects(docstore.get({ storage: "file", key: out.key }), /ENOENT/);
});

test("document types are guessed from the file name", () => {
  assert.equal(docs.inferType("Beck Cottage lease 2019.pdf"), "lease");
  assert.equal(docs.inferType("grazing_licence.docx"), "licence");
  assert.equal(docs.inferType("gas safety 2026.pdf"), "certificate");
  assert.equal(docs.inferType("EICR Moss Howe unit 4.pdf"), "certificate");
  assert.equal(docs.inferType("s25 notice school.pdf"), "notice-served");
  assert.equal(docs.inferType("S21-notice.pdf"), "notice-served");
  assert.equal(docs.inferType("woodland plan.pdf"), "plan-map");
  assert.equal(docs.inferType("valuation 2025.pdf"), "valuation");
  assert.equal(docs.inferType("invoice 123.pdf"), "invoice");
  assert.equal(docs.inferType("IMG_0042.jpg"), "photo");
  assert.equal(docs.inferType("notes.txt"), "other");
});

// --------------------------------------------------------------------------
// Routes
// --------------------------------------------------------------------------

async function setup() {
  const owner = await H.signIn();
  const prop = await H.estate("item", { method: "POST", query: { reg: "properties" }, cookie: owner, body: { name: "Doc Test Cottage", kind: "dwelling" } });
  const ten = await H.estate("item", { method: "POST", query: { reg: "tenancies" }, cookie: owner, body: { property: prop.body.record.id, tenant: "A. Tenant", tenancyType: "ast", status: "current" } });
  const person = await H.estate("item", { method: "POST", query: { reg: "people" }, cookie: owner, body: { name: "Pat Example", role: "Forester", business: "woodlands", employmentType: "employee" } });
  assert.equal(person.status, 200, JSON.stringify(person.body));
  return { owner, prop: prop.body.record, ten: ten.body.record, person: person.body.record };
}

function upload(cookie, body) {
  return H.estate("docupload", { method: "POST", cookie, body });
}

test("docupload: validation, storage, duplicates, download, access, library, calendar", async () => {
  const { owner, prop, ten, person } = await setup();
  const link = `tenancies:${ten.id}`;

  // Validation.
  assert.match((await upload(owner, { filename: "run.exe", dataBase64: "TVo=" })).body.error, /can't be stored/);
  assert.match((await upload(owner, { filename: "lease.pdf", dataBase64: Buffer.from("MZ not a pdf").toString("base64") })).body.error, /does not look like a real \.pdf/);
  assert.match((await upload(owner, { filename: "photo.png", dataBase64: PDF.toString("base64") })).body.error, /real \.png/);
  const tooBig = Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(docs.MAX_DIRECT, 1)]);
  const big = await upload(owner, { filename: "big.pdf", dataBase64: tooBig.toString("base64") });
  assert.equal(big.status, 400);
  assert.match(big.body.error, /3\.2 MB.*4\.5 MB.*SharePoint/);
  assert.match((await upload(owner, { filename: "lease.pdf", dataBase64: PDF.toString("base64"), links: ["nowhere:XX-1"] })).body.error, /no register/);
  assert.match((await upload(owner, { filename: "lease.pdf", dataBase64: PDF.toString("base64"), links: ["tenancies:TN-NOPE"] })).body.error, /not found/);

  // A good upload: type guessed, property filled from the tenancy link? No:
  // the tenancy link fills the tenancy field.
  const made = await upload(owner, { filename: "Beck Cottage lease.pdf", contentType: "application/pdf", dataBase64: "data:application/pdf;base64," + PDF.toString("base64"), links: [link], expires: "2027-01-10" });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const doc = made.body.record;
  assert.equal(doc.docType, "lease");
  assert.equal(doc.title, "Beck Cottage lease");
  assert.equal(doc.tenancy, ten.id);
  assert.equal(doc.storage, "file");
  assert.equal(doc.size, PDF.length);
  assert.equal(doc.key, undefined, "storage key is not sent to the browser");

  // The same file to the same record comes back as the existing one.
  const dup = await upload(owner, { filename: "copy.pdf", dataBase64: PDF.toString("base64"), links: [link] });
  assert.equal(dup.body.duplicate, true);
  assert.equal(dup.body.record.id, doc.id);
  // To a different record it is a new document.
  const other = await upload(owner, { filename: "copy.pdf", dataBase64: PDF.toString("base64"), links: [`properties:${prop.id}`] });
  assert.notEqual(other.body.record.id, doc.id);

  // Generic edits can't change the links or the storage key.
  await H.estate("item", { method: "PATCH", query: { reg: "docs", id: doc.id }, cookie: owner, body: { links: [], key: "x", title: "Beck Cottage lease 2019" } });
  const item = await H.estate("item", { query: { reg: "docs", id: doc.id }, cookie: owner });
  assert.deepEqual(item.body.record.links, [link]);
  assert.equal(item.body.record.title, "Beck Cottage lease 2019");
  assert.equal(item.body.related.links[0].title.length > 0, true);

  // Download, inline and as attachment, with safe headers, and audited.
  const dl = await H.estate("docdownload", { query: { id: doc.id, inline: "1" }, cookie: owner });
  assert.equal(dl.status, 200);
  assert.deepEqual(Buffer.from(dl.text), PDF);
  assert.equal(dl.headers["content-type"], "application/pdf");
  assert.match(dl.headers["content-disposition"], /^inline; filename="Beck Cottage lease\.pdf"/);
  assert.equal(dl.headers["x-content-type-options"], "nosniff");
  assert.equal(dl.headers["cache-control"], "no-store");
  const att = await H.estate("docdownload", { query: { id: doc.id }, cookie: owner });
  assert.match(att.headers["content-disposition"], /^attachment;/);
  const { store } = require("../api/_lib/store");
  const log = await store.readLog("activity", 50);
  assert.ok(log.some((e) => e.action === "opened document" && e.ref === doc.id));

  // docsfor finds it from the tenancy page.
  const forTen = await H.estate("docsfor", { query: { reg: "tenancies", id: ten.id }, cookie: owner });
  assert.equal(forTen.body.documents.length, 1);
  assert.equal(forTen.body.documents[0].id, doc.id);

  // A document attached to a people record: an estate-only manager can't open it.
  const hr = await upload(owner, { filename: "contract.pdf", dataBase64: Buffer.concat([PDF, Buffer.from("hr")]).toString("base64"), links: [`people:${person.id}`, `properties:${prop.id}`] });
  assert.equal(hr.status, 200, JSON.stringify(hr.body));
  const admin = require("../api/admin");
  await H.call(admin, { method: "POST", query: { r: "users" }, cookie: owner, body: { name: "Lettings", email: "lettings-docs@example.com", password: "lets-lets-lets", businesses: ["estate"] } });
  const kate = await H.signIn("lettings-docs@example.com", "lets-lets-lets");
  assert.equal((await H.estate("docdownload", { query: { id: hr.body.record.id }, cookie: kate })).status, 403);
  assert.equal((await H.estate("docdownload", { query: { id: doc.id }, cookie: kate })).status, 200);
  const kateLib = await H.estate("doclibrary", { query: {}, cookie: kate });
  assert.ok(!kateLib.body.documents.some((d) => d.id === hr.body.record.id), "hidden from the library too");
  assert.equal((await H.estate("doclink", { method: "POST", cookie: kate, body: { id: doc.id, link: `people:${person.id}` } })).status, 403);
  assert.equal((await H.estate("docdelete", { method: "POST", cookie: kate, body: { id: doc.id } })).status, 403);

  // Link and unlink.
  const linked = await H.estate("doclink", { method: "POST", cookie: owner, body: { id: doc.id, link: `properties:${prop.id}` } });
  assert.ok(linked.body.record.links.includes(`properties:${prop.id}`));
  assert.equal(linked.body.record.property, prop.id);
  const unlinked = await H.estate("docunlink", { method: "POST", cookie: owner, body: { id: doc.id, link: `properties:${prop.id}` } });
  assert.ok(!unlinked.body.record.links.includes(`properties:${prop.id}`));
  assert.equal(unlinked.body.record.property, null);

  // Library search and filters.
  const byWord = await H.estate("doclibrary", { query: { q: "beck" }, cookie: owner });
  assert.ok(byWord.body.documents.some((d) => d.id === doc.id));
  assert.ok(!byWord.body.documents.some((d) => d.id === hr.body.record.id));
  const byTenant = await H.estate("doclibrary", { query: { q: "a. tenant" }, cookie: owner });
  assert.ok(byTenant.body.documents.some((d) => d.id === doc.id), "finds by the linked record's name");
  const byType = await H.estate("doclibrary", { query: { docType: "lease" }, cookie: owner });
  assert.ok(byType.body.documents.every((d) => d.docType === "lease"));
  const byReg = await H.estate("doclibrary", { query: { reg: "people" }, cookie: owner });
  assert.deepEqual(byReg.body.documents.map((d) => d.id), [hr.body.record.id]);

  // Expiring and the calendar.
  const exp = await H.estate("docexpiring", { cookie: owner });
  assert.ok(exp.body.documents.some((d) => d.id === doc.id));
  const ctx = require("../api/_lib/estate").context({ today: "2026-12-20" });
  const obs = await docs.obligations(ctx);
  const ob = obs.find((o) => o.ref.id === doc.id);
  assert.equal(ob.date, "2027-01-10");
  assert.match(ob.title, /expires/);
  const sum = await H.estate("summary", { cookie: owner });
  assert.ok(sum.body.documents.documents >= 3);
  assert.equal(sum.body.documents.provider, "file");

  // Delete removes the file and the record.
  const keyBefore = (await store.get("reg:docs", other.body.record.id)).key;
  const del = await H.estate("docdelete", { method: "POST", cookie: owner, body: { id: other.body.record.id } });
  assert.equal(del.status, 200);
  assert.equal(await store.get("reg:docs", other.body.record.id), null);
  assert.ok(!fs.existsSync(path.join(process.env.DOCS_FILE_DIR, keyBefore)));
  const cfg = await H.estate("docconfig", { cookie: owner });
  assert.equal(cfg.body.provider, "file");
  assert.equal(cfg.body.largeUploads, false);
});

test("large uploads: session then completion, checked against SharePoint", withSharePoint(async () => {
  const { owner, prop } = await setup();
  const kept = {};
  mockFetch((c) => {
    if (c.url.includes("login.microsoftonline.com")) return json(200, { access_token: "tok", expires_in: 3600 });
    if (c.url.endsWith(":/createUploadSession")) {
      kept.sessionUrl = c.url;
      return json(200, { uploadUrl: "https://example.sharepoint.com/upload?tempauth=abc" });
    }
    if (c.url.includes("/items/BIGITEM")) {
      const folder = decodeURIComponent(kept.sessionUrl.split("/root:/")[1].split(":/")[0]).split("/").slice(0, -1).join("/");
      return json(200, { id: "BIGITEM", name: "plan.pdf", size: 9000000, webUrl: "https://example.sharepoint.com/plan.pdf", parentReference: { path: `/drives/b!drive/root:/${folder}` } });
    }
    if (c.url.includes("/items/WRONG")) return json(200, { id: "WRONG", size: 5, parentReference: { path: "/drives/b!drive/root:/Elsewhere" } });
    return json(404, {});
  });
  const cfg = await H.estate("docconfig", { cookie: owner });
  assert.equal(cfg.body.largeUploads, true);
  const s = await H.estate("docuploadsession", { method: "POST", cookie: owner, body: { filename: "Estate plan.pdf", size: 9000000, links: [`properties:${prop.id}`] } });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.match(s.body.uploadUrl, /^https:\/\/example\.sharepoint\.com\/upload/);
  assert.equal(s.body.chunkSize % docstore.CHUNK_UNIT, 0);
  assert.match(kept.sessionUrl, /root:\/Estate%20backend\/Properties\/PR-[A-Z0-9]+%20Doc%20Test%20Cottage\/2\d{3}-\d\d-\d\d%20Estate%20plan\.pdf:\/createUploadSession$/);
  const wrong = await H.estate("docuploadcomplete", { method: "POST", cookie: owner, body: { sessionKey: s.body.sessionKey, itemId: "WRONG" } });
  assert.match(wrong.body.error, /does not match/);
  const done = await H.estate("docuploadcomplete", { method: "POST", cookie: owner, body: { sessionKey: s.body.sessionKey, itemId: "BIGITEM" } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.record.storage, "sharepoint");
  assert.equal(done.body.record.docType, "plan-map");
  assert.equal(done.body.record.property, prop.id);
  const again = await H.estate("docuploadcomplete", { method: "POST", cookie: owner, body: { sessionKey: s.body.sessionKey, itemId: "BIGITEM" } });
  assert.equal(again.status, 400, "a session is used once");
}));
