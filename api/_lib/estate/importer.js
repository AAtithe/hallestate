// CSV import and templates for every estate register.
//
// The estate's records start life in spreadsheets: the security schedule, the
// grants register, rent rolls. This turns a pasted or uploaded CSV into
// register records, using the same checks as the forms (core.create/update),
// so an imported record is no different from one typed in.
//
// Two passes: a dry run reports what would happen row by row; a commit checks
// every row again and saves only if none has an error, so a half-imported
// spreadsheet never ends up in the registers.

const core = require("./core");
const { store } = require("../store");
const { InputError } = require("../records");

const MAX_ROWS = 2000;
const PREVIEW_ROWS = 20;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const ID_CHARS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

// --------------------------------------------------------------------------
// CSV parsing
// --------------------------------------------------------------------------

// Excel in a UK locale writes commas; some European exports use semicolons;
// a copy from a spreadsheet straight into the textarea gives tabs. The first
// line decides, counting only separators outside quotes.
function detectDelimiter(text) {
  const counts = { ",": 0, ";": 0, "\t": 0 };
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === "\n" || c === "\r")) break;
    else if (!quoted && c in counts) counts[c]++;
  }
  let best = ",";
  for (const d of [";", "\t"]) if (counts[d] > counts[best]) best = d;
  return best;
}

// Returns an array of rows, each an array of strings. Handles quoted cells with
// doubled quotes and line breaks inside, CRLF or LF, and a leading BOM.
function parseCsv(input, delimiter) {
  let text = String(input || "");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const d = delimiter || detectDelimiter(text);
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else cell += c;
      i++;
      continue;
    }
    if (c === '"' && cell === "") quoted = true;
    else if (c === d) {
      row.push(cell);
      cell = "";
    } else if (c === "\r" || c === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (c === "\r" && text[i + 1] === "\n") i++;
    } else cell += c;
    i++;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  // Trailing blank lines (and lines of empty cells, as Excel leaves) go.
  while (rows.length && rows[rows.length - 1].every((v) => v.trim() === "")) rows.pop();
  return rows;
}

// --------------------------------------------------------------------------
// Values
// --------------------------------------------------------------------------

function norm(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function pad(n) {
  return String(n).padStart(2, "0");
}

// "£6,480.00", "6480", "6,480", "£6,480 pa" to pence.
function toPence(raw, field) {
  let s = String(raw).trim().replace(/\s*(p\.?a\.?|per annum|a year)$/i, "");
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1);
  }
  s = s.replace(/^£/, "").replace(/[,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) core.fail(`${field.label}: "${raw}" is not an amount of money.`);
  const pence = Math.round(Number(s) * 100);
  return negative ? -pence : pence;
}

// YYYY-MM-DD, DD/MM/YYYY, D/M/YY (also with - or .), "15 Nov 2019".
function toIsoDate(raw, field) {
  const s = String(raw).trim();
  let y, m, d;
  let hit;
  if ((hit = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/))) [, y, m, d] = hit;
  else if ((hit = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/))) [, d, m, y] = hit;
  else if ((hit = s.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{2}|\d{4})$/))) {
    [, d, , y] = hit;
    const idx = MONTHS.indexOf(hit[2].slice(0, 3).toLowerCase());
    if (idx < 0) core.fail(`${field.label}: "${raw}" is not a date.`);
    m = idx + 1;
  } else core.fail(`${field.label}: "${raw}" is not a date. Use 2027-01-31 or 31/01/2027.`);
  y = Number(y);
  // Two-digit years: the estate's documents run from the 1950s to now.
  if (y < 100) y += y < 70 ? 2000 : 1900;
  const iso = `${y}-${pad(m)}-${pad(d)}`;
  const t = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== iso) core.fail(`${field.label}: "${raw}" is not a real date.`);
  return iso;
}

const TRUE = ["yes", "y", "true", "1", "x"];
const FALSE = ["no", "n", "false", "0"];

function toBool(raw, field) {
  const s = String(raw).trim().toLowerCase();
  if (TRUE.includes(s)) return true;
  if (FALSE.includes(s)) return false;
  return core.fail(`${field.label}: "${raw}" should be yes or no.`);
}

function toSelect(raw, field) {
  const s = norm(raw);
  for (const o of field.options) {
    const value = Array.isArray(o) ? o[0] : o;
    const label = Array.isArray(o) ? o[1] : o;
    if (norm(value) === s || norm(label) === s) return value;
  }
  const choices = field.options.map((o) => (Array.isArray(o) ? o[0] : o)).join(", ");
  return core.fail(`${field.label}: "${raw}" is not one of the choices (${choices}).`);
}

// One cell to the value the register expects. Blank stays blank, so core
// decides whether the field is needed.
function convert(field, raw, refs) {
  if (raw === undefined || raw === null) return null;
  let s = String(raw);
  // Our own export guards formulas with a leading apostrophe; undo it so an
  // export can be edited and imported back.
  if (/^'[=+\-@]/.test(s)) s = s.slice(1);
  if (s.trim() === "") return null;
  switch (field.type) {
    case "money":
      return toPence(s, field);
    case "number": {
      const n = Number(s.trim().replace(/,/g, ""));
      if (!Number.isFinite(n)) core.fail(`${field.label}: "${s}" is not a number.`);
      return n;
    }
    case "date":
      return toIsoDate(s, field);
    case "bool":
      return toBool(s, field);
    case "select":
      return toSelect(s, field);
    case "list":
      return s.split(/\r?\n| \| /).map((v) => v.trim()).filter(Boolean);
    case "ref":
      return refs ? refs(field, s.trim()) : s.trim();
    default:
      return s;
  }
}

// --------------------------------------------------------------------------
// Columns
// --------------------------------------------------------------------------

function importable(reg) {
  return reg.fields.filter((f) => !f.computed);
}

// Header cells to fields: by key or label, ignoring case, spaces and marks.
function matchColumns(reg, header) {
  const fields = importable(reg);
  const columns = [];
  const unknown = [];
  const seen = new Set();
  header.forEach((cell, i) => {
    const n = norm(cell);
    if (!n) return;
    if (n === "id") {
      columns.push({ index: i, key: "id" });
      return;
    }
    const field = fields.find((f) => norm(f.key) === n) || fields.find((f) => norm(f.label) === n);
    if (!field || seen.has(field.key)) {
      unknown.push(String(cell).trim());
      return;
    }
    seen.add(field.key);
    columns.push({ index: i, key: field.key, field });
  });
  return { columns, unknown };
}

function validId(reg, id) {
  return new RegExp(`^${reg.prefix}-[${ID_CHARS}]{6}$`).test(id);
}

// --------------------------------------------------------------------------
// Running an import
// --------------------------------------------------------------------------

// Linked records can be given by id or by name ("Spa House"), since a
// spreadsheet never holds our ids.
function refResolver(ctx, E) {
  const tables = new Map();
  return {
    async prepare(fields) {
      for (const f of fields) {
        if (f.type !== "ref" || tables.has(f.ref)) continue;
        const target = E.REGISTERS[f.ref];
        const records = await ctx.load(f.ref);
        const ids = new Set(records.map((r) => r.id));
        const byTitle = new Map();
        for (const r of records) {
          const key = String(E.title(target, r) || "").trim().toLowerCase();
          if (!key) continue;
          if (!byTitle.has(key)) byTitle.set(key, []);
          byTitle.get(key).push(r);
        }
        tables.set(f.ref, { ids, byTitle, label: target.singular.toLowerCase() });
      }
    },
    resolve(field, value) {
      const t = tables.get(field.ref);
      if (t.ids.has(value)) return value;
      const found = t.byTitle.get(value.toLowerCase()) || [];
      const live = found.filter((r) => !r.archived);
      const pick = live.length ? live : found;
      if (pick.length === 1) return pick[0].id;
      if (pick.length > 1) core.fail(`${field.label}: more than one ${t.label} is called "${value}". Use its id.`);
      return core.fail(`${field.label}: no ${t.label} called "${value}".`);
    },
  };
}

function rowsFromBody(body) {
  if (Array.isArray(body.rows)) {
    const header = [];
    for (const r of body.rows) for (const k of Object.keys(r || {})) if (!header.includes(k)) header.push(k);
    return [header, ...body.rows.map((r) => header.map((k) => (r[k] === undefined || r[k] === null ? "" : r[k])))];
  }
  if (typeof body.csv === "string") return parseCsv(body.csv);
  return core.fail("Paste a CSV or choose a file.");
}

// body: { csv } or { rows: [{ key: value }] }. opts: { ctx, by, commit }.
async function run(reg, body, opts = {}) {
  // Lazy: index.js loads the modules, and estate.js loads both it and us.
  const E = require("./index");
  const ctx = opts.ctx || E.context();
  const by = opts.by || "import";
  const table = rowsFromBody(body || {});
  if (!table.length) core.fail("The file is empty.");
  const [header, ...data] = table;
  if (data.length > MAX_ROWS) core.fail(`That is ${data.length} rows. Import at most ${MAX_ROWS} at a time.`);
  const { columns, unknown } = matchColumns(reg, header);
  if (!columns.some((c) => c.field)) core.fail(`None of the column names match the ${reg.label.toLowerCase()} register. Download the template to see them.`);

  const refs = refResolver(ctx, E);
  await refs.prepare(columns.filter((c) => c.field).map((c) => c.field));
  const existing = new Map((await ctx.load(reg.name)).map((r) => [r.id, r]));

  const errors = [];
  const results = [];
  const idsSeen = new Set();
  for (let i = 0; i < data.length; i++) {
    const cells = data[i];
    const row = i + 2; // spreadsheet row: the header is row 1
    if (cells.every((v) => String(v).trim() === "")) continue;
    try {
      const input = {};
      let id = "";
      for (const c of columns) {
        const raw = cells[c.index];
        if (c.key === "id") {
          id = String(raw || "").trim().toUpperCase();
          continue;
        }
        input[c.key] = convert(c.field, raw, (f, v) => refs.resolve(f, v));
      }
      if (id && idsSeen.has(id)) core.fail(`${id} appears twice in this file.`);
      if (id) idsSeen.add(id);
      const current = id ? existing.get(id) : null;
      if (current) {
        // A blank cell leaves the saved value alone, so a partial sheet
        // (just the rents, say) can't wipe the rest of the record.
        const patch = {};
        for (const [k, v] of Object.entries(input)) if (v !== null && !(Array.isArray(v) && !v.length)) patch[k] = v;
        const next = core.update(reg, current, patch, by, { ctx });
        if (reg.validateAsync) await reg.validateAsync(next, ctx);
        results.push({ row, action: next.updatedAt === current.updatedAt ? "unchanged" : "update", rec: next });
      } else {
        if (id && !validId(reg, id)) core.fail(`"${id}" is not a ${reg.singular.toLowerCase()} id. Leave the id blank for a new record.`);
        const rec = core.create(reg, input, { by, ctx, id: id || undefined });
        if (reg.validateAsync) await reg.validateAsync(rec, ctx);
        results.push({ row, action: "create", rec });
      }
    } catch (err) {
      // Only checking errors belong to the row; anything else is a fault.
      if (!(err instanceof InputError)) throw err;
      errors.push({ row, message: err.message });
    }
  }

  const creates = results.filter((r) => r.action === "create").length;
  const updates = results.filter((r) => r.action === "update").length;

  if (opts.commit) {
    if (errors.length) return { saved: 0, rows: results.length + errors.length, errors };
    const col = E.collection(reg.name);
    for (const r of results) if (r.action !== "unchanged") await store.put(col, r.rec);
    if (ctx.forget) ctx.forget(reg.name);
    return { saved: creates + updates, creates, updates, unchanged: results.length - creates - updates, errors: [] };
  }

  const fields = importable(reg);
  return {
    rows: results.length + errors.length,
    ok: results.length,
    errors,
    creates,
    updates,
    unknownColumns: unknown,
    columns: columns.map((c) => c.key),
    preview: results.slice(0, PREVIEW_ROWS).map((r) => {
      const out = { _row: r.row, _action: r.action, id: r.action === "create" && !idsSeen.has(r.rec.id) ? null : r.rec.id };
      for (const f of fields) out[f.key] = r.rec[f.key];
      return out;
    }),
  };
}

// --------------------------------------------------------------------------
// Templates
// --------------------------------------------------------------------------

// The header row only: a second row of labels would be read as a record.
function template(reg) {
  return ["id", ...importable(reg).map((f) => f.key)].map(core.csvCell).join(",") + "\r\n";
}

const TYPE_HELP = {
  text: "text",
  textarea: "text",
  number: "number",
  money: "pounds, e.g. 6480 or £6,480.00",
  date: "date, e.g. 2027-01-31 or 31/01/2027",
  select: "one of the choices",
  bool: "yes or no",
  ref: "id or exact name",
  list: "several lines, or separated by |",
  url: "web address",
  email: "email address",
};

// A plain-text guide to the template's columns, for the import page.
function guide(reg) {
  const lines = [`${reg.label}: columns`, "", "id: leave blank for a new record; give an existing id to change that record."];
  for (const f of importable(reg)) {
    let line = `${f.key} (${f.label}): ${TYPE_HELP[f.type] || f.type}`;
    if (f.type === "ref") line += ` of a record in ${f.ref}`;
    if (f.required) line += ", required";
    if (f.type === "select") line += `. Choices: ${f.options.map((o) => (Array.isArray(o) ? `${o[0]} (${o[1]})` : o)).join(", ")}`;
    lines.push(line);
  }
  return lines.join("\n") + "\n";
}

module.exports = { template, guide, run, parseCsv, detectDelimiter, convert, matchColumns, MAX_ROWS };
