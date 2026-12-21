// People who work on the estate, and the tickets (qualifications) they hold.
//
// This is HR data, so it sits in the "people" access area and keeps to the
// minimum the estate needs to run safely and lawfully (UK GDPR data
// minimisation): who someone is, what they do, for which business, whether the
// statutory paperwork is done, and which tickets they hold. No home addresses,
// NI numbers, pay or health data: payroll stays in the payroll software.

const core = require("./core");

const BUSINESSES = ["estate", "woodlands", "orchards", "halecat", "office", "board", "adviser", "contractor"];
const TYPES = ["employee", "apprentice", "contractor", "freelance", "board", "adviser", "volunteer"];
// Paperwork (written statement, right-to-work check) is owed to these.
const STAFF = ["employee", "apprentice"];

const TICKET_TYPES = [
  ["chainsaw-cs30", "Chainsaw CS30 (maintenance and cross-cutting)"],
  ["chainsaw-cs31", "Chainsaw CS31 (felling small trees)"],
  ["chainsaw-cs38", "Chainsaw CS38 (tree climbing and aerial rescue)"],
  ["first-aid", "First aid at work"],
  ["emergency-first-aid", "Emergency first aid at work"],
  ["pa1", "PA1 (pesticides foundation)"],
  ["pa6", "PA6 (hand-held pesticide application)"],
  ["food-hygiene-2", "Food hygiene level 2"],
  ["food-hygiene-3", "Food hygiene level 3"],
  ["personal-licence", "Personal licence (alcohol)"],
  ["atv-quad", "ATV (quad bike)"],
  ["tractor-lantra", "Tractor driving (Lantra)"],
  ["manual-handling", "Manual handling"],
  ["driving-licence-check", "Driving licence check"],
  ["dbs", "DBS check"],
  ["other", "Other"],
];

// Where a qualification lapses and the certificate often carries no date,
// assume this many years from issue. First aid certificates last 3 years
// (HSE guidance); food hygiene refresher every 3 years is the FSA
// recommendation; DBS has no expiry but a recheck every 3 years is good
// practice. Everything else: no assumed expiry.
const DEFAULT_YEARS = { "first-aid": 3, "emergency-first-aid": 3, "food-hygiene-2": 3, "food-hygiene-3": 3, dbs: 3 };

const SOON_DAYS = 60;

function ticketLabel(type) {
  const hit = TICKET_TYPES.find((t) => t[0] === type);
  return hit ? hit[1] : "Ticket";
}

// The date a ticket needs renewing: its own expiry, or the assumed one.
function renewBy(t) {
  if (t.expires) return t.expires;
  const years = DEFAULT_YEARS[t.ticketType];
  if (years && t.issued) return core.addMonthsExact(t.issued, years * 12);
  return null;
}

function isCurrentPerson(p) {
  return p && !p.archived && p.status !== "left";
}

function isForestry(p) {
  return p.business === "woodlands" || /forest|wood|chainsaw|arb|tree|felling/i.test(p.role || "");
}

function hasLiveChainsaw(tickets, today) {
  return tickets.some((t) => /^chainsaw-/.test(t.ticketType || "") && (!renewBy(t) || renewBy(t) >= today));
}

// A person's tickets, keeping only the newest of each type: an old first aid
// certificate replaced by a new one should not still raise an alarm.
function latestTickets(tickets) {
  const best = new Map();
  for (const t of tickets) {
    if (t.archived) continue;
    const key = `${t.person}|${t.ticketType}|${t.ticketType === "other" ? t.id : ""}`;
    const prev = best.get(key);
    if (!prev || String(t.issued || "") > String(prev.issued || "")) best.set(key, t);
  }
  return [...best.values()];
}

async function ticketsFor(personId, ctx) {
  return (await ctx.load("tickets")).filter((t) => t.person === personId && !t.archived);
}

// Staff housing should be a service occupancy (or marked as staff housing on
// the tenancy). Read defensively: the tenancies register belongs to another
// module and its fields may grow.
function housingProblem(tenancy) {
  if (!tenancy) return "The staff housing tenancy linked here can't be found.";
  if (tenancy.tenancyType === "service" || tenancy.staffHousing === true) return null;
  return "Staff housing is linked, but that tenancy is not set up as a service occupancy. Check the occupancy terms, as a service occupancy ends with the job and an AST does not.";
}

async function derivePerson(p, ctx) {
  const today = ctx.today;
  const tickets = await ticketsFor(p.id, ctx);
  const latest = latestTickets(tickets);
  const soonLimit = core.addMonthsExact(today, 2);
  const expiring = latest.filter((t) => renewBy(t) && renewBy(t) <= soonLimit);

  const warnings = [];
  let flag = null;
  if (isCurrentPerson(p)) {
    const staff = STAFF.includes(p.employmentType);
    if (staff && !p.contractHeld) {
      warnings.push("No written contract held. Employees and workers must have a written statement of particulars from day one (Employment Rights Act 1996, s.1).");
      flag = flag || "No contract";
    }
    if (staff && !p.rightToWorkChecked) {
      warnings.push("No right-to-work check recorded. The civil penalty is up to £60,000 per illegal worker (Immigration, Asylum and Nationality Act 2006, from 2024). Check documents before the first day and keep a copy.");
      flag = flag || "No RTW check";
    }
    if (isForestry(p) && ["employee", "apprentice", "contractor", "freelance"].includes(p.employmentType) && !hasLiveChainsaw(tickets, today)) {
      warnings.push("Forestry role with no current chainsaw ticket on file. Chainsaw users need Lantra or NPTC certification (PUWER 1998); for a contractor, get a copy of theirs.");
    }
    if (p.employmentType === "apprentice" && p.endDate && p.endDate < today) {
      warnings.push(`The apprenticeship end date (${p.endDate}) has passed. Record the outcome: kept on, finished or left.`);
    }
    if (p.housing) {
      const tenancy = (await ctx.load("tenancies")).find((t) => t.id === p.housing);
      const problem = housingProblem(tenancy);
      if (problem) warnings.push(problem);
    }
    if (expiring.length) warnings.push(`${expiring.length} ticket(s) expired or expiring within ${SOON_DAYS} days.`);
  }
  if (!flag && p.toConfirm) flag = "To confirm";
  return { tickets: tickets.length, ticketsExpiring: expiring.length, _warnings: warnings, _flag: flag || undefined };
}

async function deriveTicket(t, ctx) {
  const due = renewBy(t);
  const out = { renewBy: due, _warnings: [] };
  if (due && !t.expires) out._warnings.push(`No expiry on the certificate. Renewal assumed by ${due} (${DEFAULT_YEARS[t.ticketType]} years from issue).`);
  if (due && due < ctx.today) {
    out._flag = "Expired";
    out._warnings.push("This ticket has expired. Book a refresher, and stop work that needs it until renewed.");
  } else if (due && core.daysBetween(ctx.today, due) <= SOON_DAYS) {
    out._flag = "Expiring";
  } else if (t.toConfirm) {
    out._flag = "To confirm";
  }
  return out;
}

const people = {
  name: "people",
  label: "People",
  singular: "Person",
  prefix: "PE",
  help: "Staff, apprentices, contractors, the board and advisers. Keep only what the estate needs: no home addresses, NI numbers, pay or health details. Payroll stays in the payroll software.",
  columns: ["role", "business", "employmentType", "tickets", "status"],
  title: (r) => r.name,
  fields: [
    { key: "name", label: "Name", type: "text", required: true, group: "Role" },
    { key: "role", label: "Role", type: "text", group: "Role", placeholder: "e.g. Forester" },
    { key: "business", label: "Business", type: "select", options: BUSINESSES, group: "Role" },
    { key: "manager", label: "Manager", type: "ref", ref: "people", group: "Role" },
    { key: "status", label: "Status", type: "select", options: ["current", "left"], default: "current", group: "Role" },
    { key: "employmentType", label: "Type", type: "select", options: TYPES, group: "Employment" },
    { key: "employer", label: "Employer", type: "text", group: "Employment", placeholder: "e.g. Nick Stanley t/a Witherslack Hall Estate", help: "The legal employer named on the contract." },
    { key: "startDate", label: "Start date", type: "date", group: "Employment" },
    { key: "endDate", label: "End date", type: "date", group: "Employment", help: "For apprentices, the planned end of the apprenticeship." },
    { key: "hoursPerWeek", label: "Hours a week", type: "number", min: 0, max: 100, group: "Employment" },
    { key: "contractHeld", label: "Written contract held", type: "bool", group: "Employment", help: "A written statement of particulars is due on or before the first day (Employment Rights Act 1996, s.1)." },
    { key: "rightToWorkChecked", label: "Right-to-work check done", type: "bool", group: "Employment", help: "Original documents or a Home Office share code, checked before work starts, with a dated copy kept." },
    { key: "housing", label: "Staff housing", type: "ref", ref: "tenancies", group: "Employment", help: "The tenancy for the house that comes with the job, if any." },
    { key: "workEmail", label: "Work email", type: "email", group: "Contact" },
    { key: "phone", label: "Phone", type: "text", group: "Contact" },
    { key: "emergencyContact", label: "Emergency contact", type: "text", group: "Contact", help: "Name and phone number, nothing more." },
    { key: "remarks", label: "Notes", type: "textarea", group: "Contact", help: "Work matters only. No health or disciplinary details here." },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Contact", help: "Loaded from an old document and still to be checked." },
    { key: "tickets", label: "Tickets", type: "number", computed: true },
    { key: "ticketsExpiring", label: "Tickets expiring", type: "number", computed: true },
  ],
  derive: derivePerson,
  validate(rec) {
    if (rec.startDate && rec.endDate && rec.endDate < rec.startDate) core.fail("The end date is before the start date.");
    if (rec.manager && rec.manager === rec.id) core.fail("Someone can't be their own manager.");
  },
};

const tickets = {
  name: "tickets",
  label: "Tickets",
  singular: "Ticket",
  prefix: "TK",
  help: "Qualifications and checks staff need for their work: chainsaw (Lantra or NPTC), first aid, pesticides (PA1 and PA6), food hygiene, the personal licence for alcohol sales at the Orchards, ATV and tractor, DBS. Upload nothing sensitive; a reference number is enough.",
  columns: ["person", "ticketType", "issued", "renewBy"],
  title: (r) => ticketLabel(r.ticketType),
  fields: [
    { key: "person", label: "Person", type: "ref", ref: "people", required: true },
    {
      key: "ticketType",
      label: "Ticket",
      type: "select",
      options: TICKET_TYPES,
      required: true,
      help: "Chainsaw CS30/CS31/CS38: Lantra or NPTC, needed to use a chainsaw at work. PA1 and PA6: needed to apply pesticides (Plant Protection Products (Sustainable Use) Regulations 2012). Personal licence: needed to authorise alcohol sales at the Orchards. First aid and emergency first aid: 3 years.",
    },
    { key: "issued", label: "Issued", type: "date" },
    { key: "expires", label: "Expires", type: "date", help: "Leave blank if the certificate has no date. First aid, food hygiene and DBS then assume 3 years from issue." },
    { key: "provider", label: "Provider", type: "text", placeholder: "e.g. Lantra, NPTC, St John Ambulance" },
    { key: "reference", label: "Reference", type: "text", help: "Certificate or card number." },
    { key: "toConfirm", label: "To confirm", type: "bool" },
    { key: "renewBy", label: "Renew by", type: "date", computed: true },
  ],
  derive: deriveTicket,
  validate(rec) {
    if (rec.issued && rec.expires && rec.expires < rec.issued) core.fail("The expiry date is before the issue date.");
  },
};

// --------------------------------------------------------------------------
// Calendar, overview, record pages
// --------------------------------------------------------------------------

async function obligations(ctx) {
  const all = await ctx.load("people");
  const byId = new Map(all.map((p) => [p.id, p]));
  const out = [];
  for (const t of latestTickets(await ctx.load("tickets"))) {
    const p = byId.get(t.person);
    const due = renewBy(t);
    if (!due || !isCurrentPerson(p)) continue;
    out.push({
      date: due,
      title: `${ticketLabel(t.ticketType)} expires: ${p.name}`,
      kind: "people",
      ref: { reg: "tickets", id: t.id },
      owner: "Office",
      note: t.expires ? undefined : "Assumed expiry, the certificate has no date.",
    });
  }
  for (const p of all) {
    if (!isCurrentPerson(p) || !STAFF.includes(p.employmentType)) continue;
    const ref = { reg: "people", id: p.id };
    if (p.employmentType === "apprentice" && p.endDate) {
      out.push({ date: p.endDate, title: `Apprenticeship ends: ${p.name}`, kind: "people", ref, owner: "Office" });
    }
    if (!p.contractHeld) out.push({ date: ctx.today, title: `No written contract: ${p.name}`, kind: "people", ref, owner: "Office", note: "Written statement due from day one." });
    if (!p.rightToWorkChecked) out.push({ date: ctx.today, title: `No right-to-work check: ${p.name}`, kind: "people", ref, owner: "Office" });
  }
  return out;
}

async function summary(ctx) {
  const current = (await ctx.load("people")).filter(isCurrentPerson);
  const byId = new Map(current.map((p) => [p.id, p]));
  const headcount = {};
  for (const p of current) {
    const b = p.business || "unassigned";
    const type = p.employmentType || "unassigned";
    headcount[b] = headcount[b] || { total: 0 };
    headcount[b][type] = (headcount[b][type] || 0) + 1;
    headcount[b].total += 1;
  }
  const staff = current.filter((p) => STAFF.includes(p.employmentType));
  const limit = core.addMonthsExact(ctx.today, 2);
  const expiring = latestTickets(await ctx.load("tickets"))
    .filter((t) => byId.has(t.person) && renewBy(t) && renewBy(t) <= limit)
    .map((t) => ({ id: t.id, person: byId.get(t.person).name, personId: t.person, ticket: ticketLabel(t.ticketType), date: renewBy(t), urgency: core.urgency(renewBy(t), ctx.today) }))
    .sort((a, b) => a.date.localeCompare(b.date));
  return {
    current: current.length,
    staff: staff.length,
    headcount,
    missingContracts: staff.filter((p) => !p.contractHeld).length,
    missingRtw: staff.filter((p) => !p.rightToWorkChecked).length,
    ticketsExpiring: expiring.length,
    expiring: expiring.slice(0, 10),
  };
}

async function related(regName, rec, ctx) {
  if (regName === "people") {
    const tickets = [];
    for (const t of await ticketsFor(rec.id, ctx)) tickets.push({ ...t, ...(await deriveTicket(t, ctx)), _title: ticketLabel(t.ticketType) });
    tickets.sort((a, b) => String(a.renewBy || "9999").localeCompare(String(b.renewBy || "9999")));
    let housing = null;
    if (rec.housing) {
      const t = (await ctx.load("tenancies")).find((x) => x.id === rec.housing);
      if (t) {
        const prop = (await ctx.load("properties")).find((x) => x.id === t.property);
        // Only what the people page needs; rent and terms stay in the estate area.
        housing = { id: t.id, tenant: t.tenant, property: prop ? prop.name : t.property, tenancyType: t.tenancyType || null, startDate: t.startDate || null, status: t.status || null, staffHousing: t.staffHousing === true };
      }
    }
    const reports = (await ctx.load("people")).filter((p) => p.manager === rec.id && isCurrentPerson(p)).map((p) => ({ id: p.id, name: p.name, role: p.role || null }));
    return { tickets, housing, reports };
  }
  if (regName === "tickets") {
    const p = (await ctx.load("people")).find((x) => x.id === rec.person);
    return { person: p ? { id: p.id, name: p.name, role: p.role || null, business: p.business || null, status: p.status || null } : null };
  }
  return undefined;
}

module.exports = {
  area: "people",
  registers: [people, tickets],
  obligations,
  summary,
  related,
  // For tests and other modules.
  renewBy,
  ticketLabel,
  DEFAULT_YEARS,
};
