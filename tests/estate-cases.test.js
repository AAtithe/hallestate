// node --test tests/estate-cases.test.js
// Tenant cases and communications: opening a case with its first contact and
// repair, status moves, response targets across weekends and bank holidays,
// promises, email templates, sending through Resend (fetch mocked), the comms
// edit lock, the printable timeline, obligations and tenancy contact fields.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../api/_lib/estate/cases");
const E = require("../api/_lib/estate");
const { store } = require("../api/_lib/store");

const CS = E.REGISTERS.cases;

function fakeCtx(data, today = "2026-12-20") {
  return { today, registers: E.REGISTERS, load: async (name) => data[name] || [], forget() {} };
}

function comm(over) {
  return { id: `CM-${Math.random().toString(36).slice(2, 8)}`, case: "CS-1", direction: "in", channel: "phone", at: "2026-12-01T09:00", ...over };
}

test("acknowledgement targets count working days across weekends and bank holidays", () => {
  // Opened Thursday 24 December 2026: Christmas Day and the Boxing Day
  // substitute (Monday 28th) and the weekend fall in between.
  const rec = { id: "CS-1", opened: "2026-12-24", priority: "normal", status: "new", raisedHow: "phone" };
  let t = C.targetsFor(rec, [], "2026-12-29");
  assert.equal(t[0].key, "acknowledge");
  assert.equal(t[0].due, "2026-12-30");
  assert.equal(t[0].state, "due");
  t = C.targetsFor(rec, [], "2026-12-31");
  assert.equal(t[0].state, "missed");
  // An emergency is acknowledged the same day.
  t = C.targetsFor({ ...rec, priority: "emergency" }, [], "2026-12-24");
  assert.equal(t[0].due, "2026-12-24");
  // Friday opening: two working days is Tuesday.
  assert.equal(C.targetsFor({ ...rec, opened: "2026-12-11" }, [], "2026-12-11")[0].due, "2026-12-15");
  // A matter the estate raised itself needs no acknowledgement.
  assert.equal(C.targetsFor({ ...rec, raisedHow: "inspection" }, [], "2026-12-29").length, 0);
  // Acknowledged late, then the rolling update clock runs from the last contact out.
  const list = [comm({ direction: "out", at: "2026-12-31T10:00" })];
  t = C.targetsFor(rec, list, "2027-01-04");
  const by = Object.fromEntries(t.map((x) => [x.key, x]));
  assert.equal(by.acknowledge.state, "late");
  assert.equal(by.update.due, "2027-01-15"); // 10 working days, skipping 1 January
  // An internal note is not a contact with the tenant.
  assert.equal(C.targetsFor(rec, [comm({ direction: "out", channel: "note", at: "2026-12-24T10:00" })], "2026-12-24")[0].done, null);
  // Complaints: written response within 20 working days, met by a formal written reply.
  const comp = { ...rec, category: "complaint", opened: "2026-11-02" };
  let ct = C.targetsFor(comp, [], "2026-11-03").find((x) => x.key === "complaintResponse");
  assert.equal(ct.due, "2026-11-30");
  ct = C.targetsFor(comp, [comm({ direction: "out", channel: "email", formalResponse: true, at: "2026-11-20T12:00" })], "2026-12-01").find((x) => x.key === "complaintResponse");
  assert.equal(ct.state, "met");
});

test("promises stay outstanding until we next contact the tenant", () => {
  const made = comm({ id: "CM-A", direction: "out", at: "2026-12-01T09:00", promise: "Send the damp report", promiseDue: "2026-12-08" });
  assert.equal(C.promisesFor([made], "2026-12-07")[0].overdue, false);
  assert.equal(C.promisesFor([made], "2026-12-09")[0].overdue, true);
  // A reply from the tenant does not keep our promise; a contact from us does.
  assert.equal(C.promisesFor([made, comm({ direction: "in", at: "2026-12-05T09:00" })], "2026-12-09").length, 1);
  assert.equal(C.promisesFor([made, comm({ direction: "out", at: "2026-12-05T09:00" })], "2026-12-09").length, 0);
  // Follow-ups clear once anything further is logged.
  const f = comm({ id: "CM-F", followUp: "2026-12-10" });
  assert.equal(C.followUpsFor([f]).length, 1);
  assert.equal(C.followUpsFor([f, comm({ at: "2026-12-02T09:00" })]).length, 0);
});

test("case derive: flags and warnings", async () => {
  const rec = { id: "CS-1", title: "Mould", category: "damp-mould", opened: "2026-12-01", priority: "normal", status: "new", raisedHow: "phone" };
  let d = await CS.derive(rec, fakeCtx({ comms: [comm({ promise: "Call back", promiseDue: "2026-12-02", direction: "out", at: "2026-12-05T09:00" })] }));
  assert.equal(d._flag, "Overdue");
  assert.ok(d._warnings.some((w) => /no repair linked/.test(w)));
  assert.ok(d._warnings.some((w) => /Update overdue/.test(w)));
  assert.equal(d.daysOpen, 19);
  assert.equal(d.lastContact, "2026-12-05 09:00");
  d = await CS.derive({ ...rec, status: "resolved", category: "noise" }, fakeCtx({}));
  assert.ok(d._warnings.some((w) => /without an outcome/.test(w)));
  assert.equal(d.nextTarget, null);
});

test("email templates read well and need their facts", () => {
  process.env.ESTATE_OFFICE_PHONE = "015395 00000";
  const base = { caseRec: { id: "CS-TEST01", title: "Mould in back bedroom", category: "damp-mould", opened: "2026-12-14", priority: "normal" }, tenancy: { tenant: "A Tenant" }, property: { name: "Moss Cottage" }, today: "2026-12-14" };
  const ack = C.renderTemplate("acknowledgement", base);
  assert.match(ack.subject, /CS-TEST01/);
  assert.match(ack.text, /^Dear A Tenant,/);
  assert.match(ack.text, /Monday 14 December 2026/);
  assert.match(ack.text, /trickle vents/);
  assert.match(ack.text, /not suggesting you have caused/);
  assert.match(ack.text, /Witherslack Hall Estate office\n015395 00000$/);
  assert.doesNotMatch(ack.text, /\u2014/); // no em dashes
  assert.throws(() => C.renderTemplate("appointment", base), /appointment date/);
  const appt = C.renderTemplate("appointment", { ...base, input: { appointmentDate: "2026-12-17", appointmentWindow: "9am and 12 noon", visitor: "Our surveyor" } });
  assert.match(appt.text, /Our surveyor to visit Moss Cottage on Thursday 17 December 2026, between 9am and 12 noon/);
  const inv = C.renderTemplate("investigation-summary", { ...base, repair: { investigated: "2026-12-16" }, input: { findings: "Condensation behind the wardrobe.", plannedWork: "Fit an extractor fan." } });
  assert.match(inv.text, /We will start the work by Wednesday 23 December 2026/);
  const closing = C.renderTemplate("closing", { ...base, caseRec: { ...base.caseRec, category: "complaint" } });
  assert.doesNotMatch(closing.text, /refer it to/);
  process.env.ESTATE_LANDLORD_OMBUDSMAN = "the landlord ombudsman";
  assert.match(C.renderTemplate("closing", { ...base, caseRec: { ...base.caseRec, category: "complaint" } }).text, /refer it to the landlord ombudsman/);
  delete process.env.ESTATE_LANDLORD_OMBUDSMAN;
  delete process.env.ESTATE_OFFICE_PHONE;
});

test("open a damp case: first contact, repair, status, email, lock and timeline", async (t) => {
  const owner = await H.signIn();
  const today = E.context().today;
  const prop = await H.estate("item", { method: "POST", query: { reg: "properties" }, body: { name: "Beck Cottage", kind: "dwelling" }, cookie: owner });
  const pid = prop.body.record.id;
  const ten = await H.estate("item", { method: "POST", query: { reg: "tenancies" }, body: { property: pid, tenant: "B Tenant", tenancyType: "ast", status: "current", tenantEmail: "b.tenant@example.com", tenantPhone: "07000 000000", preferredContact: "phone", contactNotes: "Works nights; call after 2pm." }, cookie: owner });
  assert.equal(ten.status, 200, JSON.stringify(ten.body));
  const tid = ten.body.record.id;
  assert.equal(ten.body.record.preferredContact, "phone");
  const badTen = await H.estate("item", { method: "PATCH", query: { reg: "tenancies", id: tid }, body: { tenantEmail: "not an email" }, cookie: owner });
  assert.equal(badTen.status, 400);

  // Open with the first contact, in from the tenant.
  const opened = await H.estate("caseopen", { method: "POST", cookie: owner, body: {
    title: "Black mould in back bedroom", category: "damp-mould", tenancy: tid, raisedHow: "phone", priority: "urgent", summary: "Mould on the north wall.",
    firstContact: { channel: "phone", direction: "in", body: "Tenant rang about mould spreading behind the wardrobe.", at: `${today}T09:15` },
  } });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const c = opened.body.record;
  assert.equal(c.property, pid);
  assert.equal(c.raisedBy, "B Tenant");
  assert.equal(c.status, "new");
  assert.equal(opened.body.comms.case, c.id);
  assert.equal(opened.body.comms.tenancy, tid);
  const rp = opened.body.repair;
  assert.equal(c.repair, rp.id);
  assert.equal(rp.case, c.id);
  assert.equal(rp.category, "damp-mould");
  assert.equal(rp.hazard, true);
  assert.equal(rp.priority, "urgent");
  assert.equal(rp.reported, c.opened);
  // The repair page shows the case by name.
  const rpItem = await H.estate("item", { query: { reg: "repairs", id: rp.id }, cookie: owner });
  assert.equal(rpItem.body.record._case, "Black mould in back bedroom");

  // A repair case without a property can't be opened; nothing is saved.
  const before = (await store.list(E.collection("cases"))).length;
  const noProp = await H.estate("caseopen", { method: "POST", cookie: owner, body: { title: "Leak", category: "repair" } });
  assert.equal(noProp.status, 400);
  assert.equal((await store.list(E.collection("cases"))).length, before);

  // First outbound contact acknowledges the case and the repair.
  const out = await H.estate("commslog", { method: "POST", cookie: owner, body: { case: c.id, channel: "phone", direction: "out", body: "Called back, booked a surveyor.", at: `${today}T11:00`, promise: "Surveyor visit", promiseDue: today } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.case.status, "acknowledged");
  assert.equal(out.body.repair.acknowledged, today);
  const bad = await H.estate("commslog", { method: "POST", cookie: owner, body: { case: c.id, channel: "phone", direction: "in", body: "x", at: "yesterday" } });
  assert.equal(bad.status, 400);

  // Preview, without sending.
  const pv = await H.estate("commsemail", { method: "POST", cookie: owner, body: { case: c.id, template: "acknowledgement", preview: true } });
  assert.equal(pv.status, 200);
  assert.equal(pv.body.preview, true);
  assert.equal(pv.body.to, "b.tenant@example.com");
  assert.match(pv.body.text, /Dear B Tenant/);
  assert.ok(pv.body.warnings.some((w) => /prefers contact by phone/.test(w)));

  // No email set up: refused and not logged.
  const countComms = async () => (await store.list(E.collection("comms"))).filter((x) => x.case === c.id).length;
  const n0 = await countComms();
  const refused = await H.estate("commsemail", { method: "POST", cookie: owner, body: { case: c.id, template: "acknowledgement" } });
  assert.equal(refused.body.sent, false);
  assert.match(refused.body.reason, /not set up/);
  assert.equal(await countComms(), n0);

  // Send through Resend, fetch mocked, and log the exact text sent.
  const realFetch = global.fetch;
  const sent = [];
  global.fetch = async (url, opts) => {
    sent.push({ url: String(url), body: JSON.parse(opts.body) });
    return { ok: true, status: 200, json: async () => ({ id: "re_1" }), text: async () => "" };
  };
  process.env.RESEND_API_KEY = "test-key";
  process.env.ESTATE_FROM_EMAIL = "Estate office <office@example.com>";
  process.env.ESTATE_REPLY_TO = "office@example.com";
  t.after(() => {
    global.fetch = realFetch;
    delete process.env.RESEND_API_KEY;
    delete process.env.ESTATE_FROM_EMAIL;
    delete process.env.ESTATE_REPLY_TO;
  });
  const edited = pv.body.text.replace("Thank you", "Thank you again");
  const em = await H.estate("commsemail", { method: "POST", cookie: owner, body: { case: c.id, template: "acknowledgement", body: edited } });
  assert.equal(em.status, 200, JSON.stringify(em.body));
  assert.equal(em.body.sent, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://api.resend.com/emails");
  assert.deepEqual(sent[0].body.to, "b.tenant@example.com");
  assert.equal(sent[0].body.from, "Estate office <office@example.com>");
  assert.equal(sent[0].body.reply_to, "office@example.com");
  assert.equal(sent[0].body.text, edited);
  assert.equal(em.body.comms.body, edited);
  assert.equal(em.body.comms.channel, "email");
  assert.equal(em.body.comms.direction, "out");
  assert.equal(em.body.comms.emailId, "re_1", "Resend's own message id is kept as proof of sending");
  const badTo = await H.estate("commsemail", { method: "POST", cookie: owner, body: { case: c.id, template: "update", message: "x", to: "nope" } });
  assert.equal(badTo.status, 400);

  // Comms are append-only: after 24 hours the facts can't be rewritten.
  const cmId = out.body.comms.id;
  const fresh = await H.estate("item", { method: "PATCH", query: { reg: "comms", id: cmId }, body: { body: "Called back, booked a surveyor for Tuesday." }, cookie: owner });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  const rec = await store.get(E.collection("comms"), cmId);
  rec.createdAt = new Date(Date.now() - 2 * 86400000).toISOString();
  await store.put(E.collection("comms"), rec);
  const locked = await H.estate("item", { method: "PATCH", query: { reg: "comms", id: cmId }, body: { body: "Something else" }, cookie: owner });
  assert.equal(locked.status, 400);
  assert.match(locked.body.error, /correction/);
  const lockedAt = await H.estate("item", { method: "PATCH", query: { reg: "comms", id: cmId }, body: { at: `${today}T08:00` }, cookie: owner });
  assert.equal(lockedAt.status, 400);
  const subj = await H.estate("item", { method: "PATCH", query: { reg: "comms", id: cmId }, body: { subject: "Call back" }, cookie: owner });
  assert.equal(subj.status, 200);
  const item = await H.estate("item", { query: { reg: "comms", id: cmId }, cookie: owner });
  assert.equal(item.body.record.locked, true);
  const corr = await H.estate("commslog", { method: "POST", cookie: owner, body: { case: c.id, channel: "note", direction: "internal", correctionOf: cmId, body: "The visit is Wednesday, not Tuesday.", at: `${today}T12:00` } });
  assert.equal(corr.body.comms.subject, `Correction to ${cmId}`);

  // Timeline: in date and time order, with the repair steps.
  const tl = await H.estate("casetimeline", { query: { id: c.id }, cookie: owner });
  assert.equal(tl.status, 200);
  const ats = tl.body.events.map((e) => e.at);
  assert.deepEqual(ats, ats.slice().sort());
  assert.equal(tl.body.events[0].kind, "case");
  assert.ok(tl.body.events.some((e) => e.kind === "repair" && /acknowledged/.test(e.title)));
  assert.equal(tl.body.events.filter((e) => e.kind === "comms").length, 4);
  assert.ok(tl.body.repair.deadlines.length);
  assert.equal(tl.body.tenancy.tenantEmail, "b.tenant@example.com");

  // Board, contact history, calendar and overview.
  const board = await H.estate("casesboard", { cookie: owner });
  const ack = board.body.groups.find((g) => g.status === "acknowledged");
  assert.ok(ack.cases.some((x) => x.id === c.id && x.tenant === "B Tenant"));
  const hist = await H.estate("commsfor", { query: { property: pid }, cookie: owner });
  assert.equal(hist.body.comms.length, 4);
  assert.ok(hist.body.comms[0].at >= hist.body.comms[3].at);
  assert.equal(hist.body.cases[0].id, c.id);
  const histT = await H.estate("commsfor", { query: { tenancy: tid }, cookie: owner });
  assert.equal(histT.body.contact.preferredContact, "phone");
  const cal = await H.estate("calendar", { cookie: owner });
  assert.ok(cal.body.items.some((o) => o.kind === "case" && /Update the tenant/.test(o.title)));
  const sum = await H.estate("summary", { cookie: owner });
  assert.equal(sum.body.cases.openCases, 1);
  assert.equal(sum.body.cases.byCategory["damp-mould"], 1);
  assert.equal(sum.body.cases.topProperties[0].name, "Beck Cottage");
});

test("obligations: acknowledgements, promises, follow-ups and complaint responses", async () => {
  const data = {
    cases: [
      { id: "CS-1", title: "Noise", category: "noise", opened: "2026-12-14", status: "new", raisedHow: "phone" },
      { id: "CS-2", title: "Complaint about delays", category: "complaint", opened: "2026-12-01", status: "acknowledged", raisedHow: "email", owner: "Kate" },
      { id: "CS-3", title: "Old", category: "other", opened: "2026-01-01", status: "closed", resolved: "2026-02-01", raisedHow: "phone" },
    ],
    comms: [
      comm({ case: "CS-2", direction: "out", at: "2026-12-02T09:00", promise: "Send the plan", promiseDue: "2026-12-10", followUp: "2026-12-12" }),
    ],
  };
  const items = await E.MODULES.find((m) => m.name === "cases").obligations(fakeCtx(data));
  const titles = items.map((i) => i.title);
  assert.ok(titles.includes("Acknowledge: Noise"));
  assert.ok(titles.some((x) => /^Written response to complaint: Complaint/.test(x)));
  assert.ok(titles.some((x) => /^Update the tenant: Complaint/.test(x)));
  assert.ok(titles.some((x) => /^Promise: Send the plan/.test(x)));
  assert.ok(titles.some((x) => /^Follow up: Complaint/.test(x)));
  assert.ok(!titles.some((x) => /Old/.test(x)));
  assert.equal(items.find((i) => i.title === "Acknowledge: Noise").date, "2026-12-16");
});
