// Rent by Direct Debit through GoCardless.
//
// Two registers:
//   mandates    a tenant's Direct Debit authority, one per tenancy at a time
//   ddPayments  each rent collection asked of GoCardless, and how it went
//
// The flow:
//   1. ddsetup makes a GoCardless billing request and hosted page, and gives
//      back the link to send the tenant (optionally emailed). The tenant fills
//      in their bank details on GoCardless's page, never ours.
//   2. GoCardless tells us by webhook when the mandate is active.
//   3. ddcollect works out the rent falling due in a month for every active
//      mandate, shows it (preview), then asks GoCardless for each payment
//      (commit). One payment per tenancy and rent period, ever: the record id
//      is made from the two, claimed atomically, and is the Idempotency-Key.
//   4. The webhook moves each payment along. When GoCardless confirms the
//      money was collected we record a rent receipt, so the arrears work
//      themselves out. If it later fails or is charged back the receipt is
//      archived (arrears come back) and a note goes on the tenancy.
//
// arrearsexceptions turns arrears into an exception list: tenancies behind by
// more than a tolerance, less those with a collection on its way, each with
// the reason (no mandate, failed payment, mandate cancelled, partial).

const crypto = require("crypto");
const core = require("./core");
const P = require("./properties");
const G = require("../gocardless");
const email = require("../email");
const { tooMany } = require("../limit");
const { store } = require("../store");

const BY = "GoCardless";
const EVENTS = "gc:events";
const VAT_RATE = P.VAT_RATE;
const PERIOD_MONTHS = { monthly: 1, quarterly: 3, "half-yearly": 6, yearly: 12 };

const MANDATE_STATUSES = [
  ["pending", "Pending"],
  ["active", "Active"],
  ["cancelled", "Cancelled"],
  ["failed", "Failed"],
  ["expired", "Expired"],
];
const PAYMENT_STATUSES = [
  ["pending_submission", "Pending submission"],
  ["submitted", "Submitted"],
  ["confirmed", "Confirmed"],
  ["paid_out", "Paid out"],
  ["failed", "Failed"],
  ["cancelled", "Cancelled"],
  ["charged_back", "Charged back"],
];
const MANDATE_DEAD = ["cancelled", "failed", "expired"];
// Money asked for but not yet known to be in, or known to be in but not yet
// recorded as a receipt. Such a tenancy is not an arrears exception yet.
const IN_FLIGHT = ["pending_submission", "submitted"];
const PAYMENT_BAD = ["failed", "cancelled", "charged_back"];
// Where GoCardless should send events. A function of its own with the body
// parser off (api/gocardless-webhook.js), because the signature is over the
// exact bytes; POST /api/estate?r=gcwebhook does the same where the raw body
// reaches the router.
const WEBHOOK_PATH = "/api/gocardless-webhook/";
const PAYMENT_RANK = { pending_submission: 0, submitted: 1, confirmed: 2, paid_out: 3 };

function gbp(pence) {
  const p = Number(pence) || 0;
  return (p < 0 ? "-£" : "£") + (Math.abs(p) / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function registers() {
  return require("./index"); // lazy: index.js requires this file
}

// GoCardless errors shown to the person as a 400 with GoCardless's words.
function gcFail(err) {
  if (err instanceof G.GoCardlessError) core.fail(err.message);
  throw err;
}

// --------------------------------------------------------------------------
// Registers
// --------------------------------------------------------------------------

const mandates = {
  name: "mandates",
  tab: false, // reached from the Direct Debit page
  label: "Direct Debit mandates",
  singular: "Mandate",
  prefix: "DM",
  help: "A tenant's Direct Debit authority through GoCardless. Set up from the tenancy; GoCardless reports each change.",
  columns: ["tenancy", "status", "customerEmail", "created", "nextCollection"],
  title: (r) => `Direct Debit, ${r.tenantName || r.tenancy}`,
  fields: [
    { key: "tenancy", label: "Tenancy", type: "ref", ref: "tenancies", required: true },
    { key: "tenantName", label: "Tenant", type: "text" },
    { key: "status", label: "Status", type: "select", options: MANDATE_STATUSES, required: true },
    { key: "mandateId", label: "GoCardless mandate", type: "text", max: 40 },
    { key: "customerEmail", label: "Tenant email", type: "email" },
    { key: "created", label: "Set up started", type: "date" },
    { key: "nextCollection", label: "Next collection", type: "date" },
    { key: "nextPossibleChargeDate", label: "Earliest charge date", type: "date", help: "From GoCardless. A payment cannot be taken before it." },
    { key: "billingRequestId", label: "GoCardless billing request", type: "text", max: 40 },
    { key: "customerId", label: "GoCardless customer", type: "text", max: 40 },
    { key: "authorisationUrl", label: "Set-up link", type: "url", max: 500 },
    { key: "lastEvent", label: "Last GoCardless event", type: "text" },
  ],
  derive: (r) => ({ _flag: r.status === "active" ? undefined : (MANDATE_STATUSES.find((s) => s[0] === r.status) || [0, r.status])[1] }),
};

const ddPayments = {
  name: "ddPayments",
  tab: false,
  label: "Direct Debit payments",
  singular: "Direct Debit payment",
  prefix: "DP",
  help: "Rent collected by Direct Debit. A confirmed payment becomes a rent receipt; a failed one is reversed.",
  columns: ["tenancy", "periodDate", "amount", "chargeDate", "status"],
  title: (r) => `${gbp(r.amount)} for ${r.periodDate || r.chargeDate}`,
  fields: [
    { key: "tenancy", label: "Tenancy", type: "ref", ref: "tenancies", required: true },
    { key: "mandate", label: "Mandate", type: "ref", ref: "mandates", required: true },
    { key: "periodDate", label: "Rent period", type: "date", required: true, help: "The rent date this payment covers." },
    { key: "amount", label: "Amount", type: "money", required: true, help: "Including VAT where the rent carries VAT." },
    { key: "rentAmount", label: "Rent part", type: "money", help: "What is recorded as rent received. The rest is VAT." },
    { key: "chargeDate", label: "Charge date", type: "date" },
    { key: "status", label: "Status", type: "select", options: PAYMENT_STATUSES, required: true },
    { key: "gcPaymentId", label: "GoCardless payment", type: "text", max: 40 },
    { key: "rentReceipt", label: "Rent receipt", type: "ref", ref: "rentReceipts" },
    { key: "failureReason", label: "Why it failed", type: "text" },
    { key: "run", label: "Collection run", type: "text", max: 20 },
  ],
  derive: (r) => ({ _flag: PAYMENT_BAD.includes(r.status) ? (PAYMENT_STATUSES.find((s) => s[0] === r.status) || [0, r.status])[1] : undefined }),
};

const REG = { mandates, ddPayments };

// Saves a record changed by core.update or addNote only if something
// changed. Compared whole, not by updatedAt: two changes in the same
// millisecond (events in one delivery) share a timestamp.
async function save(reg, before, after, ctx) {
  if (before && JSON.stringify(after) === JSON.stringify(before)) return after;
  await store.put(`reg:${reg.name}`, after);
  if (ctx) ctx.forget(reg.name);
  return after;
}

// --------------------------------------------------------------------------
// Rent due in a month
// --------------------------------------------------------------------------

// Rent periods of tenancy t whose date falls in month "YYYY-MM", with the
// amount for each. Follows properties.rentDetail exactly: periods counted
// from the start date (or 1 January), a year's rent split so the periods add
// up to it at the rent in force on each date, nothing once rent stops.
function periodsInMonth(t, month) {
  if (!Number(t.rent) || !/^\d{4}-\d{2}$/.test(month)) return [];
  const months = PERIOD_MONTHS[t.rentFrequency] || 1;
  const perYear = 12 / months;
  const from = `${month}-01`;
  const to = core.addMonthsExact(from, 1);
  const anchor = t.startDate || `${month.slice(0, 4)}-01-01`;
  const diff = (Number(month.slice(0, 4)) - Number(anchor.slice(0, 4))) * 12 + (Number(month.slice(5, 7)) - Number(anchor.slice(5, 7)));
  const stops = P.rentEnds(t);
  const out = [];
  for (let n = Math.max(0, Math.floor(diff / months) - 1); ; n++) {
    const year = Math.floor(n / perYear);
    const k = n % perYear;
    const d = core.addMonthsExact(core.addMonthsExact(anchor, 12 * year), k * months);
    if (d >= to) break;
    if (stops && d >= stops) break;
    const rent = P.rentOn(t, d);
    if (d >= from) out.push({ date: d, amount: Math.floor((rent * (k + 1)) / perYear) - Math.floor((rent * k) / perYear) });
  }
  return out;
}

function withVat(t, amount) {
  return t.vatOnRent ? amount + Math.round(amount * VAT_RATE) : amount;
}

// One payment per tenancy and period: this is its record id and its
// GoCardless Idempotency-Key.
function paymentId(tenancyId, periodDate) {
  return `DP-${tenancyId}-${periodDate}`;
}

function nextMonth(today) {
  return core.addMonthsExact(`${today.slice(0, 7)}-01`, 1).slice(0, 7);
}

// The mandate a tenancy collects on: its active one, if any.
function activeMandate(list, tenancyId) {
  return list.find((m) => !m.archived && m.tenancy === tenancyId && m.status === "active" && m.mandateId) || null;
}

async function loadAll(ctx) {
  const [tens, props, mands, pays, receipts] = await Promise.all([
    ctx.load("tenancies"),
    ctx.load("properties"),
    ctx.load("mandates"),
    ctx.load("ddPayments"),
    ctx.load("rentReceipts"),
  ]);
  return { tens, props, mands, pays, receipts, names: new Map(props.map((p) => [p.id, p.name])) };
}

// What a collection run for `month` would do. Each row is "collect" or
// "skip" with the reason. The key is a fingerprint of what would be
// collected, so the commit takes exactly what was previewed.
async function planRun(ctx, month) {
  if (!/^\d{4}-\d{2}$/.test(String(month || ""))) core.fail("Choose a month, YYYY-MM.");
  const d = await loadAll(ctx);
  const payIds = new Map(d.pays.map((p) => [p.id, p]));
  const rows = [];
  for (const t of d.tens) {
    if (!P.isLive(t, ctx.today) || !(Number(t.rent) > 0) || t.tenancyType === "family-use") continue;
    const mandate = activeMandate(d.mands, t.id);
    const anyMandate = d.mands.some((m) => !m.archived && m.tenancy === t.id);
    if (!mandate && !anyMandate) continue; // not on Direct Debit: the exceptions list covers these
    const pos = P.rentPosition(t, d.receipts, ctx.today);
    for (const period of periodsInMonth(t, month)) {
      const id = paymentId(t.id, period.date);
      const row = {
        id,
        tenancy: t.id,
        tenant: t.tenant,
        propertyName: d.names.get(t.property) || t.property,
        periodDate: period.date,
        rentAmount: period.amount,
        amount: withVat(t, period.amount),
        vat: withVat(t, period.amount) - period.amount,
        mandate: mandate ? mandate.id : null,
        chargeDate: null,
        action: "collect",
        reason: null,
        warnings: [],
      };
      const existing = payIds.get(id);
      if (existing) {
        row.action = "skip";
        row.reason = `Already asked for (${existing.status.replace(/_/g, " ")}).`;
      } else if (!mandate) {
        const m = d.mands.filter((x) => x.tenancy === t.id && !x.archived).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
        row.action = "skip";
        row.reason = `Mandate ${m.status}.`;
      } else if (pos.credit >= row.rentAmount) {
        row.action = "skip";
        row.reason = `In credit by ${gbp(pos.credit)}. Check before collecting.`;
      }
      if (mandate) {
        // Never before the period date, nor before GoCardless can take it.
        const earliest = mandate.nextPossibleChargeDate && mandate.nextPossibleChargeDate > ctx.today ? mandate.nextPossibleChargeDate : ctx.today;
        row.chargeDate = period.date > earliest ? period.date : earliest;
        if (row.chargeDate > period.date) row.warnings.push(`Rent is due ${period.date}; the earliest GoCardless can collect is ${row.chargeDate}.`);
      }
      if (!t.rentTrackedFrom) row.warnings.push("Receipts are not tracked on this tenancy (no \"Receipts recorded from\" date), so arrears will not show.");
      if (t.status === "holding-over") row.warnings.push("Holding over. Taking rent can affect the right to end the tenancy. Check before collecting if you want the property back.");
      if (row.vat) row.warnings.push(`Includes VAT of ${gbp(row.vat)}. The rent receipt records ${gbp(row.rentAmount)}.`);
      rows.push(row);
    }
  }
  rows.sort((a, b) => a.propertyName.localeCompare(b.propertyName, "en", { numeric: true }) || a.periodDate.localeCompare(b.periodDate));
  const collect = rows.filter((r) => r.action === "collect");
  const key = crypto.createHash("sha256").update(JSON.stringify(collect.map((r) => [r.id, r.amount, r.chargeDate, r.mandate]))).digest("hex").slice(0, 16);
  return {
    month,
    today: ctx.today,
    rows,
    key,
    totals: { collect: collect.length, amount: collect.reduce((s, r) => s + r.amount, 0), rent: collect.reduce((s, r) => s + r.rentAmount, 0), skipped: rows.length - collect.length },
  };
}

// Ask GoCardless for each payment in the plan. A payment record is claimed
// first (store.insert is atomic), so two runs at once cannot both collect.
// If GoCardless refuses, the claim is released so the next run tries again
// with the same Idempotency-Key, which GoCardless honours.
async function commitRun(ctx, month, key, by) {
  if (!G.isConfigured()) core.fail("GoCardless is not set up.");
  const plan = await planRun(ctx, month);
  if (!key || key !== plan.key) core.fail("The collection has changed since the preview. Preview it again.");
  const E = registers();
  const mandsById = new Map((await ctx.load("mandates")).map((m) => [m.id, m]));
  const run = `${month}`;
  const made = [];
  const errors = [];
  for (const row of plan.rows.filter((r) => r.action === "collect")) {
    const rec = core.create(ddPayments, {
      tenancy: row.tenancy, mandate: row.mandate, periodDate: row.periodDate, amount: row.amount, rentAmount: row.rentAmount,
      chargeDate: row.chargeDate, status: "pending_submission", run,
    }, { id: row.id, by, ctx });
    if (!(await store.insert(E.collection("ddPayments"), rec))) continue; // another run got there first
    const mandate = mandsById.get(row.mandate);
    try {
      const pay = await G.createPayment({
        amount: row.amount,
        chargeDate: row.chargeDate,
        mandateId: mandate.mandateId,
        description: `Rent ${row.periodDate}`,
        metadata: { tenancy: row.tenancy, period: row.periodDate },
      }, row.id);
      const next = core.update(ddPayments, rec, { gcPaymentId: pay.id, status: statusOf(pay.status) || "pending_submission", chargeDate: pay.charge_date || row.chargeDate }, by);
      await store.put(E.collection("ddPayments"), next);
      made.push(next);
    } catch (err) {
      await store.remove(E.collection("ddPayments"), rec.id);
      errors.push({ id: row.id, tenant: row.tenant, error: err instanceof G.GoCardlessError ? err.message : "Could not reach GoCardless." });
      if (!(err instanceof G.GoCardlessError)) console.error("GoCardless payment failed", row.id, err.message);
    }
  }
  ctx.forget("ddPayments");
  // Each mandate's next collection, for the mandate list.
  for (const p of made) {
    const m = mandsById.get(p.mandate);
    if (m && (!m.nextCollection || m.nextCollection < ctx.today || p.chargeDate < m.nextCollection)) {
      const next = core.update(mandates, m, { nextCollection: p.chargeDate }, by);
      mandsById.set(m.id, await save(mandates, m, next));
    }
  }
  ctx.forget("mandates");
  return { month, created: made.length, amount: made.reduce((s, p) => s + p.amount, 0), errors };
}

function statusOf(gcStatus) {
  if (gcStatus === "customer_approval_denied") return "failed";
  if (gcStatus === "pending_customer_approval") return "pending_submission";
  return PAYMENT_STATUSES.some((s) => s[0] === gcStatus) ? gcStatus : null;
}

// --------------------------------------------------------------------------
// Set up a mandate
// --------------------------------------------------------------------------

function splitName(name) {
  const parts = String(name || "").replace(/\(.*?\)/g, "").split(/\s+(?:and|&)\s+|,/)[0].trim().split(/\s+/).filter(Boolean);
  const clean = parts.filter((p) => !/^(mr|mrs|ms|miss|dr)\.?$/i.test(p));
  if (clean.length < 2) return {};
  return { givenName: clean[0], familyName: clean[clean.length - 1] };
}

function setupEmail(t, url) {
  return {
    subject: "Paying your rent by Direct Debit",
    text: [
      `Dear ${t.tenant},`,
      "",
      "You can now pay your rent to Witherslack Hall Estate by Direct Debit. Please use the link below to set it up. It takes a few minutes and your bank details go to GoCardless, who collect for us, not to the estate.",
      "",
      url,
      "",
      "We will always tell you the amount and date before each collection, and you are covered by the Direct Debit Guarantee.",
      "",
      "If you have any questions, reply to this email.",
      "",
      "Witherslack Hall Estate",
    ].join("\n"),
  };
}

async function setup(ctx, body, by) {
  if (!G.isConfigured()) core.fail("GoCardless is not set up.");
  const E = registers();
  const t = (await ctx.load("tenancies")).find((x) => x.id === String(body.tenancy || ""));
  if (!t) core.fail("Tenancy not found.");
  if (!P.isLive(t, ctx.today)) core.fail("This tenancy has ended.");
  if (!(Number(t.rent) > 0)) core.fail("This tenancy has no rent to collect.");
  const mine = (await ctx.load("mandates")).filter((m) => m.tenancy === t.id && !m.archived);
  if (mine.some((m) => m.status === "active")) core.fail("This tenancy already has an active Direct Debit.");
  const to = core.cleanValue({ key: "email", label: "Tenant email", type: "email" }, body.email || t.tenantEmail || null);

  let rec = mine.find((m) => m.status === "pending" && !m.mandateId) || null;
  let flow;
  let br;
  try {
    // A fresh key each time: an earlier link may have expired.
    const key = `${t.id}-${crypto.randomBytes(6).toString("hex")}`;
    br = await G.createBillingRequest({ metadata: { tenancy: t.id } }, `br-${key}`);
    flow = await G.createBillingRequestFlow({ billingRequestId: br.id, email: to, ...splitName(t.tenant) }, `flow-${key}`);
  } catch (err) {
    gcFail(err);
  }
  const fields = {
    tenancy: t.id, tenantName: t.tenant, status: "pending", customerEmail: to, created: ctx.today,
    billingRequestId: br.id, authorisationUrl: flow.authorisation_url, lastEvent: "Set-up link made",
  };
  if (rec) rec = await save(mandates, rec, core.update(mandates, rec, fields, by));
  else {
    rec = core.create(mandates, fields, { by, ctx });
    await store.put(E.collection("mandates"), rec);
  }
  ctx.forget("mandates");

  let emailed = false;
  let emailNote = null;
  if (body.send === true) {
    if (!email.isEmailConfigured()) emailNote = "Email is not set up on this server, so the link was not sent. Copy it to the tenant yourself.";
    else if (!to) emailNote = "There is no email address for the tenant, so the link was not sent.";
    else {
      const m = setupEmail(t, flow.authorisation_url);
      await email.sendEmail({ to, from: process.env.ESTATE_FROM_EMAIL || process.env.RESEND_FROM_EMAIL || undefined, subject: m.subject, text: m.text });
      emailed = true;
      const withNote = core.addNote(rec, `Direct Debit set-up link emailed to ${to}.`, by);
      rec = await save(mandates, rec, withNote);
    }
  }
  return { mandate: rec, url: flow.authorisation_url, emailed, emailNote };
}

// Ask GoCardless for a mandate's state, for when a webhook was missed.
async function refreshMandate(ctx, id, by) {
  if (!G.isConfigured()) core.fail("GoCardless is not set up.");
  const rec = await store.get("reg:mandates", String(id || ""));
  if (!rec) core.fail("Mandate not found.");
  if (!rec.mandateId) return { mandate: rec, note: "The tenant has not finished setting it up yet." };
  let m;
  try {
    m = await G.getMandate(rec.mandateId);
  } catch (err) {
    gcFail(err);
  }
  const status = mandateStatusOf(m.status);
  const next = core.update(mandates, rec, { status: status || rec.status, nextPossibleChargeDate: m.next_possible_charge_date || null }, by);
  return { mandate: await save(mandates, rec, next, ctx) };
}

function mandateStatusOf(gc) {
  if (["pending_customer_approval", "pending_submission", "submitted", "suspended_by_payer", "blocked"].includes(gc)) return "pending";
  if (gc === "consumed") return "cancelled";
  return MANDATE_STATUSES.some((s) => s[0] === gc) ? gc : null;
}

async function paymentAction(ctx, id, action, by) {
  if (!G.isConfigured()) core.fail("GoCardless is not set up.");
  const rec = await store.get("reg:ddPayments", String(id || ""));
  if (!rec) core.fail("Payment not found.");
  if (!rec.gcPaymentId) core.fail("This payment was never sent to GoCardless.");
  if (action === "cancel" && rec.status !== "pending_submission") core.fail("Only a payment not yet submitted to the bank can be cancelled.");
  if (action === "retry" && rec.status !== "failed") core.fail("Only a failed payment can be retried.");
  let pay;
  try {
    pay = action === "cancel" ? await G.cancelPayment(rec.gcPaymentId) : await G.retryPayment(rec.gcPaymentId);
  } catch (err) {
    gcFail(err);
  }
  const next = core.update(ddPayments, rec, { status: statusOf(pay.status) || rec.status, chargeDate: pay.charge_date || rec.chargeDate, failureReason: action === "retry" ? null : rec.failureReason }, by);
  return { payment: await save(ddPayments, rec, next, ctx) };
}

// --------------------------------------------------------------------------
// Webhook
// --------------------------------------------------------------------------

function readRaw(req) {
  if (typeof req.rawBody === "string") return Promise.resolve(req.rawBody);
  if (Buffer.isBuffer(req.rawBody)) return Promise.resolve(req.rawBody.toString("utf8"));
  if (Buffer.isBuffer(req.body)) return Promise.resolve(req.body.toString("utf8"));
  if (typeof req.body === "string") return Promise.resolve(req.body);
  // A parsed body cannot be checked: the signature is over the exact bytes.
  if (req.readableEnded || (req.body && typeof req.body === "object") || typeof req.on !== "function") return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      data += c;
      if (data.length > 1e6) reject(new Error("Body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

async function findBy(regName, key, value) {
  if (!value) return null;
  return (await store.list(`reg:${regName}`)).find((r) => r[key] === value) || null;
}

async function tenancyNote(tenancyId, text) {
  const t = await store.get("reg:tenancies", tenancyId);
  if (!t) return;
  await store.put("reg:tenancies", core.addNote(t, text, BY));
}

// The rent receipt for a confirmed payment. Its id comes from the GoCardless
// payment, so it is made once however many events arrive.
async function receiptFor(pay, ctx) {
  const E = registers();
  const reg = E.REGISTERS.rentReceipts;
  const id = `RR-${pay.gcPaymentId}`;
  const existing = await store.get(E.collection("rentReceipts"), id);
  if (existing) {
    if (existing.archived) await store.put(E.collection("rentReceipts"), core.setArchived(existing, false, BY));
    return id;
  }
  const methods = (reg.fields.find((f) => f.key === "method") || { options: [] }).options.map((o) => (Array.isArray(o) ? o[0] : o));
  const vat = pay.amount - (pay.rentAmount || pay.amount);
  const rec = core.create(reg, {
    tenancy: pay.tenancy,
    date: pay.chargeDate || ctx.today,
    amount: pay.rentAmount || pay.amount,
    method: methods.includes("direct-debit") ? "direct-debit" : "other",
    reference: `Direct Debit ${pay.gcPaymentId}${vat > 0 ? `, ${gbp(pay.amount)} incl VAT ${gbp(vat)}` : ""}`,
  }, { id, by: BY, ctx });
  await store.insert(E.collection("rentReceipts"), rec);
  return id;
}

async function reverseReceipt(pay, why) {
  if (!pay.rentReceipt) return false;
  const r = await store.get("reg:rentReceipts", pay.rentReceipt);
  if (!r || r.archived) return false;
  const withNote = core.addNote(r, `Reversed: Direct Debit ${why}.`, BY);
  await store.put("reg:rentReceipts", core.setArchived(withNote, true, BY));
  return true;
}

const PAYMENT_ACTIONS = {
  submitted: "submitted",
  confirmed: "confirmed",
  paid_out: "paid_out",
  failed: "failed",
  cancelled: "cancelled",
  charged_back: "charged_back",
  customer_approval_denied: "failed",
  resubmission_requested: "pending_submission",
  chargeback_cancelled: "paid_out",
  late_failure_settled: "failed",
};

async function paymentEvent(ev, ctx) {
  const to = PAYMENT_ACTIONS[ev.action];
  const gcId = ev.links && ev.links.payment;
  if (!to || !gcId) return "ignored";
  let pay = await findBy("ddPayments", "gcPaymentId", gcId);
  if (!pay) return "unknown payment";
  const was = pay.status;
  const bad = PAYMENT_BAD.includes(to);
  // Events can arrive out of order: never move a good payment backwards,
  // except a resubmission or a cancelled chargeback, which really do.
  const forced = ["resubmission_requested", "chargeback_cancelled"].includes(ev.action);
  if (!bad && !forced && PAYMENT_RANK[to] !== undefined && PAYMENT_RANK[was] !== undefined && PAYMENT_RANK[to] < PAYMENT_RANK[was]) return "older event";
  if (!bad && !forced && PAYMENT_BAD.includes(was)) return "older event";
  const cause = (ev.details && (ev.details.description || ev.details.cause)) || null;
  const patch = { status: to };
  if (bad) patch.failureReason = String(cause || to.replace(/_/g, " ")).slice(0, 300);
  if (to === "confirmed" || to === "paid_out") {
    patch.rentReceipt = await receiptFor(pay, ctx);
  }
  pay = await save(ddPayments, pay, core.update(ddPayments, pay, patch, BY));
  if (bad) {
    const reversed = await reverseReceipt(pay, to.replace(/_/g, " "));
    const t = await store.get("reg:tenancies", pay.tenancy);
    if (to !== "cancelled" || reversed) {
      await tenancyNote(pay.tenancy, `Direct Debit of ${gbp(pay.amount)} for rent due ${pay.periodDate} ${to.replace(/_/g, " ")}${cause ? `: ${cause}` : ""}.${reversed ? " The rent receipt has been reversed, so it shows as arrears." : ""} Contact the tenant${t && t.tenantPhone ? ` (${t.tenantPhone})` : ""}.`);
    }
  }
  return to;
}

const MANDATE_ACTIONS = {
  created: "pending",
  customer_approval_granted: "pending",
  submitted: "pending",
  active: "active",
  reinstated: "active",
  cancelled: "cancelled",
  failed: "failed",
  expired: "expired",
  consumed: "cancelled",
  blocked: "failed",
};

async function mandateFor(gcMandateId, ev) {
  let rec = await findBy("mandates", "mandateId", gcMandateId);
  if (rec) return rec;
  // Not linked yet (the billing request event may come later): find the
  // tenancy from the mandate's metadata and link the pending record.
  let tenancy = ev.resource_metadata && ev.resource_metadata.tenancy;
  if (!tenancy && G.isConfigured()) {
    try {
      const m = await G.getMandate(gcMandateId);
      tenancy = m && m.metadata && m.metadata.tenancy;
    } catch (err) {
      console.error("GoCardless mandate lookup failed", err.message);
    }
  }
  if (!tenancy) return null;
  rec = (await store.list("reg:mandates")).find((m) => m.tenancy === tenancy && !m.mandateId && m.status === "pending" && !m.archived);
  if (!rec) return null;
  return save(mandates, rec, core.update(mandates, rec, { mandateId: gcMandateId }, BY));
}

async function mandateEvent(ev) {
  const gcId = ev.links && ev.links.mandate;
  if (!gcId) return "ignored";
  let rec = await mandateFor(gcId, ev);
  if (!rec) return "unknown mandate";
  if (ev.action === "replaced" && ev.links.new_mandate) {
    await save(mandates, rec, core.update(mandates, rec, { mandateId: ev.links.new_mandate, lastEvent: `Replaced by ${ev.links.new_mandate}` }, BY));
    return "replaced";
  }
  const to = MANDATE_ACTIONS[ev.action];
  if (!to) return "ignored";
  // A late "created" or "submitted" must not undo "active" or "cancelled".
  if (to === "pending" && rec.status !== "pending") return "older event";
  if (to === "active" && MANDATE_DEAD.includes(rec.status) && ev.action !== "reinstated") return "older event";
  const cause = (ev.details && (ev.details.description || ev.details.cause)) || ev.action;
  rec = await save(mandates, rec, core.update(mandates, rec, { status: to, lastEvent: String(cause).slice(0, 300) }, BY));
  if (MANDATE_DEAD.includes(to)) {
    await tenancyNote(rec.tenancy, `Direct Debit mandate ${to}${cause && cause !== ev.action ? `: ${cause}` : ""}. Rent will not be collected until a new one is set up.`);
  }
  return to;
}

async function billingRequestEvent(ev) {
  if (ev.action !== "fulfilled") return "ignored";
  const links = ev.links || {};
  const rec = await findBy("mandates", "billingRequestId", links.billing_request);
  if (!rec) return "unknown billing request";
  const patch = { lastEvent: "Tenant completed set-up" };
  if (links.mandate_request_mandate && !rec.mandateId) patch.mandateId = links.mandate_request_mandate;
  if (links.customer) patch.customerId = links.customer;
  await save(mandates, rec, core.update(mandates, rec, patch, BY));
  return "fulfilled";
}

// Each event once: its id is claimed (atomically) before it is acted on. If
// acting on it fails the claim is let go, so GoCardless's retry gets another go.
async function processEvent(ev, ctx) {
  if (!ev || typeof ev.id !== "string" || !ev.id) return "ignored";
  const claimed = await store.insert(EVENTS, { id: ev.id, at: new Date().toISOString(), type: `${ev.resource_type}.${ev.action}` });
  if (!claimed) return "seen";
  try {
    if (ev.resource_type === "payments") return await paymentEvent(ev, ctx);
    if (ev.resource_type === "mandates") return await mandateEvent(ev);
    if (ev.resource_type === "billing_requests") return await billingRequestEvent(ev);
    return "ignored";
  } catch (err) {
    await store.remove(EVENTS, ev.id);
    throw err;
  }
}

// POST /api/estate?r=gcwebhook (public). GoCardless asks for 498 when the
// signature is wrong, and retries anything that is not 2xx.
async function webhook({ req, res, ctx }) {
  if (tooMany(req, "gcwebhook", 120, 60 * 1000)) return void res.status(429).json({ error: "Too many requests." });
  if (!G.config().webhookSecret) return void res.status(503).json({ error: "GoCardless webhooks are not set up." });
  const raw = await readRaw(req);
  const sig = req.headers["webhook-signature"];
  if (raw === null || !G.verifySignature(raw, sig)) return void res.status(498).json({ error: "Invalid signature." });
  let events;
  try {
    events = JSON.parse(raw).events;
  } catch {
    return void res.status(400).json({ error: "Invalid body." });
  }
  if (!Array.isArray(events)) return void res.status(400).json({ error: "No events." });
  const results = {};
  for (const ev of events.slice(0, 500)) {
    const out = await processEvent(ev, ctx);
    results[out] = (results[out] || 0) + 1;
  }
  return { received: events.length, results };
}

// --------------------------------------------------------------------------
// Arrears exceptions
// --------------------------------------------------------------------------

const REASONS = {
  "failed-payment": "Direct Debit failed",
  "mandate-cancelled": "Mandate cancelled",
  "mandate-pending": "Mandate not active yet",
  "no-mandate": "No Direct Debit",
  partial: "Part paid",
  "not-collected": "Mandate active, not collected",
  "former-tenant": "Former tenant",
};

// Tenancies behind by more than `tolerance` pence, less those with a
// collection on its way that covers the shortfall.
async function arrearsExceptions(ctx, tolerance = 500) {
  const d = await loadAll(ctx);
  const rows = [];
  let inFlightExcluded = 0;
  let untracked = 0;
  for (const t of d.tens) {
    if (t.archived || t.tenancyType === "family-use" || !(Number(t.rent) > 0)) continue;
    const live = P.isLive(t, ctx.today);
    if (!t.rentTrackedFrom) {
      if (live) untracked++;
      continue;
    }
    const pos = P.rentPosition(t, d.receipts, ctx.today);
    if (pos.arrears <= tolerance) continue;
    const pays = d.pays.filter((p) => p.tenancy === t.id && !p.archived).sort((a, b) => String(b.periodDate).localeCompare(String(a.periodDate)) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
    // Collected but not yet confirmed, or confirmed and the receipt not yet
    // counted (dated in the future): money on its way.
    const inFlight = pays.filter((p) => IN_FLIGHT.includes(p.status) || (["confirmed", "paid_out"].includes(p.status) && !p.rentReceipt)).reduce((s, p) => s + (p.rentAmount || p.amount), 0);
    if (inFlight && pos.arrears - inFlight <= tolerance) {
      inFlightExcluded++;
      continue;
    }
    const mands = d.mands.filter((m) => m.tenancy === t.id && !m.archived).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const active = mands.find((m) => m.status === "active");
    const latest = pays[0];
    let reason;
    if (!live) reason = "former-tenant";
    else if (latest && PAYMENT_BAD.includes(latest.status) && latest.status !== "cancelled") reason = "failed-payment";
    else if (!mands.length) reason = "no-mandate";
    else if (!active && MANDATE_DEAD.includes(mands[0].status)) reason = "mandate-cancelled";
    else if (!active) reason = "mandate-pending";
    else if (pos.receivedToDate > 0) reason = "partial";
    else reason = "not-collected";
    rows.push({
      tenancy: t.id,
      tenant: t.tenant,
      property: t.property,
      propertyName: d.names.get(t.property) || t.property,
      arrears: pos.arrears,
      arrearsSince: pos.arrearsSince,
      daysOverdue: pos.arrearsSince ? core.daysBetween(pos.arrearsSince, ctx.today) : 0,
      broughtForward: pos.broughtForward,
      due: pos.rentDueToDate,
      received: pos.receivedToDate,
      inFlight,
      reason,
      reasonLabel: REASONS[reason],
      mandateStatus: mands[0] ? mands[0].status : null,
      failure: latest && PAYMENT_BAD.includes(latest.status) ? latest.failureReason || latest.status : null,
    });
  }
  rows.sort((a, b) => b.arrears - a.arrears);
  return {
    today: ctx.today,
    tolerance,
    rows,
    total: rows.reduce((s, r) => s + r.arrears, 0),
    inFlightExcluded,
    untracked,
    reasons: REASONS,
  };
}

// --------------------------------------------------------------------------
// Status
// --------------------------------------------------------------------------

async function status(ctx, tenancyId) {
  const c = G.config();
  const d = await loadAll(ctx);
  const tName = new Map(d.tens.map((t) => [t.id, t]));
  const decorate = (r) => {
    const t = tName.get(r.tenancy);
    return { ...r, _tenant: t ? t.tenant : r.tenancy, _propertyName: t ? d.names.get(t.property) || t.property : null };
  };
  let mands = d.mands.filter((m) => !m.archived);
  let pays = d.pays.filter((p) => !p.archived);
  if (tenancyId) {
    mands = mands.filter((m) => m.tenancy === tenancyId);
    pays = pays.filter((p) => p.tenancy === tenancyId);
  }
  const since = core.addMonthsExact(ctx.today, -3);
  const count = (list, k) => list.reduce((o, r) => ((o[r[k]] = (o[r[k]] || 0) + 1), o), {});
  const onDd = new Set(mands.filter((m) => m.status === "active" || m.status === "pending").map((m) => m.tenancy));
  const without = tenancyId ? [] : d.tens
    .filter((t) => P.isLive(t, ctx.today) && Number(t.rent) > 0 && t.tenancyType !== "family-use" && !onDd.has(t.id))
    .map((t) => ({ id: t.id, tenant: t.tenant, propertyName: d.names.get(t.property) || t.property, rent: t.rent, rentFrequency: t.rentFrequency || "monthly", tenantEmail: t.tenantEmail || null }))
    .sort((a, b) => a.propertyName.localeCompare(b.propertyName, "en", { numeric: true }));
  return {
    configured: G.isConfigured(),
    env: c.env,
    webhookReady: Boolean(c.webhookSecret),
    webhookPath: WEBHOOK_PATH,
    emailReady: email.isEmailConfigured(),
    today: ctx.today,
    nextMonth: nextMonth(ctx.today),
    mandates: mands.map(decorate).sort((a, b) => String(a._propertyName).localeCompare(String(b._propertyName), "en", { numeric: true })),
    mandateCounts: count(mands, "status"),
    payments: pays.map(decorate).sort((a, b) => String(b.chargeDate || "").localeCompare(String(a.chargeDate || ""))).slice(0, tenancyId ? 24 : 200),
    paymentCounts: count(pays, "status"),
    inFlight: pays.filter((p) => IN_FLIGHT.includes(p.status)).reduce((s, p) => s + p.amount, 0),
    failures: pays.filter((p) => PAYMENT_BAD.includes(p.status) && p.status !== "cancelled" && String(p.chargeDate || p.updatedAt) >= since).map(decorate),
    withoutMandate: without,
  };
}

async function summary(ctx) {
  const [mands, pays] = await Promise.all([ctx.load("mandates"), ctx.load("ddPayments")]);
  const since = core.addMonthsExact(ctx.today, -1);
  return {
    configured: G.isConfigured(),
    active: mands.filter((m) => !m.archived && m.status === "active").length,
    pending: mands.filter((m) => !m.archived && m.status === "pending").length,
    inFlight: pays.filter((p) => !p.archived && IN_FLIGHT.includes(p.status)).reduce((s, p) => s + p.amount, 0),
    failedLastMonth: pays.filter((p) => !p.archived && ["failed", "charged_back"].includes(p.status) && String(p.chargeDate || "") >= since).length,
  };
}

async function digest(ctx) {
  const s = await summary(ctx);
  if (!s.configured && !s.active) return [];
  const lines = [`Direct Debit: ${s.active} active mandates, ${s.pending} waiting for the tenant, ${gbp(s.inFlight)} on its way.`];
  if (s.failedLastMonth) lines.push(`Direct Debit: ${s.failedLastMonth} payments failed or charged back in the last month. See Direct Debit.`);
  return lines;
}

async function related(regName, rec, ctx) {
  if (regName === "mandates") {
    const payments = (await ctx.load("ddPayments")).filter((p) => p.mandate === rec.id && !p.archived).map((p) => ({ ...p, _title: ddPayments.title(p) })).sort((a, b) => String(b.periodDate).localeCompare(String(a.periodDate)));
    return { ddPayments: payments };
  }
  return undefined;
}

const routes = {
  "GET ddstatus": async ({ q, ctx }) => status(ctx, q.tenancy ? String(q.tenancy) : null),

  // body: { tenancy, email?, send?: true }
  "POST ddsetup": async ({ body, ctx, user }) => setup(ctx, body, user.email),

  // body: { month: "YYYY-MM" } to preview; add commit: true and the preview's key to collect.
  "POST ddcollect": async ({ body, ctx, user }) => {
    const month = String(body.month || nextMonth(ctx.today));
    if (body.commit !== true) return { preview: true, ...(await planRun(ctx, month)), configured: G.isConfigured() };
    return commitRun(ctx, month, String(body.key || ""), user.email);
  },

  "POST ddrefresh": async ({ body, ctx, user }) => refreshMandate(ctx, body.mandate, user.email),
  "POST ddcancel": async ({ body, ctx, user }) => paymentAction(ctx, body.payment, "cancel", user.email),
  "POST ddretry": async ({ body, ctx, user }) => paymentAction(ctx, body.payment, "retry", user.email),

  // ?tolerance=500 (pence)
  "GET arrearsexceptions": async ({ q, ctx }) => {
    const tol = q.tolerance === undefined || q.tolerance === "" ? 500 : Number(q.tolerance);
    if (!Number.isInteger(tol) || tol < 0) core.fail("Tolerance must be a whole number of pence.");
    return arrearsExceptions(ctx, tol);
  },
};

const publicRoutes = {
  "POST gcwebhook": webhook,
};

module.exports = {
  area: "estate",
  registers: [mandates, ddPayments],
  routes,
  publicRoutes,
  summary,
  digest,
  related,
  // For tests and a dedicated webhook endpoint.
  webhook,
  helpers: { periodsInMonth, paymentId, planRun, commitRun, arrearsExceptions, processEvent, splitName, nextMonth, readRaw, REG },
};
