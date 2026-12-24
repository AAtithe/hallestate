// Loads the estate modules and gives each request a context: today's date and
// a cached loader for any register, so modules can join records cheaply.

const { store } = require("../store");
const { today } = require("../../../assets/js/stays");

const RESERVED = ["id", "reg", "notes", "history", "archived", "createdAt", "updatedAt"];

const MODULES = ["properties", "compliance", "grants", "people", "repairs", "evidence", "insurance", "governance", "xero", "map", "rentreview", "land", "leases", "documents", "cases", "maintenance", "contractors", "plans", "finance", "directdebit", "health", "tax", "natcap", "portal", "maillog", "field", "woodcondition", "programme"].map((name) => ({ name, ...require(`./${name}`) }));

const REGISTERS = {};
for (const mod of MODULES) {
  for (const reg of mod.registers || []) {
    if (REGISTERS[reg.name]) throw new Error(`Register ${reg.name} is declared twice`);
    // These names belong to every record; a field with one of them would overwrite it.
    for (const f of reg.fields) {
      if (RESERVED.includes(f.key)) throw new Error(`${reg.name}.${f.key}: "${f.key}" is reserved, choose another key`);
    }
    const clash = Object.values(REGISTERS).find((r) => r.prefix === reg.prefix);
    if (clash) throw new Error(`${reg.name} and ${clash.name} both use the id prefix ${reg.prefix}`);
    REGISTERS[reg.name] = { ...reg, area: reg.area || mod.area, module: mod.name };
  }
}

function collection(regName) {
  return `reg:${regName}`;
}

// ctx.load("tenancies") returns that register's records once per request.
function context(opts = {}) {
  const cache = new Map();
  const ctx = {
    today: opts.today || today(),
    user: opts.user || null,
    registers: REGISTERS,
    load(regName) {
      if (!REGISTERS[regName]) return Promise.reject(new Error(`Unknown register ${regName}`));
      if (!cache.has(regName)) cache.set(regName, store.list(collection(regName)));
      return cache.get(regName);
    },
    forget(regName) {
      cache.delete(regName);
    },
  };
  return ctx;
}

async function derived(reg, rec, ctx) {
  if (!reg.derive) return rec;
  return { ...rec, ...(await reg.derive(rec, ctx)) };
}

function title(reg, rec) {
  try {
    return reg.title ? reg.title(rec) : rec.id;
  } catch {
    return rec.id;
  }
}

module.exports = { MODULES, REGISTERS, collection, context, derived, title };
