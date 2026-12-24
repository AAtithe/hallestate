// The estate registers: property, tenancies, compliance, grants and people.
//
// A register is declared once, as a list of fields, in one of the module files
// beside this one (properties.js, compliance.js, grants.js, people.js). This
// file turns those declarations into checked records with notes and history,
// so every register behaves the same way and a module only holds the rules
// that are particular to it.
//
// Module contract (each module file exports):
//   area        "estate" or "people": which access area a person needs
//   registers   [{ name, label, singular, prefix, fields, columns, title(rec),
//                  derive?(rec, ctx), validate?(clean, ctx) }]
//   routes?     { "GET name": async (call) => result }  call = { req, res, user, q, body, ctx }
//   obligations?(ctx) => [{ date, title, kind, ref: { reg, id }, owner?, note? }]
//   summary?(ctx)     => object shown on the estate overview
//   digest?(ctx)      => text lines for the weekly email
//
// Field types: text, textarea, number, money (pence), date, select (options),
// bool, ref (another register's id), list (several lines of text), url, email.

const crypto = require("crypto");
const S = require("../../../assets/js/stays");
const { InputError } = require("../records");

const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function fail(message) {
  throw new InputError(message);
}

function newId(prefix) {
  const bytes = crypto.randomBytes(6);
  let out = "";
  for (let i = 0; i < 6; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return `${prefix}-${out}`;
}

function nowIso(now) {
  return (now || new Date()).toISOString();
}

function isBlank(v) {
  return v === undefined || v === null || (typeof v === "string" && v.trim() === "");
}

// One field's value, checked and tidied. Returns null for blank.
function cleanValue(field, value) {
  if (isBlank(value) || (field.type === "list" && Array.isArray(value) && !value.length)) {
    if (field.required) fail(`${field.label} is needed.`);
    return field.type === "bool" ? false : field.type === "list" ? [] : null;
  }
  const label = field.label;
  switch (field.type) {
    case "text":
    case "url":
      return String(value).trim().slice(0, field.max || 300);
    case "textarea":
      return String(value).trim().slice(0, field.max || 5000);
    case "email": {
      const v = String(value).trim().toLowerCase().slice(0, 200);
      if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(v)) fail(`${label} is not an email address.`);
      return v;
    }
    case "number": {
      const n = Number(value);
      if (!Number.isFinite(n)) fail(`${label} must be a number.`);
      if (field.min !== undefined && n < field.min) fail(`${label} must be at least ${field.min}.`);
      if (field.max !== undefined && n > field.max) fail(`${label} must be at most ${field.max}.`);
      return n;
    }
    case "money": {
      const n = Number(value);
      if (!Number.isInteger(n) || Math.abs(n) > 1e10) fail(`${label} must be a whole number of pence.`);
      if (n < 0 && !field.negative) fail(`${label} can't be negative.`);
      return n;
    }
    case "date": {
      const v = String(value).trim().slice(0, 10);
      if (!S.isIso(v)) fail(`${label} must be a date.`);
      return v;
    }
    case "select": {
      const v = String(value).trim();
      const ok = field.options.some((o) => (Array.isArray(o) ? o[0] : o) === v);
      if (!ok) fail(`${label}: "${v}" is not one of the choices.`);
      return v;
    }
    case "bool":
      return value === true || value === "true" || value === "yes" || value === "1" || value === 1;
    case "ref":
      return String(value).trim().slice(0, 40);
    case "list":
      return (Array.isArray(value) ? value : String(value).split(/\r?\n/))
        .map((s) => String(s).trim().slice(0, field.max || 300))
        .filter(Boolean)
        .slice(0, 100);
    default:
      fail(`Unknown field type ${field.type}.`);
  }
  return null;
}

function cleanFields(reg, input, existing) {
  const out = {};
  for (const field of reg.fields) {
    if (field.computed) continue;
    if (existing && !(field.key in input)) continue;
    out[field.key] = cleanValue(field, input[field.key]);
  }
  return out;
}

function create(reg, input, opts = {}) {
  const at = nowIso(opts.now);
  const rec = {
    id: opts.id || newId(reg.prefix),
    reg: reg.name,
    ...cleanFields(reg, input || {}, null),
    archived: false,
    createdAt: at,
    updatedAt: at,
    notes: [],
    history: [{ at, by: opts.by || "system", action: "created" }],
  };
  if (reg.validate) reg.validate(rec, opts.ctx);
  return rec;
}

function show(v) {
  if (v === null || v === undefined || v === "") return "-";
  if (Array.isArray(v)) return v.join("; ").slice(0, 80);
  return String(v).slice(0, 80);
}

function update(reg, rec, patch, by, opts = {}) {
  const changed = cleanFields(reg, patch || {}, rec);
  const next = { ...JSON.parse(JSON.stringify(rec)), ...changed };
  // A register can set fields of its own when others change (beforeUpdate).
  if (reg.beforeUpdate) reg.beforeUpdate(rec, next, opts.ctx);
  const changes = [];
  for (const field of reg.fields) {
    if (field.computed) continue;
    if (JSON.stringify(rec[field.key]) !== JSON.stringify(next[field.key])) {
      changes.push(`${field.label} ${show(rec[field.key])} to ${show(next[field.key])}`);
    }
  }
  if (reg.validate) reg.validate(next, opts.ctx);
  if (changes.length) touch(next, by, "updated", changes.join("; "), opts.now);
  return next;
}

function touch(rec, by, action, detail, now) {
  const at = nowIso(now);
  rec.updatedAt = at;
  rec.history.push({ at, by, action, detail: detail || undefined });
  if (rec.history.length > 300) rec.history = rec.history.slice(-300);
}

function addNote(rec, text, by, now) {
  const clean = String(text || "").trim().slice(0, 4000);
  if (!clean) fail("The note is empty.");
  const next = JSON.parse(JSON.stringify(rec));
  next.notes.push({ at: nowIso(now), by, text: clean });
  touch(next, by, "note", null, now);
  return next;
}

function setArchived(rec, archived, by, now) {
  const next = JSON.parse(JSON.stringify(rec));
  next.archived = Boolean(archived);
  touch(next, by, archived ? "archived" : "restored", null, now);
  return next;
}

// --------------------------------------------------------------------------
// Dates for obligations
// --------------------------------------------------------------------------

function addMonthsExact(iso, months) {
  const [y, m, d] = iso.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}

function daysBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}

// overdue: date passed; due: within 30 days; upcoming: within the horizon.
function urgency(date, today) {
  if (!date) return "undated";
  const d = daysBetween(today, date);
  if (d < 0) return "overdue";
  if (d <= 30) return "due";
  return "upcoming";
}

// --------------------------------------------------------------------------
// CSV
// --------------------------------------------------------------------------

function csvCell(v) {
  if (v === null || v === undefined) return "";
  let s = Array.isArray(v) ? v.join("\n") : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function fieldToCsv(field, v) {
  if (field.type === "money") return v === null || v === undefined ? "" : (v / 100).toFixed(2);
  if (field.type === "bool") return v ? "yes" : "no";
  return v;
}

function toCsv(reg, records) {
  const fields = reg.fields.filter((f) => !f.computed);
  const header = ["id", ...fields.map((f) => f.key)];
  const rows = records.map((r) => [r.id, ...fields.map((f) => fieldToCsv(f, r[f.key]))]);
  return [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

// What the browser needs to draw forms and lists.
function describe(reg) {
  return {
    name: reg.name,
    label: reg.label,
    singular: reg.singular,
    prefix: reg.prefix,
    area: reg.area,
    columns: reg.columns,
    help: reg.help,
    tab: reg.tab !== false,
    fields: reg.fields.map((f) => ({ ...f, options: f.options })),
  };
}

module.exports = {
  fail,
  newId,
  cleanValue,
  create,
  update,
  addNote,
  setArchived,
  addMonthsExact,
  daysBetween,
  urgency,
  toCsv,
  csvCell,
  describe,
  isBlank,
};
