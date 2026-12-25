// Xero: the estate's accounts.
//
// What this module does:
//   - connects the estate's Xero organisation (owner only), keeping the
//     tokens encrypted in the store (see ../xeroClient.js)
//   - pulls money received into the bank from Xero ("RECEIVE" bank
//     transactions) into the xeroLines register, and suggests which rent or
//     grant each one is
//   - turns an accepted line into a rent receipt or grant payment here, so
//     arrears and grant shortfalls are worked out from the bank, not by hand
//   - drafts rent invoices for commercial tenancies (never approves or sends)
//   - shows profit and loss, by business if a tracking category is set
//
// The estate registers stay the record of who owes what; Xero stays the
// books. Nothing here changes Xero except new contacts and draft invoices.

const crypto = require("crypto");
const core = require("./core");
const { store } = require("../store");
const X = require("../xeroClient");

const STATUSES = [
  ["unmatched", "Unmatched"],
  ["suggested", "Suggested"],
  ["matched", "Matched"],
  ["ignored", "Ignored"],
];
const MATCH_REGS = ["tenancies", "grants"];
const THRESHOLD = 60; // a score this high or more becomes a suggestion
const SYNC_DOC = "xero:sync";
const STALE_DAYS = 14;
const REFRESH_WARN_DAYS = 50; // Xero drops unused refresh tokens after 60 days
const PERIOD_MONTHS = { monthly: 1, quarterly: 3, "half-yearly": 6, yearly: 12 };
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function gbp(pence) {
  return `£${(pence / 100).toFixed(2)}`;
}

const xeroLines = {
  name: "xeroLines",
  label: "Xero receipts",
  singular: "Xero receipt",
  prefix: "XL",
  tab: false,
  help: "Money received into the bank, read from Xero. Accept a line to record it against a tenancy or grant.",
  columns: ["date", "contact", "reference", "amount", "status"],
  fields: [
    { key: "xeroId", label: "Xero id", type: "text", required: true },
    { key: "date", label: "Date", type: "date" },
    { key: "amount", label: "Amount", type: "money", negative: true },
    { key: "contact", label: "From", type: "text" },
    { key: "reference", label: "Reference", type: "text" },
    { key: "account", label: "Bank account", type: "text" },
    { key: "status", label: "Status", type: "select", options: STATUSES, default: "unmatched" },
    { key: "matchReg", label: "Matched to", type: "select", options: [["tenancies", "Tenancy"], ["grants", "Grant"]] },
    { key: "matchId", label: "Match id", type: "text", max: 40 },
    { key: "matchNote", label: "Why", type: "text" },
    { key: "confidence", label: "Confidence", type: "number", min: 0, max: 100 },
    { key: "recordId", label: "Recorded as", type: "text", max: 40 },
  ],
  title: (r) => `${r.date || ""} ${r.contact || "Unknown"} ${r.amount != null ? gbp(r.amount) : ""}`.trim(),
};

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

// The same Xero transaction always gets the same id, so a re-sync updates.
function lineId(xeroId) {
  const hash = crypto.createHash("sha256").update(String(xeroId)).digest();
  let out = "";
  for (let i = 0; i < 6; i++) out += ALPHABET[hash[i] % ALPHABET.length];
  return `XL-${out}`;
}

function addDays(iso, n) {
  return new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
}

function norm(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

const COMPANY_WORDS = new Set(["ltd", "limited", "plc", "llp", "co", "and", "the", "mr", "mrs", "ms", "miss", "dr", "t", "a"]);

// The word most likely to appear on a bank line: a person's surname, or the
// main word of a company name.
function surname(tenant) {
  const words = norm(tenant).split(" ").filter((w) => w.length >= 3 && !COMPANY_WORDS.has(w));
  return words.length ? words[words.length - 1] : "";
}

function has(haystack, needle) {
  if (!needle) return false;
  return ` ${haystack} `.includes(` ${needle} `);
}

function near(a, b, pct) {
  return b > 0 && Math.abs(a - b) <= b * pct;
}

function periodRent(t) {
  const months = PERIOD_MONTHS[t.rentFrequency] || 1;
  return Math.round(((t.rent || 0) * months) / 12);
}

function fail(err) {
  // Turn Xero's errors into messages the person can read (shown as a 400).
  if (err instanceof X.XeroError) core.fail(err.message);
  throw err;
}

function registers() {
  return require("./index"); // lazy: index.js requires this file
}

// --------------------------------------------------------------------------
// Matching
// --------------------------------------------------------------------------

// What a line could be. Loaded once per matching run.
async function candidates(ctx) {
  const out = { tenancies: [], grants: [], expected: [], properties: new Map() };
  if (ctx.registers.tenancies) {
    const P = require("./properties");
    const all = await ctx.load("tenancies");
    out.tenancies = all.filter((t) => !t.archived && t.status !== "ended" && t.rent > 0);
    // Former tenants who still owe rent may yet pay it.
    const receipts = ctx.registers.rentReceipts ? await ctx.load("rentReceipts") : [];
    const listed = new Set(out.tenancies.map((t) => t.id));
    for (const { tenancy, pos } of P.formerBalances(all, receipts, ctx.today)) {
      if (pos.arrears && !listed.has(tenancy.id)) out.tenancies.push({ ...tenancy, former: true });
    }
  }
  if (ctx.registers.properties) {
    for (const p of await ctx.load("properties")) out.properties.set(p.id, p);
  }
  if (ctx.registers.grants) {
    out.grants = (await ctx.load("grants")).filter((g) => !g.archived && ["active", "pending"].includes(g.status));
  }
  if (ctx.registers.grantPayments) {
    out.expected = (await ctx.load("grantPayments")).filter((p) => !p.archived && p.kind === "expected");
  }
  return out;
}

function scoreTenancy(line, t, data) {
  const text = norm(`${line.contact} ${line.reference}`);
  const ref = norm(line.reference);
  const period = periodRent(t);
  let score = 0;
  const why = [];
  for (let k = 1; k <= 3; k++) {
    if (period > 0 && Math.abs(line.amount - period * k) <= 2) {
      score += k === 1 ? 50 : 35;
      why.push(k === 1 ? "one rent period" : `${k} rent periods`);
      break;
    }
  }
  const sn = surname(t.tenant);
  if (sn && has(text, sn)) {
    score += 30;
    why.push("tenant name");
  } else if (t.former) {
    // Without the name, a payment for this property is the new tenant's.
    return { reg: "tenancies", id: t.id, score: 0, why: [] };
  }
  const prop = data.properties.get(t.property);
  const pname = prop ? norm(prop.name) : "";
  if (pname && pname.length >= 3 && has(ref, pname)) {
    score += 20;
    why.push("property name");
  }
  if (t.former) why.push("former tenant");
  return { reg: "tenancies", id: t.id, score, why };
}

const PAYER = /\b(rpa|rural payments?|ofgem|forestry commission|forestry england|natural england|defra)\b/;

function scoreGrant(line, g, data) {
  const contact = norm(line.contact);
  const ref = norm(line.reference);
  let score = 0;
  const why = [];
  const expected = data.expected.filter((p) => p.grant === g.id && p.amount > 0);
  if (expected.some((p) => near(line.amount, p.amount, 0.02))) {
    score += 50;
    why.push("expected payment");
  } else if (near(line.amount, g.annualPayment || 0, 0.02)) {
    score += 45;
    why.push("annual payment");
  }
  if (PAYER.test(contact) || PAYER.test(ref)) {
    score += 25;
    why.push("paying body");
  }
  const agreement = norm(g.agreementNumber);
  if (agreement && agreement.length >= 4 && has(ref, agreement)) {
    score += 30;
    why.push("agreement number");
  }
  return { reg: "grants", id: g.id, score, why };
}

// Best guess for one line, or null. A tie between two different records is
// marked down, since we can't tell which it is.
function bestMatch(line, data) {
  if (!(line.amount > 0)) return null;
  const scored = [
    ...data.tenancies.map((t) => scoreTenancy(line, t, data)),
    ...data.grants.map((g) => scoreGrant(line, g, data)),
  ].sort((a, b) => b.score - a.score);
  const top = scored[0];
  if (!top || top.score <= 0) return null;
  let confidence = Math.min(100, top.score);
  if (scored[1] && scored[1].score === top.score) confidence -= 15;
  return { ...top, confidence };
}

// GoCardless pays rent out in lumps. Each payment is already a rent receipt,
// recorded from GoCardless itself, so a payout must never match as rent again.
const DIRECT_DEBIT_PAYOUT = /gocardless/i;

function suggestion(line, data) {
  if (DIRECT_DEBIT_PAYOUT.test(`${line.contact || ""} ${line.reference || ""}`)) {
    return { status: "unmatched", matchReg: null, matchId: null, confidence: 0, matchNote: "Direct Debit payout, receipts recorded from GoCardless" };
  }
  const m = bestMatch(line, data);
  if (m && m.confidence >= THRESHOLD) {
    return { status: "suggested", matchReg: m.reg, matchId: m.id, confidence: m.confidence, matchNote: m.why.join(", ") };
  }
  return { status: "unmatched", matchReg: null, matchId: null, confidence: m ? m.confidence : 0, matchNote: null };
}

// Re-score every line not yet settled. Returns how many are now suggested.
async function matchAll(ctx, by) {
  const data = await candidates(ctx);
  let suggested = 0;
  for (const line of await ctx.load("xeroLines")) {
    if (line.archived || !["unmatched", "suggested"].includes(line.status || "unmatched")) continue;
    const next = core.update(xeroLines, line, suggestion(line, data), by);
    if (next.status === "suggested") suggested++;
    if (next.updatedAt !== line.updatedAt) await store.put("reg:xeroLines", next);
  }
  ctx.forget("xeroLines");
  return suggested;
}

// --------------------------------------------------------------------------
// Sync
// --------------------------------------------------------------------------

function lineFrom(tx) {
  const date = X.parseDate(tx.DateString || tx.Date);
  return {
    xeroId: tx.BankTransactionID,
    date: date ? date.slice(0, 10) : null,
    amount: Math.round(Number(tx.Total || 0) * 100),
    contact: (tx.Contact && tx.Contact.Name) || "",
    reference: tx.Reference || "",
    account: (tx.BankAccount && (tx.BankAccount.Name || tx.BankAccount.Code)) || "",
  };
}

async function sync(ctx, by) {
  const state = (await store.getDoc(SYNC_DOC)) || {};
  const s = await X.session();
  const existing = new Map((await ctx.load("xeroLines")).map((l) => [l.id, l]));
  let added = 0;
  let updated = 0;
  let newest = state.lastModified || null;
  for (let page = 1; page <= 50; page++) {
    const body = await X.api("BankTransactions", {
      session: s,
      query: { where: 'Type=="RECEIVE"', page },
      ifModifiedSince: state.lastModified || undefined,
    });
    const txs = (body && body.BankTransactions) || [];
    for (const tx of txs) {
      const modified = X.parseDate(tx.UpdatedDateUTC);
      if (modified && (!newest || modified > newest)) newest = modified;
      const id = lineId(tx.BankTransactionID);
      const old = existing.get(id);
      if (tx.Status === "DELETED") {
        // Deleted in Xero: stop suggesting it, but keep anything already recorded.
        if (old && old.status !== "matched" && old.status !== "ignored") {
          await store.put("reg:xeroLines", core.update(xeroLines, old, { status: "ignored", matchNote: "Deleted in Xero" }, by));
          updated++;
        }
        continue;
      }
      const fields = lineFrom(tx);
      if (old) {
        const next = core.update(xeroLines, old, fields, by);
        if (next.updatedAt !== old.updatedAt) {
          await store.put("reg:xeroLines", next);
          updated++;
        }
      } else {
        const rec = core.create(xeroLines, { ...fields, status: "unmatched" }, { id, by });
        await store.put("reg:xeroLines", rec);
        existing.set(id, rec);
        added++;
      }
    }
    if (txs.length < 100) break;
  }
  ctx.forget("xeroLines");
  const suggested = await matchAll(ctx, by);
  const next = { lastModified: newest, lastRun: new Date().toISOString(), added, updated };
  await store.setDoc(SYNC_DOC, next);
  return { added, updated, suggested, lastModified: newest };
}

// --------------------------------------------------------------------------
// Accept, assign, ignore
// --------------------------------------------------------------------------

async function loadLine(id) {
  const line = await store.get("reg:xeroLines", String(id || ""));
  if (!line) core.fail("Xero line not found.");
  if (line.status === "matched") core.fail("That line is already recorded.");
  return line;
}

// Record a line as rent received or a grant payment, then mark it matched.
async function record(line, reg, targetId, ctx, by) {
  const E = registers();
  if (!MATCH_REGS.includes(reg)) core.fail("Match it to a tenancy or a grant.");
  if (!E.REGISTERS[reg]) core.fail("That register is not available.");
  const target = await store.get(E.collection(reg), String(targetId || ""));
  if (!target) core.fail("The tenancy or grant was not found.");
  const ref = `Xero ${line.reference || line.contact || line.xeroId}`.slice(0, 300);
  let made;
  if (reg === "tenancies") {
    if (!E.REGISTERS.rentReceipts) core.fail("The rent register is not available.");
    made = core.create(E.REGISTERS.rentReceipts, { tenancy: target.id, date: line.date, amount: line.amount, method: "bank", reference: ref }, { by, ctx });
    await store.put(E.collection("rentReceipts"), made);
    ctx.forget("rentReceipts");
  } else {
    if (!E.REGISTERS.grantPayments) core.fail("The grant payments register is not available.");
    made = core.create(E.REGISTERS.grantPayments, { grant: target.id, kind: "received", date: line.date, amount: line.amount, reference: ref }, { by, ctx });
    await store.put(E.collection("grantPayments"), made);
    ctx.forget("grantPayments");
  }
  const next = core.update(xeroLines, line, { status: "matched", matchReg: reg, matchId: target.id, recordId: made.id }, by);
  await store.put("reg:xeroLines", next);
  ctx.forget("xeroLines");
  return { line: next, created: { reg: made.reg, id: made.id } };
}

// --------------------------------------------------------------------------
// Draft rent invoices
// --------------------------------------------------------------------------

const COMMERCIAL_TYPES = ["business-1954-out", "business-1954-protected"];

// Rent for a period: whole months at rent/12 each, otherwise by the day.
function rentForPeriod(rent, start, end) {
  const nextDay = addDays(end, 1);
  for (let m = 1; m <= 12; m++) {
    if (core.addMonthsExact(start, m) === nextDay) return Math.round((rent * m) / 12);
  }
  return Math.round((rent * (core.daysBetween(start, end) + 1)) / 365);
}

function invoicePayload(t, property, contactId, periodStart, periodEnd) {
  const amount = rentForPeriod(t.rent || 0, periodStart, periodEnd);
  const pname = property ? property.name : "";
  return {
    Type: "ACCREC",
    Contact: { ContactID: contactId },
    Date: periodStart,
    DueDate: periodStart,
    Reference: `Rent ${pname} ${periodStart} to ${periodEnd}`.replace(/\s+/g, " ").slice(0, 255),
    Status: "DRAFT",
    LineAmountTypes: "Exclusive",
    LineItems: [
      {
        Description: `Rent, ${pname || "property"}, ${periodStart} to ${periodEnd}`,
        Quantity: 1,
        UnitAmount: amount / 100,
        AccountCode: process.env.XERO_RENT_ACCOUNT || "200",
        // Commercial rent is exempt unless the estate has opted to tax.
        TaxType: t.vatOnRent ? "OUTPUT2" : "EXEMPTOUTPUT",
      },
    ],
  };
}

function quoteWhere(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function contactFor(name, s) {
  const found = await X.api("Contacts", { session: s, query: { where: `Name=="${quoteWhere(name)}"` } });
  const c = found && found.Contacts && found.Contacts[0];
  if (c) return c.ContactID;
  const made = await X.api("Contacts", { session: s, method: "POST", body: { Contacts: [{ Name: name }] } });
  return made.Contacts[0].ContactID;
}

async function draftInvoice(body, ctx) {
  if (!ctx.registers.tenancies) core.fail("The tenancies register is not available.");
  const { tenancyId, periodStart, periodEnd } = body;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(periodStart || "") || !/^\d{4}-\d{2}-\d{2}$/.test(periodEnd || "") || periodEnd < periodStart) {
    core.fail("Give the rent period's first and last dates.");
  }
  const t = await store.get("reg:tenancies", String(tenancyId || ""));
  if (!t) core.fail("Tenancy not found.");
  const property = ctx.registers.properties ? await store.get("reg:properties", t.property) : null;
  const commercial = COMMERCIAL_TYPES.includes(t.tenancyType) || (property && property.kind === "commercial");
  if (!commercial) core.fail("Invoices are only drafted here for commercial tenancies.");
  if (!(t.rent > 0)) core.fail("The tenancy has no rent set.");
  const s = await X.session();
  const contactId = await contactFor(t.tenant, s);
  const payload = invoicePayload(t, property, contactId, periodStart, periodEnd);
  const out = await X.api("Invoices", { session: s, method: "POST", body: { Invoices: [payload] } });
  const inv = out.Invoices[0];
  return { invoiceId: inv.InvoiceID, invoiceNumber: inv.InvoiceNumber || null, status: inv.Status || "DRAFT", amount: Math.round(payload.LineItems[0].UnitAmount * 100), taxType: payload.LineItems[0].TaxType };
}

// --------------------------------------------------------------------------
// Profit and loss
// --------------------------------------------------------------------------

function toPence(v) {
  const n = Number(String(v || "").replace(/,/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

// Xero's report rows, flattened into sections of labelled rows in pence.
function parseReport(body) {
  const report = body && body.Reports && body.Reports[0];
  if (!report) return { title: "", columns: [], sections: [] };
  const rows = report.Rows || [];
  const header = rows.find((r) => r.RowType === "Header");
  const columns = header ? header.Cells.slice(1).map((c) => c.Value || "") : [];
  const sections = [];
  for (const r of rows) {
    if (r.RowType !== "Section") continue;
    const sec = { title: r.Title || "", rows: [], total: null };
    for (const row of r.Rows || []) {
      const cells = row.Cells || [];
      const item = { label: (cells[0] && cells[0].Value) || "", values: cells.slice(1).map((c) => toPence(c.Value)) };
      if (row.RowType === "SummaryRow") sec.total = item;
      else if (row.RowType === "Row") sec.rows.push(item);
    }
    if (sec.rows.length || sec.total) sections.push(sec);
  }
  return { title: (report.ReportTitles || []).join(", ") || report.ReportName || "Profit and loss", columns, sections };
}

async function profitAndLoss(q, ctx) {
  const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to || "") ? q.to : ctx.today;
  const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from || "") ? q.from : core.addMonthsExact(to, -12);
  if (from > to) core.fail("The start date is after the end date.");
  const s = await X.session();
  let trackingCategoryID;
  let tracking = null;
  const name = process.env.XERO_TRACKING_CATEGORY;
  if (name && q.byBusiness !== "0") {
    const cats = await X.api("TrackingCategories", { session: s });
    const cat = ((cats && cats.TrackingCategories) || []).find((c) => norm(c.Name) === norm(name));
    if (cat) {
      trackingCategoryID = cat.TrackingCategoryID;
      tracking = cat.Name;
    }
  }
  const body = await X.api("Reports/ProfitAndLoss", { session: s, query: { fromDate: from, toDate: to, trackingCategoryID } });
  return { from, to, tracking, ...parseReport(body) };
}

// --------------------------------------------------------------------------
// Routes
// --------------------------------------------------------------------------

function ownerOnly(user) {
  if (!user || user.role !== "owner") core.fail("Only the owner can connect or disconnect Xero.");
}

async function status(ctx, user) {
  const conn = await X.getConnection();
  const sync = (await store.getDoc(SYNC_DOC)) || {};
  const lines = (await ctx.load("xeroLines")).filter((l) => !l.archived);
  return {
    configured: X.isConfigured(),
    connected: Boolean(conn),
    tenantName: conn ? conn.tenantName : null,
    connectedBy: conn ? conn.connectedBy : null,
    connectedAt: conn ? conn.connectedAt : null,
    refreshedAt: conn ? conn.refreshedAt : null,
    lastSync: sync.lastRun || null,
    unmatched: lines.filter((l) => l.status === "unmatched").length,
    suggested: lines.filter((l) => l.status === "suggested").length,
    canConnect: Boolean(user && user.role === "owner"),
    tracking: process.env.XERO_TRACKING_CATEGORY || null,
  };
}

// The lines with the suggested record's name, and what can be assigned.
async function lines(ctx, q) {
  const E = registers();
  const all = (await ctx.load("xeroLines")).filter((l) => !l.archived);
  const want = q.status || "open";
  const list = all
    .filter((l) => (want === "open" ? ["unmatched", "suggested"].includes(l.status) : want === "all" || l.status === want))
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const names = {};
  for (const reg of MATCH_REGS) {
    names[reg] = new Map();
    if (!ctx.registers[reg]) continue;
    for (const r of await ctx.load(reg)) names[reg].set(r.id, { id: r.id, title: E.title(E.REGISTERS[reg], r), live: !r.archived && (reg === "tenancies" ? (r.status || "current") !== "ended" : r.status !== "ended") });
  }
  return {
    lines: list.slice(0, 500).map((l) => ({ ...l, _match: l.matchReg && names[l.matchReg] ? (names[l.matchReg].get(l.matchId) || null) : null })),
    targets: {
      tenancies: [...names.tenancies.values()].filter((r) => r.live).sort((a, b) => a.title.localeCompare(b.title)),
      grants: [...names.grants.values()].filter((r) => r.live).sort((a, b) => a.title.localeCompare(b.title)),
    },
  };
}

const routes = {
  "GET xerostatus": async ({ user, ctx }) => status(ctx, user),

  "GET xeroconnect": async ({ user }) => {
    ownerOnly(user);
    if (!X.isConfigured()) core.fail("Xero is not set up: XERO_CLIENT_ID and XERO_CLIENT_SECRET are needed in Vercel.");
    const nonce = crypto.randomBytes(16).toString("hex");
    await store.setDoc(X.STATE_DOC, { nonce });
    return { url: X.authorizeUrl(X.signState({ userId: user.email || user.id, nonce })) };
  },

  "POST xerodisconnect": async ({ user }) => {
    ownerOnly(user);
    const conn = await X.getConnection();
    if (conn) {
      try {
        await X.revoke(X.decrypt(conn.tokens).refreshToken);
      } catch (err) {
        console.error("Xero revoke skipped", err);
      }
    }
    await X.removeConnection();
    return { ok: true };
  },

  "POST xerosync": async ({ user, ctx }) => sync(ctx, user.email).catch(fail),

  "POST xeromatch": async ({ user, ctx }) => ({ suggested: await matchAll(ctx, user.email) }),

  "GET xerolines": async ({ q, ctx }) => lines(ctx, q),

  "POST xeroaccept": async ({ user, body, ctx }) => {
    const line = await loadLine(body.id);
    if (!line.matchReg || !line.matchId) core.fail("There is no suggestion for this line. Assign it instead.");
    return record(line, line.matchReg, line.matchId, ctx, user.email);
  },

  "POST xeroassign": async ({ user, body, ctx }) => {
    const line = await loadLine(body.id);
    return record(line, String(body.reg || ""), body.targetId, ctx, user.email);
  },

  "POST xeroignore": async ({ user, body, ctx }) => {
    const line = await loadLine(body.id);
    const next = core.update(xeroLines, line, { status: body.undo ? "unmatched" : "ignored" }, user.email);
    await store.put("reg:xeroLines", next);
    ctx.forget("xeroLines");
    return { line: next };
  },

  "POST xeroinvoice": async ({ body, ctx }) => draftInvoice(body, ctx).catch(fail),

  "GET xeropl": async ({ q, ctx }) => profitAndLoss(q, ctx).catch(fail),
};

// --------------------------------------------------------------------------
// OAuth callback (no session cookie: Xero's redirect is cross-site)
// --------------------------------------------------------------------------

function redirect(res, where) {
  res.statusCode = 302;
  res.setHeader("Location", where);
  res.end();
  return undefined;
}

// The admin router splits the hash on "/", so the error goes in a path part
// (#/xero/error/<code>) where the Xero page can read it.
function redirectError(res, code) {
  return redirect(res, `/admin/#/xero/error/${encodeURIComponent(String(code).slice(0, 60))}`);
}

async function callback({ res, q }) {
  if (q.error) return redirectError(res, q.error);
  const state = X.verifyState(q.state);
  if (!state) return redirectError(res, "state");
  const saved = await store.getDoc(X.STATE_DOC);
  if (!saved || saved.nonce !== state.nonce) return redirectError(res, "state");
  await store.setDoc(X.STATE_DOC, null); // one use only
  if (!q.code) return redirectError(res, "code");
  try {
    const tokens = await X.exchangeCode(String(q.code));
    const orgs = (await X.connections(tokens.accessToken)).filter((c) => !c.tenantType || c.tenantType === "ORGANISATION");
    const want = X.config().tenantId;
    const org = (want && orgs.find((c) => c.tenantId === want)) || orgs[0];
    if (!org) return redirectError(res, "no-organisation");
    await X.saveConnection({ tenantId: org.tenantId, tenantName: org.tenantName || "", connectedBy: state.userId, connectedAt: new Date().toISOString() }, tokens);
  } catch (err) {
    console.error("Xero callback failed", err);
    return redirectError(res, "token");
  }
  return redirect(res, "/admin/#/xero");
}

const publicRoutes = {
  "GET xerocallback": callback,
};

// --------------------------------------------------------------------------
// Calendar and overview
// --------------------------------------------------------------------------

async function obligations(ctx) {
  const out = [];
  const old = (await ctx.load("xeroLines")).filter(
    (l) => !l.archived && ["unmatched", "suggested"].includes(l.status) && l.date && core.daysBetween(l.date, ctx.today) > STALE_DAYS
  );
  if (old.length) {
    const oldest = old.map((l) => l.date).sort()[0];
    out.push({
      date: addDays(oldest, STALE_DAYS),
      title: `${old.length} bank receipt${old.length === 1 ? "" : "s"} from Xero not yet matched`,
      kind: "finance",
      note: "Open the Xero page to accept or assign them.",
    });
  }
  const conn = await X.getConnection();
  if (conn && conn.refreshedAt) {
    const issued = conn.refreshedAt.slice(0, 10);
    if (core.daysBetween(issued, ctx.today) >= REFRESH_WARN_DAYS) {
      out.push({
        date: addDays(issued, 60),
        title: "Xero connection lapses unless used: sync now or reconnect",
        kind: "finance",
        owner: conn.connectedBy || undefined,
        note: "Xero drops a sign-in that has not been used for 60 days.",
      });
    }
  }
  return out;
}

async function summary(ctx) {
  const conn = await X.getConnection();
  const lines = (await ctx.load("xeroLines")).filter((l) => !l.archived);
  const sync = (await store.getDoc(SYNC_DOC)) || {};
  return {
    configured: X.isConfigured(),
    connected: Boolean(conn),
    tenantName: conn ? conn.tenantName : null,
    unmatched: lines.filter((l) => l.status === "unmatched").length,
    suggested: lines.filter((l) => l.status === "suggested").length,
    lastSync: sync.lastRun || null,
  };
}

module.exports = {
  area: "estate",
  registers: [xeroLines],
  routes,
  publicRoutes,
  obligations,
  summary,
  // For tests.
  helpers: { lineId, surname, periodRent, scoreTenancy, scoreGrant, bestMatch, suggestion, candidates, invoicePayload, rentForPeriod, parseReport, lineFrom, THRESHOLD },
};
