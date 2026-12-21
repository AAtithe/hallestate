// Where the estate's documents (leases, licences, certificates, plans, photos,
// notices served, grant agreements, valuations) are kept.
//
// Three providers share one interface:
//   put({ key, buffer, contentType, folder? }) -> { storage, key, size, sha256, url?, ... }
//   get({ storage, key, ... })                 -> { buffer, contentType }
//   remove({ storage, key })
//   configured()                               -> provider name or null
//
// "sharepoint" is preferred: the estate already uses Microsoft 365, so files
// sit in a SharePoint document library the office can open, back up and
// search, and the backend only keeps the index. "blob" (Vercel Blob) is the
// fallback; Blob files can be read by anyone who has the link, so every file
// is encrypted here before upload. "file" keeps files on disk under .data/docs
// for development and tests only.
//
// A record remembers which provider holds its file, so documents stored before
// a move to SharePoint can still be opened.
//
// No packages: Microsoft Graph and Vercel Blob are both called with fetch.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const GRAPH = "https://graph.microsoft.com/v1.0";
const BLOB_API = "https://blob.vercel-storage.com";
const ALG = "aes-256-gcm";

// Graph accepts a plain PUT up to 4 MB; bigger files need an upload session.
const SIMPLE_MAX = 4 * 1024 * 1024;
// Upload session chunks must be multiples of 320 KiB. Ten of them is 3.2 MiB,
// under Vercel's 4.5 MB request limit and Graph's 60 MiB chunk limit.
const CHUNK_UNIT = 320 * 1024;
const CHUNK = CHUNK_UNIT * 10;

// ---------------------------------------------------------------------------
// Names and paths
// ---------------------------------------------------------------------------

// SharePoint refuses " * : < > ? / \ | in names, leading or trailing spaces
// and a trailing full stop. Long names break sync clients, so cap at 200,
// keeping the file extension.
function sanitiseName(name, max = 200) {
  let s = String(name || "")
    .replace(/[\u0000-\u001f"*:<>?/\\|]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (!s) s = "untitled";
  if (s.length > max) {
    const ext = (s.match(/\.[A-Za-z0-9]{1,8}$/) || [""])[0];
    s = s.slice(0, max - ext.length).trim() + ext;
  }
  return s;
}

// Each segment is encoded on its own so the slashes stay as folder breaks.
function encodePath(p) {
  return String(p)
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

// ---------------------------------------------------------------------------
// SharePoint (Microsoft Graph, app-only)
// ---------------------------------------------------------------------------
//
// Least privilege: give the Entra app the Graph application permission
// Sites.Selected, then grant it "write" on just the estate's site. It then
// cannot read any other site in the tenant, as it could with
// Sites.ReadWrite.All.

function spEnv() {
  const e = process.env;
  return {
    tenant: e.SHAREPOINT_TENANT_ID,
    clientId: e.SHAREPOINT_CLIENT_ID,
    secret: e.SHAREPOINT_CLIENT_SECRET,
    drive: e.SHAREPOINT_DRIVE_ID,
    folder: (e.SHAREPOINT_FOLDER || "Estate backend").replace(/^\/+|\/+$/g, ""),
  };
}

function spConfigured() {
  const e = spEnv();
  return Boolean(e.tenant && e.clientId && e.secret && e.drive);
}

// One token per tenant and app, reused until five minutes before it expires
// (they last about an hour), so a busy page does not ask Entra every time.
const tokenCache = new Map();

async function graphToken(now = Date.now()) {
  const e = spEnv();
  const cacheKey = `${e.tenant}|${e.clientId}`;
  const hit = tokenCache.get(cacheKey);
  if (hit && hit.expiresAt - 5 * 60 * 1000 > now) return hit.token;
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(e.tenant)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: e.clientId,
      client_secret: e.secret,
      scope: "https://graph.microsoft.com/.default",
      grant_type: "client_credentials",
    }).toString(),
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(`SharePoint sign-in failed (${res.status}): ${String(body.error_description || body.error || "").slice(0, 200)}`);
  }
  tokenCache.set(cacheKey, { token: body.access_token, expiresAt: now + Number(body.expires_in || 3600) * 1000 });
  return body.access_token;
}

async function graph(method, url, { body, headers = {}, raw = false, okStatuses = [] } = {}) {
  const token = await graphToken();
  const res = await fetch(url.startsWith("http") ? url : `${GRAPH}${url}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...headers },
    body,
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok && !okStatuses.includes(res.status)) {
    const detail = await res.text().catch(() => "");
    const err = new Error(`SharePoint HTTP ${res.status}: ${detail.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  if (raw) return res;
  if (res.status === 204) return null;
  return res.json().catch(() => null);
}

function drivePath(rel) {
  const e = spEnv();
  return `/drives/${encodeURIComponent(e.drive)}/root:/${encodePath(`${e.folder}/${rel}`)}:`;
}

// Starts a Graph upload session. The uploadUrl it returns is pre-authenticated
// (the token is inside the URL) and lasts a short while (hours, not days), so
// it can be handed to the signed-in browser for one file and nothing else.
async function spCreateSession(rel, conflict = "rename") {
  const body = JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": conflict } });
  const out = await graph("POST", `${drivePath(rel)}/createUploadSession`, { body, headers: { "content-type": "application/json" } });
  if (!out || !out.uploadUrl) throw new Error("SharePoint did not return an upload session.");
  return { uploadUrl: out.uploadUrl, expires: out.expirationDateTime || null, chunkSize: CHUNK };
}

// Sends a file through an upload session in byte ranges. No Authorization
// header: Graph rejects one on the pre-authenticated URL.
async function spUploadChunks(uploadUrl, buffer) {
  let item = null;
  for (let start = 0; start < buffer.length; start += CHUNK) {
    const end = Math.min(start + CHUNK, buffer.length) - 1;
    const res = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "content-length": String(end - start + 1), "content-range": `bytes ${start}-${end}/${buffer.length}` },
      body: buffer.subarray(start, end + 1),
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`SharePoint upload HTTP ${res.status}: ${detail.slice(0, 200)}`);
    }
    // 202 while more is expected; 200 or 201 with the driveItem at the end.
    if (res.status === 200 || res.status === 201) item = await res.json();
  }
  if (!item || !item.id) throw new Error("SharePoint did not confirm the upload.");
  return item;
}

const sharepoint = {
  name: "sharepoint",
  configured: spConfigured,
  async put({ key, buffer, contentType }) {
    let item;
    if (buffer.length <= SIMPLE_MAX) {
      item = await graph("PUT", `${drivePath(key)}/content?@microsoft.graph.conflictBehavior=rename`, {
        body: buffer,
        headers: { "content-type": contentType || "application/octet-stream" },
      });
    } else {
      const session = await spCreateSession(key);
      item = await spUploadChunks(session.uploadUrl, buffer);
    }
    return { storage: "sharepoint", key: item.id, size: buffer.length, sha256: sha256(buffer), url: item.webUrl || undefined, name: item.name };
  },
  // Graph answers with a 302 to a short-lived pre-authenticated download URL;
  // fetch follows it (and drops our Authorization header on the way).
  async get({ key }) {
    const res = await graph("GET", `/drives/${encodeURIComponent(spEnv().drive)}/items/${encodeURIComponent(key)}/content`, { raw: true });
    return { buffer: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get("content-type") || null };
  },
  async remove({ key }) {
    await graph("DELETE", `/drives/${encodeURIComponent(spEnv().drive)}/items/${encodeURIComponent(key)}`, { okStatuses: [404] });
  },
  async item(id) {
    return graph("GET", `/drives/${encodeURIComponent(spEnv().drive)}/items/${encodeURIComponent(id)}?$select=id,name,size,webUrl,file,parentReference`);
  },
  createSession: spCreateSession,
  uploadChunks: spUploadChunks,
  folderPath: (rel) => `${spEnv().folder}/${rel}`,
};

// ---------------------------------------------------------------------------
// Vercel Blob, encrypted
// ---------------------------------------------------------------------------

function docsKey() {
  const k = process.env.DOCS_KEY;
  return k && k.length >= 16 ? k : null;
}

// scrypt once per process makes a weak DOCS_KEY slow to guess; each file then
// gets its own key from HKDF with a random salt, which is fast.
let masterCache = null;
function master() {
  const secret = docsKey();
  if (!secret) throw new Error("DOCS_KEY is not set (16 or more characters), so documents are not uploaded to Blob. Blob files are public to anyone with the link.");
  if (!masterCache || masterCache.secret !== secret) {
    masterCache = { secret, key: crypto.scryptSync(secret, "witherslack-estate-docs", 32, { N: 16384, r: 8, p: 1 }) };
  }
  return masterCache.key;
}
function fileKey(salt) {
  return Buffer.from(crypto.hkdfSync("sha256", master(), salt, "estate-document", 32));
}

function seal(buffer, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv(ALG, key, iv);
  const data = Buffer.concat([c.update(buffer), c.final()]);
  return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data };
}
function unseal(data, key, iv, tag) {
  const d = crypto.createDecipheriv(ALG, key, Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  try {
    return Buffer.concat([d.update(data), d.final()]);
  } catch {
    throw new Error("Could not open the document: wrong DOCS_KEY or a damaged file.");
  }
}

// The Blob URL itself is kept encrypted in the record, so the browser, which
// sees whole records, never learns it.
function sealUrl(url) {
  const s = seal(Buffer.from(url, "utf8"), master());
  return `enc:${s.iv}.${s.tag}.${s.data.toString("base64")}`;
}
function openUrl(key) {
  const m = /^enc:([^.]+)\.([^.]+)\.(.+)$/.exec(String(key || ""));
  if (!m) throw new Error("Not a stored document key.");
  return unseal(Buffer.from(m[3], "base64"), master(), m[1], m[2]).toString("utf8");
}

function blobHeaders(extra) {
  return { authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}`, "x-api-version": "7", ...extra };
}
async function blobFetch(url, opts) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(60000) });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Vercel Blob HTTP ${res.status}: ${detail.slice(0, 200)}`);
  }
  return res;
}

const blob = {
  name: "blob",
  configured: () => Boolean(process.env.BLOB_READ_WRITE_TOKEN),
  // key here is the pathname: docs/{register}/{id}/{random}-{filename}
  async put({ key, buffer }) {
    const salt = crypto.randomBytes(16);
    const sealed = seal(buffer, fileKey(salt));
    const res = await blobFetch(`${BLOB_API}/${encodePath(key)}`, {
      method: "PUT",
      headers: blobHeaders({ "x-add-random-suffix": "1", "x-content-type": "application/octet-stream" }),
      body: sealed.data,
    });
    const out = await res.json();
    if (!out.url) throw new Error("Vercel Blob did not return a URL.");
    return { storage: "blob", key: sealUrl(out.url), size: buffer.length, sha256: sha256(buffer), iv: sealed.iv, tag: sealed.tag, salt: salt.toString("base64") };
  },
  async get({ key, iv, tag, salt }) {
    if (!iv || !tag || !salt) throw new Error("The document's encryption details are missing.");
    const res = await blobFetch(openUrl(key), { method: "GET" });
    const data = Buffer.from(await res.arrayBuffer());
    return { buffer: unseal(data, fileKey(Buffer.from(salt, "base64")), iv, tag), contentType: null };
  },
  async remove({ key }) {
    await blobFetch(`${BLOB_API}/delete`, {
      method: "POST",
      headers: blobHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ urls: [openUrl(key)] }),
    });
  },
};

// ---------------------------------------------------------------------------
// Local files (development and tests)
// ---------------------------------------------------------------------------

function fileDir() {
  return process.env.DOCS_FILE_DIR || path.join(__dirname, "..", "..", ".data", "docs");
}
// Keys are made here, never taken from a request; the check stops a key that
// was tampered with from reading outside the folder.
const FILE_KEY = /^[a-f0-9]{32}-[A-Za-z0-9._ -]{1,120}$/;
function filePath(key) {
  if (!FILE_KEY.test(String(key)) || String(key).includes("..")) throw new Error("Not a stored document key.");
  return path.join(fileDir(), key);
}

const file = {
  name: "file",
  configured: () => !process.env.VERCEL,
  async put({ key, buffer }) {
    const base = sanitiseName(path.basename(String(key)), 120).replace(/[^A-Za-z0-9._ -]/g, "_");
    const name = `${crypto.randomBytes(16).toString("hex")}-${base}`;
    fs.mkdirSync(fileDir(), { recursive: true });
    fs.writeFileSync(filePath(name), buffer);
    return { storage: "file", key: name, size: buffer.length, sha256: sha256(buffer) };
  },
  async get({ key }) {
    return { buffer: fs.readFileSync(filePath(key)), contentType: null };
  },
  async remove({ key }) {
    try {
      fs.unlinkSync(filePath(key));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  },
};

const PROVIDERS = { sharepoint, blob, file };

// The provider new uploads go to.
function configured() {
  for (const p of [sharepoint, blob, file]) if (p.configured()) return p.name;
  return null;
}

function provider(name) {
  const p = PROVIDERS[name];
  if (!p) throw new Error(`Unknown document store ${name}.`);
  return p;
}

async function put(opts) {
  const name = opts.storage || configured();
  if (!name) throw new Error("No document store is set up. Connect SharePoint (preferred) or Vercel Blob with DOCS_KEY.");
  return provider(name).put(opts);
}
async function get(opts) {
  return provider(opts.storage).get(opts);
}
async function remove(opts) {
  return provider(opts.storage).remove(opts);
}

module.exports = {
  configured,
  put,
  get,
  remove,
  provider,
  sharepoint,
  blob,
  file,
  sanitiseName,
  encodePath,
  sha256,
  docsKey,
  graphToken,
  CHUNK,
  CHUNK_UNIT,
  SIMPLE_MAX,
  _resetTokenCache: () => tokenCache.clear(),
};
