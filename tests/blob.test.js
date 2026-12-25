// Vercel Blob with the automatic credentials: a pretend private store that
// refuses anything without the right token, store and access headers.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const CTX = Symbol.for("@vercel/request-context");

function fakeStore(t) {
  const files = new Map();
  const calls = [];
  t.mock.method(global, "fetch", async (url, opts) => {
    const u = new URL(url);
    calls.push({ url: String(url), opts });
    const h = opts.headers || {};
    const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => "" });
    if (h.authorization !== "Bearer short-lived") return { ok: false, status: 403, text: async () => "forbidden" };
    if (u.hostname === "abc.private.blob.vercel-storage.com") {
      const f = files.get(decodeURIComponent(u.pathname.slice(1)));
      return { ...json(JSON.parse(String(f.body[0] === 123 || typeof f.body === "string" ? f.body : "{}"))), arrayBuffer: async () => f.body };
    }
    assert.equal(u.origin + u.pathname.replace(/\/(delete)?$/, ""), "https://vercel.com/api/blob");
    assert.equal(h["x-vercel-blob-store-id"], "abc");
    if (opts.method === "PUT") {
      if (h["x-vercel-blob-access"] !== "private") return { ok: false, status: 400, text: async () => "store is private" };
      const pathname = u.searchParams.get("pathname");
      const url2 = `https://abc.private.blob.vercel-storage.com/${pathname.split("/").map(encodeURIComponent).join("/")}`;
      files.set(pathname, { body: opts.body, url: url2 });
      return json({ url: url2, pathname });
    }
    if (opts.method === "POST") {
      for (const x of JSON.parse(opts.body).urls) for (const [k, f] of files) if (f.url === x) files.delete(k);
      return json({});
    }
    return json({ hasMore: false, blobs: [...files].filter(([k]) => k.startsWith(u.searchParams.get("prefix"))).map(([k, f]) => ({ pathname: k, url: f.url, size: f.body.length, uploadedAt: f.at || new Date().toISOString() })) });
  });
  return { files, calls };
}

test("backups and documents work with a private store and no long-lived token", async (t) => {
  delete process.env.BLOB_READ_WRITE_TOKEN;
  process.env.BLOB_STORE_ID = "store_abc";
  process.env.BACKUP_KEY = "a-long-enough-backup-key";
  process.env.DOCS_KEY = "a-long-enough-docs-key";
  const had = globalThis[CTX];
  globalThis[CTX] = { get: () => ({ headers: { "x-vercel-oidc-token": "short-lived" } }) };
  t.after(() => {
    globalThis[CTX] = had;
    for (const k of ["BLOB_STORE_ID", "BACKUP_KEY", "DOCS_KEY"]) delete process.env[k];
  });
  const cookie = await H.signIn();
  const { store } = require("../api/_lib/store");
  const backup = require("../api/_lib/backup");
  const docstore = require("../api/_lib/docstore");
  await store.put("reg:parcels", { id: "LP-1", name: "Test Wood" });
  const { files, calls } = fakeStore(t);

  assert.equal(backup.isBlobConfigured(), true);
  const saved = await backup.nightly(new Date("2027-03-01T02:30:00Z"));
  assert.equal(saved.pathname, "backups/estate-2027-03-01.json");
  assert.doesNotMatch(String(files.get(saved.pathname).body), /Test Wood/); // encrypted
  const back = await backup.loadFromBlob(saved.pathname);
  assert.match(JSON.stringify(back), /Test Wood/);
  const shown = await H.call(require("../api/admin"), { query: { r: "backups" }, cookie });
  assert.deepEqual([shown.body.configured, shown.body.backups.length], [true, 1]);

  files.get(saved.pathname).at = "2026-01-01T00:00:00Z";
  assert.equal(await backup.pruneOld(new Date("2027-03-01T02:30:00Z")), 1);
  assert.equal(files.size, 0);

  assert.equal(docstore.configured(), "blob");
  const put = await docstore.put({ key: "docs/field/A b.jpg", buffer: Buffer.from("photo"), contentType: "image/jpeg" });
  assert.deepEqual([...files.keys()], ["docs/field/A b.jpg"]);
  assert.equal((await docstore.get(put)).buffer.toString(), "photo");
  await docstore.remove(put);
  assert.equal(files.size, 0);

  // Credentials go to Vercel only.
  const n = calls.length;
  await assert.rejects(require("../api/_lib/blob").read("https://example.com/x"), /not in Vercel Blob/);
  assert.equal(calls.length, n);
  globalThis[CTX] = undefined;
  await assert.rejects(backup.listBackups(), /no storage credentials/);
});
