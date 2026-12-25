// node --test tests/estate-contractors.test.js
// Contractors and job sheets: the signed link (one job only, expiry,
// withdrawal, replacement on chasing), the contractor's steps moving the
// repair or maintenance job on, certificates sent by link landing in
// Compliance to confirm, upload limits, insurance checks and the board.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.DOCS_FILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "estate-contractor-docs-"));
delete process.env.VERCEL;
delete process.env.BLOB_READ_WRITE_TOKEN;
for (const k of ["SHAREPOINT_TENANT_ID", "SHAREPOINT_CLIENT_ID", "SHAREPOINT_CLIENT_SECRET", "SHAREPOINT_DRIVE_ID", "SHAREPOINT_FOLDER"]) delete process.env[k];

const C = require("../api/_lib/estate/contractors");
const E = require("../api/_lib/estate");
const Perm = require("../api/_lib/permissions");
const core = require("../api/_lib/estate/core");
const { store } = require("../api/_lib/store");

// Until the lead adds "contractors" to index.js MODULES and the permission
// maps, put it in place here the same way, before the router is first loaded.
if (!E.MODULES.some((m) => m.name === "contractors")) {
  E.MODULES.push({ name: "contractors", ...C });
  for (const reg of C.registers) E.REGISTERS[reg.name] = { ...reg, area: reg.area || C.area, module: "contractors" };
}
for (const r of ["contractors", "jobSheets"]) if (!Perm.REGISTER_GROUP[r]) Perm.REGISTER_GROUP[r] = "maintenance";
if (!Perm.MODULE_GROUP.contractors) Perm.MODULE_GROUP.contractors = "maintenance";

// The scenarios below are written around one day, so the clock stands still on
// it. Without this the file starts failing as its booking dates go past.
test.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T10:00:00Z") });

let owner;
const api = (r, opts = {}) => H.estate(r, { ...opts, cookie: owner });
const pub = (r, opts = {}) => H.estate(r, opts);
const tokenOf = (link) => new URL(link).searchParams.get("t");

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]).toString("base64");
const PDF = Buffer.from("%PDF-1.4\n% test certificate\n").toString("base64");

async function add(reg, body) {
  const res = await api("item", { method: "POST", query: { reg }, body });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.record;
}
async function get(reg, id) {
  return store.get(E.collection(reg), id);
}
async function send(body) {
  const res = await api("jobsheetsend", { method: "POST", body });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}
async function update(t, body) {
  return pub("jobsheetupdate", { method: "POST", body: { t, ...body } });
}

const fx = {};

test.before(async () => {
  owner = await H.signIn();
  fx.prop = await add("properties", { name: "Beck Cottage", kind: "dwelling", address: "Witherslack", postcode: "LA11 6XX" });
  fx.prop2 = await add("properties", { name: "Fell Barn", kind: "dwelling" });
  fx.tenancy = await add("tenancies", { property: fx.prop.id, tenant: "A. Tenant", tenancyType: "ast", status: "current", startDate: "2025-01-01", tenantPhone: "07700 900123" });
  fx.repair = await add("repairs", { property: fx.prop.id, tenancy: fx.tenancy.id, title: "Boiler not firing", category: "heating", priority: "urgent", reported: "2026-12-20", description: "No hot water since Friday" });
  fx.repair2 = await add("repairs", { property: fx.prop2.id, title: "Gutter leaking", category: "roof", priority: "routine", reported: "2026-12-18" });
  fx.good = await add("contractors", { name: "Kent Heating Ltd", trades: ["Gas", "Plumbing"], email: "jobs@kent-heating.example", gasSafeNumber: "123456", insuranceExpires: "2027-06-30", approved: true });
  fx.lapsed = await add("contractors", { name: "Old Roofing", trades: ["Roofing"], insuranceExpires: "2026-01-31", approved: true });
  fx.plain = await add("contractors", { name: "Sparks Electrical", trades: ["Electrical"], insuranceExpires: "2027-03-01", approved: true });
});

// ---------------------------------------------------------------------------
// The token
// ---------------------------------------------------------------------------

test("token: signed, expires after 60 days, tampering fails", () => {
  const now = Date.parse("2026-12-23T10:00:00Z");
  const t = C.issueToken("JSH-ABC234", now);
  assert.equal(C.readToken(t.token, now).id, "JSH-ABC234");
  assert.equal(t.hash.length, 64);
  assert.equal(t.expiresAt.slice(0, 10), "2027-02-21");
  assert.equal(C.readToken(t.token, now + 61 * 86400000).problem, "expired");
  // Another sheet's id with this signature does not pass.
  assert.equal(C.readToken(t.token.replace("JSH-ABC234", "JSH-ABC235"), now).problem, "invalid");
  // Extending the expiry breaks the signature.
  const parts = t.token.split(".");
  parts[1] = (parseInt(parts[1], 36) + 86400 * 365).toString(36);
  assert.equal(C.readToken(parts.join("."), now).problem, "invalid");
  assert.equal(C.readToken("nonsense").problem, "invalid");
  assert.equal(C.readToken("").problem, "invalid");
});

// ---------------------------------------------------------------------------
// Contractor checks
// ---------------------------------------------------------------------------

test("contractor checks: expired insurance, gas without Gas Safe, registration due", () => {
  const today = "2026-12-23";
  const lapsed = C.contractorChecks({ name: "X", trades: ["Gas"], insuranceExpires: "2026-12-01", approved: true }, today);
  assert.ok(lapsed.some((c) => c.level === "expired" && /insurance expired/.test(c.text)));
  assert.ok(lapsed.some((c) => /Gas Safe number/.test(c.text)));
  const due = C.contractorChecks({ name: "X", trades: ["Electrical"], electricalNumber: "N1", electricalExpires: "2027-01-10", insuranceExpires: "2027-12-01", approved: true }, today);
  assert.ok(due.some((c) => c.level === "due" && /Electrical scheme registration expires on 2027-01-10/.test(c.text)));
  assert.deepEqual(C.contractorChecks({ name: "X", trades: ["Joinery"], insuranceExpires: "2027-12-01", approved: true }, today), []);
  assert.ok(C.contractorChecks({ name: "X", approved: false }, today).some((c) => /No insurance expiry/.test(c.text)));
});

test("contractor record shows warnings and a flag", async () => {
  const res = await api("item", { query: { reg: "contractors", id: fx.lapsed.id } });
  assert.equal(res.status, 200);
  assert.equal(res.body.record._flag, "Expired");
  assert.ok(res.body.record._warnings.some((w) => /Do not send work/.test(w)));
});

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

test("send: refused for lapsed insurance unless overridden; one live sheet per contractor and job", async () => {
  const no = await api("jobsheetsend", { method: "POST", body: { reg: "repairs", id: fx.repair2.id, contractor: fx.lapsed.id } });
  assert.equal(no.status, 400);
  assert.match(no.body.error, /Send anyway/);
  const yes = await send({ reg: "repairs", id: fx.repair2.id, contractor: fx.lapsed.id, override: true });
  assert.equal(yes.record.status, "sent");
  const again = await api("jobsheetsend", { method: "POST", body: { reg: "repairs", id: fx.repair2.id, contractor: fx.lapsed.id, override: true } });
  assert.equal(again.status, 400);
  assert.match(again.body.error, /already has a live job sheet/);
  // A generic add can't make a sheet with no job.
  const generic = await api("item", { method: "POST", query: { reg: "jobSheets" }, body: { instructions: "x" } });
  assert.equal(generic.status, 400);
});

test("send from a repair: target date from the deadline, tenant hidden unless ticked, note on the repair", async () => {
  const form = await api("jobsheetsfor", { query: { reg: "repairs", id: fx.repair.id } });
  assert.equal(form.status, 200);
  assert.ok(form.body.defaults.targetDate, "a target date from the repair's deadline");
  assert.match(form.body.defaults.tenantContact, /07700 900123/);
  assert.ok(form.body.contractors.some((c) => c.id === fx.good.id));

  const hidden = await send({ reg: "repairs", id: fx.repair.id, contractor: fx.plain.id, instructions: "Look at the boiler", costLimit: 25000 });
  assert.equal(hidden.record.tenantContact, null);
  assert.equal(hidden.emailed, false);
  assert.match(hidden.link, /\/jobs\/\?t=/);
  const v = await pub("jobsheet", { query: { t: tokenOf(hidden.link) } });
  assert.equal(v.status, 200);
  assert.equal(v.body.sheet.tenantContact, null);
  assert.equal(JSON.stringify(v.body).includes("07700"), false);
  assert.equal(JSON.stringify(v.body).includes("A. Tenant"), false);

  fx.sheet = await send({ reg: "repairs", id: fx.repair.id, contractor: fx.good.id, instructions: "Boiler not firing. Service and repair.", access: "Key in the key safe, code from the office.", showTenantContact: true, costLimit: 30000 });
  fx.token = tokenOf(fx.sheet.link);
  assert.match(fx.sheet.record.tenantContact, /07700 900123/);
  const repair = await get("repairs", fx.repair.id);
  assert.equal(repair.contractor, "Sparks Electrical");
  assert.ok(repair.notes.some((n) => /Sent to Kent Heating Ltd/.test(n.text)));
});

// ---------------------------------------------------------------------------
// The contractor's page
// ---------------------------------------------------------------------------

test("page: opens one job, marks it viewed, shows the property and tenant contact", async () => {
  const v = await pub("jobsheet", { query: { t: fx.token } });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal(v.body.sheet.id, fx.sheet.record.id);
  assert.equal(v.body.sheet.status, "viewed");
  assert.equal(v.body.property.name, "Beck Cottage");
  assert.match(v.body.sheet.tenantContact, /A. Tenant/);
  assert.equal(v.body.sheet.costLimit, 30000);
  assert.deepEqual(v.body.next, ["accept", "decline", "book"]);
  // Nothing about other jobs, notes or the office's email.
  const text = JSON.stringify(v.body);
  assert.equal(text.includes("Gutter leaking"), false);
  assert.equal(text.includes("owner@example.com"), false);
  assert.equal(text.includes("tokenHash"), false);
});

test("scope: a token opens and changes only its own sheet", async () => {
  const other = await send({ reg: "repairs", id: fx.repair2.id, contractor: fx.good.id });
  const otherToken = tokenOf(other.link);
  // My token with the other sheet's id: refused.
  const forged = fx.token.replace(fx.sheet.record.id, other.record.id);
  const r1 = await pub("jobsheet", { query: { t: forged } });
  assert.equal(r1.status, 404);
  const r2 = await update(forged, { action: "accept" });
  assert.equal(r2.status, 404);
  // Accepting with the other token changes only the other sheet.
  const r3 = await update(otherToken, { action: "accept" });
  assert.equal(r3.status, 200);
  assert.equal((await get("jobSheets", other.record.id)).status, "accepted");
  assert.equal((await get("jobSheets", fx.sheet.record.id)).status, "viewed");
  fx.other = other;
  fx.otherToken = otherToken;
});

test("steps: accept, book, on site and done move the repair on", async () => {
  const bad = await update(fx.token, { action: "done", note: "x" });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /can't be marked done now/);

  assert.equal((await update(fx.token, { action: "accept", note: "Can do Tuesday" })).body.sheet.status, "accepted");
  const past = await update(fx.token, { action: "book", date: "2020-01-01" });
  assert.equal(past.status, 400);
  // A booking must not be in the past, so book five days from today.
  const soon = new Date(Date.now() + 5 * 86400000).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
  const booked = await update(fx.token, { action: "book", date: soon });
  assert.equal(booked.status, 200);
  assert.equal(booked.body.sheet.bookedFor, soon);

  const onsite = await update(fx.token, { action: "onsite" });
  assert.equal(onsite.body.sheet.status, "on-site");
  let repair = await get("repairs", fx.repair.id);
  assert.equal(repair.status, "in-progress");
  assert.ok(repair.workStarted);

  const noNote = await update(fx.token, { action: "done" });
  assert.equal(noNote.status, 400);
  const future = await update(fx.token, { action: "done", date: "2099-01-01", note: "Done" });
  assert.equal(future.status, 400);
  const done = await update(fx.token, { action: "done", note: "Replaced the ignition lead. Boiler firing.", cost: 18500 });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.sheet.status, "done");
  repair = await get("repairs", fx.repair.id);
  assert.equal(repair.status, "done");
  assert.ok(repair.completed);
  assert.equal(repair.cost, 18500);
  assert.ok(repair.notes.some((n) => /On site/.test(n.text)));
  assert.ok(repair.notes.some((n) => /Replaced the ignition lead/.test(n.text)));
  // Done is final for steps; a note still goes through.
  assert.equal((await update(fx.token, { action: "accept" })).status, 400);
  assert.equal((await update(fx.token, { action: "note", note: "Left the old part in the shed." })).status, 200);
  const sheet = await get("jobSheets", fx.sheet.record.id);
  const kinds = sheet.events.map((e) => e.action).filter(Boolean);
  for (const a of ["viewed", "accept", "book", "onsite", "done", "note"]) assert.ok(kinds.includes(a), a);
  assert.ok(sheet.events.every((e) => e.at));
});

test("decline needs a reason", async () => {
  const s = await send({ reg: "repairs", id: fx.repair2.id, contractor: fx.plain.id });
  const t = tokenOf(s.link);
  assert.equal((await update(t, { action: "decline" })).status, 400);
  const ok = await update(t, { action: "decline", reason: "Not our trade" });
  assert.equal(ok.body.sheet.status, "declined");
  assert.equal((await update(t, { action: "accept" })).status, 400);
  const repair = await get("repairs", fx.repair2.id);
  assert.ok(repair.notes.some((n) => /Declined the job: Not our trade/.test(n.text)));
});

test("maintenance job: booking books the job; done completes it and moves the plan on", async () => {
  const plan = await add("maintenancePlans", { property: fx.prop.id, title: "Gas safety check", task: "gas-safety-annual", everyMonths: 12, lastDone: "2025-12-20", active: "yes", linkedCertType: "gas" });
  const job = await add("workOrders", { plan: plan.id, property: fx.prop.id, title: "Gas safety check", due: "2026-12-20", status: "planned" });
  const form = await api("jobsheetsfor", { query: { reg: "workOrders", id: job.id } });
  // "Today" in London, as the estate counts it, not a fixed date: the test must pass on any day.
  const londonToday = new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" });
  assert.equal(form.body.defaults.targetDate, londonToday, "a due date already past becomes today");
  const s = await send({ reg: "workOrders", id: job.id, contractor: fx.good.id });
  const t = tokenOf(s.link);
  const later = new Date(Date.now() + 6 * 86400000).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
  await update(t, { action: "book", date: later });
  let j = await get("workOrders", job.id);
  assert.equal(j.status, "booked");
  assert.equal(j.bookedFor, later);
  const done = await update(t, { action: "done", note: "All appliances safe.", cost: 9000 });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  j = await get("workOrders", job.id);
  assert.equal(j.status, "done");
  assert.equal(j.cost, 9000);
  const p = await get("maintenancePlans", plan.id);
  assert.equal(p.lastDone, j.done);
  fx.jobToken = t;
  fx.jobSheet = s.record;
});

// ---------------------------------------------------------------------------
// Uploads
// ---------------------------------------------------------------------------

test("certificate upload: a certificate to confirm, with the document attached", async () => {
  const missing = await pub("jobsheetupload", { method: "POST", body: { t: fx.jobToken, kind: "certificate", filename: "cp12.pdf", dataBase64: PDF, certType: "gas", issued: "2026-12-23" } });
  assert.equal(missing.status, 400);
  assert.match(missing.body.error, /reference/);
  const res = await pub("jobsheetupload", { method: "POST", body: { t: fx.jobToken, kind: "certificate", filename: "cp12.pdf", dataBase64: PDF, certType: "gas", issued: "2026-12-23", reference: "GS-778812" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.uploads.length, 1);
  const sheet = await get("jobSheets", fx.jobSheet.id);
  const up = sheet.uploads[0];
  const cert = await get("certificates", up.certificate);
  assert.equal(cert.certType, "gas");
  assert.equal(cert.property, fx.prop.id);
  assert.equal(cert.reference, "GS-778812");
  assert.equal(cert.toConfirm, true);
  assert.equal(cert.contractor, "Kent Heating Ltd");
  assert.match(cert.documentUrl, new RegExp(up.doc));
  const doc = await get("docs", up.doc);
  assert.equal(doc.docType, "certificate");
  for (const l of [`certificates:${cert.id}`, `jobSheets:${sheet.id}`, `workOrders:${sheet.workOrder}`, `properties:${fx.prop.id}`]) assert.ok(doc.links.includes(l), l);
  // The office can open it.
  const dl = await api("docdownload", { query: { id: doc.id } });
  assert.equal(dl.status, 200);
});

test("invoice: only once done, VAT checked, cost written to the repair, over-limit warning", async () => {
  const early = await pub("jobsheetupload", { method: "POST", body: { t: fx.otherToken, kind: "invoice", filename: "inv.pdf", dataBase64: PDF, net: 1000 } });
  assert.equal(early.status, 400);
  assert.match(early.body.error, /Mark the job done/);
  const vat = await pub("jobsheetupload", { method: "POST", body: { t: fx.token, kind: "invoice", filename: "inv.pdf", dataBase64: PDF, net: 30000, vat: 9000 } });
  assert.equal(vat.status, 400);
  assert.match(vat.body.error, /VAT/);
  const ok = await pub("jobsheetupload", { method: "POST", body: { t: fx.token, kind: "invoice", filename: "inv-2231.pdf", dataBase64: PDF, net: 27500, vat: 5500, invoiceRef: "2231" } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.sheet.status, "invoiced");
  assert.equal(ok.body.sheet.invoiceNet, 27500);
  const repair = await get("repairs", fx.repair.id);
  assert.equal(repair.cost, 33000);
  const item = await api("item", { query: { reg: "jobSheets", id: fx.sheet.record.id } });
  assert.ok(item.body.record._warnings.some((w) => /over the £300.00 limit by £30.00/.test(w)));
  assert.equal(item.body.record.tokenHash, undefined);
});

test("upload limits: type, real bytes, size, photos before accepting, count", async () => {
  const exe = await pub("jobsheetupload", { method: "POST", body: { t: fx.token, kind: "after", filename: "photo.exe", dataBase64: PNG } });
  assert.equal(exe.status, 400);
  const pdfPhoto = await pub("jobsheetupload", { method: "POST", body: { t: fx.token, kind: "after", filename: "photo.pdf", dataBase64: PDF } });
  assert.equal(pdfPhoto.status, 400);
  const fake = await pub("jobsheetupload", { method: "POST", body: { t: fx.token, kind: "after", filename: "photo.png", dataBase64: PDF } });
  assert.equal(fake.status, 400);
  assert.match(fake.body.error, /does not look like/);
  const big = Buffer.alloc(3300000, 1);
  big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const tooBig = await pub("jobsheetupload", { method: "POST", body: { t: fx.token, kind: "after", filename: "big.png", dataBase64: big.toString("base64") } });
  assert.equal(tooBig.status, 400);
  assert.match(tooBig.body.error, /over 3.2 MB/);
  const ok = await pub("jobsheetupload", { method: "POST", body: { t: fx.token, kind: "after", filename: "after.png", dataBase64: PNG } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));

  // Photos wait for acceptance.
  const s = await send({ reg: "repairs", id: fx.repair2.id, contractor: fx.plain.id });
  const t = tokenOf(s.link);
  const early = await pub("jobsheetupload", { method: "POST", body: { t, kind: "before", filename: "before.png", dataBase64: PNG } });
  assert.equal(early.status, 400);
  assert.match(early.body.error, /Accept the job/);

  // The per-sheet cap.
  const sheet = await get("jobSheets", fx.sheet.record.id);
  sheet.uploads = Array.from({ length: C.MAX_UPLOADS }, (_, i) => ({ kind: "after", doc: `DOC-X${i}`, filename: "x.png", at: "2026-12-23T10:00:00Z" }));
  await store.put(E.collection("jobSheets"), sheet);
  const full = await pub("jobsheetupload", { method: "POST", body: { t: fx.token, kind: "after", filename: "after2.png", dataBase64: PNG } });
  assert.equal(full.status, 400);
  assert.match(full.body.error, /already has 30 files/);
});

// ---------------------------------------------------------------------------
// Chasing, withdrawing and expiry
// ---------------------------------------------------------------------------

test("chase: a new link, and the old one stops working", async () => {
  const target = fx.other;
  const res = await api("jobsheetchase", { method: "POST", body: { id: target.record.id } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const old = await pub("jobsheet", { query: { t: fx.otherToken } });
  assert.equal(old.status, 410);
  assert.equal(old.body.reason, "replaced");
  const fresh = await pub("jobsheet", { query: { t: tokenOf(res.body.link) } });
  assert.equal(fresh.status, 200);
  assert.ok(fresh.body.events.some((e) => e.note === "Reminder sent."));
  fx.otherToken = tokenOf(res.body.link);
});

test("withdraw: the link is refused and the job is noted", async () => {
  const res = await api("jobsheetrevoke", { method: "POST", body: { id: fx.other.record.id, reason: "Found someone nearer" } });
  assert.equal(res.status, 200);
  const r = await pub("jobsheet", { query: { t: fx.otherToken } });
  assert.equal(r.status, 410);
  assert.equal(r.body.reason, "withdrawn");
  assert.equal((await update(fx.otherToken, { action: "book", date: "2026-12-30" })).status, 410);
  const chase = await api("jobsheetchase", { method: "POST", body: { id: fx.other.record.id } });
  assert.equal(chase.status, 400);
});

test("expiry: a sheet whose link has run out is refused", async () => {
  // The sheet sent to the lapsed contractor in the first test, given a link
  // issued 61 days ago.
  const sheet = (await store.list(E.collection("jobSheets"))).find((x) => x.contractor === fx.lapsed.id);
  const issued = C.issueToken(sheet.id, Date.now() - 61 * 86400000);
  sheet.tokenHash = issued.hash;
  sheet.tokenExpiresAt = issued.expiresAt;
  await store.put(E.collection("jobSheets"), sheet);
  const r = await pub("jobsheet", { query: { t: issued.token } });
  assert.equal(r.status, 410);
  assert.equal(r.body.reason, "expired");
  assert.equal(C.linkState(sheet), "expired");
});

// ---------------------------------------------------------------------------
// Board, case comms, permissions
// ---------------------------------------------------------------------------

test("board: columns by status, contractor averages, chase reasons", async () => {
  const res = await api("jobsheets");
  assert.equal(res.status, 200);
  const cols = Object.fromEntries(res.body.columns.map((c) => [c.status, c.sheets]));
  assert.ok(cols.invoiced.some((s) => s.id === fx.sheet.record.id));
  const kent = res.body.contractors.find((c) => c.id === fx.good.id);
  assert.equal(kent.stats.done, 2);
  assert.equal(kent.stats.avgCost, Math.round((33000 + 9000) / 2));
  assert.ok(kent.stats.avgDays !== null);
  const lapsed = res.body.contractors.find((c) => c.id === fx.lapsed.id);
  assert.ok(lapsed.checks.some((c) => c.level === "expired"));
  assert.ok(res.body.totals.contractorProblems >= 1);

  assert.equal(C.chaseReason({ status: "sent", sentAt: "2026-12-10T09:00:00Z", events: [] }, "2026-12-23"), "Not accepted after 13 days.");
  assert.match(C.chaseReason({ status: "booked", bookedFor: "2026-12-20", events: [{ at: "2026-12-22T09:00:00Z", by: "contractor" }] }, "2026-12-23"), /Booked for 2026-12-20/);
  assert.equal(C.chaseReason({ status: "done", events: [] }, "2026-12-23"), null);
  assert.equal(C.chaseReason({ status: "sent", revoked: true, events: [] }, "2026-12-23"), null);
});

test("a repair with a tenant case gets the contractor's steps in its comms", async () => {
  const kase = await add("cases", { title: "No heating", category: "repair", property: fx.prop.id, tenancy: fx.tenancy.id, opened: "2026-12-21" });
  const repair = await add("repairs", { property: fx.prop.id, tenancy: fx.tenancy.id, title: "Radiator cold", category: "heating", priority: "routine", reported: "2026-12-21", case: kase.id });
  const s = await send({ reg: "repairs", id: repair.id, contractor: fx.plain.id });
  const t = tokenOf(s.link);
  assert.equal((await update(t, { action: "accept" })).status, 200);
  const comms = (await store.list(E.collection("comms"))).filter((c) => c.case === kase.id);
  assert.ok(comms.some((c) => /Accepted the job/.test(c.body) && c.direction === "internal"));
});

test("pure steps: transitions follow the table", () => {
  const sheet = core.create({ ...E.REGISTERS.jobSheets, validate: null }, {});
  Object.assign(sheet, { status: "viewed", sentOn: "2026-12-01" });
  assert.equal(C.applyStep(sheet, "accept", {}, "2026-12-23").next.status, "accepted");
  assert.throws(() => C.applyStep(sheet, "onsite", {}, "2026-12-23"), /can't be marked on site/);
  assert.throws(() => C.applyStep({ ...sheet, status: "done" }, "book", { date: "2026-12-30" }, "2026-12-23"));
  assert.throws(() => C.applyStep({ ...sheet, status: "on-site" }, "done", { note: "x", date: "2026-11-30" }, "2026-12-23"), /before the job was sent/);
  const d = C.applyStep({ ...sheet, status: "on-site" }, "done", { note: "Fixed", cost: 1200 }, "2026-12-23");
  assert.equal(d.next.doneOn, "2026-12-23");
  assert.equal(d.next.contractorCost, 1200);
});

test("public routes need no sign-in; office routes do", async () => {
  const res = await H.estate("jobsheets");
  assert.equal(res.status, 401);
  const nope = await H.estate("jobsheet", { query: { t: "x" } });
  assert.equal(nope.status, 404);
});
