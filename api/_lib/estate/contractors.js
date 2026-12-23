// Contractors and job sheets: who the estate sends work to, and the link that
// lets a contractor take a repair or maintenance job from start to invoice
// without an account.
//
//   contractors (CTR)  name, trades, contact, Gas Safe and NICEIC or NAPIT
//                      numbers, insurance expiry, rates, approved, rating
//   jobSheets  (JSH)   one repair or maintenance job sent to one contractor:
//                      what to do, access, target date, cost limit, and every
//                      step the contractor reports, dated
//
// The link. A job sheet carries a token: the sheet id, an expiry and a random
// part, signed with ESTATE_SESSION_SECRET (HMAC-SHA256, its own purpose
// string, so it can never pass as a session or another module's token). Only
// a sha256 of the token is kept on the sheet. A link works when the signature
// checks, the expiry has not passed, its hash matches the sheet's current
// one, and the sheet has not been withdrawn. Chasing issues a new link and the
// old one stops working. The link opens that one job and nothing else.
//
// Why the contractor's steps move the repair or job on: the repair's dates
// are the estate's evidence in a disrepair claim (see repairs.js), so "on
// site" records the day work started and "done" the day it was completed,
// with a dated note saying it came from the contractor's job sheet.

const crypto = require("crypto");
const core = require("./core");
const S = require("../../../assets/js/stays");
const { tooMany } = require("../limit");

// --------------------------------------------------------------------------
// Settings
// --------------------------------------------------------------------------

const LINK_DAYS = 60; // a job sheet link lasts this long
const CHASE_DAYS = 3; // no word from the contractor for this long: chase
const INSURANCE_WARN_DAYS = 30; // insurance or registration expiring this soon shows as due
const MAX_UPLOADS = 30; // files per job sheet, so a link can't be used as free storage
const VAT_RATE = 0.2;
const PURPOSE = "estate-jobsheet-v1";

const STATUSES = [
  ["sent", "Sent"],
  ["viewed", "Viewed"],
  ["accepted", "Accepted"],
  ["declined", "Declined"],
  ["booked", "Booked"],
  ["on-site", "On site"],
  ["done", "Done"],
  ["invoiced", "Invoiced"],
];
const STATUS_LABEL = Object.fromEntries(STATUSES);
const ACTIVE = ["sent", "viewed", "accepted", "booked", "on-site"];
const FINISHED = ["done", "invoiced"];

// What the contractor may do from each status.
const NEXT = {
  sent: ["accept", "decline", "book"],
  viewed: ["accept", "decline", "book"],
  accepted: ["book", "onsite", "done", "decline"],
  booked: ["book", "onsite", "done", "decline"],
  "on-site": ["done"],
  done: [],
  invoiced: [],
  declined: [],
};

const RATINGS = [["5", "5, excellent"], ["4", "4, good"], ["3", "3, fair"], ["2", "2, poor"], ["1", "1, do not use"]];
const SCHEMES = [["niceic", "NICEIC"], ["napit", "NAPIT"], ["elecsa", "ELECSA"], ["stroma", "Stroma"], ["other", "Other"]];

// Files a contractor may send, by kind.
const UPLOAD_KINDS = {
  before: { label: "Before photo", docType: "photo", ext: ["jpg", "jpeg", "png", "heic"] },
  after: { label: "After photo", docType: "photo", ext: ["jpg", "jpeg", "png", "heic"] },
  invoice: { label: "Invoice", docType: "invoice", ext: ["pdf", "jpg", "jpeg", "png"] },
  certificate: { label: "Certificate", docType: "certificate", ext: ["pdf", "jpg", "jpeg", "png"] },
};
// Certificates a contractor issues. Deposit and right to rent are the
// office's own checks.
const CONTRACTOR_CERTS = ["gas", "eicr", "epc", "smoke-co", "legionella", "fire-risk", "pat", "asbestos", "oil-tank", "other"];

// --------------------------------------------------------------------------
// Small helpers
// --------------------------------------------------------------------------

function E() {
  return require("./index");
}
function store() {
  return require("../store").store;
}

function live(rec) {
  return rec && !rec.archived;
}

async function loadSafe(ctx, regName) {
  if (!ctx || !ctx.registers || !ctx.registers[regName] || !ctx.load) return [];
  try {
    return (await ctx.load(regName)).filter(live);
  } catch (err) {
    console.error("Contractors could not load", regName, err);
    return [];
  }
}

function money(p) {
  return `£${(Number(p || 0) / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function siteUrl() {
  return String(process.env.ESTATE_ADMIN_URL || "https://witherslackestate.co.uk").replace(/\/+$/, "");
}

function sha256(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

function sameHex(a, b) {
  const x = Buffer.from(String(a || ""), "hex");
  const y = Buffer.from(String(b || ""), "hex");
  return x.length === 32 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function activity(by, action, ref, detail) {
  try {
    await store().log("activity", { at: new Date().toISOString(), by, action, ref, detail }, 2000);
  } catch (err) {
    console.error("Activity log failed", err);
  }
}

// Trades that need a registration by law or by insurers' standards.
const isGasTrade = (trades) => (trades || []).some((t) => /\bgas\b|boiler|lpg/i.test(t));
const isElectricalTrade = (trades) => (trades || []).some((t) => /electric/i.test(t));

// --------------------------------------------------------------------------
// The link token
// --------------------------------------------------------------------------

function signingKey() {
  const s = process.env.ESTATE_SESSION_SECRET;
  if (!s) throw new Error("ESTATE_SESSION_SECRET is not set.");
  return crypto.createHmac("sha256", s).update(PURPOSE).digest();
}

function signature(id, exp, nonce) {
  return crypto.createHmac("sha256", signingKey()).update(`${id}|${exp}|${nonce}`).digest("base64url");
}

// A new link for a sheet. Returns the token (shown or emailed once) and the
// hash and expiry to keep on the sheet.
function issueToken(id, now = Date.now()) {
  const exp = Math.floor(now / 1000) + LINK_DAYS * 86400;
  const nonce = crypto.randomBytes(16).toString("base64url");
  const e36 = exp.toString(36);
  const token = `${id}.${e36}.${nonce}.${signature(id, e36, nonce)}`;
  return { token, hash: sha256(token), expiresAt: new Date(exp * 1000).toISOString() };
}

const TOKEN = /^([A-Z]{2,4}-[A-Z0-9]{6})\.([0-9a-z]{1,10})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

// Checks the token on its own: shape, signature and expiry. The sheet's
// stored hash and withdrawn flag are checked by openSheet.
function readToken(token, now = Date.now()) {
  const m = TOKEN.exec(String(token || ""));
  if (!m) return { problem: "invalid" };
  const [, id, e36, nonce, sig] = m;
  const want = Buffer.from(signature(id, e36, nonce));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return { problem: "invalid" };
  if (parseInt(e36, 36) * 1000 <= now) return { problem: "expired", id };
  return { id };
}

function linkFor(token) {
  return `${siteUrl()}/jobs/?t=${token}`;
}

function linkState(sheet, now = Date.now()) {
  if (sheet.revoked) return "withdrawn";
  if (!sheet.tokenHash) return "none";
  if (sheet.tokenExpiresAt && Date.parse(sheet.tokenExpiresAt) <= now) return "expired";
  return "live";
}

// --------------------------------------------------------------------------
// Contractors register
// --------------------------------------------------------------------------

function expiryWarning(label, date, today, advice) {
  if (!date) return null;
  const left = core.daysBetween(today, date);
  if (left < 0) return { level: "expired", text: `${label} expired on ${date}. ${advice}` };
  if (left <= INSURANCE_WARN_DAYS) return { level: "due", text: `${label} expires on ${date}, in ${left} day${left === 1 ? "" : "s"}. Ask for the renewal.` };
  return null;
}

// The checks on a contractor, worst first. Used on its page, in the list,
// and when a job sheet is being sent.
function contractorChecks(rec, today) {
  const out = [];
  const ins = expiryWarning("Public liability insurance", rec.insuranceExpires, today, "Do not send work until a current certificate is in.");
  if (ins) out.push(ins);
  else if (!rec.insuranceExpires) out.push({ level: "missing", text: "No insurance expiry recorded. Ask for a copy of the public liability certificate." });
  if (isGasTrade(rec.trades) && !rec.gasSafeNumber) out.push({ level: "missing", text: "Does gas work but no Gas Safe number is recorded. Only a Gas Safe registered engineer may work on gas appliances (Gas Safety (Installation and Use) Regulations 1998)." });
  const gas = expiryWarning("Gas Safe registration", rec.gasSafeExpires, today, "Check the register at gassaferegister.co.uk before sending gas work.");
  if (gas) out.push(gas);
  if (isElectricalTrade(rec.trades) && !rec.electricalNumber) out.push({ level: "missing", text: "Does electrical work but no NICEIC, NAPIT or other scheme number is recorded. EICRs must be done by a qualified person." });
  const el = expiryWarning("Electrical scheme registration", rec.electricalExpires, today, "Check the scheme's register before sending electrical work.");
  if (el) out.push(el);
  if (!rec.approved) out.push({ level: "note", text: "Not yet approved. Check insurance and registrations, then tick Approved." });
  return out;
}

// Average days from sending to done, and average cost, over finished sheets.
function statsFor(contractorId, sheets) {
  const mine = sheets.filter((s) => s.contractor === contractorId);
  const finished = mine.filter((s) => FINISHED.includes(s.status));
  const days = finished.filter((s) => s.sentOn && s.doneOn).map((s) => Math.max(0, core.daysBetween(s.sentOn, s.doneOn)));
  const costs = finished.map(costOf).filter((c) => c !== null);
  const avg = (list) => (list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : null);
  return {
    sent: mine.length,
    open: mine.filter((s) => ACTIVE.includes(s.status) && !s.revoked).length,
    declined: mine.filter((s) => s.status === "declined").length,
    done: finished.length,
    avgDays: days.length ? Math.round((days.reduce((a, b) => a + b, 0) / days.length) * 10) / 10 : null,
    avgCost: avg(costs),
    totalCost: costs.reduce((a, b) => a + b, 0),
    costCount: costs.length,
  };
}

// What a finished job cost: the invoice with VAT if there is one, otherwise
// the figure the contractor gave when marking it done.
function costOf(sheet) {
  if (Number.isInteger(sheet.invoiceNet)) return sheet.invoiceNet + (sheet.invoiceVat || 0);
  if (Number.isInteger(sheet.contractorCost)) return sheet.contractorCost;
  return null;
}

async function deriveContractor(rec, ctx) {
  const today = (ctx && ctx.today) || S.today();
  const checks = contractorChecks(rec, today);
  const stats = statsFor(rec.id, await loadSafe(ctx, "jobSheets"));
  let flag;
  if (checks.some((c) => c.level === "expired")) flag = "Expired";
  else if (!rec.approved) flag = "Not approved";
  else if (checks.some((c) => c.level === "due")) flag = "Renewal due";
  else if (rec.toConfirm) flag = "To confirm";
  const warnings = checks.filter((c) => c.level !== "note").map((c) => c.text);
  return {
    jobsDone: stats.done,
    avgDays: stats.avgDays,
    avgCost: stats.avgCost,
    _flag: flag,
    _warnings: warnings.length ? warnings : undefined,
  };
}

const contractors = {
  name: "contractors",
  label: "Contractors",
  singular: "Contractor",
  prefix: "CTR",
  columns: ["trades", "phone", "insuranceExpires", "rating", "jobsDone", "avgDays", "avgCost"],
  help: "Firms and tradespeople the estate sends work to. Keep the insurance and registration dates current: the job sheet warns before work goes to someone whose cover has lapsed.",
  title: (r) => r.name,
  fields: [
    { key: "name", label: "Name", type: "text", required: true, placeholder: "Firm or trading name" },
    { key: "trades", label: "Trades", type: "list", help: "One per line: plumbing, gas, electrical, roofing, joinery, tree work, drainage." },
    { key: "contactName", label: "Contact", type: "text" },
    { key: "email", label: "Email", type: "email", help: "Job sheets are sent here." },
    { key: "phone", label: "Phone", type: "text", max: 40 },
    { key: "approved", label: "Approved", type: "bool", help: "Insurance and registrations seen and checked." },
    { key: "rating", label: "Rating", type: "select", options: RATINGS },
    { key: "insuranceExpires", label: "Public liability insurance expires", type: "date", group: "Insurance and registrations" },
    { key: "insuranceCover", label: "Public liability cover", type: "money", group: "Insurance and registrations", help: "The amount insured, such as £5,000,000." },
    { key: "gasSafeNumber", label: "Gas Safe number", type: "text", max: 20, group: "Insurance and registrations" },
    { key: "gasSafeExpires", label: "Gas Safe card expires", type: "date", group: "Insurance and registrations" },
    { key: "electricalScheme", label: "Electrical scheme", type: "select", options: SCHEMES, group: "Insurance and registrations" },
    { key: "electricalNumber", label: "NICEIC or NAPIT number", type: "text", max: 40, group: "Insurance and registrations" },
    { key: "electricalExpires", label: "Scheme registration expires", type: "date", group: "Insurance and registrations" },
    { key: "ratesNote", label: "Rates", type: "textarea", group: "Terms", help: "Day rate, call-out charge, mileage, agreed prices." },
    { key: "remarks", label: "Notes", type: "textarea", group: "Terms" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Terms", help: "Loaded from an old document; someone still has to check it." },
    { key: "jobsDone", label: "Jobs done", type: "number", computed: true },
    { key: "avgDays", label: "Average days to complete", type: "number", computed: true },
    { key: "avgCost", label: "Average cost", type: "money", computed: true },
  ],
  derive: deriveContractor,
};

// --------------------------------------------------------------------------
// Job sheets register
// --------------------------------------------------------------------------

// The office edits only the instructions, access and limits by hand. The
// status, dates and money come from the contractor's steps, so the generic
// edit form can't change them (computed fields are never read from input).
const jobSheets = {
  name: "jobSheets",
  label: "Job sheets",
  singular: "Job sheet",
  prefix: "JSH",
  tab: false,
  columns: ["contractor", "property", "status", "targetDate", "bookedFor", "doneOn", "costLimit"],
  help: "Repairs and maintenance jobs sent to contractors by link. Send one from the repair or job's page.",
  title: (r) => r.title || r.id,
  fields: [
    { key: "instructions", label: "Instructions", type: "textarea", help: "What to do. The contractor sees this." },
    { key: "access", label: "Access", type: "textarea", help: "Keys, gates, dogs, parking, times. The contractor sees this." },
    { key: "targetDate", label: "Target date", type: "date" },
    { key: "costLimit", label: "Cost limit", type: "money", help: "Call the office before going over this." },
    { key: "title", label: "Job", type: "text", computed: true },
    { key: "contractor", label: "Contractor", type: "ref", ref: "contractors", computed: true },
    { key: "repair", label: "Repair", type: "ref", ref: "repairs", computed: true },
    { key: "workOrder", label: "Maintenance job", type: "ref", ref: "workOrders", computed: true },
    { key: "property", label: "Property", type: "ref", ref: "properties", computed: true },
    { key: "status", label: "Status", type: "select", options: STATUSES, computed: true },
    { key: "tenantContact", label: "Tenant contact shown", type: "text", computed: true },
    { key: "sentTo", label: "Sent to", type: "text", computed: true },
    { key: "sentOn", label: "Sent", type: "date", computed: true },
    { key: "bookedFor", label: "Booked for", type: "date", computed: true },
    { key: "doneOn", label: "Done on", type: "date", computed: true },
    { key: "declineReason", label: "Reason declined", type: "text", computed: true },
    { key: "contractorCost", label: "Cost given when done", type: "money", computed: true },
    { key: "invoiceNet", label: "Invoice net", type: "money", computed: true },
    { key: "invoiceVat", label: "Invoice VAT", type: "money", computed: true },
    { key: "invoiceRef", label: "Invoice reference", type: "text", computed: true },
    { key: "linkState", label: "Link", type: "text", computed: true },
    { key: "linkExpires", label: "Link expires", type: "date", computed: true },
    { key: "daysToComplete", label: "Days to complete", type: "number", computed: true },
  ],
  // A sheet is only ever made by "Send to contractor", which sets the job.
  validate(rec) {
    if (!rec.repair && !rec.workOrder) core.fail("Send a job sheet from the repair or maintenance job's page.");
  },
  derive: deriveSheet,
};

function lastEvent(sheet) {
  const ev = sheet.events || [];
  return ev.length ? ev[ev.length - 1] : null;
}

// When the contractor last told us anything, as a date.
function lastWord(sheet) {
  const fromThem = (sheet.events || []).filter((e) => e.by === "contractor");
  const last = fromThem.length ? fromThem[fromThem.length - 1].at : sheet.lastChased || sheet.sentAt || sheet.createdAt;
  return String(last || "").slice(0, 10);
}

// Whether the office should chase, and why.
function chaseReason(sheet, today) {
  if (sheet.revoked || !ACTIVE.includes(sheet.status)) return null;
  const since = lastWord(sheet);
  const quiet = since ? core.daysBetween(since, today) : 0;
  if (sheet.status === "booked" && sheet.bookedFor && sheet.bookedFor < today) return `Booked for ${sheet.bookedFor} and not marked done.`;
  if (sheet.targetDate && sheet.targetDate < today) return `Target date ${sheet.targetDate} has passed.`;
  if (["sent", "viewed"].includes(sheet.status) && quiet >= CHASE_DAYS) return `Not accepted after ${quiet} days.`;
  if (sheet.status === "accepted" && quiet >= CHASE_DAYS) return `Accepted ${quiet} days ago with no date booked.`;
  return null;
}

function deriveSheet(rec, ctx) {
  const today = (ctx && ctx.today) || S.today();
  const warnings = [];
  const state = linkState(rec);
  const gross = Number.isInteger(rec.invoiceNet) ? rec.invoiceNet + (rec.invoiceVat || 0) : null;
  const spent = gross !== null ? gross : Number.isInteger(rec.contractorCost) ? rec.contractorCost : null;
  if (rec.costLimit && spent !== null && spent > rec.costLimit) warnings.push(`Cost ${money(spent)} is over the ${money(rec.costLimit)} limit by ${money(spent - rec.costLimit)}.`);
  const chase = chaseReason(rec, today);
  if (chase) warnings.push(`${chase} Chase the contractor.`);
  if (rec.status === "done" && !Number.isInteger(rec.invoiceNet)) warnings.push("Done, no invoice yet.");
  if (state === "expired" && ACTIVE.includes(rec.status)) warnings.push("The link has expired. Chase to send a new one.");
  let flag;
  if (rec.revoked) flag = "Withdrawn";
  else if (chase) flag = "Chase";
  else if (rec.status === "declined") flag = "Declined";
  else if (rec.status === "done") flag = "Awaiting invoice";
  return {
    linkState: { live: "Live", expired: "Expired", withdrawn: "Withdrawn", none: "None" }[state],
    linkExpires: rec.tokenExpiresAt ? rec.tokenExpiresAt.slice(0, 10) : null,
    daysToComplete: rec.sentOn && rec.doneOn ? Math.max(0, core.daysBetween(rec.sentOn, rec.doneOn)) : null,
    chase: chase || null,
    cost: spent,
    // The hash is no use to a person and need not leave the server.
    tokenHash: undefined,
    _flag: flag,
    _warnings: warnings.length ? warnings : undefined,
  };
}

// --------------------------------------------------------------------------
// The job a sheet is for
// --------------------------------------------------------------------------

const TARGETS = { repairs: "repair", workOrders: "workOrder" };

function targetOf(sheet) {
  if (sheet.repair) return { reg: "repairs", id: sheet.repair };
  if (sheet.workOrder) return { reg: "workOrders", id: sheet.workOrder };
  return null;
}

async function getLive(regName, id) {
  if (!id) return null;
  const rec = await store().get(E().collection(regName), String(id));
  return rec && !rec.archived ? rec : null;
}

// The date a repair's next step is due, for the target date.
function repairDeadline(repair, today) {
  try {
    const R = require("./repairs");
    const pending = R.deadlinesFor(repair, today).filter((d) => !d.done).sort((a, b) => a.due.localeCompare(b.due));
    return pending.length ? pending[0].due : null;
  } catch {
    return null;
  }
}

// Tenant contact from the repair's tenancy, or the live tenancy at the property.
async function tenantContactFor(job, ctx) {
  const tenancies = await loadSafe(ctx, "tenancies");
  let t = job.tenancy ? tenancies.find((x) => x.id === job.tenancy) : null;
  if (!t && job.property) {
    t = tenancies.find((x) => x.property === job.property && ["current", "holding-over", "in-dispute"].includes(x.status || "current") && !(x.endDate && x.endDate < ctx.today));
  }
  if (!t) return null;
  const bits = [t.tenant, t.tenantPhone, t.tenantEmail].filter(Boolean);
  return bits.length ? bits.join(", ").slice(0, 300) : null;
}

// The details the office sees in the send form before choosing.
async function jobDefaults(regName, job, ctx) {
  const props = await loadSafe(ctx, "properties");
  const prop = props.find((p) => p.id === job.property);
  const target = regName === "repairs" ? repairDeadline(job, ctx.today) : job.bookedFor || job.due || null;
  const lines = [];
  if (regName === "repairs") {
    lines.push(job.title);
    if (job.description) lines.push("", `Reported: ${job.description}`);
  } else {
    lines.push(job.title);
  }
  return {
    title: job.title,
    property: prop ? { id: prop.id, name: prop.name, address: [prop.address, prop.postcode].filter(Boolean).join(", ") } : null,
    targetDate: target && target >= ctx.today ? target : target ? ctx.today : null,
    targetNote: regName === "repairs" && target ? (target < ctx.today ? `The repair's next deadline, ${target}, has passed.` : "From the repair's next deadline.") : null,
    instructions: lines.join("\n").slice(0, 5000),
    tenantContact: await tenantContactFor(job, ctx),
  };
}

// --------------------------------------------------------------------------
// Writing to the repair or job
// --------------------------------------------------------------------------

function contractorName(sheet, contractor) {
  return (contractor && contractor.name) || sheet.contractorName || "the contractor";
}

// A dated note on the repair or job, and a comms entry on the repair's tenant
// case if it has one, so the case timeline shows the contractor's progress.
async function noteOnJob(sheet, job, regName, text, by, ctx) {
  const next = core.addNote(job, `${text} (job sheet ${sheet.id})`, by);
  if (regName === "repairs" && job.case && ctx.registers.comms) {
    try {
      const C = require("./cases");
      const entry = core.create(ctx.registers.comms, {
        case: job.case,
        tenancy: job.tenancy || null,
        property: job.property || null,
        at: C.londonNow(),
        direction: "internal",
        channel: "note",
        withWhom: sheet.contractorName || "Contractor",
        subject: `Contractor: ${text}`.slice(0, 300),
        body: `${text}\n\nFrom job sheet ${sheet.id}, ${sheet.title}.`,
      }, { by, ctx });
      await store().put(E().collection("comms"), entry);
      ctx.forget("comms");
    } catch (err) {
      console.error("Could not log contractor update on the case", err);
    }
  }
  return next;
}

// Applies a contractor's step to the repair or maintenance job. Returns the
// records to save: { job, plan? }.
function moveJob(regName, job, plan, step, input, by, today) {
  if (regName === "repairs") {
    const reg = E().REGISTERS.repairs;
    const patch = {};
    if (step === "onsite") {
      if (["open", undefined, null].includes(job.status)) patch.status = "in-progress";
      if (!job.workStarted) patch.workStarted = today;
    }
    if (step === "done") {
      if (job.status !== "done") patch.status = "done";
      if (!job.completed) patch.completed = input.date;
      if (!job.workStarted) patch.workStarted = input.date;
      if (Number.isInteger(input.cost)) patch.cost = input.cost;
    }
    if (step === "invoice") patch.cost = input.gross;
    if (step === "sent" && !job.contractor) patch.contractor = input.name;
    return { job: Object.keys(patch).length ? core.update(reg, job, patch, by) : job };
  }
  const M = require("./maintenance");
  const reg = E().REGISTERS.workOrders;
  const open = ["planned", "booked"].includes(job.status || "planned");
  if (step === "book" && open) return { job: core.update(reg, job, { status: "booked", bookedFor: input.date }, by) };
  if (step === "onsite" && open) return { job: core.update(reg, job, { status: "booked", bookedFor: job.bookedFor || today }, by) };
  if (step === "decline" && job.status === "booked") return { job: core.update(reg, job, { status: "planned", bookedFor: null }, by) };
  if (step === "done" && open) {
    // completeJob moves the plan on to its next date, as "Mark done" does.
    const out = M.completeJob(job, plan, { done: input.date, cost: Number.isInteger(input.cost) ? input.cost : undefined, outcome: input.note || undefined }, by, today);
    return { job: out.record, plan: out.plan && out.plan !== plan ? out.plan : null };
  }
  if (step === "invoice") return { job: core.update(reg, job, { cost: input.gross, invoiceRef: input.invoiceRef || job.invoiceRef || null }, by) };
  if (step === "sent" && !job.contractor) return { job: core.update(reg, job, { contractor: input.name }, by) };
  return { job };
}

async function saveJob(regName, moved, ctx) {
  await store().put(E().collection(regName), moved.job);
  ctx.forget(regName);
  if (moved.plan) {
    await store().put(E().collection("maintenancePlans"), moved.plan);
    ctx.forget("maintenancePlans");
  }
}

// The sheet's own history line, as core does for edits.
function pushHistory(rec, by, action, detail) {
  const at = new Date().toISOString();
  rec.updatedAt = at;
  rec.history = rec.history || [];
  rec.history.push({ at, by, action, detail });
  if (rec.history.length > 300) rec.history = rec.history.slice(-300);
}

function addEvent(sheet, status, by, note, extra) {
  sheet.events = sheet.events || [];
  sheet.events.push({ at: new Date().toISOString(), status: status || sheet.status, by, note: note || undefined, ...(extra || {}) });
  if (sheet.events.length > 200) sheet.events = sheet.events.slice(-200);
  sheet.updatedAt = new Date().toISOString();
}

// --------------------------------------------------------------------------
// Sending, chasing and withdrawing (signed-in office)
// --------------------------------------------------------------------------

function emailText(sheet, contractor, prop, link, opts = {}) {
  const lines = [
    `Hello ${contractor.contactName || contractor.name},`,
    "",
    opts.chase ? `A reminder about this job for Witherslack Hall Estate. The earlier link no longer works; use this one.` : "Witherslack Hall Estate would like you to do this job.",
    "",
    `Job: ${sheet.title}`,
    prop ? `Where: ${[prop.name, prop.address, prop.postcode].filter(Boolean).join(", ")}` : null,
    sheet.targetDate ? `Target date: ${sheet.targetDate}` : null,
    sheet.costLimit ? `Cost limit: ${money(sheet.costLimit)}. Call the office before going over it.` : null,
    "",
    "Open the job sheet to accept or decline, book a date, send photos, the certificate and your invoice:",
    link,
    "",
    `The link is for this job only and works for ${LINK_DAYS} days. No sign-in is needed. Please don't forward it.`,
    "",
    "Witherslack Hall Estate office",
  ];
  return lines.filter((l) => l !== null).join("\n");
}

// Emails the link if email is set up and the contractor has an address.
async function emailLink(sheet, contractor, prop, link, replyTo, opts) {
  const mail = require("../email");
  if (!mail.isEmailConfigured() || !contractor.email) return { sent: false, reason: !contractor.email ? "The contractor has no email address." : "Email is not set up." };
  try {
    const id = await mail.sendEmail({
      to: contractor.email,
      replyTo: replyTo || undefined,
      subject: `${opts && opts.chase ? "Reminder: " : ""}Job from Witherslack Hall Estate: ${sheet.title}${prop ? `, ${prop.name}` : ""}`.slice(0, 200),
      text: emailText(sheet, contractor, prop, link, opts),
    });
    return { sent: true, emailId: id };
  } catch (err) {
    console.error("Job sheet email failed", err.message);
    return { sent: false, reason: "The email could not be sent. Copy the link and send it another way." };
  }
}

function cleanMoney(v, label) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 1e10) core.fail(`${label} must be a whole number of pence.`);
  return n;
}

function cleanDate(v, label, required) {
  if (v === undefined || v === null || v === "") {
    if (required) core.fail(`${label} is needed.`);
    return null;
  }
  const d = String(v).slice(0, 10);
  if (!S.isIso(d)) core.fail(`${label} must be a date.`);
  return d;
}

async function sendSheet(body, user, ctx) {
  const regName = String(body.reg || "");
  if (!TARGETS[regName]) core.fail("Choose a repair or maintenance job.");
  const job = await getLive(regName, body.id);
  if (!job) core.fail("That repair or job was not found.");
  if (regName === "repairs" && !["open", "in-progress", undefined, null].includes(job.status)) core.fail("That repair is closed.");
  if (regName === "workOrders" && !["planned", "booked", undefined, null].includes(job.status)) core.fail("That job is done or cancelled.");
  const contractor = await getLive("contractors", body.contractor);
  if (!contractor) core.fail("Choose a contractor.");
  const checks = contractorChecks(contractor, ctx.today);
  const blocking = checks.filter((c) => c.level === "expired");
  if (blocking.length && body.override !== true) {
    core.fail(`${blocking.map((c) => c.text).join(" ")} Tick "Send anyway" if you have seen a current certificate.`);
  }
  const sheets = await loadSafe(ctx, "jobSheets");
  const field = TARGETS[regName];
  const dupe = sheets.find((s) => s[field] === job.id && s.contractor === contractor.id && ACTIVE.includes(s.status) && !s.revoked);
  if (dupe) core.fail(`${contractor.name} already has a live job sheet for this (${dupe.id}). Chase it, or withdraw it first.`);

  const defaults = await jobDefaults(regName, job, ctx);
  const input = {
    instructions: body.instructions !== undefined ? body.instructions : defaults.instructions,
    access: body.access || null,
    targetDate: body.targetDate !== undefined ? body.targetDate : defaults.targetDate,
    costLimit: cleanMoney(body.costLimit, "Cost limit"),
  };
  const sheet = core.create({ ...jobSheets, validate: null }, input, { by: user.email, ctx });
  const tenantContact = body.showTenantContact === true ? defaults.tenantContact : null;
  if (body.showTenantContact === true && !tenantContact) core.fail("No tenant contact details are recorded for this property. Untick it, or add them to the tenancy first.");
  const issued = issueToken(sheet.id);
  Object.assign(sheet, {
    title: String(job.title || "Job").slice(0, 300),
    contractor: contractor.id,
    contractorName: contractor.name,
    [field]: job.id,
    property: job.property || null,
    status: "sent",
    tenantContact,
    sentTo: contractor.email || null,
    sentOn: ctx.today,
    sentAt: new Date().toISOString(),
    tokenHash: issued.hash,
    tokenExpiresAt: issued.expiresAt,
    revoked: false,
    events: [],
    uploads: [],
  });
  jobSheets.validate(sheet);
  if (blocking.length) addEvent(sheet, "sent", user.email, `Sent despite: ${blocking.map((c) => c.text).join(" ")}`, { action: "override" });
  const link = linkFor(issued.token);
  const prop = (await loadSafe(ctx, "properties")).find((p) => p.id === job.property);
  const mail = body.email === false ? { sent: false, reason: "Not emailed." } : await emailLink(sheet, contractor, prop, link, user.email);
  addEvent(sheet, "sent", user.email, mail.sent ? `Emailed to ${contractor.email}.` : `Link given to ${user.email}. ${mail.reason}`, mail.emailId ? { emailId: mail.emailId } : null);
  await store().put(E().collection("jobSheets"), sheet);
  ctx.forget("jobSheets");

  const moved = moveJob(regName, job, null, "sent", { name: contractor.name }, user.email, ctx.today);
  moved.job = await noteOnJob(sheet, moved.job, regName, `Sent to ${contractor.name}${sheet.targetDate ? `, target ${sheet.targetDate}` : ""}${sheet.costLimit ? `, cost limit ${money(sheet.costLimit)}` : ""}.`, user.email, ctx);
  await saveJob(regName, moved, ctx);
  await activity(user.email, "sent job sheet", sheet.id, `${sheet.title} to ${contractor.name}`);
  return { record: { ...sheet, tokenHash: undefined }, link, emailed: mail.sent, emailNote: mail.sent ? `Emailed to ${contractor.email}.` : mail.reason, warnings: checks.map((c) => c.text) };
}

async function loadSheet(id) {
  const sheet = await store().get(E().collection("jobSheets"), String(id || ""));
  if (!sheet) core.fail("That job sheet was not found.");
  return sheet;
}

async function chaseSheet(body, user, ctx) {
  const sheet = await loadSheet(body.id);
  if (sheet.revoked) core.fail("This job sheet was withdrawn. Send a new one.");
  if (!ACTIVE.includes(sheet.status)) core.fail(`This job is ${STATUS_LABEL[sheet.status].toLowerCase()}; there is nothing to chase.`);
  const contractor = await getLive("contractors", sheet.contractor);
  if (!contractor) core.fail("The contractor's record is missing or archived.");
  const issued = issueToken(sheet.id);
  const next = JSON.parse(JSON.stringify(sheet));
  next.tokenHash = issued.hash;
  next.tokenExpiresAt = issued.expiresAt;
  next.lastChased = new Date().toISOString();
  const link = linkFor(issued.token);
  const prop = (await loadSafe(ctx, "properties")).find((p) => p.id === sheet.property);
  const mail = await emailLink(next, contractor, prop, link, user.email, { chase: true });
  addEvent(next, null, user.email, `Chased. ${mail.sent ? `New link emailed to ${contractor.email}.` : `New link given to ${user.email}. ${mail.reason}`} The earlier link no longer works.`, { action: "chased" });
  pushHistory(next, user.email, "chased", body.note ? String(body.note).slice(0, 300) : undefined);
  await store().put(E().collection("jobSheets"), next);
  ctx.forget("jobSheets");
  await activity(user.email, "chased job sheet", sheet.id, contractor.name);
  return { record: { ...next, tokenHash: undefined }, link, emailed: mail.sent, emailNote: mail.sent ? `Emailed to ${contractor.email}.` : mail.reason };
}

async function revokeSheet(body, user, ctx) {
  const sheet = await loadSheet(body.id);
  if (sheet.revoked) return { record: { ...sheet, tokenHash: undefined } };
  const next = JSON.parse(JSON.stringify(sheet));
  next.revoked = true;
  next.tokenHash = null;
  const why = String(body.reason || "").trim().slice(0, 300);
  addEvent(next, null, user.email, `Withdrawn${why ? `: ${why}` : ""}. The link no longer works.`, { action: "withdrawn" });
  pushHistory(next, user.email, "withdrawn", why || undefined);
  await store().put(E().collection("jobSheets"), next);
  ctx.forget("jobSheets");
  const t = targetOf(sheet);
  const job = t && (await getLive(t.reg, t.id));
  if (job) {
    // A maintenance job booked through this sheet goes back to planned.
    const moved = moveJob(t.reg, job, null, sheet.status === "booked" ? "decline" : "none", {}, user.email, ctx.today);
    moved.job = await noteOnJob(next, moved.job, t.reg, `Job sheet to ${sheet.contractorName || "the contractor"} withdrawn${why ? `: ${why}` : ""}.`, user.email, ctx);
    await saveJob(t.reg, moved, ctx);
  }
  await activity(user.email, "withdrew job sheet", sheet.id, why || undefined);
  return { record: { ...next, tokenHash: undefined } };
}

// --------------------------------------------------------------------------
// The contractor's page (signed out, by link)
// --------------------------------------------------------------------------

function refuse(res, status, message, extra) {
  res.status(status).json({ error: message, ...(extra || {}) });
  return undefined;
}

function bodyOf(req) {
  let b = req.body;
  if (typeof b === "string" && b) {
    try {
      b = JSON.parse(b);
    } catch {
      return {};
    }
  }
  return b && typeof b === "object" ? b : {};
}

const LINK_PROBLEMS = {
  invalid: [404, "This link is not valid. Check it was copied in full, or ask the estate office for a new one."],
  expired: [410, "This link has expired. Ask the estate office for a new one."],
  withdrawn: [410, "This job has been withdrawn by the estate office. Please call the office if you have questions."],
  replaced: [410, "A newer link has been sent for this job. Use the link in the latest email."],
};

// Finds the one sheet a token opens, or refuses. Every public route starts here.
async function openSheet(token, res) {
  const t = readToken(token);
  const fail = (key) => refuse(res, LINK_PROBLEMS[key][0], LINK_PROBLEMS[key][1], { reason: key });
  if (t.problem === "invalid") return fail("invalid");
  const sheet = await store().get(E().collection("jobSheets"), t.id);
  if (!sheet) return fail("invalid");
  if (sheet.revoked || sheet.archived) return fail("withdrawn");
  if (t.problem === "expired") return fail("expired");
  if (!sameHex(sha256(token), sheet.tokenHash)) return fail("replaced");
  if (sheet.tokenExpiresAt && Date.parse(sheet.tokenExpiresAt) <= Date.now()) return fail("expired");
  return sheet;
}

function certOptions() {
  let rules = {};
  try {
    rules = require("./compliance").RULES;
  } catch { /* labels fall back to the keys */ }
  return CONTRACTOR_CERTS.map((k) => [k, (rules[k] && rules[k].label) || k]);
}

// Everything the contractor's page shows, and nothing else: no other jobs,
// no internal notes, the tenant only when the office ticked it.
async function publicView(sheet, ctx) {
  const t = targetOf(sheet);
  const job = t ? await store().get(E().collection(t.reg), t.id) : null;
  const prop = sheet.property ? await store().get(E().collection("properties"), sheet.property) : null;
  const contractor = await store().get(E().collection("contractors"), sheet.contractor);
  let category = null;
  let priority = null;
  if (t && t.reg === "repairs" && job) {
    const reg = E().REGISTERS.repairs;
    const opt = (key, v) => {
      const f = reg.fields.find((x) => x.key === key);
      const o = f && (f.options || []).find((x) => (Array.isArray(x) ? x[0] : x) === v);
      return o ? (Array.isArray(o) ? o[1] : o) : v || null;
    };
    category = opt("category", job.category);
    priority = opt("priority", job.priority);
  }
  return {
    today: ctx.today,
    sheet: {
      id: sheet.id,
      title: sheet.title,
      kind: t && t.reg === "repairs" ? "Repair" : "Planned maintenance",
      ref: t ? t.id : null,
      category,
      priority,
      hazard: Boolean(job && t.reg === "repairs" && (job.hazard || job.category === "damp-mould")),
      status: sheet.status,
      statusLabel: STATUS_LABEL[sheet.status],
      instructions: sheet.instructions || null,
      access: sheet.access || null,
      tenantContact: sheet.tenantContact || null,
      targetDate: sheet.targetDate || null,
      costLimit: sheet.costLimit || null,
      bookedFor: sheet.bookedFor || null,
      doneOn: sheet.doneOn || null,
      declineReason: sheet.declineReason || null,
      contractorCost: Number.isInteger(sheet.contractorCost) ? sheet.contractorCost : null,
      invoiceNet: Number.isInteger(sheet.invoiceNet) ? sheet.invoiceNet : null,
      invoiceVat: Number.isInteger(sheet.invoiceVat) ? sheet.invoiceVat : null,
      invoiceRef: sheet.invoiceRef || null,
      sentOn: sheet.sentOn,
      linkExpires: sheet.tokenExpiresAt ? sheet.tokenExpiresAt.slice(0, 10) : null,
    },
    contractor: contractor ? { name: contractor.name, contactName: contractor.contactName || null } : { name: sheet.contractorName || "" },
    property: prop ? { name: prop.name, address: prop.address || null, postcode: prop.postcode || null } : null,
    events: (sheet.events || []).map((e) => ({ at: e.at, status: e.status, statusLabel: STATUS_LABEL[e.status] || null, by: e.by === "contractor" ? "You" : "Estate office", note: e.by === "contractor" || e.public ? e.note || null : publicNote(e) })),
    uploads: (sheet.uploads || []).map((u) => ({ kind: u.kind, label: (UPLOAD_KINDS[u.kind] || {}).label || u.kind, filename: u.filename, at: u.at, size: u.size })),
    next: sheet.revoked ? [] : NEXT[sheet.status] || [],
    canUpload: {
      photos: !["declined"].includes(sheet.status) && !["sent", "viewed"].includes(sheet.status),
      certificate: ["accepted", "booked", "on-site", "done", "invoiced"].includes(sheet.status),
      invoice: ["done", "invoiced"].includes(sheet.status),
    },
    uploadsLeft: Math.max(0, MAX_UPLOADS - (sheet.uploads || []).length),
    limits: { maxBytes: require("./documents").MAX_DIRECT, maxUploads: MAX_UPLOADS, kinds: Object.fromEntries(Object.entries(UPLOAD_KINDS).map(([k, v]) => [k, v.ext])) },
    certTypes: certOptions(),
    statuses: STATUSES,
  };
}

// Office events in words fit for the contractor: no email addresses.
function publicNote(e) {
  if (e.action === "chased") return "Reminder sent.";
  if (e.status === "sent" && !e.action) return "Job sent to you.";
  return null;
}

const ACTION_STATUS = { accept: "accepted", decline: "declined", book: "booked", onsite: "on-site", done: "done" };

function checkStep(sheet, action) {
  if (action === "note") {
    if (sheet.status === "declined") core.fail("This job was declined. Call the estate office if that has changed.");
    return;
  }
  if (!ACTION_STATUS[action]) core.fail("Unknown action.");
  if (!(NEXT[sheet.status] || []).includes(action)) {
    core.fail(`This job is ${STATUS_LABEL[sheet.status].toLowerCase()}, so it can't be marked ${STATUS_LABEL[ACTION_STATUS[action]].toLowerCase()} now.`);
  }
}

// Works out a contractor's step: the sheet's new fields, the words for the
// notes, and the input for moveJob. Pure, for the tests.
function applyStep(sheet, action, b, today) {
  checkStep(sheet, action);
  const next = JSON.parse(JSON.stringify(sheet));
  const note = String(b.note || "").trim().slice(0, 2000);
  let text;
  const input = {};
  if (action === "accept") {
    next.status = "accepted";
    text = "Accepted the job.";
  } else if (action === "decline") {
    const reason = String(b.reason || "").trim().slice(0, 300);
    if (!reason) core.fail("Say why you can't take the job, so the office can find someone else.");
    next.status = "declined";
    next.declineReason = reason;
    text = `Declined the job: ${reason}`;
  } else if (action === "book") {
    const date = cleanDate(b.date, "The booking date", true);
    if (date < today) core.fail("The booking date is in the past.");
    if (date > core.addMonthsExact(today, 12)) core.fail("The booking date is more than a year away.");
    next.status = "booked";
    next.bookedFor = date;
    input.date = date;
    text = `${sheet.bookedFor ? `Rebooked from ${sheet.bookedFor} to` : "Booked for"} ${date}.`;
  } else if (action === "onsite") {
    next.status = "on-site";
    text = "On site, work started.";
  } else if (action === "done") {
    const date = cleanDate(b.date, "The date finished", false) || today;
    if (date > today) core.fail("The date finished can't be in the future.");
    if (sheet.sentOn && date < sheet.sentOn) core.fail("The date finished is before the job was sent.");
    if (!note) core.fail("Say briefly what was done, and anything still needing attention.");
    const cost = cleanMoney(b.cost, "The cost");
    next.status = "done";
    next.doneOn = date;
    if (cost !== null) next.contractorCost = cost;
    input.date = date;
    input.cost = cost;
    input.note = note;
    text = `Work done on ${date}${cost !== null ? `, cost ${money(cost)}` : ""}.`;
  } else {
    if (!note) core.fail("The note is empty.");
    return { next, text: note, input, status: null };
  }
  return { next, text: note ? `${text} ${note}` : text, input, status: next.status };
}

async function step(sheet, action, b, ctx) {
  const by = `contractor: ${sheet.contractorName || sheet.contractor}`;
  const out = applyStep(sheet, action, b, ctx.today);
  addEvent(out.next, out.status, "contractor", out.text, { action });
  pushHistory(out.next, by, action === "note" ? "note from contractor" : STATUS_LABEL[out.next.status].toLowerCase(), out.text.slice(0, 300));
  await store().put(E().collection("jobSheets"), out.next);
  ctx.forget("jobSheets");
  const t = targetOf(sheet);
  const job = t && (await getLive(t.reg, t.id));
  if (job) {
    const plan = t.reg === "workOrders" && job.plan ? await store().get(E().collection("maintenancePlans"), job.plan) : null;
    let moved;
    try {
      moved = moveJob(t.reg, job, plan, action, out.input, by, ctx.today);
    } catch (err) {
      // The office may already have closed the job; the note still goes on.
      moved = { job };
    }
    moved.job = await noteOnJob(out.next, moved.job, t.reg, `${sheet.contractorName || "Contractor"}: ${out.text}`, by, ctx);
    await saveJob(t.reg, moved, ctx);
  }
  return out.next;
}

// --------------------------------------------------------------------------
// Uploads from the contractor
// --------------------------------------------------------------------------

function storageKey(provider, sheet, filename, today) {
  const docstore = require("../docstore");
  if (provider === "sharepoint") {
    return `Job sheets/${docstore.sanitiseName(`${sheet.id} ${sheet.title || ""}`)}/${docstore.sanitiseName(`${today} ${filename}`)}`;
  }
  if (provider === "blob") {
    const safe = docstore.sanitiseName(filename, 120).replace(/[^A-Za-z0-9._-]/g, "_");
    return `docs/jobSheets/${sheet.id}/${crypto.randomBytes(8).toString("hex")}-${safe}`;
  }
  return filename;
}

// Checks a contractor's file: kind, type, size and the first bytes.
function checkFile(kind, filename, dataBase64) {
  const D = require("./documents");
  const k = UPLOAD_KINDS[kind];
  if (!k) core.fail("Choose what the file is.");
  const base = require("../docstore").sanitiseName(String(filename || "").split(/[\\/]/).pop(), 120);
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(base);
  const ext = m ? m[1].toLowerCase() : "";
  if (!k.ext.includes(ext)) core.fail(`${k.label}: send a ${k.ext.map((e) => e.toUpperCase()).filter((e, i, a) => a.indexOf(e) === i && e !== "JPEG").join(", ")} file.`);
  let b64 = String(dataBase64 || "");
  const comma = b64.indexOf(",");
  if (b64.startsWith("data:") && comma > 0) b64 = b64.slice(comma + 1);
  const mb = (D.MAX_DIRECT / 1e6).toFixed(1);
  if (b64.length > Math.ceil(D.MAX_DIRECT / 3) * 4 + 8) core.fail(`That file is over ${mb} MB. Send a smaller photo or a PDF.`);
  const buffer = Buffer.from(b64, "base64");
  if (!buffer.length) core.fail("The file is empty.");
  if (buffer.length > D.MAX_DIRECT) core.fail(`That file is over ${mb} MB. Send a smaller photo or a PDF.`);
  D.checkMagic(ext, buffer);
  return { filename: base, ext, buffer, contentType: D.TYPES[ext] };
}

// Stores the file and indexes it in the documents register, attached to the
// sheet, its job and the property, so it shows on each of their pages.
async function storeFile(sheet, file, kind, links, by, ctx, extra) {
  const docstore = require("../docstore");
  const provider = docstore.configured();
  if (!provider) core.fail("File uploads are not set up yet. Please email the file to the estate office.");
  const reg = ctx.registers.docs;
  if (!reg) core.fail("File uploads are not set up yet. Please email the file to the estate office.");
  const k = UPLOAD_KINDS[kind];
  const doc = core.create(reg, {
    title: `${k.label}, ${sheet.title}`.slice(0, 300),
    docType: k.docType,
    property: sheet.property || null,
    date: ctx.today,
    description: (extra && extra.description) || `Sent by ${sheet.contractorName || "the contractor"} through job sheet ${sheet.id}.`,
    expires: (extra && extra.expires) || null,
  }, { by, ctx });
  const stored = await docstore.put({ storage: provider, key: storageKey(provider, sheet, file.filename, ctx.today), buffer: file.buffer, contentType: file.contentType });
  Object.assign(doc, {
    links,
    filename: file.filename,
    uploadedBy: by,
    storage: stored.storage,
    key: stored.key,
    size: stored.size,
    contentType: file.contentType,
    sha256: stored.sha256,
  });
  if (stored.iv) Object.assign(doc, { iv: stored.iv, tag: stored.tag, salt: stored.salt });
  if (stored.url) doc.webUrl = stored.url;
  await store().put(E().collection("docs"), doc);
  ctx.forget("docs");
  return doc;
}

async function upload(sheet, b, ctx) {
  const kind = String(b.kind || "");
  if (!UPLOAD_KINDS[kind]) core.fail("Choose what the file is.");
  if ((sheet.uploads || []).length >= MAX_UPLOADS) core.fail(`This job sheet already has ${MAX_UPLOADS} files. Email anything more to the estate office.`);
  if (sheet.status === "declined") core.fail("This job was declined.");
  if ((kind === "before" || kind === "after") && ["sent", "viewed"].includes(sheet.status)) core.fail("Accept the job before sending photos.");
  if (kind === "certificate" && !["accepted", "booked", "on-site", "done", "invoiced"].includes(sheet.status)) core.fail("Accept the job before sending a certificate.");
  if (kind === "invoice" && !["done", "invoiced"].includes(sheet.status)) core.fail("Mark the job done before sending the invoice.");

  // Check every figure before the file is stored.
  let invoice = null;
  let cert = null;
  if (kind === "invoice") {
    const net = cleanMoney(b.net, "The net amount");
    if (net === null) core.fail("Enter the net amount.");
    const vat = cleanMoney(b.vat, "The VAT") || 0;
    if (vat > Math.round(net * VAT_RATE) + 1) core.fail("The VAT is more than 20% of the net amount. Check the figures.");
    invoice = { net, vat, gross: net + vat, invoiceRef: String(b.invoiceRef || "").trim().slice(0, 60) || null };
  }
  if (kind === "certificate") {
    if (!sheet.property) core.fail("This job has no property, so the certificate can't be filed here. Please email it to the estate office.");
    const certType = String(b.certType || "");
    if (!CONTRACTOR_CERTS.includes(certType)) core.fail("Choose the type of certificate.");
    const issued = cleanDate(b.issued, "The date issued", true);
    if (issued > ctx.today) core.fail("The date issued can't be in the future.");
    const expires = cleanDate(b.expires, "The expiry date", false);
    if (expires && expires <= issued) core.fail("The expiry date must be after the date issued.");
    const reference = String(b.reference || "").trim().slice(0, 80);
    if (!reference) core.fail("Enter the certificate's reference or serial number.");
    cert = { certType, issued, expires, reference };
  }
  const file = checkFile(kind, b.filename, b.dataBase64);
  const by = `contractor: ${sheet.contractorName || sheet.contractor}`;
  const t = targetOf(sheet);
  const job = t && (await getLive(t.reg, t.id));
  const links = [`jobSheets:${sheet.id}`];
  if (t) links.push(`${t.reg}:${t.id}`);
  if (sheet.property) links.push(`properties:${sheet.property}`);

  let certRec = null;
  if (cert) {
    const contractor = await store().get(E().collection("contractors"), sheet.contractor);
    const doubts = [];
    if (cert.certType === "gas" && !(contractor && contractor.gasSafeNumber)) doubts.push("No Gas Safe number is on the contractor's record.");
    if (cert.certType === "eicr" && !(contractor && contractor.electricalNumber)) doubts.push("No NICEIC or NAPIT number is on the contractor's record.");
    certRec = core.create(ctx.registers.certificates, {
      property: sheet.property,
      tenancy: (job && job.tenancy) || null,
      certType: cert.certType,
      issued: cert.issued,
      expires: cert.expires,
      reference: cert.reference,
      contractor: sheet.contractorName || null,
      toConfirm: true,
      remarks: [`Sent by ${sheet.contractorName || "the contractor"} through job sheet ${sheet.id}. Check the certificate, then untick To confirm.`, ...doubts].join(" "),
    }, { by, ctx });
    links.push(`certificates:${certRec.id}`);
  }
  const doc = await storeFile(sheet, file, kind, links, by, ctx, cert ? { expires: cert.expires || null, description: `${cert.reference}, issued ${cert.issued}. Sent by ${sheet.contractorName || "the contractor"} through job sheet ${sheet.id}.` } : null);
  if (certRec) {
    certRec.documentUrl = `${siteUrl()}/api/estate/?r=docdownload&id=${doc.id}&inline=1`;
    await store().put(E().collection("certificates"), certRec);
    ctx.forget("certificates");
  }

  const next = JSON.parse(JSON.stringify(sheet));
  next.uploads = next.uploads || [];
  next.uploads.push({ kind, doc: doc.id, filename: file.filename, size: file.buffer.length, at: new Date().toISOString(), certificate: certRec ? certRec.id : undefined });
  let text = `${UPLOAD_KINDS[kind].label} sent: ${file.filename}.`;
  let status = null;
  if (invoice) {
    next.invoiceNet = (Number.isInteger(sheet.invoiceNet) && sheet.status === "invoiced" ? sheet.invoiceNet : 0) + invoice.net;
    next.invoiceVat = (Number.isInteger(sheet.invoiceVat) && sheet.status === "invoiced" ? sheet.invoiceVat : 0) + invoice.vat;
    next.invoiceRef = [sheet.status === "invoiced" ? sheet.invoiceRef : null, invoice.invoiceRef].filter(Boolean).join(", ") || null;
    next.status = "invoiced";
    status = "invoiced";
    const gross = next.invoiceNet + next.invoiceVat;
    text = `Invoice${invoice.invoiceRef ? ` ${invoice.invoiceRef}` : ""}: ${money(invoice.net)} net, ${money(invoice.vat)} VAT, ${money(invoice.gross)} in all.${sheet.costLimit && gross > sheet.costLimit ? ` Over the ${money(sheet.costLimit)} cost limit.` : ""}`;
    invoice.gross = gross;
    invoice.invoiceRef = next.invoiceRef;
  }
  if (certRec) text = `Certificate sent: ${certRec.reference}, issued ${cert.issued}${cert.expires ? `, expires ${cert.expires}` : ""}. Added to Compliance to confirm (${certRec.id}).`;
  addEvent(next, status, "contractor", text, { action: `upload-${kind}`, doc: doc.id });
  pushHistory(next, by, `${UPLOAD_KINDS[kind].label.toLowerCase()} uploaded`, file.filename);
  await store().put(E().collection("jobSheets"), next);
  ctx.forget("jobSheets");

  if (job) {
    let moved = { job };
    if (invoice) {
      try {
        moved = moveJob(t.reg, job, null, "invoice", invoice, by, ctx.today);
      } catch {
        moved = { job };
      }
    }
    moved.job = await noteOnJob(next, moved.job, t.reg, `${sheet.contractorName || "Contractor"}: ${text}`, by, ctx);
    await saveJob(t.reg, moved, ctx);
  }
  return { sheet: next, doc, certificate: certRec };
}

// --------------------------------------------------------------------------
// Board, record pages, calendar
// --------------------------------------------------------------------------

async function board(ctx) {
  const today = ctx.today;
  const [sheets, people, props] = await Promise.all([loadSafe(ctx, "jobSheets"), loadSafe(ctx, "contractors"), loadSafe(ctx, "properties")]);
  const names = new Map(props.map((p) => [p.id, p.name]));
  const byId = new Map(people.map((c) => [c.id, c]));
  const row = (s) => {
    const d = deriveSheet(s, ctx);
    const t = targetOf(s);
    return {
      id: s.id,
      title: s.title,
      contractor: s.contractor,
      _contractor: (byId.get(s.contractor) || {}).name || s.contractorName || s.contractor,
      property: s.property,
      _property: names.get(s.property) || null,
      job: t,
      status: s.status,
      revoked: Boolean(s.revoked),
      sentOn: s.sentOn,
      targetDate: s.targetDate || null,
      bookedFor: s.bookedFor || null,
      doneOn: s.doneOn || null,
      costLimit: s.costLimit || null,
      cost: d.cost,
      lastWord: lastWord(s),
      lastEvent: lastEvent(s),
      chase: d.chase,
      link: d.linkState,
      warnings: d._warnings || [],
    };
  };
  const columns = STATUSES.map(([status, label]) => ({
    status,
    label,
    sheets: sheets.filter((s) => s.status === status && (!s.revoked || FINISHED.includes(s.status))).map(row).sort((a, b) => Number(Boolean(b.chase)) - Number(Boolean(a.chase)) || String(a.targetDate || "9999").localeCompare(String(b.targetDate || "9999"))),
  }));
  // Recent declines only: older ones are history, kept on the sheet.
  const declined = columns.find((c) => c.status === "declined");
  declined.sheets = declined.sheets.filter((s) => core.daysBetween(String(s.lastEvent ? s.lastEvent.at : s.sentOn).slice(0, 10), today) <= 30);
  const invoiced = columns.find((c) => c.status === "invoiced");
  invoiced.sheets = invoiced.sheets.filter((s) => core.daysBetween(String(s.lastEvent ? s.lastEvent.at : s.sentOn).slice(0, 10), today) <= 60);
  const withdrawn = sheets.filter((s) => s.revoked && !FINISHED.includes(s.status)).map(row).filter((s) => core.daysBetween(String(s.lastEvent ? s.lastEvent.at : s.sentOn).slice(0, 10), today) <= 30);
  const list = people.map((c) => ({
    id: c.id,
    name: c.name,
    trades: c.trades || [],
    phone: c.phone || null,
    email: c.email || null,
    approved: Boolean(c.approved),
    rating: c.rating || null,
    insuranceExpires: c.insuranceExpires || null,
    checks: contractorChecks(c, today),
    stats: statsFor(c.id, sheets),
  })).sort((a, b) => a.name.localeCompare(b.name));
  return {
    today,
    chaseDays: CHASE_DAYS,
    columns,
    withdrawn,
    contractors: list,
    totals: {
      open: sheets.filter((s) => ACTIVE.includes(s.status) && !s.revoked).length,
      chase: sheets.filter((s) => chaseReason(s, today)).length,
      awaitingInvoice: sheets.filter((s) => s.status === "done" && !s.revoked).length,
      contractorProblems: list.filter((c) => c.checks.some((x) => x.level === "expired" || x.level === "due")).length,
    },
  };
}

// The sheets for one repair or job, and what the send form needs.
async function sheetsFor(regName, id, ctx) {
  if (!TARGETS[regName]) core.fail("Choose a repair or maintenance job.");
  const job = (await loadSafe(ctx, regName)).find((r) => r.id === id);
  if (!job) core.fail("That repair or job was not found.");
  const field = TARGETS[regName];
  const sheets = (await loadSafe(ctx, "jobSheets")).filter((s) => s[field] === id).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const people = (await loadSafe(ctx, "contractors")).sort((a, b) => Number(Boolean(b.approved)) - Number(Boolean(a.approved)) || a.name.localeCompare(b.name));
  const all = await loadSafe(ctx, "jobSheets");
  return {
    today: ctx.today,
    sheets: sheets.map((s) => ({ ...s, ...deriveSheet(s, ctx), _title: s.title, _contractor: s.contractorName })),
    contractors: people.map((c) => ({ id: c.id, name: c.name, trades: c.trades || [], email: c.email || null, approved: Boolean(c.approved), rating: c.rating || null, checks: contractorChecks(c, ctx.today), stats: statsFor(c.id, all) })),
    defaults: await jobDefaults(regName, job, ctx),
    statuses: STATUSES,
    linkDays: LINK_DAYS,
    emailReady: require("../email").isEmailConfigured(),
  };
}

async function related(regName, rec, ctx) {
  if (regName === "contractors") {
    const sheets = (await loadSafe(ctx, "jobSheets")).filter((s) => s.contractor === rec.id).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return {
      jobSheets: sheets.map((s) => ({ ...s, ...deriveSheet(s, ctx), _title: s.title })),
      checks: contractorChecks(rec, ctx.today),
      stats: statsFor(rec.id, await loadSafe(ctx, "jobSheets")),
    };
  }
  if (regName === "jobSheets") {
    return {
      events: rec.events || [],
      uploads: rec.uploads || [],
      job: targetOf(rec),
      statuses: STATUSES,
    };
  }
  return undefined;
}

async function obligations(ctx) {
  const out = [];
  for (const c of await loadSafe(ctx, "contractors")) {
    if (!c.approved) continue;
    const add = (date, what) => {
      if (!date || core.daysBetween(ctx.today, date) > 90) return;
      out.push({ date, title: `${c.name}: ${what} ${date < ctx.today ? "expired" : "expires"}`, kind: "contractors", ref: { reg: "contractors", id: c.id }, note: "Ask for the renewal before sending more work." });
    };
    add(c.insuranceExpires, "insurance");
    add(c.gasSafeExpires, "Gas Safe registration");
    add(c.electricalExpires, "electrical scheme registration");
  }
  for (const s of await loadSafe(ctx, "jobSheets")) {
    if (s.revoked || !ACTIVE.includes(s.status) || !s.targetDate) continue;
    out.push({ date: s.targetDate, title: `${s.title}: ${s.contractorName || "contractor"} target date`, kind: "contractors", ref: { reg: "jobSheets", id: s.id }, note: STATUS_LABEL[s.status] });
  }
  return out;
}

async function summary(ctx) {
  const b = await board(ctx);
  return { ...b.totals, contractors: b.contractors.length, approved: b.contractors.filter((c) => c.approved).length };
}

async function digest(ctx) {
  const s = await summary(ctx);
  const lines = [`Contractors: ${s.open} job sheets open, ${s.chase} to chase, ${s.awaitingInvoice} awaiting an invoice.`];
  if (s.contractorProblems) lines.push(`${s.contractorProblems} contractor${s.contractorProblems === 1 ? " has" : "s have"} insurance or a registration expired or due within ${INSURANCE_WARN_DAYS} days.`);
  return lines;
}

// --------------------------------------------------------------------------
// Routes
// --------------------------------------------------------------------------

const routes = {
  "GET jobsheets": async ({ ctx }) => board(ctx),

  "GET jobsheetsfor": async ({ q, ctx }) => sheetsFor(String(q.reg || ""), String(q.id || ""), ctx),

  // body: { reg, id, contractor, instructions?, access?, showTenantContact?, targetDate?, costLimit?, email?, override? }
  "POST jobsheetsend": async ({ user, body, ctx }) => sendSheet(body || {}, user, ctx),

  // body: { id, note? }
  "POST jobsheetchase": async ({ user, body, ctx }) => chaseSheet(body || {}, user, ctx),

  // body: { id, reason? }
  "POST jobsheetrevoke": async ({ user, body, ctx }) => revokeSheet(body || {}, user, ctx),
};

// Signed out: the contractor's page. Rate limited per address; each call
// opens only the sheet its token names.
const publicRoutes = {
  "GET jobsheet": async ({ req, res, q, ctx }) => {
    if (tooMany(req, "jobsheet", 60, 10 * 60 * 1000)) return refuse(res, 429, "Too many requests. Please wait a few minutes.");
    const sheet = await openSheet(q.t, res);
    if (!sheet) return undefined;
    let current = sheet;
    if (sheet.status === "sent") {
      current = JSON.parse(JSON.stringify(sheet));
      current.status = "viewed";
      addEvent(current, "viewed", "contractor", "Opened the job sheet.", { action: "viewed" });
      await store().put(E().collection("jobSheets"), current);
    }
    return publicView(current, ctx);
  },

  // body: { t, action: accept|decline|book|onsite|done|note, reason?, date?, note?, cost? }
  "POST jobsheetupdate": async ({ req, res, ctx }) => {
    if (tooMany(req, "jobsheetupdate", 30, 10 * 60 * 1000)) return refuse(res, 429, "Too many updates. Please wait a few minutes.");
    const b = bodyOf(req);
    const sheet = await openSheet(b.t, res);
    if (!sheet) return undefined;
    const next = await step(sheet, String(b.action || ""), b, ctx);
    return publicView(next, ctx);
  },

  // body: { t, kind, filename, dataBase64, net?, vat?, invoiceRef?, certType?, issued?, expires?, reference? }
  "POST jobsheetupload": async ({ req, res, ctx }) => {
    if (tooMany(req, "jobsheetupload", 20, 10 * 60 * 1000)) return refuse(res, 429, "Too many files at once. Please wait a few minutes.");
    const b = bodyOf(req);
    const sheet = await openSheet(b.t, res);
    if (!sheet) return undefined;
    const out = await upload(sheet, b, ctx);
    return publicView(out.sheet, ctx);
  },
};

module.exports = {
  area: "estate",
  registers: [contractors, jobSheets],
  routes,
  publicRoutes,
  related,
  obligations,
  summary,
  digest,
  // For tests and other modules.
  STATUSES,
  NEXT,
  LINK_DAYS,
  CHASE_DAYS,
  MAX_UPLOADS,
  UPLOAD_KINDS,
  issueToken,
  readToken,
  linkState,
  contractorChecks,
  statsFor,
  chaseReason,
  applyStep,
  checkFile,
  board,
};
