// Vercel Blob over its REST API, for backups and documents. No package needed.
//
// Two ways in, chosen by what Vercel has set:
//   automatic   BLOB_STORE_ID, with a short-lived token Vercel gives each
//               request. Used by stores connected since 2026. There is no
//               long-lived secret to leak. The store is private, so files need
//               the token to be read as well.
//   token       BLOB_READ_WRITE_TOKEN, the older long-lived token, with a
//               public store.
// Files are encrypted before they get here either way.
//
// The automatic calls follow @vercel/blob 3.0.1 (API version 13).

const OLD_API = "https://blob.vercel-storage.com";
const API = "https://vercel.com/api/blob";

// Vercel passes the token with each request; the variable covers local use.
function requestToken() {
  const holder = globalThis[Symbol.for("@vercel/request-context")];
  const ctx = (holder && holder.get && holder.get()) || {};
  return (ctx.headers && ctx.headers["x-vercel-oidc-token"]) || process.env.VERCEL_OIDC_TOKEN || null;
}

function mode() {
  if (process.env.BLOB_READ_WRITE_TOKEN) return "token";
  return process.env.BLOB_STORE_ID ? "automatic" : null;
}

function headers(extra) {
  if (mode() === "token") return { authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}`, "x-api-version": "7", ...extra };
  const token = requestToken();
  if (!token) throw new Error("Vercel gave this request no storage credentials. Check the Blob store is connected to this environment, and that OIDC is on in the project's Security settings.");
  return { authorization: `Bearer ${token}`, "x-vercel-blob-store-id": process.env.BLOB_STORE_ID.replace(/^store_/, ""), "x-api-version": "13", ...extra };
}

async function request(url, opts, timeoutMs = 30000) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Vercel Blob HTTP ${res.status}: ${detail.slice(0, 200)}`);
  }
  return res;
}

const base = () => (mode() === "token" ? OLD_API : API);
const encoded = (pathname) => pathname.split("/").map(encodeURIComponent).join("/");

async function put(pathname, body, extra, timeoutMs) {
  const url = mode() === "token" ? `${OLD_API}/${encoded(pathname)}` : `${API}/?${new URLSearchParams({ pathname })}`;
  const access = mode() === "token" ? {} : { "x-vercel-blob-access": "private" };
  return (await request(url, { method: "PUT", headers: headers({ ...access, ...extra }), body }, timeoutMs)).json();
}

async function list(prefix, cursor) {
  const q = new URLSearchParams({ prefix, limit: "1000" });
  if (cursor) q.set("cursor", cursor);
  return (await request(`${base()}?${String(q).replace(/%2F/g, "/")}`, { method: "GET", headers: headers() })).json();
}

async function remove(urls, timeoutMs) {
  await request(`${base()}/delete`, { method: "POST", headers: headers({ "content-type": "application/json" }), body: JSON.stringify({ urls }) }, timeoutMs);
}

// Reads a file by the URL Vercel gave when it was stored. The token only ever
// goes to Vercel's own storage addresses.
async function read(url, timeoutMs) {
  const host = new URL(url).hostname;
  const opts = { method: "GET" };
  if (host.endsWith(".blob.vercel-storage.com")) opts.headers = { authorization: headers().authorization };
  else if (mode() === "automatic") throw new Error("That file is not in Vercel Blob.");
  return request(url, opts, timeoutMs);
}

module.exports = { mode, configured: () => Boolean(mode()), put, list, remove, read };
