// npm test
// The register engine: field checks, history, notes, archive, access, calendar, CSV.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../api/_lib/estate/core");
const E = require("../api/_lib/estate");

const fake = {
  name: "things", label: "Things", singular: "Thing", prefix: "TH", columns: [],
  fields: [
    { key: "name", label: "Name", type: "text", required: true },
    { key: "rent", label: "Rent", type: "money" },
    { key: "due", label: "Due", type: "date" },
    { key: "kind", label: "Kind", type: "select", options: ["a", ["b", "Bee"]] },
    { key: "ok", label: "OK", type: "bool" },
    { key: "tags", label: "Tags", type: "list" },
  ],
};

test("fields are checked and tidied", () => {
  const rec = core.create(fake, { name: " Spa House ", rent: 684000, due: "2027-01-31", kind: "b", ok: "yes", tags: "one\n\ntwo" }, { by: "t" });
  assert.match(rec.id, /^TH-[2-9A-Z]{6}$/);
  assert.equal(rec.name, "Spa House");
  assert.deepEqual(rec.tags, ["one", "two"]);
  assert.equal(rec.ok, true);
  assert.throws(() => core.create(fake, {}), /Name is needed/);
  assert.throws(() => core.create(fake, { name: "x", rent: 1.5 }), /pence/);
  assert.throws(() => core.create(fake, { name: "x", due: "2027-02-30" }), /must be a date/);
  assert.throws(() => core.create(fake, { name: "x", kind: "c" }), /not one of the choices/);
});

test("updates touch only the fields sent and record what changed", () => {
  const rec = core.create(fake, { name: "A", rent: 100 }, { by: "t" });
  const next = core.update(fake, rec, { rent: 200 }, "u");
  assert.equal(next.name, "A");
  assert.match(next.history.at(-1).detail, /Rent 100 to 200/);
  assert.equal(core.update(fake, next, { rent: 200 }, "u").history.length, next.history.length);
});

test("dates: months add without spilling and urgency is relative to today", () => {
  assert.equal(core.addMonthsExact("2026-01-31", 1), "2026-02-28");
  assert.equal(core.addMonthsExact("2026-12-20", 12), "2027-12-20");
  assert.equal(core.urgency("2026-12-19", "2026-12-20"), "overdue");
  assert.equal(core.urgency("2027-01-10", "2026-12-20"), "due");
  assert.equal(core.urgency("2027-06-10", "2026-12-20"), "upcoming");
});

test("CSV export guards against spreadsheet formulas", () => {
  const rec = core.create(fake, { name: "=SUM(A1)", rent: 12345 }, {});
  const csv = core.toCsv(fake, [rec]);
  assert.match(csv, /'=SUM\(A1\)/);
  assert.match(csv, /123\.45/);
});

test("every module declares valid registers", () => {
  for (const [name, reg] of Object.entries(E.REGISTERS)) {
    assert.ok(["estate", "people"].includes(reg.area), `${name} area`);
    assert.ok(reg.prefix && reg.singular && reg.label, `${name} labels`);
    for (const f of reg.fields) {
      assert.ok(["text", "textarea", "number", "money", "date", "select", "bool", "ref", "list", "url", "email"].includes(f.type), `${name}.${f.key} type`);
      if (f.type === "ref") assert.ok(E.REGISTERS[f.ref], `${name}.${f.key} refers to ${f.ref}`);
      if (f.type === "select") assert.ok(Array.isArray(f.options) && f.options.length, `${name}.${f.key} options`);
    }
    for (const c of reg.columns) assert.ok(reg.fields.some((f) => f.key === c), `${name} column ${c}`);
  }
});

test("estate API: sign-in, add, change, note, archive, access areas", async () => {
  assert.equal((await H.estate("meta")).status, 401);
  const owner = await H.signIn();
  const meta = await H.estate("meta", { cookie: owner });
  assert.ok(meta.body.registers.some((r) => r.name === "properties"));

  const made = await H.estate("item", { method: "POST", query: { reg: "properties" }, body: { name: "Spa House", kind: "dwelling", postcode: "LA11 6RH" }, cookie: owner });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const id = made.body.record.id;
  const changed = await H.estate("item", { method: "PATCH", query: { reg: "properties", id }, body: { postcode: "LA11 6RT" }, cookie: owner });
  assert.equal(changed.body.record.postcode, "LA11 6RT");
  await H.estate("note", { method: "POST", query: { reg: "properties", id }, body: { text: "Roof checked" }, cookie: owner });
  const list = await H.estate("list", { query: { reg: "properties", q: "spa" }, cookie: owner });
  assert.equal(list.body.records.length, 1);
  await H.estate("archive", { method: "POST", query: { reg: "properties", id }, body: { archived: true }, cookie: owner });
  assert.equal((await H.estate("list", { query: { reg: "properties" }, cookie: owner })).body.records.length, 0);
  assert.equal((await H.estate("list", { query: { reg: "properties", archived: "1" }, cookie: owner })).body.records.length, 1);

  // A woodlands-only manager can't see the estate or people registers.
  const admin = require("../api/admin");
  await H.call(admin, { method: "POST", query: { r: "users" }, cookie: owner, body: { name: "Yard", email: "yard2@example.com", password: "logs-logs-logs", businesses: ["woodlands"] } });
  const yard = await H.signIn("yard2@example.com", "logs-logs-logs");
  assert.equal((await H.estate("list", { query: { reg: "properties" }, cookie: yard })).status, 403);
  assert.equal((await H.estate("meta", { cookie: yard })).body.registers.length, 0);

  // Changes need the admin header.
  const handler = require("../api/estate");
  const noHeader = await H.call(handler, { method: "POST", query: { r: "item", reg: "properties" }, body: {}, cookie: owner, headers: { "x-estate-admin": undefined } });
  assert.equal(noHeader.status, 403);

  const summary = await H.estate("summary", { cookie: owner });
  assert.equal(summary.status, 200);
  assert.ok(summary.body.calendar);
});

test("the weekly digest needs the cron secret", async () => {
  const handler = require("../api/estate");
  process.env.CRON_SECRET = "cron-secret-for-tests";
  assert.equal((await H.call(handler, { query: { r: "digest" } })).status, 401);
  const ok = await H.call(handler, { query: { r: "digest" }, headers: { authorization: "Bearer cron-secret-for-tests" } });
  assert.equal(ok.status, 200);
});
