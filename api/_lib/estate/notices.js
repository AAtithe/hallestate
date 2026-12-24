// Tenancy notices and letters, as plain data the browser lays out and prints.
//
//   section13(..)  the figures and date checks for a rent increase notice on an
//                  assured periodic tenancy in England. It is NOT the notice:
//                  the prescribed form (Form 4A) must be used, and this sheet
//                  gives the figures to fill it in.
//   statement(..)  a rent statement for the current rent year, with the balance brought forward
//   arrears(..)    a first, polite reminder about unpaid rent
//
// This file only works on data passed in. properties.js loads the records and
// works out the rent schedule, so there is no circular require.

const core = require("./core");

// The Renters' Rights Act 2025 provisions for assured tenancies in England start on this date.
const RRA_START = "2026-05-01";

const PERIOD_MONTHS = { monthly: 1, quarterly: 3, "half-yearly": 6, yearly: 12 };
const PERIOD_WORD = { monthly: "month", quarterly: "quarter", "half-yearly": "half-year", yearly: "year" };

// Only these tenancy types are assured periodic tenancies that section 13 covers.
// Since 1 May 2026 an AST in England is a periodic assured tenancy.
const SECTION13_TYPES = ["ast", "periodic"];

function landlord() {
  return {
    name: process.env.ESTATE_LANDLORD_NAME || "Witherslack Hall Estate",
    address: process.env.ESTATE_LANDLORD_ADDRESS || "Estate Office, Halecat, Witherslack, Grange-over-Sands LA11 6RT",
  };
}

function gbp(pence) {
  const p = Number(pence) || 0;
  return (p < 0 ? "-£" : "£") + (Math.abs(p) / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function addDays(iso, days) {
  const t = new Date(`${iso}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
}

function longDate(iso) {
  if (!iso) return "";
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

function frequencyOf(t) {
  return PERIOD_MONTHS[t.rentFrequency] ? t.rentFrequency : "monthly";
}

// The rent for one period, rounded to the penny.
function perPeriod(yearly, frequency) {
  return Math.round((Number(yearly) || 0) / (12 / PERIOD_MONTHS[frequency]));
}

function propertyBlock(p) {
  p = p || {};
  return { id: p.id || null, name: p.name || "", address: [p.address, p.postcode].filter(Boolean).join(", ") || p.name || "" };
}

// --------------------------------------------------------------------------
// Section 13 rent increase
// --------------------------------------------------------------------------

// The minimum notice under Housing Act 1988 s13(2)(a): six months for a yearly
// tenancy, one month for monthly or shorter periods, otherwise one period.
function minimumNoticeMonths(frequency) {
  if (frequency === "yearly") return 6;
  return PERIOD_MONTHS[frequency] || 1;
}

// The earliest date a new rent may start, and every rule that sets a floor.
function section13Dates(t, served) {
  const frequency = frequencyOf(t);
  const rules = [];
  const months = minimumNoticeMonths(frequency);
  rules.push({
    rule: "notice",
    date: core.addMonthsExact(served, months),
    text: frequency === "yearly"
      ? "A yearly tenancy needs at least six months' notice."
      : frequency === "monthly"
        ? "A monthly tenancy needs at least one month's notice."
        : `A ${frequency} tenancy needs at least one rent period (${months} months) of notice.`,
  });
  // The first increase cannot take effect within 52 weeks of the tenancy
  // starting, and later ones within 52 weeks of the last increase.
  const from = t.lastIncrease || t.startDate;
  if (from) {
    rules.push({
      rule: "52-weeks",
      date: addDays(from, 364),
      text: t.lastIncrease
        ? `No sooner than 52 weeks after the last increase on ${longDate(t.lastIncrease)}.`
        : `No sooner than 52 weeks after the tenancy began on ${longDate(t.startDate)}, as no earlier increase is recorded.`,
    });
  }
  if (served >= RRA_START) {
    rules.push({ rule: "rra-two-months", date: core.addMonthsExact(served, 2), text: "From 1 May 2026 the Renters' Rights Act 2025 requires at least two months' notice." });
  }
  const earliest = rules.reduce((max, r) => (r.date > max ? r.date : max), served);
  return { frequency, rules, earliest };
}

// The first rent period date on or after a date, counted from the tenancy start.
// Notices have traditionally set the new rent to start on a period date; it
// avoids any argument about apportioning rent.
function nextPeriodDate(t, onOrAfter) {
  if (!t.startDate) return onOrAfter;
  const months = PERIOD_MONTHS[frequencyOf(t)];
  let k = Math.max(0, Math.floor(core.daysBetween(t.startDate, onOrAfter) / 31 / months) - 1);
  let d = core.addMonthsExact(t.startDate, k * months);
  while (d < onOrAfter) d = core.addMonthsExact(t.startDate, ++k * months);
  return d;
}

function section13({ tenancy: t, property, today, newRent, startDate, served }) {
  served = served || today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(served)) core.fail("The date of service must be a date.");
  if (startDate && !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) core.fail("The start date must be a date.");
  const rent = newRent === undefined || newRent === null || newRent === "" ? null : Number(newRent);
  if (rent !== null && !Number.isInteger(rent)) core.fail("The new rent must be a whole number of pence.");

  const { frequency, rules, earliest } = section13Dates(t, served);
  const earliestPeriodStart = nextPeriodDate(t, earliest);
  const start = startDate || earliestPeriodStart;
  const errors = [];
  if (!SECTION13_TYPES.includes(t.tenancyType)) {
    errors.push("Section 13 applies to assured periodic tenancies. This tenancy is not recorded as one, so check the right procedure before serving anything.");
  }
  if (rent === null || rent <= 0) errors.push("Enter the proposed new rent a year.");
  else if (t.rent && rent <= t.rent) errors.push("The new rent is not higher than the current rent.");
  if (served < today) errors.push("The date of service is in the past.");
  for (const r of rules) {
    if (start < r.date) errors.push(`${r.text} The new rent cannot start before ${longDate(r.date)}.`);
  }

  const notes = [
    "Use the prescribed form: Form 4A (Housing Act 1988 section 13), in the version updated for the Renters' Rights Act 2025. This sheet only gives the figures to complete it. It is not the notice.",
    "Rent can only be increased this way once a year. The tenant can refer the notice to the First-tier Tribunal before the new rent starts.",
  ];
  if (startDate && t.startDate && startDate !== nextPeriodDate(t, startDate)) {
    notes.push(`The start date is not a rent period date. The nearest period date on or after it is ${longDate(nextPeriodDate(t, startDate))}.`);
  }
  if (t.tenancyType === "regulated") notes.push("Regulated tenancies use the fair rent registered by the Rent Officer, not section 13.");

  const current = Number(t.rent) || 0;
  return {
    type: "section13",
    title: "Rent increase: figures for Form 4A",
    landlord: landlord(),
    tenant: t.tenant,
    tenancy: t.id,
    property: propertyBlock(property),
    tenancyType: t.tenancyType || null,
    frequency,
    periodWord: PERIOD_WORD[frequency],
    tenancyStart: t.startDate || null,
    lastIncrease: t.lastIncrease || null,
    currentRent: current,
    currentRentPerPeriod: perPeriod(current, frequency),
    newRent: rent,
    newRentPerPeriod: rent ? perPeriod(rent, frequency) : null,
    increase: rent ? rent - current : null,
    increasePercent: rent && current ? Math.round(((rent - current) / current) * 1000) / 10 : null,
    served,
    startDate: start,
    earliestStart: earliest,
    earliestPeriodStart,
    rules,
    errors,
    ok: errors.length === 0,
    prescribedForm: "Form 4A",
    notes,
  };
}

// --------------------------------------------------------------------------
// Rent statement
// --------------------------------------------------------------------------

// detail = { position, dues: [{date, amount}], receipts: [rentReceipt] } for this rent
// year. Anything owed or in credit from before it opens the statement.
function statement({ tenancy: t, property, today, detail }) {
  const pos = detail.position;
  if (!t.rent) core.fail("No rent is recorded for this tenancy.");
  if (pos.tracked === false) core.fail("Rent received is not being recorded for this tenancy yet, so there is no statement. Set \"Receipts recorded from\" on the tenancy first.");
  const lines = [];
  const bf = pos.broughtForward || 0;
  for (const d of detail.dues) lines.push({ date: d.date, text: "Rent due", charge: d.amount, paid: 0 });
  for (const r of detail.receipts) lines.push({ date: r.date, text: `Received${r.method ? ` (${r.method.replace(/-/g, " ")})` : ""}${r.reference ? `, ${r.reference}` : ""}`, charge: 0, paid: Number(r.amount) || 0 });
  // Charges before payments on the same day, so a payment on the due date nets off.
  lines.sort((a, b) => a.date.localeCompare(b.date) || b.charge - a.charge);
  if (bf) lines.unshift({ date: pos.rentYearStart, text: bf > 0 ? "Balance brought forward" : "Credit brought forward", charge: Math.max(0, bf), paid: Math.max(0, -bf) });
  let balance = 0;
  for (const l of lines) {
    balance += l.charge - l.paid;
    l.balance = balance;
  }
  const frequency = frequencyOf(t);
  const notes = [];
  if (t.vatOnRent) notes.push("Rent is shown before VAT. VAT is charged at the standard rate on each invoice.");
  if (pos.nextRentDue) notes.push(`Next rent due ${longDate(pos.nextRentDue)}.`);
  return {
    type: "statement",
    title: "Rent statement",
    landlord: landlord(),
    date: today,
    tenant: t.tenant,
    tenancy: t.id,
    property: propertyBlock(property),
    rent: Number(t.rent) || 0,
    frequency,
    periodWord: PERIOD_WORD[frequency],
    from: pos.rentYearStart,
    to: today,
    lines,
    totals: { broughtForward: bf, due: pos.rentDueToDate, received: pos.receivedToDate, arrears: pos.arrears, credit: pos.credit },
    balance,
    notes,
  };
}

// --------------------------------------------------------------------------
// Arrears letter
// --------------------------------------------------------------------------

// The periods not fully paid, oldest first, after applying receipts to the oldest rent.
function unpaidPeriods(dues, received) {
  let left = received;
  const out = [];
  for (const d of dues) {
    const paid = Math.min(left, d.amount);
    left -= paid;
    if (paid < d.amount) out.push({ date: d.date, due: d.amount, paid, outstanding: d.amount - paid });
  }
  return out;
}

function arrears({ tenancy: t, property, today, detail }) {
  const pos = detail.position;
  if (pos.tracked === false) core.fail("Rent received is not being recorded for this tenancy yet, so arrears cannot be shown.");
  if (!pos.arrears) core.fail("There are no arrears on this tenancy.");
  const periods = unpaidPeriods(detail.allDues, detail.allReceived);
  const L = landlord();
  const prop = propertyBlock(property);
  const list = periods.map((p) => `${longDate(p.date)}: ${gbp(p.outstanding)}${p.paid ? ` (of ${gbp(p.due)})` : ""}`);
  const paragraphs = [
    `Our records show that ${gbp(pos.arrears)} of rent for ${prop.address || "your home"} is unpaid. This is for the rent due on:`,
    { list },
    "This may be an oversight, or a payment may have crossed with this letter. If so, please accept our thanks and ignore this reminder.",
    "If you are finding it hard to pay, please get in touch with the estate office as soon as you can. We would much rather talk it through and agree a way forward, such as paying the balance in instalments.",
    "Free, confidential debt advice is available from Citizens Advice (citizensadvice.org.uk) and from StepChange (stepchange.org). You may also be able to get help with housing costs through Universal Credit or from the local council.",
    "Please contact us, or arrange payment, within 14 days of this letter.",
  ];
  return {
    type: "arrears",
    title: "Rent reminder",
    landlord: L,
    date: today,
    tenant: t.tenant,
    tenancy: t.id,
    property: prop,
    amount: pos.arrears,
    since: pos.arrearsSince,
    periods,
    salutation: `Dear ${t.tenant},`,
    subject: `Rent for ${prop.name || prop.address}`,
    paragraphs,
    signOff: ["Yours sincerely,", "", L.name],
  };
}

module.exports = { RRA_START, PERIOD_MONTHS, landlord, addDays, section13, section13Dates, nextPeriodDate, statement, arrears, unpaidPeriods, minimumNoticeMonths };
