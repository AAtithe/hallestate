// Compliance: safety certificates, dated obligations, the gaps check and the
// weekly digest.
//
// The certificate rules live in one table (RULES) so the interval, the law and
// the plain-English explanation sit together and the screens, the calendar and
// the gaps check all read the same thing.
//
// The gaps check is the most important thing in this file. When the estate
// records were gathered there were no gas, electrical or deposit records for
// about 30 let dwellings, and there is a live housing disrepair claim. A missing
// gas certificate or an unprotected deposit can stop a landlord serving notice,
// and brings fines or a claim of up to three times the deposit, so every let
// dwelling is checked here against what the law asks for.

const core = require("./core");
const S = require("../../../assets/js/stays");

const digestLink = () => `${String(process.env.ESTATE_ADMIN_URL || "https://witherslackestate.co.uk").replace(/\/+$/, "")}/admin/#/calendar`;

// months: how long a certificate lasts. null means it does not expire on a timetable.
const RULES = {
  gas: {
    label: "Gas safety certificate",
    months: 12,
    law: "Gas Safety (Installation and Use) Regulations 1998",
    explain: "A Gas Safe engineer checks every gas appliance and flue each year. Give the tenant a copy within 28 days of the check, and a new tenant a copy before they move in.",
  },
  eicr: {
    label: "Electrical installation condition report (EICR)",
    months: 60,
    law: "Electrical Safety Standards in the Private Rented Sector (England) Regulations 2020",
    explain: "A qualified electrician inspects and tests the wiring at least every 5 years. Give the tenant a copy within 28 days. Remedial work must be done within 28 days or sooner if the report says so.",
  },
  epc: {
    label: "Energy performance certificate (EPC)",
    months: 120,
    law: "Energy Performance of Buildings Regulations 2012; MEES (Energy Efficiency (Private Rented Property) Regulations 2015)",
    explain: "Lasts 10 years. A property must be rated E or better to be let, unless an exemption is registered. Give a copy to anyone renting.",
  },
  deposit: {
    label: "Deposit protection",
    months: null,
    law: "Housing Act 2004, sections 213 to 215",
    explain: "Protect the deposit in a government-approved scheme within 30 days of receiving it, and give the tenant the prescribed information in the same 30 days. No expiry, but it must be done for each new deposit.",
  },
  "smoke-co": {
    label: "Smoke and carbon monoxide alarms",
    months: null,
    law: "Smoke and Carbon Monoxide Alarm (England) Regulations 2015, as amended 2022",
    explain: "A smoke alarm on every storey and a CO alarm in any room with a fixed combustion appliance (not gas cookers). Check they work on the first day of each tenancy and record it.",
  },
  legionella: {
    label: "Legionella risk assessment",
    months: 24,
    law: "Health and Safety at Work etc. Act 1974; HSE ACOP L8",
    explain: "Landlords must assess the risk from legionella in the water system. Reviewing every 2 years, or when the system changes, is good practice.",
  },
  "right-to-rent": {
    label: "Right to rent check",
    months: null,
    law: "Immigration Act 2014, Part 3",
    explain: "Check every adult occupier's right to rent before the tenancy starts and keep a copy. If their permission is time-limited, put the end date as the expiry and check again before then.",
  },
  "fire-risk": {
    label: "Fire risk assessment",
    months: 12,
    law: "Regulatory Reform (Fire Safety) Order 2005",
    explain: "Needed for the Halecat House holiday let, the commercial units and the common parts of shared buildings. Review it every year, and after any change to the building or its use.",
  },
  pat: {
    label: "Portable appliance testing (PAT)",
    months: 12,
    law: "Electrical Equipment (Safety) Regulations 2016 (good practice)",
    explain: "Test the appliances supplied with furnished lets and the holiday let each year. Not a strict legal interval, but it is how the landlord shows the appliances are safe.",
  },
  asbestos: {
    label: "Asbestos survey",
    months: null,
    law: "Control of Asbestos Regulations 2012",
    explain: "Non-domestic buildings built before 2000 need an asbestos survey and a management plan. The survey does not expire, but the plan should be reviewed each year.",
  },
  "oil-tank": {
    label: "Oil tank inspection",
    months: 12,
    law: "Control of Pollution (Oil Storage) (England) Regulations 2001 (good practice)",
    explain: "An OFTEC technician checks the tank, bund and pipework each year. A leak is costly to clean up and an insurer may ask for the record.",
  },
  other: { label: "Other", months: null, law: "", explain: "" },
};

const CERT_TYPES = Object.keys(RULES).map((k) => [k, RULES[k].label]);

// Recurrence for obligations, in months.
const RECURS = { none: 0, monthly: 1, quarterly: 3, yearly: 12, "every-2-years": 24, "every-5-years": 60 };

// Tenancies where someone lives in the property under a lettings regime that
// needs the full set of landlord safety records.
const ASSURED = ["ast", "periodic"];
// A tenancy still in occupation for the gaps check.
const LIVE_STATUS = ["current", "holding-over", "in-dispute"];
// Heating that means no gas supply. Read defensively as Agent A may phrase it freely.
// LPG is gas and needs the same yearly check.
const NO_GAS = /\b(electric|oil|biomass|none|no gas|heat[-\s]?pump|ashp|gshp|wood|solid fuel)\b/i;
// Lettings where the landlord safety duties don't fall on the estate: a family
// member living rent free, or a long leaseholder who looks after the building.
const NOT_LANDLORD = ["family-use", "long-lease"];

const DUE_SOON_DAYS = 30;

// --------------------------------------------------------------------------
// Certificate helpers
// --------------------------------------------------------------------------

// The expiry: the date given, or issued plus the rule's interval.
function expiryOf(cert) {
  if (cert.expires) return cert.expires;
  const rule = RULES[cert.certType];
  if (cert.issued && rule && rule.months) return core.addMonthsExact(cert.issued, rule.months);
  return null;
}

function certState(cert, today) {
  const exp = expiryOf(cert);
  if (!exp) return { expires: null, daysLeft: null, state: "valid" };
  const daysLeft = core.daysBetween(today, exp);
  return { expires: exp, daysLeft, state: daysLeft < 0 ? "expired" : daysLeft <= DUE_SOON_DAYS ? "due" : "valid" };
}

function live(rec) {
  return rec && !rec.archived;
}

// Registers that another module declares may not be there yet.
async function loadSafe(ctx, regName) {
  if (!ctx.registers || !ctx.registers[regName]) return [];
  try {
    return (await ctx.load(regName)).filter(live);
  } catch (err) {
    console.error("Compliance could not load", regName, err);
    return [];
  }
}

// The newest certificate of a type among several: later issue date, then later expiry.
function newest(certs) {
  return certs.slice().sort((a, b) => String(b.issued || "").localeCompare(String(a.issued || "")) || String(expiryOf(b) || "").localeCompare(String(expiryOf(a) || "")))[0] || null;
}

// The certificates still in force: superseded ones (same property, type and
// tenancy, issued earlier) drop out so an old gas certificate doesn't nag.
function currentCerts(certs) {
  const groups = new Map();
  for (const c of certs) {
    const key = `${c.property}|${c.certType}|${c.tenancy || ""}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  return [...groups.values()].map(newest);
}

// --------------------------------------------------------------------------
// The gaps check
// --------------------------------------------------------------------------

function hasGas(property) {
  const heating = property && (property.heating || property.heatingType || property.fuel);
  if (!heating) return true; // unknown: assume gas, the risky case
  return !NO_GAS.test(String(heating));
}

function tenancyLive(t, today) {
  if (!live(t)) return false;
  if (t.status) return LIVE_STATUS.includes(t.status);
  // No status recorded: live unless it has clearly ended.
  return !(t.endDate && t.endDate < today);
}

// Untyped tenancies of dwellings are treated as assured shorthold, the usual
// case, so a missing type never hides a gap.
function isAssured(t) {
  return !t.tenancyType || ASSURED.includes(t.tenancyType);
}

// A deposit is needed when one was taken, or when the amount isn't recorded.
function depositNeeded(t) {
  const amount = t.depositAmount ?? t.deposit;
  if (amount === undefined || amount === null || amount === "") return true;
  return Number(amount) > 0;
}

// Find the certificate covering a need. Tenancy-level needs accept one tied to
// that tenancy, or one on the property not tied to any tenancy.
function findCert(certs, propertyId, type, tenancy, since) {
  const matching = certs.filter((c) => {
    if (c.property !== propertyId || c.certType !== type) return false;
    if (!tenancy) return true;
    if (c.tenancy) return c.tenancy === tenancy.id;
    // An alarm check from before this tenancy began belongs to the last one.
    if (since && c.issued && c.issued < since) return false;
    return true;
  });
  return newest(matching);
}

function need(type, property, tenancy, certs, today, opts = {}) {
  const since = opts.atStart && tenancy && tenancy.startDate ? core.addMonthsExact(tenancy.startDate, -1) : null;
  const cert = findCert(certs, property.id, type, tenancy, since);
  if (!cert) return { certType: type, label: RULES[type].label, problem: "missing", tenancy: tenancy ? tenancy.id : null, tenant: tenancy ? tenancy.tenant : null };
  const st = certState(cert, today);
  if (st.state === "expired") return { certType: type, label: RULES[type].label, problem: "expired", expires: st.expires, cert: cert.id, tenancy: tenancy ? tenancy.id : null, tenant: tenancy ? tenancy.tenant : null };
  return null;
}

// Every let dwelling and commercial unit, with what it is missing.
async function gaps(ctx) {
  const today = ctx.today;
  const [properties, tenancies, certs] = await Promise.all([loadSafe(ctx, "properties"), loadSafe(ctx, "tenancies"), loadSafe(ctx, "certificates")]);
  const byProperty = new Map();
  for (const t of tenancies) {
    if (!tenancyLive(t, today) || NOT_LANDLORD.includes(t.tenancyType)) continue;
    if (!byProperty.has(t.property)) byProperty.set(t.property, []);
    byProperty.get(t.property).push(t);
  }

  const out = [];
  let checked = 0;
  for (const p of properties) {
    const lets = byProperty.get(p.id) || [];
    const missing = [];
    if (p.kind === "dwelling" && lets.length) {
      checked++;
      if (hasGas(p)) missing.push(need("gas", p, null, certs, today));
      missing.push(need("eicr", p, null, certs, today));
      missing.push(need("epc", p, null, certs, today));
      for (const t of lets) {
        missing.push(need("smoke-co", p, t, certs, today, { atStart: true }));
        if (isAssured(t)) {
          if (depositNeeded(t)) missing.push(need("deposit", p, t, certs, today));
          missing.push(need("right-to-rent", p, t, certs, today));
        }
      }
    } else if (p.kind === "commercial") {
      // The building owner's duties apply whether or not the unit is let.
      checked++;
      for (const type of ["fire-risk", "eicr", "asbestos"]) missing.push(need(type, p, null, certs, today));
    } else {
      continue;
    }
    const items = missing.filter(Boolean);
    if (items.length) {
      out.push({
        property: p.id,
        name: p.name || p.id,
        kind: p.kind,
        tenants: lets.map((t) => t.tenant).filter(Boolean),
        inDispute: lets.some((t) => t.status === "in-dispute"),
        count: items.length,
        missing: items,
      });
    }
  }
  // Disputes first, then the most gaps, so the worst cases lead the screen.
  out.sort((a, b) => Number(b.inDispute) - Number(a.inDispute) || b.count - a.count || String(a.name).localeCompare(String(b.name), "en", { numeric: true }));
  return { checked, properties: out, total: out.reduce((n, p) => n + p.count, 0) };
}

// For a property page: its certificates and what it is missing.
async function propertyCompliance(propertyId, ctx) {
  const certs = (await loadSafe(ctx, "certificates")).filter((c) => c.property === propertyId);
  const g = await gaps(ctx);
  const hit = g.properties.find((p) => p.property === propertyId);
  return { certificates: certs.map((c) => ({ ...c, ...certificateDerive(c, ctx) })), missing: hit ? hit.missing : [] };
}

// --------------------------------------------------------------------------
// Registers
// --------------------------------------------------------------------------

function certificateDerive(rec, ctx) {
  const today = (ctx && ctx.today) || S.today();
  const rule = RULES[rec.certType] || RULES.other;
  const st = certState(rec, today);
  const warnings = [];
  if (st.state === "expired") warnings.push(`${rule.label} expired on ${st.expires}. Arrange a new one now.`);
  else if (st.state === "due") warnings.push(`${rule.label} expires in ${st.daysLeft} days.`);
  if (!rec.issued && !rec.expires && rule.months) warnings.push("No issue or expiry date, so the renewal can't be worked out.");
  if (rec.certType === "epc" && rec.rating && ["F", "G"].includes(rec.rating)) {
    warnings.push(`EPC rating ${rec.rating}: below the E minimum for letting (MEES). Improve it or register an exemption before letting.`);
  }
  if (!rec.documentUrl) warnings.push("No copy of the document is linked.");
  let flag = st.state === "expired" ? "Expired" : st.state === "due" ? "Due soon" : null;
  if (!flag && rec.toConfirm) flag = "To confirm";
  return {
    expiresOn: st.expires,
    daysLeft: st.daysLeft,
    _flag: flag || undefined,
    _warnings: warnings.length ? warnings : undefined,
    _rule: rule.explain ? `${rule.label}. ${rule.explain}${rule.law ? ` (${rule.law})` : ""}` : undefined,
  };
}

const certificates = {
  name: "certificates",
  label: "Certificates",
  singular: "Certificate",
  prefix: "CE",
  columns: ["property", "certType", "issued", "expiresOn", "daysLeft"],
  help: "Gas, electrical, EPC, deposit, alarms, right to rent and the rest. Leave the expiry blank and it is worked out from the issue date.",
  title: (r) => `${(RULES[r.certType] || RULES.other).label}${r.reference ? ` ${r.reference}` : ""}`,
  fields: [
    { key: "property", label: "Property", type: "ref", ref: "properties", required: true },
    { key: "tenancy", label: "Tenancy", type: "ref", ref: "tenancies", help: "For deposit, right to rent and alarm checks, which belong to one tenancy." },
    { key: "certType", label: "Type", type: "select", options: CERT_TYPES, required: true },
    { key: "issued", label: "Issued or checked", type: "date" },
    { key: "expires", label: "Expires", type: "date", help: "Leave blank to work it out from the issue date." },
    { key: "reference", label: "Reference", type: "text", placeholder: "Certificate or scheme number" },
    { key: "rating", label: "EPC rating", type: "select", options: ["A", "B", "C", "D", "E", "F", "G"] },
    { key: "contractor", label: "Done by", type: "text" },
    { key: "documentUrl", label: "Document", type: "url" },
    { key: "copyToTenant", label: "Copy given to tenant", type: "date" },
    { key: "toConfirm", label: "To confirm", type: "bool", help: "Loaded from an old document; someone still has to check it." },
    { key: "remarks", label: "Notes", type: "textarea" },
    { key: "expiresOn", label: "Expiry", type: "date", computed: true },
    { key: "daysLeft", label: "Days left", type: "number", computed: true },
  ],
  validate(rec) {
    if (rec.issued && rec.expires && rec.expires < rec.issued) core.fail("The expiry is before the issue date.");
  },
  derive: certificateDerive,
};

const obligations = {
  name: "obligations",
  label: "Obligations",
  singular: "Obligation",
  prefix: "OB",
  columns: ["due", "category", "owner", "status"],
  help: "Dated duties: tax, insurance, licences, grant claims, board matters. A recurring one rolls forward when marked done.",
  title: (r) => r.title,
  fields: [
    { key: "title", label: "What", type: "text", required: true },
    { key: "category", label: "Category", type: "select", options: ["tax", "insurance", "finance", "legal", "planning", "grant", "heritage", "health-safety", "lettings", "governance", "other"] },
    { key: "due", label: "Due", type: "date" },
    { key: "owner", label: "Who", type: "text" },
    { key: "recurs", label: "Repeats", type: "select", options: [["none", "Does not repeat"], ["monthly", "Monthly"], ["quarterly", "Quarterly"], ["yearly", "Yearly"], ["every-2-years", "Every 2 years"], ["every-5-years", "Every 5 years"]], default: "none" },
    { key: "status", label: "Status", type: "select", options: ["open", "done"], default: "open" },
    { key: "property", label: "Property", type: "ref", ref: "properties" },
    { key: "doneOn", label: "Done on", type: "date" },
    { key: "documentUrl", label: "Document", type: "url" },
    { key: "toConfirm", label: "To confirm", type: "bool", help: "Loaded from an old document; someone still has to check it." },
    { key: "remarks", label: "Notes", type: "textarea" },
  ],
  derive(rec, ctx) {
    const today = (ctx && ctx.today) || S.today();
    if (rec.status === "done") return { _flag: rec.toConfirm ? "To confirm" : undefined };
    const u = core.urgency(rec.due, today);
    const warnings = [];
    if (u === "overdue") warnings.push(`Overdue since ${rec.due}.`);
    return {
      _flag: u === "overdue" ? "Overdue" : u === "due" ? "Due soon" : rec.toConfirm ? "To confirm" : undefined,
      _warnings: warnings.length ? warnings : undefined,
    };
  },
};

// --------------------------------------------------------------------------
// Recurring obligations
// --------------------------------------------------------------------------

// Marks an obligation done and, if it repeats, makes the next one. Returns
// { done, next } as records to save.
function completeObligation(rec, by, today) {
  const reg = obligations;
  if (rec.status === "done") core.fail("That obligation is already done.");
  const done = core.update(reg, rec, { status: "done", doneOn: today }, by);
  const months = RECURS[rec.recurs] || 0;
  if (!months) return { done, next: null };
  // Move on from the due date, not today, so a late filing doesn't drift the
  // cycle. A missed quarter is not skipped: each return still has to be made.
  const due = core.addMonthsExact(rec.due || today, months);
  const keep = {};
  for (const f of reg.fields) if (!f.computed) keep[f.key] = rec[f.key];
  const next = core.create(reg, { ...keep, due, status: "open", doneOn: null }, { by });
  next.history[0].detail = `Next ${rec.recurs.replace(/-/g, " ")} occurrence after ${rec.id}`;
  next.previous = rec.id;
  done.history.push({ at: new Date().toISOString(), by, action: "rolled forward", detail: `Next due ${due} as ${next.id}` });
  done.next = next.id;
  return { done, next };
}

// --------------------------------------------------------------------------
// Calendar, overview and digest
// --------------------------------------------------------------------------

async function propertyNames(ctx) {
  return new Map((await loadSafe(ctx, "properties")).map((p) => [p.id, p.name || p.id]));
}

async function calendarItems(ctx) {
  const names = await propertyNames(ctx);
  const items = [];
  const certs = currentCerts((await loadSafe(ctx, "certificates")).filter((c) => c.certType));
  for (const c of certs) {
    const exp = expiryOf(c);
    if (!exp) continue;
    const rule = RULES[c.certType] || RULES.other;
    items.push({
      date: exp,
      title: `${rule.label} expires: ${names.get(c.property) || c.property}`,
      kind: "certificate",
      ref: { reg: "certificates", id: c.id },
      note: c.reference ? `Ref ${c.reference}` : undefined,
    });
  }
  const g = await gaps(ctx);
  for (const p of g.properties) {
    for (const m of p.missing) {
      const what = m.problem === "expired" ? `${m.label} expired` : `No ${m.label.toLowerCase()} on file`;
      items.push({
        date: ctx.today,
        title: `${what}: ${p.name}${m.tenant ? ` (${m.tenant})` : ""}`,
        kind: "gap",
        ref: m.cert ? { reg: "certificates", id: m.cert } : { reg: "properties", id: p.property },
        note: (RULES[m.certType] || RULES.other).law || undefined,
      });
    }
  }
  for (const o of await loadSafe(ctx, "obligations")) {
    if (o.status === "done") continue;
    items.push({
      date: o.due || null,
      title: o.title + (o.property && names.get(o.property) ? `: ${names.get(o.property)}` : ""),
      kind: "obligation",
      ref: { reg: "obligations", id: o.id },
      owner: o.owner || undefined,
      note: o.toConfirm ? "To confirm" : o.category ? o.category.replace(/-/g, " ") : undefined,
    });
  }
  return items;
}

async function summary(ctx) {
  const today = ctx.today;
  const certs = currentCerts((await loadSafe(ctx, "certificates")).filter((c) => c.certType));
  let expired = 0;
  let dueSoon = 0;
  for (const c of certs) {
    const st = certState(c, today).state;
    if (st === "expired") expired++;
    else if (st === "due") dueSoon++;
  }
  const g = await gaps(ctx);
  const open = (await loadSafe(ctx, "obligations")).filter((o) => o.status !== "done");
  return {
    certificates: certs.length,
    certificatesExpired: expired,
    certificatesDue: dueSoon,
    checked: g.checked,
    dwellingsWithGaps: g.properties.filter((p) => p.kind === "dwelling").length,
    unitsWithGaps: g.properties.filter((p) => p.kind !== "dwelling").length,
    gaps: g.total,
    inDispute: g.properties.filter((p) => p.inDispute).length,
    obligationsOpen: open.length,
    obligationsOverdue: open.filter((o) => core.urgency(o.due, today) === "overdue").length,
    obligationsDue: open.filter((o) => core.urgency(o.due, today) === "due").length,
  };
}

function itemLine(o) {
  return `- ${o.date || "no date"}  ${o.title}${o.owner ? ` [${o.owner}]` : ""}`;
}

// The weekly email as plain text lines.
async function digest(ctx, opts = {}) {
  const items = opts.calendar ? await opts.calendar(ctx) : (await calendarItems(ctx)).map((o) => ({ ...o, urgency: core.urgency(o.date, ctx.today) }));
  // Gaps are listed once as a count, not line by line.
  const overdue = items.filter((o) => o.urgency === "overdue" && o.kind !== "gap");
  const due = items.filter((o) => o.urgency === "due" && o.kind !== "gap");
  const g = await gaps(ctx);
  const lines = [`Witherslack Hall Estate: the week from ${ctx.today}`, ""];
  if (g.total) {
    lines.push(`Compliance gaps: ${g.total} missing or expired certificates across ${g.properties.length} let properties.`);
    for (const p of g.properties.slice(0, 10)) lines.push(`- ${p.name}: ${p.missing.map((m) => (m.problem === "expired" ? `${m.certType} expired` : m.certType)).join(", ")}`);
    if (g.properties.length > 10) lines.push(`- and ${g.properties.length - 10} more`);
    lines.push("");
  } else {
    lines.push("Compliance gaps: none found.", "");
  }
  lines.push(`Overdue (${overdue.length}):`);
  lines.push(...(overdue.length ? overdue.slice(0, 40).map(itemLine) : ["- nothing"]));
  lines.push("", `Due in the next 30 days (${due.length}):`);
  lines.push(...(due.length ? due.slice(0, 40).map(itemLine) : ["- nothing"]));
  // Other modules add their own few lines (scorecard, cash, Direct Debit).
  if (opts.extra) {
    try {
      lines.push("", ...(await opts.extra(ctx)));
    } catch (err) {
      console.error("Digest extra failed", err);
    }
  }
  lines.push("", `The full calendar: ${digestLink()}`);
  return { lines, overdue: overdue.length, due: due.length, gaps: g.total };
}

async function sendDigest(ctx, opts = {}) {
  const email = require("../email");
  const to = String(process.env.ESTATE_DIGEST_TO || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!email.isEmailConfigured()) return { sent: false, reason: "Email is not set up (RESEND_API_KEY)." };
  if (!to.length) return { sent: false, reason: "No recipients in ESTATE_DIGEST_TO." };
  const d = await digest(ctx, opts);
  const from = process.env.ESTATE_FROM_EMAIL || process.env.RESEND_FROM_EMAIL || undefined;
  await email.sendEmail({ to, from, subject: `Estate compliance: ${d.overdue} overdue, ${d.due} due soon`, text: d.lines.join("\n") });
  return { sent: true, overdue: d.overdue, due: d.due, gaps: d.gaps };
}

// --------------------------------------------------------------------------
// Routes and record pages
// --------------------------------------------------------------------------

const routes = {
  "GET gaps": async ({ ctx }) => {
    const g = await gaps(ctx);
    return { today: ctx.today, ...g, rules: RULES };
  },

  "GET certrules": async () => ({ rules: RULES }),

  // Marks an obligation done; a repeating one gets its next occurrence.
  "POST obligationdone": async ({ user, body, ctx }) => {
    const { store } = require("../store");
    const E = require("./index");
    const id = String((body && body.id) || "");
    const rec = await store.get(E.collection("obligations"), id);
    if (!rec) core.fail("That obligation was not found.");
    const { done, next } = completeObligation(rec, user.email, ctx.today);
    await store.put(E.collection("obligations"), done);
    if (next) await store.put(E.collection("obligations"), next);
    ctx.forget("obligations");
    try {
      await store.log("activity", { at: new Date().toISOString(), by: user.email, action: "marked obligation done", ref: rec.id, detail: next ? `${rec.title}, next due ${next.due}` : rec.title }, 2000);
    } catch (err) {
      console.error("Activity log failed", err);
    }
    return { record: done, next };
  },
};

async function related(regName, rec, ctx) {
  if (regName === "certificates") {
    const others = (await loadSafe(ctx, "certificates")).filter((c) => c.id !== rec.id && c.property === rec.property && c.certType === rec.certType);
    return { earlier: others.map((c) => ({ ...c, ...certificateDerive(c, ctx), _title: certificates.title(c) })) };
  }
  if (regName === "obligations") {
    const all = await loadSafe(ctx, "obligations");
    return { chain: all.filter((o) => o.id !== rec.id && (o.previous === rec.id || o.next === rec.id || rec.previous === o.id || rec.next === o.id)).map((o) => ({ ...o, _title: o.title })) };
  }
  return undefined;
}

module.exports = {
  area: "estate",
  registers: [certificates, obligations],
  routes,
  related,
  obligations: calendarItems,
  summary,
  digest: async (ctx) => (await digest(ctx)).lines,
  sendDigest,
  // For other modules and tests.
  RULES,
  RECURS,
  expiryOf,
  certState,
  gaps,
  propertyCompliance,
  completeObligation,
};
