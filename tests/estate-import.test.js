// npm test
// CSV import: the parser, value conversion, names for linked records, and the
// rule that a commit saves every row or none.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const importer = require("../api/_lib/estate/importer");

const fake = {
  name: "things", label: "Things", singular: "Thing", prefix: "TH", columns: [],
  fields: [
    { key: "name", label: "Name", type: "text", required: true },
    { key: "rent", label: "Rent a year", type: "money" },
    { key: "due", label: "Due", type: "date" },
    { key: "kind", label: "Kind", type: "select", options: ["a", ["b-thing", "Bee thing"]] },
    { key: "ok", label: "OK", type: "bool" },
    { key: "tags", label: "Tags", type: "list" },
    { key: "acres", label: "Acres", type: "number" },
    { key: "age", label: "Age", type: "number", computed: true },
  ],
};
const F = Object.fromEntries(fake.fields.map((f) => [f.key, f]));

test("CSV parser: quotes, newlines in quotes, CRLF, BOM, delimiters, trailing lines", () => {
  const csv = '\ufeffname,notes\r\n"Spa House","He said ""hello""\r\nthen left"\r\nPlain,"a,b"\r\n\r\n,\r\n';
  assert.deepEqual(importer.parseCsv(csv), [["name", "notes"], ["Spa House", 'He said "hello"\r\nthen left'], ["Plain", "a,b"]]);
  assert.deepEqual(importer.parseCsv("a;b\n1,5;2\n"), [["a", "b"], ["1,5", "2"]]);
  assert.deepEqual(importer.parseCsv("a\tb\n1\t2"), [["a", "b"], ["1", "2"]]);
  assert.deepEqual(importer.parseCsv('"x;y",z,w\n1,2,3'), [["x;y", "z", "w"], ["1", "2", "3"]]);
  assert.deepEqual(importer.parseCsv("a,b\n1,"), [["a", "b"], ["1", ""]]);
  assert.deepEqual(importer.parseCsv(""), []);
});

test("values are converted by field type", () => {
  const c = (k, v) => importer.convert(F[k], v);
  assert.equal(c("rent", "£6,480.00"), 648000);
  assert.equal(c("rent", "6480"), 648000);
  assert.equal(c("rent", "6,480"), 648000);
  assert.equal(c("rent", "£12.5"), 1250);
  assert.equal(c("rent", "£6,480 pa"), 648000);
  assert.throws(() => c("rent", "six"), /not an amount/);
  assert.equal(c("due", "2027-01-31"), "2027-01-31");
  assert.equal(c("due", "31/01/2027"), "2027-01-31");
  assert.equal(c("due", "5/2/27"), "2027-02-05");
  assert.equal(c("due", "15 Nov 2019"), "2019-11-15");
  assert.equal(c("due", "1 September 1985"), "1985-09-01");
  assert.throws(() => c("due", "31/02/2027"), /not a real date/);
  assert.throws(() => c("due", "soon"), /not a date/);
  for (const v of ["yes", "Y", "TRUE", "1", "x"]) assert.equal(c("ok", v), true);
  for (const v of ["no", "n", "False", "0"]) assert.equal(c("ok", v), false);
  assert.throws(() => c("ok", "maybe"), /yes or no/);
  assert.equal(c("kind", "A"), "a");
  assert.equal(c("kind", "bee thing"), "b-thing");
  assert.equal(c("kind", "B-THING"), "b-thing");
  assert.throws(() => c("kind", "c"), /not one of the choices/);
  assert.deepEqual(c("tags", "one | two\nthree"), ["one", "two", "three"]);
  assert.equal(c("acres", "1,204.5"), 1204.5);
  assert.equal(c("name", "'=SUM(A1)"), "=SUM(A1)");
  assert.equal(c("rent", "  "), null);
});

test("headers match by key or label, and unknown columns are reported", () => {
  const { columns, unknown } = importer.matchColumns(fake, ["ID", "Name", "rent a year", "DUE", "Colour", "age"]);
  assert.deepEqual(columns.map((c) => c.key), ["id", "name", "rent", "due"]);
  assert.deepEqual(unknown, ["Colour", "age"]);
});

test("template is a single header row and the guide lists the choices", () => {
  assert.equal(importer.template(fake), "id,name,rent,due,kind,ok,tags,acres\r\n");
  const g = importer.guide(fake);
  assert.match(g, /name \(Name\): text, required/);
  assert.match(g, /b-thing \(Bee thing\)/);
});

test("import through the API: dry run, atomic commit, refs by name, update by id", async () => {
  const owner = await H.signIn();
  const post = (reg, body) => H.estate("import", { method: "POST", query: { reg }, body, cookie: owner });
  const list = async (reg) => (await H.estate("list", { query: { reg }, cookie: owner })).body.records;

  const props = "Name,kind,Postcode,Colour\nImport Cottage,Dwelling,LA11 6XX,red\nImport Farm,farm,,blue\n";
  const dry = await post("properties", { csv: props });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.rows, 2);
  assert.equal(dry.body.ok, 2);
  assert.equal(dry.body.creates, 2);
  assert.deepEqual(dry.body.unknownColumns, ["Colour"]);
  assert.equal(dry.body.preview[0].kind, "dwelling");
  assert.equal(dry.body.preview[0]._row, 2);
  assert.equal((await list("properties")).filter((r) => /^Import /.test(r.name)).length, 0, "a dry run saves nothing");

  // One bad row: the commit saves nothing and says which row.
  const bad = await post("properties", { csv: props + "Import Barn,castle\n", commit: true });
  assert.equal(bad.status, 200);
  assert.equal(bad.body.saved, 0);
  assert.deepEqual(bad.body.errors.map((e) => e.row), [4]);
  assert.equal((await list("properties")).filter((r) => /^Import /.test(r.name)).length, 0, "all or nothing");

  const saved = await post("properties", { csv: props, commit: true });
  assert.equal(saved.body.saved, 2);
  const cottage = (await list("properties")).find((r) => r.name === "Import Cottage");
  assert.ok(cottage);
  assert.equal(cottage.history[0].by, "owner@example.com");

  // Tenancies name their property; case does not matter, an unknown name is an error.
  const ten = await post("tenancies", { csv: "property,tenant,rent\nimport cottage,A. Tester,\"£6,480.00\"\nNowhere,B. Tester,100\n" });
  assert.equal(ten.body.ok, 1);
  assert.match(ten.body.errors[0].message, /no property called "Nowhere"/);
  const tenOk = await post("tenancies", { rows: [{ property: "Import Cottage", tenant: "A. Tester", rent: "6480" }], commit: true });
  assert.equal(tenOk.body.saved, 1);
  const tenancy = (await list("tenancies")).find((t) => t.tenant === "A. Tester");
  assert.equal(tenancy.property, cottage.id);
  assert.equal(tenancy.rent, 648000);

  // An id updates that record; blank cells leave values alone.
  const upd = await post("properties", { csv: `id,name,postcode\n${cottage.id},Import Cottage,LA11 6YY\n`, commit: true });
  assert.equal(upd.body.updates, 1);
  assert.equal(upd.body.creates, 0);
  const after = (await list("properties")).find((r) => r.id === cottage.id);
  assert.equal(after.postcode, "LA11 6YY");
  assert.equal(after.kind, "dwelling");
  assert.match(after.history.at(-1).detail, /LA11 6XX to LA11 6YY/);
  const noBlank = await post("properties", { csv: `id,postcode\n${cottage.id},\n` });
  assert.equal(noBlank.body.preview[0]._action, "unchanged");

  // An unknown id is used only if it looks like one of ours; repeats are refused.
  const idCheck = await post("properties", { csv: "id,name,kind\nPR-23456Z,Import Lodge,dwelling\nXX-1,Import Hut,dwelling\nPR-23456Z,Again,dwelling\n" });
  assert.equal(idCheck.body.creates, 1);
  assert.equal(idCheck.body.preview[0].id, "PR-23456Z");
  assert.deepEqual(idCheck.body.errors.map((e) => e.row), [3, 4]);

  // Requests the importer can't use.
  assert.equal((await post("properties", { csv: "colour\nred\n" })).status, 400);
  assert.equal((await post("properties", {})).status, 400);
  const big = "name,kind\n" + "X,land\n".repeat(importer.MAX_ROWS + 1);
  assert.match((await post("properties", { csv: big })).body.error, /at most 2000/);

  const tpl = await H.estate("template", { query: { reg: "properties" }, cookie: owner });
  assert.match(tpl.text, /^\ufeffid,name,kind/);
});
