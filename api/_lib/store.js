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
};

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

module.exports = { store, isStoreConfigured };
