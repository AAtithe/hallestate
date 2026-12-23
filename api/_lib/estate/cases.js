// Tenant cases and communications: the conversation with a tenant about a
// repair, a complaint, a neighbour, a rent query or anything else, and a
// dated record of every contact.
//
// Why this matters: the estate is defending a housing disrepair claim. A court
// asks when the landlord was told, what it said back and when, and whether it
// kept its promises. The repairs register (repairs.js) holds the work and its
// Awaab's Law deadlines; a case holds the conversation around it. Every phone
// call, email, letter and visit is logged as a comms entry, and comms are
// append-only: a mistake is put right by a new entry ("Correction to CM-..."),
// never by rewriting what was recorded.
//
// Two registers:
//   cases  (CS)  one matter raised by or about a tenant, with response targets
//   comms  (CM)  one contact: who, when, how, what was said, anything promised

const crypto = require("crypto");
const core = require("./core");
const R = require("./repairs");
const email = require("../email");
const { store } = require("../store");
const S = require("../../../assets/js/stays");

// --------------------------------------------------------------------------
// Response targets
// --------------------------------------------------------------------------

// The estate's own service standards. Private landlords have no statutory
// complaints code; these follow good practice in social housing (the Housing
// Ombudsman's Complaint Handling Code) so the record shows a reasonable,
// consistent landlord. Working days skip weekends and bank holidays, using the
// same helpers and holiday list as the repairs register.
const TARGETS = {
  acknowledgeEmergencyWorkingDays: 0, // an emergency is acknowledged the same day
  acknowledgeWorkingDays: 2, // everything else within 2 working days
  updateWorkingDays: 10, // a written or spoken update at least every 10 working days while open
  complaintResponseWorkingDays: 20, // a complaint answered in writing within 20 working days
};

// The Renters' Rights Act 2025 brings in a landlord ombudsman that private
// landlords will have to join. It is being set up, and its name and joining
// date are still to be announced, so it is a setting rather than a constant:
// set ESTATE_LANDLORD_OMBUDSMAN (for example "the Private Rented Sector
// Landlord Ombudsman") once the estate has joined, and the closing letter for
// a complaint tells the tenant they can go to it.
const OMBUDSMAN_NOTE = "The Renters' Rights Act 2025 brings a landlord ombudsman for private landlords. It is being set up; once the estate has joined, set ESTATE_LANDLORD_OMBUDSMAN so complaint letters name it.";
function ombudsman() {
  return String(process.env.ESTATE_LANDLORD_OMBUDSMAN || "").trim() || null;
}

const DUE_SOON_DAYS = 2;
const LOCK_HOURS = 24; // a comms entry's facts can be corrected in place for this long
const BOARD_RECENT_DAYS = 14;

// --------------------------------------------------------------------------
// Options
// --------------------------------------------------------------------------

const CATEGORIES = [
  ["repair", "Repair"],
  ["damp-mould", "Damp and mould"],
  ["complaint", "Complaint"],
  ["neighbour-dispute", "Neighbour dispute"],
  ["noise", "Noise"],
  ["anti-social-behaviour", "Anti-social behaviour"],
  ["rent-query", "Rent query"],
  ["deposit", "Deposit"],
  ["alterations-request", "Alterations request"],
  ["pets-request", "Pets request"],
  ["access", "Access"],
  ["safety-concern", "Safety concern"],
  ["boundary-or-land", "Boundary or land"],
  ["utilities", "Utilities"],
  ["end-of-tenancy", "End of tenancy"],
  ["general-enquiry", "General enquiry"],
  ["other", "Other"],
];
const RAISED_HOW = [["phone", "Phone"], ["email", "Email"], ["portal", "Tenant portal"], ["text", "Text message"], ["letter", "Letter"], ["in-person", "In person"], ["inspection", "Found on inspection"], ["staff", "Raised by staff"]];
const PRIORITIES = [["emergency", "Emergency"], ["urgent", "Urgent"], ["normal", "Normal"], ["low", "Low"]];
const STATUSES = [
  ["new", "New"],
  ["acknowledged", "Acknowledged"],
  ["in-progress", "In progress"],
  ["waiting-tenant", "Waiting for tenant"],
  ["waiting-contractor", "Waiting for contractor"],
  ["resolved", "Resolved"],
  ["closed", "Closed"],
];
const OPEN = ["new", "acknowledged", "in-progress", "waiting-tenant", "waiting-contractor"];
const SATISFIED = [["yes", "Yes"], ["no", "No"], ["not-asked", "Not asked"]];
const DIRECTIONS = [["in", "In, from them"], ["out", "Out, from us"], ["internal", "Internal note"]];
const CHANNELS = [["phone", "Phone"], ["email", "Email"], ["portal", "Tenant portal"], ["text", "Text message"], ["letter", "Letter"], ["visit", "Visit"], ["meeting", "Meeting"], ["note", "Note"]];
const WRITTEN = ["email", "portal", "letter", "text"];
const label = (list, v) => (list.find((o) => o[0] === v) || [v, v || ""])[1];

// Cases that are also repairs, and how they map onto the repairs register.
const REPAIR_CATEGORIES = ["repair", "damp-mould"];
const REPAIR_PRIORITY = { emergency: "emergency", urgent: "urgent", normal: "routine", low: "routine" };
const REPAIR_HOW = { phone: "phone", email: "email", portal: "email", text: "text", letter: "letter", "in-person": "in-person", inspection: "inspection" };
const FIRST_CHANNEL = { phone: "phone", email: "email", portal: "portal", text: "text", letter: "letter", "in-person": "visit", inspection: "visit", staff: "note" };

// --------------------------------------------------------------------------
// Small helpers
// --------------------------------------------------------------------------

function live(rec) {
  return rec && !rec.archived;
}

async function loadSafe(ctx, regName) {
  if (!ctx || !ctx.registers || !ctx.registers[regName] || !ctx.load) return [];
  try {
    return (await ctx.load(regName)).filter(live);
  } catch (err) {
    console.error("Cases could not load", regName, err);
    return [];
  }
}

function isOpen(rec) {
  return OPEN.includes(rec.status || "new");
}

// "YYYY-MM-DDTHH:MM" in UK time, the form comms are dated in.
function londonNow(now) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(now || new Date())
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

function checkAt(at) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(String(at || ""));
  if (!m || !S.isIso(m[1]) || Number(m[2]) > 23 || Number(m[3]) > 59) core.fail('When must be a date and time, "YYYY-MM-DDTHH:MM".');
  return m[1];
}

const dayOf = (at) => String(at || "").slice(0, 10);

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
function longDate(iso) {
  if (!iso || !S.isIso(iso)) return iso || "";
  const d = new Date(`${iso}T12:00:00Z`);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

async function logActivity(user, action, ref, detail) {
  try {
    await store.log("activity", { at: new Date().toISOString(), by: user.email, action, ref, detail }, 2000);
  } catch (err) {
    console.error("Activity log failed", err);
  }
}

// --------------------------------------------------------------------------
// Targets, promises and follow-ups
// --------------------------------------------------------------------------

function commsFor(caseId, comms) {
  return comms.filter((c) => c.case === caseId).sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

// A contact from us to the tenant; an internal note is not one.
function isOutbound(c) {
  return c.direction === "out" && c.channel !== "note";
}

function stateOf(due, done, open, today) {
  if (done) return { done, state: done > due ? "late" : "met" };
  if (!open) return { done: null, state: "not-recorded" };
  const left = core.daysBetween(today, due);
  return { done: null, daysLeft: left, state: left < 0 ? "missed" : left <= DUE_SOON_DAYS ? "due" : "upcoming" };
}

// Every response target for a case, given its comms in date order.
function targetsFor(rec, comms, today) {
  if (!rec.opened) return [];
  const open = isOpen(rec);
  const out = comms.filter(isOutbound);
  const firstOut = out[0] ? dayOf(out[0].at) : null;
  const lastOut = out.length ? dayOf(out[out.length - 1].at) : null;
  const list = [];
  // Matters the estate raised itself need no acknowledgement.
  if (!["inspection", "staff"].includes(rec.raisedHow)) {
    const emergency = rec.priority === "emergency";
    const due = R.addWorkingDays(rec.opened, emergency ? TARGETS.acknowledgeEmergencyWorkingDays : TARGETS.acknowledgeWorkingDays);
    list.push({
      key: "acknowledge",
      label: "Acknowledge",
      due,
      rule: emergency ? "Emergency: acknowledged the same day." : `Acknowledged within ${TARGETS.acknowledgeWorkingDays} working days of being raised.`,
      ...stateOf(due, firstOut, open, today),
    });
  }
  if (rec.category === "complaint") {
    const due = R.addWorkingDays(rec.opened, TARGETS.complaintResponseWorkingDays);
    const formal = out.find((c) => c.formalResponse && WRITTEN.includes(c.channel));
    list.push({
      key: "complaintResponse",
      label: "Written response to complaint",
      due,
      rule: `Complaints answered in writing within ${TARGETS.complaintResponseWorkingDays} working days (good practice; private landlords have no statutory complaints code).`,
      ...stateOf(due, formal ? dayOf(formal.at) : null, open, today),
    });
  }
  // A rolling target: the next update falls due 10 working days after the
  // last contact from us. Only while the case is open.
  if (open && lastOut) {
    const due = R.addWorkingDays(lastOut, TARGETS.updateWorkingDays);
    list.push({ key: "update", label: "Update the tenant", due, rule: `While a case is open the tenant hears from us at least every ${TARGETS.updateWorkingDays} working days.`, ...stateOf(due, null, true, today) });
  }
  return list;
}

// Promises made in comms that no later contact from us has followed.
function promisesFor(comms, today) {
  const out = [];
  comms.forEach((c) => {
    if (!c.promiseDue) return;
    const kept = comms.some((x) => isOutbound(x) && String(x.at) > String(c.at));
    if (kept) return;
    out.push({ id: c.id, at: c.at, promise: c.promise || "Promised in this contact", promiseDue: c.promiseDue, overdue: c.promiseDue < today });
  });
  return out;
}

// Follow-ups set on comms with nothing logged since.
function followUpsFor(comms) {
  return comms.filter((c) => c.followUp && !comms.some((x) => x.id !== c.id && x.direction !== "internal" && String(x.at) > String(c.at))).map((c) => ({ id: c.id, at: c.at, followUp: c.followUp, subject: c.subject || "" }));
}

// --------------------------------------------------------------------------
// Cases register
// --------------------------------------------------------------------------

async function deriveCase(rec, ctx) {
  const today = (ctx && ctx.today) || S.today();
  const comms = commsFor(rec.id, await loadSafe(ctx, "comms"));
  const open = isOpen(rec);
  const targets = targetsFor(rec, comms, today);
  const pending = targets.filter((t) => !t.done && open).sort((a, b) => a.due.localeCompare(b.due));
  const missed = targets.filter((t) => t.state === "missed");
  const promises = promisesFor(comms, today);
  const contacts = comms.filter((c) => c.direction !== "internal");
  const end = open ? today : rec.resolved || (rec.updatedAt ? String(rec.updatedAt).slice(0, 10) : today);
  const warnings = [];
  const ack = targets.find((t) => t.key === "acknowledge");
  if (ack && ack.state === "missed") warnings.push(`No acknowledgement recorded. It was due by ${ack.due}. ${ack.rule}`);
  const upd = targets.find((t) => t.key === "update");
  if (upd && upd.state === "missed") warnings.push(`Update overdue: the tenant should have heard from us by ${upd.due}. ${upd.rule}`);
  const cr = targets.find((t) => t.key === "complaintResponse");
  if (cr && cr.state === "missed") warnings.push(`Written response to the complaint was due by ${cr.due}.`);
  for (const p of promises.filter((x) => x.overdue)) warnings.push(`Promise overdue (${p.promiseDue}): ${p.promise}.`);
  if (REPAIR_CATEGORIES.includes(rec.category) && !rec.repair) warnings.push("A repair case with no repair linked. Add the repair so its deadlines are tracked.");
  if (!open && !rec.outcome) warnings.push("Resolved without an outcome. Write down what was done and what the tenant was told.");
  if (!open && !rec.resolved) warnings.push("No resolved date. Add the date the matter was put right.");
  let flag;
  if (open && missed.length) flag = "Overdue";
  else if (open && promises.some((p) => p.overdue)) flag = "Promise overdue";
  else if (open && rec.priority === "emergency") flag = "Emergency";
  else if (open && (rec.status || "new") === "new") flag = "New";
  else if (rec.toConfirm) flag = "To confirm";
  return {
    daysOpen: rec.opened ? Math.max(0, core.daysBetween(rec.opened, end)) : null,
    lastContact: contacts.length ? String(contacts[contacts.length - 1].at).replace("T", " ") : null,
    nextTarget: pending.length ? pending[0].due : null,
    nextTargetLabel: pending.length ? pending[0].label : null,
    targetState: pending.length ? pending[0].state : null,
    breached: missed.length > 0,
    targets,
    promisesOutstanding: promises,
    commsCount: comms.length,
    _flag: flag,
    _warnings: warnings.length ? warnings : undefined,
  };
}

const cases = {
  name: "cases",
  label: "Cases",
  singular: "Case",
  prefix: "CS",
  columns: ["property", "category", "priority", "status", "owner", "opened", "nextTarget", "daysOpen"],
  help: "Anything a tenant raises, or the estate raises with a tenant: repairs, damp, complaints, neighbours, rent, requests. Each case holds every contact, dated. Repairs keep their own deadlines on the repair it links to.",
  title: (r) => r.title,
  fields: [
    { key: "title", label: "What", type: "text", required: true, placeholder: "Mould in back bedroom" },
    { key: "category", label: "Category", type: "select", options: CATEGORIES },
    { key: "property", label: "Property", type: "ref", ref: "properties" },
    { key: "tenancy", label: "Tenancy", type: "ref", ref: "tenancies" },
    { key: "raisedBy", label: "Raised by", type: "text", help: "Who raised it: the tenant, a neighbour, a member of staff." },
    { key: "raisedHow", label: "Raised how", type: "select", options: RAISED_HOW },
    { key: "opened", label: "Opened", type: "date", required: true },
    { key: "priority", label: "Priority", type: "select", options: PRIORITIES, default: "normal", help: "Emergency: acknowledged the same day. Others within 2 working days." },
    { key: "status", label: "Status", type: "select", options: STATUSES, default: "new" },
    { key: "owner", label: "Owner", type: "text", help: "Who in the office looks after it." },
    { key: "summary", label: "Summary", type: "textarea", help: "What the matter is, in the tenant's words where possible." },
    { key: "repair", label: "Repair", type: "ref", ref: "repairs", group: "Outcome" },
    { key: "outcome", label: "Outcome", type: "textarea", group: "Outcome" },
    { key: "resolved", label: "Resolved", type: "date", group: "Outcome" },
    { key: "tenantSatisfied", label: "Tenant satisfied", type: "select", options: SATISFIED, group: "Outcome" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Outcome", help: "Loaded from an old document; someone still has to check it." },
    { key: "nextTarget", label: "Next target", type: "date", computed: true },
    { key: "daysOpen", label: "Days open", type: "number", computed: true },
    { key: "lastContact", label: "Last contact", type: "text", computed: true },
  ],
  validate(rec) {
    if (rec.resolved && rec.opened && rec.resolved < rec.opened) core.fail("Resolved is before the case was opened.");
  },
  derive: deriveCase,
};

// --------------------------------------------------------------------------
// Comms register
// --------------------------------------------------------------------------

// The facts of a contact that are frozen after LOCK_HOURS.
const SEALED = ["at", "body", "direction", "channel"];
function sealOf(rec) {
  return crypto.createHash("sha256").update(JSON.stringify(SEALED.map((k) => rec[k] ?? null))).digest("hex").slice(0, 24);
}
function isLocked(rec, now) {
  const made = Date.parse(rec.createdAt || "");
  return Number.isFinite(made) && (now || new Date()).getTime() - made > LOCK_HOURS * 3600000;
}

// Comms are append-only. The generic PATCH passes this function the record
// already merged with the change, so the original values are not to hand.
// Instead each entry carries a seal (a hash of when, what was said, the
// direction and the channel), written while the entry is young and kept in a
// computed field the generic forms cannot set. Once the entry is older than
// LOCK_HOURS a change to any of those facts no longer matches the seal and is
// refused. Entries that pre-date the seal get one on their first save.
// Corrections are recorded as a new entry: "Correction to CM-...".
function validateComms(rec, ctx) {
  const day = checkAt(rec.at);
  const today = (ctx && ctx.today) || S.today();
  if (core.daysBetween(today, day) > 1) core.fail("When is in the future.");
  if (rec.promiseDue && rec.promiseDue < day) core.fail("Promised by is before the contact.");
  const now = ctx && ctx.now;
  if (rec.seal && isLocked(rec, now)) {
    if (sealOf(rec) !== rec.seal) core.fail(`A contact can't be changed once it is ${LOCK_HOURS} hours old. Log a correction instead.`);
    return;
  }
  rec.seal = sealOf(rec);
}

function commsTitle(r) {
  const what = r.subject || String(r.body || "").split(/\r?\n/)[0].slice(0, 60) || label(CHANNELS, r.channel);
  const dir = r.direction === "in" ? "In" : r.direction === "out" ? "Out" : "Note";
  return `${String(r.at || "").replace("T", " ")} ${dir}, ${label(CHANNELS, r.channel).toLowerCase()}: ${what}`;
}

function deriveComms(rec, ctx) {
  const today = (ctx && ctx.today) || S.today();
  const locked = isLocked(rec, ctx && ctx.now);
  let flag;
  if (rec.promiseDue && rec.promiseDue < today) flag = "Promise date passed";
  if (rec.correctionOf) flag = "Correction";
  return { locked, _flag: flag };
}

const comms = {
  name: "comms",
  label: "Communications",
  singular: "Contact",
  prefix: "CM",
  columns: ["at", "direction", "channel", "case", "withWhom", "subject"],
  help: "Every contact with a tenant, dated: calls, emails, letters, texts, visits. Entries can't be rewritten after 24 hours; log a correction instead.",
  title: commsTitle,
  fields: [
    { key: "case", label: "Case", type: "ref", ref: "cases" },
    { key: "tenancy", label: "Tenancy", type: "ref", ref: "tenancies" },
    { key: "property", label: "Property", type: "ref", ref: "properties" },
    { key: "at", label: "When", type: "text", required: true, max: 16, placeholder: "2026-12-21T09:30", help: "Date and time, YYYY-MM-DDTHH:MM, UK time." },
    { key: "direction", label: "Direction", type: "select", options: DIRECTIONS, default: "in" },
    { key: "channel", label: "Channel", type: "select", options: CHANNELS, default: "phone" },
    { key: "who", label: "Our person", type: "text" },
    { key: "withWhom", label: "With", type: "text", help: "The tenant, a family member, a contractor." },
    { key: "subject", label: "Subject", type: "text" },
    { key: "body", label: "What was said", type: "textarea", max: 20000, help: "The text sent, or a careful summary of the conversation." },
    { key: "promise", label: "Promised", type: "text", help: "Anything we promised, and by when." },
    { key: "promiseDue", label: "Promised by", type: "date" },
    { key: "followUp", label: "Follow up on", type: "date" },
    { key: "formalResponse", label: "Formal response to a complaint", type: "bool" },
    { key: "correctionOf", label: "Correction to", type: "ref", ref: "comms" },
    { key: "emailId", label: "Email reference", type: "text", help: "Set when the email was sent through this system." },
    { key: "locked", label: "Locked", type: "bool", computed: true },
    { key: "seal", label: "Seal", type: "text", computed: true, hideOnRecord: true },
  ],
  validate: validateComms,
  derive: deriveComms,
};

// --------------------------------------------------------------------------
// Logging contacts and moving the case on
// --------------------------------------------------------------------------

function E() {
  return require("./index");
}

async function getRec(regName, id) {
  if (!id) return null;
  const rec = await store.get(E().collection(regName), String(id));
  return rec && !rec.archived ? rec : null;
}

// After a contact is logged: the first contact from us acknowledges a new
// case (and its repair); a reply from the tenant restarts a case waiting on
// them. Returns the records to save.
function moveOn(caseRec, entry, repair, by) {
  const out = { caseRec: null, repair: null };
  const status = caseRec.status || "new";
  let patch = null;
  if (isOutbound(entry) && status === "new") patch = { status: "acknowledged" };
  else if (entry.direction === "in" && status === "waiting-tenant") patch = { status: "in-progress" };
  if (patch) out.caseRec = core.update(cases, caseRec, patch, by);
  if (repair && isOutbound(entry) && R.isOpen(repair)) {
    const rp = {};
    if (!repair.acknowledged && dayOf(entry.at) >= repair.reported) rp.acknowledged = dayOf(entry.at);
    // A written summary of the investigation is the Awaab's Law "tenant
    // updated" step.
    if (entry.template === "investigation-summary" && !repair.tenantUpdated && repair.investigated) rp.tenantUpdated = dayOf(entry.at);
    if (Object.keys(rp).length) out.repair = core.update(E().REGISTERS.repairs, repair, rp, by);
  }
  return out;
}

const COMMS_INPUT = ["at", "direction", "channel", "who", "withWhom", "subject", "body", "promise", "promiseDue", "followUp", "formalResponse", "correctionOf", "emailId"];

async function logContact(caseRec, input, { user, ctx, template }) {
  const fields = { case: caseRec.id, tenancy: caseRec.tenancy, property: caseRec.property };
  for (const k of COMMS_INPUT) if (input[k] !== undefined) fields[k] = input[k];
  if (!fields.at) fields.at = londonNow();
  if (!fields.who) fields.who = user.name || user.email;
  if (fields.correctionOf && !fields.subject) fields.subject = `Correction to ${fields.correctionOf}`;
  const entry = core.create(comms, fields, { by: user.email, ctx });
  if (!entry.body && !entry.subject) core.fail("Write down what was said.");
  const repair = caseRec.repair ? await getRec("repairs", caseRec.repair) : null;
  const moved = moveOn(caseRec, { ...entry, template }, repair, user.email);
  await store.put(E().collection("comms"), entry);
  if (moved.caseRec) await store.put(E().collection("cases"), moved.caseRec);
  if (moved.repair) await store.put(E().collection("repairs"), moved.repair);
  ["comms", "cases", "repairs"].forEach((n) => ctx.forget && ctx.forget(n));
  await logActivity(user, "logged contact", entry.id, `${caseRec.id}: ${commsTitle(entry)}`.slice(0, 200));
  return { comms: entry, case: moved.caseRec || caseRec, repair: moved.repair || repair };
}

// --------------------------------------------------------------------------
// Email templates
// --------------------------------------------------------------------------

const TEMPLATES = [
  ["acknowledgement", "Acknowledgement"],
  ["appointment", "Appointment"],
  ["update", "Update"],
  ["investigation-summary", "Investigation summary (hazards)"],
  ["completed", "Work completed"],
  ["closing", "Case closed"],
];

function signOff() {
  const phone = String(process.env.ESTATE_OFFICE_PHONE || "").trim();
  return ["Yours sincerely,", "", "Witherslack Hall Estate office", phone || null].filter((x) => x !== null).join("\n");
}

function reachUs() {
  const phone = String(process.env.ESTATE_OFFICE_PHONE || "").trim();
  return phone ? `You can reply to this email or call the estate office on ${phone}.` : "You can reply to this email at any time.";
}

function need(v, message) {
  if (core.isBlank(v)) core.fail(message);
  return String(v).trim();
}

// The text of one template for one case. input holds the extra fields the
// template asks for (appointment date, findings and so on).
function renderTemplate(name, { caseRec, tenancy, property, repair, input = {}, today }) {
  const ref = caseRec.id;
  const what = caseRec.title;
  const where = (property && property.name) || "your home";
  const greeting = `Dear ${(tenancy && tenancy.tenant) || "tenant"},`;
  const lines = [];
  let subject;
  switch (name) {
    case "acknowledgement": {
      subject = `We have your report: ${what} (ref ${ref})`;
      lines.push(`Thank you for letting us know about ${what.charAt(0).toLowerCase() + what.slice(1)} at ${where}. We recorded it on ${longDate(caseRec.opened)} under reference ${ref}. Please quote this reference if you contact us about it.`);
      if (caseRec.priority === "emergency") lines.push("We are treating this as an emergency and will be in touch today to make things safe.");
      else lines.push(`What happens next: we will contact you within ${TARGETS.acknowledgeWorkingDays} working days to arrange the next step, and we will keep you updated at least every two weeks until it is put right.`);
      if (caseRec.category === "damp-mould") {
        lines.push("While we look into this, it may help to open a window or the trickle vents for a while each day, use the extractor fans when cooking or bathing, and wipe condensation and any mould from hard surfaces with a damp cloth. We are not suggesting you have caused the problem; these steps simply limit the damage until we have found out what is going on.");
        lines.push("Please tell us straight away if it gets worse, or if anyone in the home has a health condition it may be affecting.");
      }
      lines.push(reachUs());
      break;
    }
    case "appointment": {
      const date = need(input.appointmentDate, "Choose the appointment date.");
      if (!S.isIso(date)) core.fail("The appointment date must be a date.");
      subject = `Appointment on ${longDate(date)}: ${what} (ref ${ref})`;
      const window = String(input.appointmentWindow || "").trim();
      const visitor = String(input.visitor || "").trim() || "someone from the estate";
      lines.push(`We have arranged for ${visitor} to visit ${where} on ${longDate(date)}${window ? `, between ${window}` : ""}, about ${what.charAt(0).toLowerCase() + what.slice(1)} (reference ${ref}).`);
      lines.push(String(input.access || "").trim() || "Please make sure someone can let them in. If the time does not suit, tell us as soon as you can and we will find another.");
      lines.push(reachUs());
      break;
    }
    case "update": {
      const message = need(input.message, "Write the update.");
      subject = `Update on ${what} (ref ${ref})`;
      lines.push(`Here is an update on ${what.charAt(0).toLowerCase() + what.slice(1)} at ${where} (reference ${ref}).`);
      lines.push(message);
      lines.push(`We will be in touch again by ${longDate(R.addWorkingDays(today, TARGETS.updateWorkingDays))} at the latest. ${reachUs()}`);
      break;
    }
    case "investigation-summary": {
      const findings = need(input.findings, "Write what was found.");
      const plan = need(input.plannedWork, "Write what the estate will do.");
      const investigated = (repair && repair.investigated) || input.investigated || null;
      subject = `What we found: ${what} (ref ${ref})`;
      lines.push(`${investigated ? `On ${longDate(investigated)} we` : "We"} looked into ${what.charAt(0).toLowerCase() + what.slice(1)} at ${where} (reference ${ref}). This is our written summary of what we found and what we will do.`);
      lines.push(`What we found:\n${findings}`);
      lines.push(`What we will do:\n${plan}`);
      const by = String(input.workBy || "").trim();
      const start = repair && investigated ? R.addWorkingDays(investigated, R.AWAAB.startWorkWorkingDays) : null;
      if (start || by) lines.push([start ? `We will start the work by ${longDate(start)}.` : null, by && S.isIso(by) ? `We expect it to be finished by ${longDate(by)}.` : null].filter(Boolean).join(" "));
      lines.push(`If anything changes, or the problem gets worse, please tell us straight away. ${reachUs()}`);
      break;
    }
    case "completed": {
      subject = `Work completed: ${what} (ref ${ref})`;
      const done = (repair && repair.completed) || input.completedOn || today;
      lines.push(`The work on ${what.charAt(0).toLowerCase() + what.slice(1)} at ${where} was completed on ${longDate(done)}.`);
      if (!core.isBlank(input.workDone)) lines.push(String(input.workDone).trim());
      lines.push(`If anything is still not right, or the problem comes back, please tell us straight away quoting reference ${ref} and we will look at it again. ${reachUs()}`);
      break;
    }
    case "closing": {
      subject = `Case closed: ${what} (ref ${ref})`;
      lines.push(`We have now closed our case on ${what.charAt(0).toLowerCase() + what.slice(1)} at ${where} (reference ${ref}).`);
      const outcome = String(input.outcome || caseRec.outcome || "").trim();
      if (outcome) lines.push(outcome);
      lines.push("If you are not happy with how this was handled, or the matter is not resolved, please reply and tell us. We will look at it again.");
      const omb = ombudsman();
      if (caseRec.category === "complaint" && omb) lines.push(`If you remain unhappy with our response to your complaint, you can refer it to ${omb}.`);
      lines.push("Thank you for your patience.");
      break;
    }
    default:
      core.fail("Choose an email template.");
  }
  const text = [greeting, "", lines.join("\n\n"), "", signOff()].join("\n");
  return { subject, text };
}

function fromAddress() {
  return process.env.ESTATE_FROM_EMAIL || process.env.RESEND_FROM_EMAIL || undefined;
}

// --------------------------------------------------------------------------
// Timeline, board and contact history
// --------------------------------------------------------------------------

async function caseBundle(id, ctx) {
  const caseRec = await getRec("cases", id);
  if (!caseRec) core.fail("That case was not found.");
  const [tenancy, property, repair] = await Promise.all([getRec("tenancies", caseRec.tenancy), getRec("properties", caseRec.property), getRec("repairs", caseRec.repair)]);
  const list = commsFor(caseRec.id, await loadSafe(ctx, "comms"));
  return { caseRec, tenancy, property, repair, comms: list };
}

function contactOf(t) {
  if (!t) return null;
  return { id: t.id, tenant: t.tenant, tenantEmail: t.tenantEmail || null, tenantPhone: t.tenantPhone || null, preferredContact: t.preferredContact || null, contactNotes: t.contactNotes || null };
}

async function caseTimeline(id, ctx) {
  const { caseRec, tenancy, property, repair, comms: list } = await caseBundle(id, ctx);
  const today = ctx.today;
  const derived = await deriveCase(caseRec, ctx);
  const events = [];
  let seq = 0;
  const push = (e) => events.push({ ...e, seq: seq++ });
  push({ at: `${caseRec.opened}T00:00`, date: caseRec.opened, kind: "case", title: `Case opened: ${caseRec.title}`, detail: [caseRec.raisedBy ? `Raised by ${caseRec.raisedBy}` : null, caseRec.raisedHow ? `by ${label(RAISED_HOW, caseRec.raisedHow).toLowerCase()}` : null].filter(Boolean).join(" ") || undefined });
  for (const c of list) {
    push({
      at: c.at,
      date: dayOf(c.at),
      kind: "comms",
      direction: c.direction,
      channel: c.channel,
      title: `${c.direction === "in" ? "In" : c.direction === "out" ? "Out" : "Note"}, ${label(CHANNELS, c.channel).toLowerCase()}${c.subject ? `: ${c.subject}` : ""}`,
      detail: c.body || undefined,
      who: c.who || undefined,
      withWhom: c.withWhom || undefined,
      promise: c.promise ? `${c.promise}${c.promiseDue ? ` (by ${c.promiseDue})` : ""}` : undefined,
      ref: { reg: "comms", id: c.id },
    });
  }
  let repairOut = null;
  if (repair) {
    for (const [key, lbl] of R.STEPS) {
      if (repair[key]) push({ at: `${repair[key]}T00:01`, date: repair[key], kind: "repair", title: `Repair, ${lbl.toLowerCase()}: ${repair.title}`, ref: { reg: "repairs", id: repair.id } });
    }
    repairOut = { id: repair.id, title: repair.title, status: repair.status, reported: repair.reported, hazard: R.isHazard(repair), deadlines: R.deadlinesFor(repair, today) };
  }
  for (const n of caseRec.notes || []) push({ at: londonNow(new Date(n.at)), date: String(n.at).slice(0, 10), kind: "note", title: "Note on the case", detail: n.text, who: n.by });
  if (ctx.registers && ctx.registers.docs) {
    const { linksOf } = require("./documents");
    const want = new Set([`cases:${caseRec.id}`, caseRec.tenancy ? `tenancies:${caseRec.tenancy}` : null, caseRec.repair ? `repairs:${caseRec.repair}` : null].filter(Boolean));
    for (const d of await loadSafe(ctx, "docs")) {
      if (!linksOf(d).some((l) => want.has(l))) continue;
      const date = d.date || String(d.createdAt || "").slice(0, 10);
      push({ at: `${date}T00:02`, date, kind: "document", title: `Document: ${d.title}`, ref: { reg: "docs", id: d.id } });
    }
  }
  if (caseRec.resolved) push({ at: `${caseRec.resolved}T23:59`, date: caseRec.resolved, kind: "case", title: `Case ${caseRec.status === "closed" ? "closed" : "resolved"}`, detail: caseRec.outcome || undefined });
  events.sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.seq - b.seq);
  for (const e of events) delete e.seq;
  return {
    today,
    case: { ...caseRec, ...derived, _title: caseRec.title },
    property: property ? { id: property.id, name: property.name, address: property.address, postcode: property.postcode } : null,
    tenancy: contactOf(tenancy),
    repair: repairOut,
    events,
  };
}

const PILL_RANK = { missed: 0, due: 1, upcoming: 2 };

async function casesBoard(ctx) {
  const today = ctx.today;
  const all = await loadSafe(ctx, "cases");
  const props = new Map((await loadSafe(ctx, "properties")).map((p) => [p.id, p]));
  const tens = new Map((await loadSafe(ctx, "tenancies")).map((t) => [t.id, t]));
  const row = async (c) => {
    const d = await deriveCase(c, ctx);
    return {
      id: c.id, title: c.title, category: c.category, priority: c.priority, status: c.status || "new", owner: c.owner || null,
      property: c.property, _property: (props.get(c.property) && props.get(c.property).name) || c.property || null,
      tenant: (tens.get(c.tenancy) && tens.get(c.tenancy).tenant) || null,
      opened: c.opened, daysOpen: d.daysOpen, lastContact: d.lastContact, nextTarget: d.nextTarget, nextTargetLabel: d.nextTargetLabel, targetState: d.targetState,
      breached: d.breached, promisesOverdue: d.promisesOutstanding.filter((p) => p.overdue).length, repair: c.repair || null,
    };
  };
  const groups = [];
  for (const [status, lbl] of STATUSES.filter((s) => OPEN.includes(s[0]))) {
    const rows = [];
    for (const c of all.filter((x) => (x.status || "new") === status)) rows.push(await row(c));
    rows.sort((a, b) => (PILL_RANK[a.targetState] ?? 3) - (PILL_RANK[b.targetState] ?? 3) || String(a.nextTarget || "9999").localeCompare(String(b.nextTarget || "9999")));
    groups.push({ status, label: lbl, cases: rows });
  }
  const since = R.addDays(today, -BOARD_RECENT_DAYS);
  const recent = [];
  for (const c of all.filter((x) => !isOpen(x) && x.resolved && x.resolved >= since)) recent.push(await row(c));
  const rows = groups.flatMap((g) => g.cases);
  return {
    today,
    groups,
    recentlyResolved: recent,
    targets: TARGETS,
    counts: {
      open: rows.length,
      breached: rows.filter((r) => r.breached).length,
      due: rows.filter((r) => r.targetState === "due").length,
      promisesOverdue: rows.reduce((n, r) => n + r.promisesOverdue, 0),
      emergencies: rows.filter((r) => r.priority === "emergency").length,
    },
  };
}

// Every contact for a tenancy or a property, newest first, with its cases.
async function contactHistory(q, ctx) {
  const tenancyId = q.tenancy ? String(q.tenancy) : null;
  const propertyId = q.property ? String(q.property) : null;
  if (!tenancyId && !propertyId) core.fail("Choose a tenancy or a property.");
  const tenancies = await loadSafe(ctx, "tenancies");
  const ofProperty = new Set(tenancies.filter((t) => t.property === propertyId).map((t) => t.id));
  const hit = (r) => (tenancyId ? r.tenancy === tenancyId : r.property === propertyId || ofProperty.has(r.tenancy));
  const caseList = (await loadSafe(ctx, "cases")).filter(hit);
  const titles = new Map(caseList.map((c) => [c.id, c.title]));
  const list = (await loadSafe(ctx, "comms")).filter(hit).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const outCases = [];
  for (const c of caseList) outCases.push({ ...c, ...(await deriveCase(c, ctx)), _title: c.title });
  outCases.sort((a, b) => Number(isOpen(b)) - Number(isOpen(a)) || String(b.opened).localeCompare(String(a.opened)));
  const t = tenancyId ? tenancies.find((x) => x.id === tenancyId) : null;
  return {
    comms: list.map((c) => ({ ...c, _title: commsTitle(c), _case: c.case ? titles.get(c.case) || c.case : null })),
    cases: outCases,
    contact: contactOf(t),
  };
}

// --------------------------------------------------------------------------
// Routes
// --------------------------------------------------------------------------

const CASE_INPUT = cases.fields.filter((f) => !f.computed).map((f) => f.key);

const routes = {
  // body: { ...case fields, firstContact: { channel, direction, body, at, who, withWhom, subject }, repairCategory? }
  "POST caseopen": async ({ user, body, ctx }) => {
    const reg = E().REGISTERS;
    const input = {};
    for (const k of CASE_INPUT) if (body[k] !== undefined) input[k] = body[k];
    if (!input.opened) input.opened = ctx.today;
    if (!input.status) input.status = "new";
    if (!input.priority) input.priority = "normal";
    let tenancy = null;
    if (input.tenancy) {
      tenancy = await getRec("tenancies", input.tenancy);
      if (!tenancy) core.fail("That tenancy was not found.");
      if (!input.property) input.property = tenancy.property;
      if (!input.raisedBy) input.raisedBy = tenancy.tenant;
    }
    if (input.property && !(await getRec("properties", input.property))) core.fail("That property was not found.");
    const caseRec = core.create(reg.cases, input, { by: user.email, ctx });

    // Build everything first, so a mistake in any part saves nothing.
    let repair = null;
    if (REPAIR_CATEGORIES.includes(caseRec.category) && body.createRepair !== false) {
      if (!caseRec.property) core.fail("Choose the tenancy or property, so the repair can be recorded against it.");
      const repairCategory = caseRec.category === "damp-mould" ? "damp-mould" : body.repairCategory || "other";
      repair = core.create(reg.repairs, {
        property: caseRec.property,
        tenancy: caseRec.tenancy,
        title: caseRec.title,
        category: repairCategory,
        priority: REPAIR_PRIORITY[caseRec.priority] || "routine",
        hazard: caseRec.category === "damp-mould",
        status: "open",
        reported: caseRec.opened,
        reportedBy: caseRec.raisedBy,
        reportedHow: REPAIR_HOW[caseRec.raisedHow],
        description: caseRec.summary,
        case: caseRec.id,
      }, { by: user.email, ctx });
      caseRec.repair = repair.id;
      caseRec.history[0].detail = `Repair ${repair.id} opened with the case`;
    }
    let first = null;
    const fc = body.firstContact;
    if (fc && (!core.isBlank(fc.body) || !core.isBlank(fc.subject))) {
      const fields = {
        case: caseRec.id, tenancy: caseRec.tenancy, property: caseRec.property,
        at: fc.at || londonNow(), direction: fc.direction || "in", channel: fc.channel || FIRST_CHANNEL[caseRec.raisedHow] || "phone",
        who: fc.who || user.name || user.email, withWhom: fc.withWhom || caseRec.raisedBy, subject: fc.subject, body: fc.body,
        promise: fc.promise, promiseDue: fc.promiseDue, followUp: fc.followUp,
      };
      first = core.create(comms, fields, { by: user.email, ctx });
    }
    let saved = caseRec;
    let savedRepair = repair;
    if (first) {
      const moved = moveOn(caseRec, first, repair, user.email);
      if (moved.caseRec) saved = moved.caseRec;
      if (moved.repair) savedRepair = moved.repair;
    }
    await store.put(E().collection("cases"), saved);
    if (savedRepair) await store.put(E().collection("repairs"), savedRepair);
    if (first) await store.put(E().collection("comms"), first);
    ["cases", "repairs", "comms"].forEach((n) => ctx.forget(n));
    await logActivity(user, "opened case", saved.id, saved.title);
    return { record: saved, comms: first, repair: savedRepair };
  },

  // body: { case, channel, direction, body, ... }
  "POST commslog": async ({ user, body, ctx }) => {
    const caseRec = await getRec("cases", body.case);
    if (!caseRec) core.fail("That case was not found.");
    return logContact(caseRec, body, { user, ctx });
  },

  // body: { case, template, subject?, body?, to?, preview?, ...template fields }
  "POST commsemail": async ({ user, body, ctx }) => {
    const { caseRec, tenancy, property, repair } = await caseBundle(body.case, ctx);
    const rendered = renderTemplate(String(body.template || ""), { caseRec, tenancy, property, repair, input: body, today: ctx.today });
    const subject = core.isBlank(body.subject) ? rendered.subject : String(body.subject).trim().slice(0, 300);
    const text = core.isBlank(body.body) ? rendered.text : String(body.body).replace(/\r\n/g, "\n").trim().slice(0, 20000);
    let to = tenancy && tenancy.tenantEmail ? tenancy.tenantEmail : null;
    if (!core.isBlank(body.to)) {
      const given = String(body.to).trim().toLowerCase();
      if (!email.isValidEmail(given)) core.fail("That is not an email address.");
      to = given;
    }
    const warnings = [];
    if (!to) warnings.push("No email address for the tenant. Add it on the tenancy, under Contact.");
    if (tenancy && tenancy.preferredContact && tenancy.preferredContact !== "email") warnings.push(`The tenant prefers contact by ${label([["phone", "phone"], ["text", "text message"], ["letter", "letter"]], tenancy.preferredContact)}. Consider that as well as, or instead of, email.`);
    const replyTo = process.env.ESTATE_REPLY_TO || undefined;
    const message = { to, from: fromAddress() || null, replyTo: replyTo || null, subject, text };
    if (body.preview === true) return { preview: true, configured: email.isEmailConfigured(), ...message, contact: contactOf(tenancy), warnings };
    if (!email.isEmailConfigured()) return { sent: false, reason: "Email is not set up on this server (RESEND_API_KEY). Nothing was sent or logged." };
    if (!to) return { sent: false, reason: warnings[0] };
    const sentId = await email.sendEmail({ to, from: fromAddress(), replyTo, subject, text });
    // sendEmail does not hand back the provider's message id, so the entry
    // carries a reference of our own to show it went through this system.
    const logged = await logContact(caseRec, {
      direction: "out", channel: "email", withWhom: to, subject, body: text, emailId: sentId || core.newId("EM"),
      formalResponse: body.formalResponse === true, promise: body.promise, promiseDue: body.promiseDue, followUp: body.followUp,
    }, { user, ctx, template: body.template });
    return { sent: true, ...logged };
  },

  "GET casetimeline": async ({ q, ctx }) => caseTimeline(String(q.id || ""), ctx),

  "GET casesboard": async ({ ctx }) => casesBoard(ctx),

  "GET commsfor": async ({ q, ctx }) => contactHistory(q, ctx),

  "GET caserules": async () => ({ targets: TARGETS, lockHours: LOCK_HOURS, templates: TEMPLATES, ombudsman: ombudsman(), ombudsmanNote: OMBUDSMAN_NOTE, emailConfigured: email.isEmailConfigured() }),
};

async function related(regName, rec, ctx) {
  if (regName === "cases") {
    const list = commsFor(rec.id, await loadSafe(ctx, "comms"));
    const tenancy = rec.tenancy ? (await loadSafe(ctx, "tenancies")).find((t) => t.id === rec.tenancy) : null;
    const repair = rec.repair ? (await loadSafe(ctx, "repairs")).find((r) => r.id === rec.repair) : null;
    return {
      comms: list.map((c) => ({ ...c, _title: commsTitle(c), locked: isLocked(c, ctx.now) })),
      contact: contactOf(tenancy),
      repair: repair ? { id: repair.id, title: repair.title, status: repair.status, reported: repair.reported, investigated: repair.investigated || null, hazard: R.isHazard(repair), deadlines: R.deadlinesFor(repair, ctx.today), steps: R.STEPS.map(([k, l]) => ({ key: k, label: l, date: repair[k] || null })) } : null,
      templates: TEMPLATES,
      emailConfigured: email.isEmailConfigured(),
      lockHours: LOCK_HOURS,
    };
  }
  if (regName === "comms") {
    const caseRec = rec.case ? (await loadSafe(ctx, "cases")).find((c) => c.id === rec.case) : null;
    const corrections = (await loadSafe(ctx, "comms")).filter((c) => c.correctionOf === rec.id).map((c) => ({ ...c, _title: commsTitle(c) }));
    return { case: caseRec ? { id: caseRec.id, title: caseRec.title } : null, corrections, lockHours: LOCK_HOURS };
  }
  return undefined;
}

// --------------------------------------------------------------------------
// Calendar and overview
// --------------------------------------------------------------------------

async function obligations(ctx) {
  const today = ctx.today;
  const all = await loadSafe(ctx, "cases");
  const commsAll = await loadSafe(ctx, "comms");
  const props = new Map((await loadSafe(ctx, "properties")).map((p) => [p.id, p.name]));
  const items = [];
  for (const c of all) {
    const list = commsFor(c.id, commsAll);
    const where = props.get(c.property) ? `, ${props.get(c.property)}` : "";
    if (isOpen(c)) {
      for (const t of targetsFor(c, list, today)) {
        if (t.done) continue;
        items.push({ date: t.due, title: `${t.label}: ${c.title}${where}`, kind: "case", ref: { reg: "cases", id: c.id }, owner: c.owner || undefined, note: t.rule });
      }
    }
    for (const p of promisesFor(list, today)) items.push({ date: p.promiseDue, title: `Promise: ${p.promise} (${c.title})`, kind: "promise", ref: { reg: "comms", id: p.id }, owner: c.owner || undefined, note: "Promised to the tenant. Keep it, or tell them why not." });
    for (const f of followUpsFor(list)) items.push({ date: f.followUp, title: `Follow up: ${c.title}${where}`, kind: "follow-up", ref: { reg: "cases", id: c.id }, owner: c.owner || undefined });
  }
  // Contacts logged against a tenancy with no case still carry their promises.
  const loose = commsAll.filter((x) => !x.case);
  for (const p of promisesFor(loose.sort((a, b) => String(a.at).localeCompare(String(b.at))), today)) {
    items.push({ date: p.promiseDue, title: `Promise: ${p.promise}`, kind: "promise", ref: { reg: "comms", id: p.id } });
  }
  return items;
}

async function summary(ctx) {
  const today = ctx.today;
  const all = await loadSafe(ctx, "cases");
  const commsAll = await loadSafe(ctx, "comms");
  const open = all.filter(isOpen);
  const byCategory = {};
  const byStatus = {};
  let overdueTargets = 0;
  let promisesOverdue = 0;
  for (const c of open) {
    byCategory[c.category || "other"] = (byCategory[c.category || "other"] || 0) + 1;
    byStatus[c.status || "new"] = (byStatus[c.status || "new"] || 0) + 1;
    const list = commsFor(c.id, commsAll);
    overdueTargets += targetsFor(c, list, today).filter((t) => t.state === "missed").length;
    promisesOverdue += promisesFor(list, today).filter((p) => p.overdue).length;
  }
  const yearAgo = core.addMonthsExact(today, -12);
  const resolved = all.filter((c) => c.resolved && c.opened && c.resolved >= yearAgo && c.resolved <= today);
  const avg = resolved.length ? Math.round(resolved.reduce((n, c) => n + core.daysBetween(c.opened, c.resolved), 0) / resolved.length) : null;
  // Repeated cases at one property are the pattern a disrepair claim points to.
  const perProperty = {};
  for (const c of all.filter((x) => x.property && x.opened >= yearAgo)) perProperty[c.property] = (perProperty[c.property] || 0) + 1;
  const names = new Map((await loadSafe(ctx, "properties")).map((p) => [p.id, p.name]));
  const topProperties = Object.entries(perProperty)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([id, n]) => ({ property: id, name: names.get(id) || id, cases: n, open: open.filter((c) => c.property === id).length }));
  const since30 = R.addDays(today, -30);
  return {
    openCases: open.length,
    byCategory,
    byStatus,
    overdueTargets,
    promisesOverdue,
    averageDaysToResolve: avg,
    resolvedLastYear: resolved.length,
    topProperties,
    contactsLast30Days: commsAll.filter((c) => dayOf(c.at) >= since30 && c.direction !== "internal").length,
  };
}

async function digest(ctx) {
  const s = await summary(ctx);
  return [`Tenant cases: ${s.openCases} open, ${s.overdueTargets} response targets missed, ${s.promisesOverdue} promises overdue.`];
}

module.exports = {
  area: "estate",
  registers: [cases, comms],
  routes,
  related,
  obligations,
  summary,
  digest,
  // For tests and other modules.
  TARGETS,
  TEMPLATES,
  LOCK_HOURS,
  OMBUDSMAN_NOTE,
  targetsFor,
  promisesFor,
  followUpsFor,
  renderTemplate,
  londonNow,
  sealOf,
  caseTimeline,
  casesBoard,
};
