// Service worker for the field app (/field/). Scope: /field/ only.
//
// What it keeps, so the app works in a wood with no signal:
//   field-shell-v1  the page, script, styles and manifest. Network first, so
//                   a new version arrives whenever there is signal; the saved
//                   copy only when there is none.
//   field-data-v1   the last GET fielddata answer (parcels, grants). Network
//                   first; only a 200 is kept, so signing out or a refusal
//                   never replaces a good copy.
//   field-tiles-v1  OpenStreetMap tiles the person has already looked at,
//                   most recently used kept, at most MAX_TILES.
//
// OpenStreetMap tile usage policy (https://operations.osmfoundation.org/policies/tiles/):
// bulk downloading ("prefetching" an area or zoom range for offline use) is
// forbidden. This worker NEVER requests a tile the map did not ask for: it
// only keeps a copy of tiles fetched because they were on screen, refreshes a
// kept tile at most once a week when online, and caps the cache. Do not add
// any "download this area" feature against tile.openstreetmap.org; use a
// commercial or self-hosted tile service for that.
//
// Records waiting to be sent are not here: the page keeps them in IndexedDB
// and sends them itself (see assets/js/field.js), so nothing about the
// session or a write ever passes through this worker's caches.

const SHELL = "field-shell-v1";
const DATA = "field-data-v1";
const TILES = "field-tiles-v1";
const KEEP = [SHELL, DATA, TILES];
const SHELL_FILES = ["/field/", "/assets/js/wca-rules.js", "/assets/js/field.js", "/assets/css/field.css", "/field/manifest.webmanifest"];
const DATA_KEY = "/api/estate/?r=fielddata";
const TILE_HOST = "https://tile.openstreetmap.org";
const MAX_TILES = 2000;
const TILE_REFRESH_MS = 7 * 24 * 3600 * 1000;
// A kept tile is moved to the "recently used" end at most this often, so
// panning about does not rewrite the cache on every frame.
const TOUCH_MS = 24 * 3600 * 1000;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((c) => c.addAll(SHELL_FILES.map((u) => new Request(u, { cache: "no-cache", credentials: "same-origin" }))))
      .catch(() => {}) // a missing file must not stop the worker installing
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("field-") && !KEEP.includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return; // writes always go straight to the network
  const url = new URL(req.url);
  if (url.origin === TILE_HOST) {
    event.respondWith(tile(req));
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.replace(/\/$/, "") === "/api/estate" && url.searchParams.get("r") === "fielddata") {
    event.respondWith(fieldData(req));
    return;
  }
  if (url.pathname.startsWith("/api/")) return; // nothing else from the API is kept
  if (req.mode === "navigate" && url.pathname.startsWith("/field")) {
    event.respondWith(shell(req, "/field/"));
    return;
  }
  if (SHELL_FILES.includes(url.pathname)) event.respondWith(shell(req, url.pathname));
});

// Network first; the saved copy when there is no signal.
async function shell(req, key) {
  const cache = await caches.open(SHELL);
  try {
    const res = await fetch(req);
    if (res.ok && res.type === "basic") cache.put(key, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(key);
    if (hit) return hit;
    throw err;
  }
}

async function fieldData(req) {
  const cache = await caches.open(DATA);
  try {
    const res = await fetch(req);
    if (res.status === 200) await cache.put(DATA_KEY, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(DATA_KEY);
    if (!hit) throw err;
    // Marked so the page can say it is showing a saved copy.
    const headers = new Headers(hit.headers);
    headers.set("X-Field-Cache", "1");
    return new Response(await hit.blob(), { status: 200, headers });
  }
}

function stamped(blob, type, fetchedAt) {
  return new Response(blob, {
    status: 200,
    headers: { "Content-Type": type || "image/png", "X-Fetched": String(fetchedAt), "X-Touched": String(Date.now()) },
  });
}

async function fetchTile(url) {
  // CORS mode, so the copy is readable and counted at its real size, and the
  // page's origin as Referer, as the tile policy asks.
  return fetch(url, { mode: "cors", credentials: "omit", referrerPolicy: "strict-origin-when-cross-origin" });
}

async function tile(req) {
  const url = req.url;
  const cache = await caches.open(TILES);
  const hit = await cache.match(url);
  if (hit) {
    const fetchedAt = Number(hit.headers.get("X-Fetched")) || 0;
    const touched = Number(hit.headers.get("X-Touched")) || 0;
    if (Date.now() - fetchedAt > TILE_REFRESH_MS && self.navigator.onLine !== false) {
      // Old copy: show it now, fetch a fresh one for next time.
      refresh(cache, url);
    } else if (Date.now() - touched > TOUCH_MS) {
      // Re-putting moves the entry to the end of the cache's order, which is
      // how the least recently used tiles are found when trimming.
      const type = hit.headers.get("Content-Type");
      hit.clone().blob().then((b) => cache.put(url, stamped(b, type, fetchedAt))).catch(() => {});
    }
    return hit;
  }
  try {
    const res = await fetchTile(url);
    if (res.ok) {
      const blob = await res.clone().blob();
      await cache.put(url, stamped(blob, res.headers.get("Content-Type"), Date.now()));
      trimSoon();
    }
    return res;
  } catch (err) {
    return new Response("", { status: 504, statusText: "Offline and not saved" });
  }
}

async function refresh(cache, url) {
  try {
    const res = await fetchTile(url);
    if (res.ok) await cache.put(url, stamped(await res.blob(), res.headers.get("Content-Type"), Date.now()));
  } catch (err) {
    /* still offline: keep the old copy */
  }
}

let trimTimer = null;
function trimSoon() {
  if (trimTimer) return;
  trimTimer = setTimeout(async () => {
    trimTimer = null;
    const cache = await caches.open(TILES);
    const keys = await cache.keys();
    // keys() is in insertion order; a put moves an entry to the end, so the
    // front holds the tiles used longest ago.
    const extra = keys.length - MAX_TILES;
    if (extra > 0) await Promise.all(keys.slice(0, extra).map((k) => cache.delete(k)));
  }, 5000);
}
