// Backups of the whole estate database.
//
// Every night Vercel Cron calls /api/admin?r=backup. That takes a snapshot of
// everything under the estate: prefix, encrypts it with AES-256-GCM using a
// key made from BACKUP_KEY, and puts it in Vercel Blob as
// backups/estate-YYYY-MM-DD.json. Backups older than 90 days are deleted.
//
// Encryption matters because a Blob store's files can be read by anyone who
// has the link. Without BACKUP_KEY nothing is uploaded. Keep BACKUP_KEY
// somewhere other than Vercel too (a password manager): without it a backup
// cannot be opened.
//
// Vercel Blob is called over its REST API, so no package is needed.

const crypto = require("crypto");
const { store, counts } = require("./store");

const BLOB_API = "https://blob.vercel-storage.com";
const KEEP_DAYS = 90;
const ALG = "aes-256-gcm";

function blobToken() {
  return process.env.BLOB_READ_WRITE_TOKEN || null;
}
function backupKey() {
  const k = process.env.BACKUP_KEY;
  return k && k.length >= 16 ? k : null;
}
function isBlobConfigured() {
  return Boolean(blobToken() && backupKey());
}

async function snapshot() {
  return store.dump();
}

// ---------------------------------------------------------------------------
// Encryption
// ---------------------------------------------------------------------------

// scrypt makes a weak BACKUP_KEY slow to guess; the random salt is stored
// with the file so each backup has its own key.
function deriveKey(secret, salt) {
  return crypto.scryptSync(String(secret), salt, 32, { N: 16384, r: 8, p: 1 });
}

function encrypt(snap, secret = backupKey()) {
  if (!secret) throw new Error("BACKUP_KEY is not set (16 or more characters).");
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALG, deriveKey(secret, salt), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(snap), "utf8"), cipher.final()]);
  return { alg: ALG, kdf: "scrypt", salt: salt.toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

function isEncrypted(obj) {
  return Boolean(obj && obj.alg === ALG && obj.iv && obj.tag && obj.data);
}

function decrypt(file, secret = backupKey()) {
  if (!isEncrypted(file)) throw new Error("That file is not an encrypted estate backup.");
  if (!secret) throw new Error("BACKUP_KEY is needed to open this backup.");
  const decipher = crypto.createDecipheriv(ALG, deriveKey(secret, Buffer.from(file.salt || "", "base64")), Buffer.from(file.iv, "base64"));
  decipher.setAuthTag(Buffer.from(file.tag, "base64"));
  let text;
  try {
    text = Buffer.concat([decipher.update(Buffer.from(file.data, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Could not open the backup: wrong BACKUP_KEY or a damaged file.");
  }
  return JSON.parse(text);
}

// A backup as read from disk or Blob: encrypted or plain.
function open(obj, secret = backupKey()) {
  return isEncrypted(obj) ? decrypt(obj, secret) : obj;
}

// ---------------------------------------------------------------------------
// Vercel Blob
// ---------------------------------------------------------------------------

function blobHeaders(extra) {
  return { authorization: `Bearer ${blobToken()}`, "x-api-version": "7", ...extra };
}

async function blobFetch(url, opts) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(30000) });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Vercel Blob HTTP ${res.status}: ${detail.slice(0, 200)}`);
  }
  return res;
}

async function putBlob(pathname, text) {
  const res = await blobFetch(`${BLOB_API}/${pathname}`, {
    method: "PUT",
    headers: blobHeaders({ "x-add-random-suffix": "0", "x-allow-overwrite": "1", "content-type": "application/json" }),
    body: text,
  });
  return res.json();
}

async function listBlobs() {
  const out = [];
  let cursor = null;
  // The API pages at 1000; follow the cursor so retention sees every file.
  for (let page = 0; page < 20; page++) {
    const qs = `prefix=backups/&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const res = await blobFetch(`${BLOB_API}?${qs}`, { method: "GET", headers: blobHeaders() });
    const body = await res.json();
    out.push(...(body.blobs || []));
    if (!body.hasMore || !body.cursor) break;
    cursor = body.cursor;
  }
  return out;
}

async function deleteBlobs(urls) {
  if (!urls.length) return;
  await blobFetch(`${BLOB_API}/delete`, {
    method: "POST",
    headers: blobHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ urls }),
  });
}

function requireBlob() {
  if (!blobToken()) throw new Error("Vercel Blob is not connected (BLOB_READ_WRITE_TOKEN).");
  if (!backupKey()) throw new Error("BACKUP_KEY is not set, so backups are not uploaded unencrypted.");
}

// Encrypts a snapshot and uploads it. `suffix` names extra copies, such as the
// one taken just before a restore.
async function saveToBlob(snap, { suffix = "", now = new Date() } = {}) {
  requireBlob();
  snap = snap || (await snapshot());
  const pathname = `backups/estate-${now.toISOString().slice(0, 10)}${suffix ? `-${suffix}` : ""}.json`;
  const text = JSON.stringify(encrypt(snap));
  await putBlob(pathname, text);
  return { pathname, size: Buffer.byteLength(text), counts: counts(snap) };
}

// Deletes estate backups uploaded more than KEEP_DAYS ago.
async function pruneOld(now = new Date()) {
  const cutoff = now.getTime() - KEEP_DAYS * 24 * 3600 * 1000;
  const old = (await listBlobs()).filter((b) => b.pathname.startsWith("backups/") && new Date(b.uploadedAt).getTime() < cutoff);
  await deleteBlobs(old.map((b) => b.url));
  return old.length;
}

// The nightly job.
async function nightly(now = new Date()) {
  const saved = await saveToBlob(null, { now });
  const deleted = await pruneOld(now);
  return { saved: true, pathname: saved.pathname, size: saved.size, deleted };
}

async function listBackups() {
  requireBlob();
  return (await listBlobs())
    .filter((b) => b.pathname.startsWith("backups/"))
    .map((b) => ({ pathname: b.pathname, size: b.size, uploadedAt: b.uploadedAt }))
    .sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)));
}

// Fetches and opens one backup by its pathname (looked up in the list, so only
// files in this Blob store under backups/ can be fetched).
async function loadFromBlob(pathname) {
  requireBlob();
  const found = (await listBlobs()).find((b) => b.pathname === pathname);
  if (!found || !pathname.startsWith("backups/")) throw new Error("That backup was not found.");
  const res = await blobFetch(found.downloadUrl || found.url, { method: "GET", headers: { authorization: `Bearer ${blobToken()}` } });
  return open(await res.json());
}

module.exports = {
  KEEP_DAYS,
  isBlobConfigured,
  snapshot,
  encrypt,
  decrypt,
  isEncrypted,
  open,
  saveToBlob,
  pruneOld,
  nightly,
  listBackups,
  loadFromBlob,
};
