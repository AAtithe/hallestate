// The estate database. Records (bookings, orders, users) are JSON documents
// kept in collections, plus a few single documents (settings) and logs.
//
// In production this is Upstash Redis over its REST API, which Vercel offers
// from its Marketplace (Storage, Upstash for Redis). Connecting it to the
// project sets KV_REST_API_URL and KV_REST_API_TOKEN. No driver is needed.
//
// For local work and tests it is a JSON file (ESTATE_DATA_FILE, default
// .data/estate.json). On Vercel without Redis the store reports itself as not
// configured, and the public forms carry on by email exactly as before.

const fs = require("fs");
const path = require("path");

const PREFIX = "estate:";

function redisEnv() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url: url.replace(/\/+$/, ""), token } : null;
}

function filePath() {
  if (process.env.ESTATE_DATA_FILE) return process.env.ESTATE_DATA_FILE;
  if (process.env.VERCEL) return null; // read-only filesystem
  return path.resolve(__dirname, "../../.data/estate.json");
}

// ---------------------------------------------------------------------------
// Redis over REST
// ---------------------------------------------------------------------------

// Keys in a backup: "estate:<collection>" hashes, "estate:doc:<key>" strings
// and "estate:log:<key>" lists.
function splitKey(key) {
  const rest = key.slice(PREFIX.length);
  if (rest.startsWith("doc:")) return ["docs", rest.slice(4)];
  if (rest.startsWith("log:")) return ["logs", rest.slice(4)];
  return ["collections", rest];
}

function emptySnapshot(kind) {
  return { version: 1, takenAt: new Date().toISOString(), kind, collections: {}, docs: {}, logs: {} };
}

// Only the three shapes the store writes are accepted back.
function checkSnapshot(snap) {
  if (!snap || typeof snap !== "object" || snap.version !== 1) throw new Error("That is not an estate backup (version 1).");
  for (const part of ["collections", "docs", "logs"]) {
    if (snap[part] == null || typeof snap[part] !== "object" || Array.isArray(snap[part])) throw new Error(`The backup has no ${part}.`);
  }
  for (const [col, recs] of Object.entries(snap.collections)) {
    if (!recs || typeof recs !== "object" || Array.isArray(recs)) throw new Error(`Collection ${col} is not a set of records.`);
  }
  for (const [key, list] of Object.entries(snap.logs)) {
    if (!Array.isArray(list)) throw new Error(`Log ${key} is not a list.`);
  }
}

async function redis(commands) {
  const env = redisEnv();
  const res = await fetch(`${env.url}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Redis HTTP ${res.status}`);
  const out = await res.json();
  return out.map((r) => {
    if (r.error) throw new Error(`Redis: ${r.error}`);
    return r.result;
  });
}

// Every key under the estate prefix. SCAN may repeat a key, hence the Set.
async function scanKeys() {
  const keys = new Set();
  let cursor = "0";
  do {
    const [[next, batch]] = await redis([["SCAN", cursor, "MATCH", PREFIX + "*", "COUNT", 500]]);
    cursor = String(next);
    for (const k of batch || []) keys.add(k);
  } while (cursor !== "0");
  return [...keys];
}

const redisStore = {
  kind: "redis",
  async get(col, id) {
    const [v] = await redis([["HGET", PREFIX + col, id]]);
    return v ? JSON.parse(v) : null;
  },
  async list(col) {
    const [flat] = await redis([["HGETALL", PREFIX + col]]);
    const out = [];
    for (let i = 1; i < (flat || []).length; i += 2) out.push(JSON.parse(flat[i]));
    return out;
  },
  async put(col, rec) {
    await redis([["HSET", PREFIX + col, rec.id, JSON.stringify(rec)]]);
    return rec;
  },
  async insert(col, rec) {
    const [added] = await redis([["HSETNX", PREFIX + col, rec.id, JSON.stringify(rec)]]);
    return added === 1;
  },
  async remove(col, id) {
    await redis([["HDEL", PREFIX + col, id]]);
  },
  async getDoc(key) {
    const [v] = await redis([["GET", PREFIX + "doc:" + key]]);
    return v ? JSON.parse(v) : null;
  },
  async setDoc(key, value) {
    await redis([["SET", PREFIX + "doc:" + key, JSON.stringify(value)]]);
  },
  async log(key, entry, max) {
    await redis([
      ["LPUSH", PREFIX + "log:" + key, JSON.stringify(entry)],
      ["LTRIM", PREFIX + "log:" + key, 0, max - 1],
    ]);
  },
  async readLog(key, n) {
    const [rows] = await redis([["LRANGE", PREFIX + "log:" + key, 0, n - 1]]);
    return (rows || []).map((r) => JSON.parse(r));
  },
  async dump() {
    const snap = emptySnapshot("redis");
    const unique = await scanKeys();
    for (let i = 0; i < unique.length; i += 100) {
      const chunk = unique.slice(i, i + 100);
      const types = await redis(chunk.map((k) => ["TYPE", k]));
      const reads = chunk.map((k, j) => (types[j] === "hash" ? ["HGETALL", k] : types[j] === "list" ? ["LRANGE", k, 0, -1] : ["GET", k]));
      const values = await redis(reads);
      chunk.forEach((k, j) => {
        const [part, name] = splitKey(k);
        const t = types[j];
        if (t === "hash") {
          const flat = values[j] || [];
          const recs = {};
          for (let n = 0; n < flat.length; n += 2) recs[flat[n]] = JSON.parse(flat[n + 1]);
          snap.collections[name] = recs;
        } else if (t === "list") {
          snap.logs[name] = (values[j] || []).map((r) => JSON.parse(r));
        } else if (t === "string" && part === "docs") {
          snap.docs[name] = values[j] == null ? null : JSON.parse(values[j]);
        }
      });
    }
    return snap;
  },
  async restore(snap) {
    checkSnapshot(snap);
    // Everything under the prefix goes first, so nothing old lingers.
    const cmds = (await scanKeys()).map((k) => ["DEL", k]);
    for (const [col, recs] of Object.entries(snap.collections)) {
      const pairs = Object.entries(recs);
      // HSET in slices so no single command is huge.
      for (let i = 0; i < pairs.length; i += 100) {
        cmds.push(["HSET", PREFIX + col, ...pairs.slice(i, i + 100).flatMap(([id, rec]) => [id, JSON.stringify(rec)])]);
      }
    }
    for (const [key, value] of Object.entries(snap.docs)) {
      if (value != null) cmds.push(["SET", PREFIX + "doc:" + key, JSON.stringify(value)]);
    }
    for (const [key, list] of Object.entries(snap.logs)) {
      for (let i = 0; i < list.length; i += 100) cmds.push(["RPUSH", PREFIX + "log:" + key, ...list.slice(i, i + 100).map((e) => JSON.stringify(e))]);
    }
    for (let i = 0; i < cmds.length; i += 200) await redis(cmds.slice(i, i + 200));
    return counts(snap);
  },
};

// ---------------------------------------------------------------------------
// JSON file, for local preview and tests
// ---------------------------------------------------------------------------

function readFile() {
  try {
    return JSON.parse(fs.readFileSync(filePath(), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return { collections: {}, docs: {}, logs: {} };
    throw err;
  }
}
function writeFile(data) {
  const file = filePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}
function clone(v) {
  return v == null ? null : JSON.parse(JSON.stringify(v));
}

const fileStore = {
  kind: "file",
  async get(col, id) {
    return clone(((readFile().collections[col] || {})[id]) || null);
  },
  async list(col) {
    return Object.values(readFile().collections[col] || {}).map(clone);
  },
  async put(col, rec) {
    const data = readFile();
    (data.collections[col] = data.collections[col] || {})[rec.id] = clone(rec);
    writeFile(data);
    return rec;
  },
  async insert(col, rec) {
    const data = readFile();
    data.collections[col] = data.collections[col] || {};
    if (data.collections[col][rec.id]) return false;
    data.collections[col][rec.id] = clone(rec);
    writeFile(data);
    return true;
  },
  async remove(col, id) {
    const data = readFile();
    if (data.collections[col]) delete data.collections[col][id];
    writeFile(data);
  },
  async getDoc(key) {
    return clone(readFile().docs[key] || null);
  },
  async setDoc(key, value) {
    const data = readFile();
    data.docs[key] = clone(value);
    writeFile(data);
  },
  async log(key, entry, max) {
    const data = readFile();
    data.logs[key] = [clone(entry)].concat(data.logs[key] || []).slice(0, max);
    writeFile(data);
  },
  async readLog(key, n) {
    return clone((readFile().logs[key] || []).slice(0, n));
  },
  async dump() {
    const data = readFile();
    return { ...emptySnapshot("file"), collections: data.collections || {}, docs: data.docs || {}, logs: data.logs || {} };
  },
  async restore(snap) {
    checkSnapshot(snap);
    writeFile({ collections: clone(snap.collections), docs: clone(snap.docs), logs: clone(snap.logs) });
    return counts(snap);
  },
};

// How much a snapshot holds, for the screen and the restore script.
function counts(snap) {
  const collections = {};
  for (const [col, recs] of Object.entries(snap.collections || {})) collections[col] = Object.keys(recs).length;
  return {
    collections,
    records: Object.values(collections).reduce((a, b) => a + b, 0),
    docs: Object.keys(snap.docs || {}).length,
    logEntries: Object.values(snap.logs || {}).reduce((a, l) => a + l.length, 0),
  };
}

function backend() {
  if (redisEnv()) return redisStore;
  if (filePath()) return fileStore;
  return null;
}

function isStoreConfigured() {
  return backend() !== null;
}

// Every call goes through here so a missing store fails loudly in one place.
const store = new Proxy(
  {},
  {
    get(_, name) {
      if (name === "kind") return (backend() || {}).kind || "none";
      return (...args) => {
        const b = backend();
        if (!b) return Promise.reject(new Error("Estate database is not configured"));
        return b[name](...args);
      };
    },
  }
);

module.exports = { store, isStoreConfigured, counts, checkSnapshot };
