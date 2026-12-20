// What the estate keeps on file: Halecat bookings, Woodlands firewood orders
// and Orchards shop orders. Everything here is plain logic with no database or
// network, so it is tested directly (tests/backend.test.js).
//
// Money is held in pence. Each record has an agreed amount (null until it is
// agreed) and a list of payments received, so the balance owed is always
// amount minus payments, and takings can be reported by the date money came in.

const crypto = require("crypto");
const S = require("../../assets/js/stays");

const KINDS = {
  booking: {
    collection: "bookings",
    business: "halecat",
    prefix: "HC",
    label: "Halecat booking",
    statuses: ["requested", "confirmed", "declined", "cancelled"],
    open: ["requested", "confirmed"],
    start: "requested",
  },
  firewood: {
    collection: "firewood",
    business: "woodlands",
    prefix: "WF",
    label: "Firewood order",
    statuses: ["new", "scheduled", "delivered", "cancelled"],
    open: ["new", "scheduled"],
    start: "new",
  },
  shop: {
    collection: "shop",
    business: "orchards",
    prefix: "WO",
    label: "Orchards order",
    statuses: ["new", "packed", "fulfilled", "cancelled", "refunded"],
    open: ["new", "packed"],
    start: "new",
  },
};

const PAYMENT_METHODS = ["card", "bacs", "cash", "cheque", "stripe", "other"];
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // no 0/O or 1/I

class InputError extends Error {}

function fail(message) {
  throw new InputError(message);
}

function ref(kind, seed) {
  const bytes = seed ? crypto.createHash("sha256").update(String(seed)).digest() : crypto.randomBytes(6);
  let out = "";
  for (let i = 0; i < 6; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return `${KINDS[kind].prefix}-${out}`;
}

function str(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : value == null ? "" : String(value).trim().slice(0, max);
}
function int(value, min, max) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}
// Pence from a whole number of pence; null stays null ("not agreed yet").
function pence(value, label) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 10000000) fail(`${label} must be between £0 and £100,000.`);
  return n;
}
function nowIso(now) {
  return (now || new Date()).toISOString();
}

function customer(input) {
  const c = input || {};
  return { name: str(c.name, 200), email: str(c.email, 200).toLowerCase(), phone: str(c.phone, 60) };
}

function paid(rec) {
  return (rec.payments || []).reduce((sum, p) => sum + p.amount, 0);
}
function balance(rec) {
  if (rec.amount === null || rec.amount === undefined) return null;
  return rec.amount - paid(rec);
}
function isOpen(rec) {
  return KINDS[rec.kind].open.includes(rec.status);
}

// --------------------------------------------------------------------------
// Creating records
// --------------------------------------------------------------------------

function base(kind, { by, source, now, id }) {
  const at = nowIso(now);
  return {
    id: id || ref(kind),
    kind,
    business: KINDS[kind].business,
    status: KINDS[kind].start,
    source: source || "manual",
    createdAt: at,
    updatedAt: at,
    amount: null,
    payments: [],
    notes: [],
    history: [{ at, by: by || "website", action: "created" }],
  };
}

function bookingDetails(input, config) {
  const d = input || {};
  const arrival = str(d.arrival, 10);
  if (!S.isIso(arrival)) fail("Please give an arrival date.");
  let departure = str(d.departure, 10);
  const type = d.stay ? S.stayType(config, str(d.stay, 20)) : null;
  if (!departure && type) departure = S.addDays(arrival, type.nights);
  if (!S.isIso(departure) || departure <= arrival) fail("Departure must be after arrival.");
  const nights = Math.round((Date.parse(departure) - Date.parse(arrival)) / 86400000);
  if (nights > 60) fail("A stay can be at most 60 nights.");
  const guests = int(d.guests ?? 1, 1, config.maxGuests || 30);
  if (guests === null) fail(`Guests must be between 1 and ${config.maxGuests}.`);
  const dogs = int(d.dogs ?? 0, 0, 6);
  if (dogs === null) fail("Dogs must be between 0 and 6.");
  return {
    stay: type ? type.id : "custom",
    stayLabel: type ? type.label : str(d.stayLabel, 60) || `${nights} nights`,
    arrival,
    departure,
    nights,
    guests,
    dogs,
    message: str(d.message, 3000),
    diaryChecked: d.diaryChecked === true,
  };
}

function firewoodDetails(input, config) {
  const d = input || {};
  const product = config.products.find((p) => p.id === d.product);
  if (!product) fail("Please choose seasoned logs or logs cut to fit.");
  const bags = int(d.bags, 1, 50);
  if (bags === null) fail("Please give the number of bags.");
  const method = d.method === "collect" ? "collect" : "delivery";
  const scheduledFor = str(d.scheduledFor, 10);
  if (scheduledFor && !S.isIso(scheduledFor)) fail("The delivery date is not a date.");
  return {
    product: product.id,
    productLabel: product.label,
    bags,
    method,
    area: str(d.area, 60),
    postcode: str(d.postcode, 12).toUpperCase(),
    address: str(d.address, 500),
    length: str(d.length, 40),
    notes: str(d.notes, 2000),
    reminder: d.reminder === true,
    scheduledFor: scheduledFor || null,
  };
}

function shopDetails(input, config) {
  const d = input || {};
  const items = [];
  for (const line of Array.isArray(d.items) ? d.items.slice(0, 20) : []) {
    const product = config.products.find((p) => p.id === line.id);
    const qty = int(line.qty, 1, 500);
    if (!product || qty === null) fail("Please check the items in the order.");
    const unit = line.unit === undefined || line.unit === null ? (typeof product.price === "number" ? Math.round(product.price * 100) : null) : pence(line.unit, "A unit price");
    items.push({ id: product.id, name: product.name, qty, unit, alcohol: Boolean(product.alcohol) });
  }
  if (!items.length) fail("An order needs at least one item.");
  const fulfilment = config.fulfilment.find((f) => f.id === d.fulfilment);
  if (!fulfilment) fail("Please choose collection or delivery.");
  return {
    items,
    fulfilment: fulfilment.id,
    fulfilmentLabel: fulfilment.label,
    delivery: d.delivery === undefined ? (typeof fulfilment.price === "number" ? Math.round(fulfilment.price * 100) : null) : pence(d.delivery, "Delivery"),
    shipping: str(d.shipping, 500),
    giftMessage: str(d.giftMessage, 300),
    ageConfirmed: d.ageConfirmed === true,
    tracking: str(d.tracking, 120),
    stripeSession: str(d.stripeSession, 200) || null,
  };
}

// The amount implied by the details, where every part has a price.
function impliedAmount(kind, details, config) {
  if (kind === "booking") {
    const type = S.stayType(config, details.stay);
    return type && typeof type.price === "number" ? Math.round(type.price * 100) : null;
  }
  if (kind === "firewood") {
    const product = config.products.find((p) => p.id === details.product);
    return product && typeof product.pricePerBag === "number" ? Math.round(product.pricePerBag * 100) * details.bags : null;
  }
  if (kind === "shop") {
    if (details.items.some((l) => l.unit === null) || details.delivery === null) return null;
    return details.items.reduce((sum, l) => sum + l.unit * l.qty, 0) + details.delivery;
  }
  return null;
}

const DETAILS = { booking: bookingDetails, firewood: firewoodDetails, shop: shopDetails };

// input: { customer, details, amount?, status?, note? }
function create(kind, input, config, opts = {}) {
  if (!KINDS[kind]) fail("Unknown record type.");
  const rec = base(kind, opts);
  rec.customer = customer(input.customer);
  if (!rec.customer.name) fail("Please give the customer's name.");
  rec.details = DETAILS[kind](input.details, config);
  rec.amount = input.amount !== undefined ? pence(input.amount, "The amount") : impliedAmount(kind, rec.details, config);
  if (input.status) {
    if (!KINDS[kind].statuses.includes(input.status)) fail("Unknown status.");
    rec.status = input.status;
  }
  if (input.note) rec.notes.push({ at: rec.createdAt, by: opts.by || "website", text: str(input.note, 2000) });
  return rec;
}

// --------------------------------------------------------------------------
// Changing records
// --------------------------------------------------------------------------

function touch(rec, by, action, detail, now) {
  const at = nowIso(now);
  rec.updatedAt = at;
  rec.history.push({ at, by, action, detail: detail || undefined });
  if (rec.history.length > 200) rec.history = rec.history.slice(-200);
}

// patch: { status?, amount?, customer?, details? }. Returns the changed record.
function update(rec, patch, config, by, now) {
  const next = JSON.parse(JSON.stringify(rec));
  const changes = [];
  if (patch.status !== undefined && patch.status !== rec.status) {
    if (!KINDS[rec.kind].statuses.includes(patch.status)) fail("Unknown status.");
    next.status = patch.status;
    changes.push(`status ${rec.status} to ${patch.status}`);
  }
  if (patch.amount !== undefined) {
    const amount = pence(patch.amount, "The amount");
    if (amount !== rec.amount) {
      next.amount = amount;
      changes.push(`amount ${fmt(rec.amount)} to ${fmt(amount)}`);
    }
  }
  if (patch.customer) {
    next.customer = customer({ ...rec.customer, ...patch.customer });
    if (!next.customer.name) fail("Please give the customer's name.");
    if (JSON.stringify(next.customer) !== JSON.stringify(rec.customer)) changes.push("customer details");
  }
  if (patch.details) {
    next.details = DETAILS[rec.kind]({ ...rec.details, ...patch.details }, config);
    for (const k of Object.keys(next.details)) {
      if (JSON.stringify(next.details[k]) !== JSON.stringify(rec.details[k])) changes.push(`${k} ${show(rec.details[k])} to ${show(next.details[k])}`);
    }
  }
  if (changes.length) touch(next, by, "updated", changes.join("; "), now);
  return next;
}

function addPayment(rec, input, by, now) {
  const amount = pence(input.amount, "The payment");
  if (!amount) fail("Please give the amount received.");
  const method = PAYMENT_METHODS.includes(input.method) ? input.method : fail("Please choose how it was paid.");
  const date = str(input.date, 10) || S.today(now);
  if (!S.isIso(date)) fail("The payment date is not a date.");
  const next = JSON.parse(JSON.stringify(rec));
  const payment = {
    id: crypto.randomBytes(5).toString("hex"),
    date,
    amount,
    method,
    reference: str(input.reference, 120),
    by,
  };
  next.payments.push(payment);
  touch(next, by, "payment", `${fmt(amount)} by ${method} on ${date}`, now);
  return next;
}

function removePayment(rec, paymentId, by, now) {
  const payment = (rec.payments || []).find((p) => p.id === paymentId);
  if (!payment) fail("That payment is not on this record.");
  const next = JSON.parse(JSON.stringify(rec));
  next.payments = next.payments.filter((p) => p.id !== paymentId);
  touch(next, by, "payment removed", `${fmt(payment.amount)} by ${payment.method} on ${payment.date}`, now);
  return next;
}

function addNote(rec, text, by, now) {
  const clean = str(text, 2000);
  if (!clean) fail("The note is empty.");
  const next = JSON.parse(JSON.stringify(rec));
  next.notes.push({ at: nowIso(now), by, text: clean });
  touch(next, by, "note", null, now);
  return next;
}

function fmt(p) {
  return p === null || p === undefined ? "not set" : `£${(p / 100).toFixed(2)}`;
}
function show(v) {
  if (v === null || v === undefined || v === "") return "-";
  if (Array.isArray(v)) return v.map((x) => (x && x.name ? `${x.qty} x ${x.name}` : show(x))).join(", ");
  return String(v).slice(0, 60);
}

// --------------------------------------------------------------------------
// Halecat: clashes and the diary
// --------------------------------------------------------------------------

function overlaps(a, b) {
  return a.arrival < b.departure && b.arrival < a.departure;
}

// Confirmed bookings that share a night with this one.
function clashes(rec, bookings) {
  return bookings.filter((b) => b.id !== rec.id && b.status === "confirmed" && overlaps(rec.details, b.details));
}

// Confirmed bookings as booked ranges for the public calendar (dates only).
function bookedRanges(bookings, from) {
  return bookings
    .filter((b) => b.status === "confirmed" && b.details.departure > from)
    .map((b) => ({ start: b.details.arrival, end: b.details.departure }));
}

// --------------------------------------------------------------------------
// Overview, takings and exports
// --------------------------------------------------------------------------

function monthOf(iso) {
  return iso.slice(0, 7);
}

function summary(all, today) {
  const by = { booking: [], firewood: [], shop: [] };
  for (const r of all) if (by[r.kind]) by[r.kind].push(r);
  const horizon = S.addDays(today, 30);
  const yearAgo = `${Number(today.slice(0, 4)) - 1}${today.slice(4, 7)}`;

  const takings = {};
  for (const r of all) {
    for (const p of r.payments || []) {
      const m = monthOf(p.date);
      if (m <= yearAgo) continue;
      takings[m] = takings[m] || { halecat: 0, woodlands: 0, orchards: 0 };
      takings[m][r.business] += p.amount;
    }
  }

  const owed = (list) =>
    list
      .filter((r) => !["declined", "cancelled", "refunded"].includes(r.status))
      .reduce((sum, r) => sum + Math.max(0, balance(r) || 0), 0);
  const unpriced = (list) => list.filter((r) => isOpen(r) && r.amount === null).length;

  return {
    today,
    halecat: {
      requests: by.booking.filter((r) => r.status === "requested").length,
      arrivals: by.booking
        .filter((r) => r.status === "confirmed" && r.details.arrival >= today && r.details.arrival <= horizon)
        .sort((a, b) => a.details.arrival.localeCompare(b.details.arrival))
        .map((r) => ({ id: r.id, name: r.customer.name, arrival: r.details.arrival, departure: r.details.departure, guests: r.details.guests, dogs: r.details.dogs, balance: balance(r) })),
      inHouse: by.booking.filter((r) => r.status === "confirmed" && r.details.arrival <= today && r.details.departure > today).map((r) => r.id),
      owed: owed(by.booking),
      unpriced: unpriced(by.booking),
    },
    woodlands: {
      new: by.firewood.filter((r) => r.status === "new").length,
      scheduled: by.firewood
        .filter((r) => r.status === "scheduled")
        .sort((a, b) => String(a.details.scheduledFor || "9").localeCompare(String(b.details.scheduledFor || "9")))
        .map((r) => ({ id: r.id, name: r.customer.name, date: r.details.scheduledFor, bags: r.details.bags, product: r.details.productLabel, postcode: r.details.postcode, method: r.details.method })),
      bagsThisMonth: by.firewood
        .filter((r) => r.status === "delivered" && monthOf(r.updatedAt) === monthOf(today))
        .reduce((sum, r) => sum + r.details.bags, 0),
      owed: owed(by.firewood),
      unpriced: unpriced(by.firewood),
    },
    orchards: {
      toPack: by.shop.filter((r) => r.status === "new").length,
      packed: by.shop.filter((r) => r.status === "packed").length,
      owed: owed(by.shop),
      unpriced: unpriced(by.shop),
    },
    takings: Object.keys(takings)
      .sort()
      .map((month) => ({ month, ...takings[month], total: takings[month].halecat + takings[month].woodlands + takings[month].orchards })),
  };
}

// One row per person, matched on email (or name and phone where there is no email).
function customers(all) {
  const map = new Map();
  for (const r of all) {
    const c = r.customer || {};
    const key = c.email || `${(c.name || "").toLowerCase()}|${c.phone || ""}`;
    if (!map.has(key)) map.set(key, { name: c.name, email: c.email, phone: c.phone, businesses: new Set(), records: 0, spent: 0, last: r.createdAt });
    const row = map.get(key);
    row.businesses.add(r.business);
    row.records += 1;
    row.spent += paid(r);
    if (r.createdAt > row.last) {
      row.last = r.createdAt;
      row.name = c.name || row.name;
      row.phone = c.phone || row.phone;
    }
  }
  return [...map.values()].map((r) => ({ ...r, businesses: [...r.businesses].sort() })).sort((a, b) => b.last.localeCompare(a.last));
}

function csvCell(v) {
  if (v === null || v === undefined) return "";
  let s = String(v);
  // Stop a spreadsheet treating customer text as a formula.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function csv(header, rows) {
  return [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
function pounds(p) {
  return p === null || p === undefined ? "" : (p / 100).toFixed(2);
}

function describe(r) {
  const d = r.details;
  if (r.kind === "booking") return `${d.stayLabel}, ${d.arrival} to ${d.departure}, ${d.guests} guests${d.dogs ? `, ${d.dogs} dogs` : ""}`;
  if (r.kind === "firewood") return `${d.bags} x ${d.productLabel}, ${d.method === "collect" ? "collection" : `delivery ${d.postcode}`}`;
  return `${d.items.map((l) => `${l.qty} x ${l.name}`).join(", ")}, ${d.fulfilmentLabel}`;
}

function recordsCsv(list) {
  return csv(
    ["Reference", "Business", "Type", "Status", "Created", "Customer", "Email", "Phone", "Details", "Amount", "Paid", "Balance", "Source"],
    list.map((r) => [r.id, r.business, KINDS[r.kind].label, r.status, r.createdAt.slice(0, 10), r.customer.name, r.customer.email, r.customer.phone, describe(r), pounds(r.amount), pounds(paid(r)), pounds(balance(r)), r.source])
  );
}

// The cash book: every payment received, for the bookkeeping.
function paymentsCsv(list, from, to) {
  const rows = [];
  for (const r of list) {
    for (const p of r.payments || []) {
      if ((from && p.date < from) || (to && p.date > to)) continue;
      rows.push([p.date, r.business, r.id, r.customer.name, describe(r), p.method, p.reference, pounds(p.amount)]);
    }
  }
  rows.sort((a, b) => a[0].localeCompare(b[0]) || a[2].localeCompare(b[2]));
  return csv(["Date", "Business", "Reference", "Customer", "For", "Method", "Payment reference", "Amount"], rows);
}

module.exports = {
  KINDS,
  PAYMENT_METHODS,
  InputError,
  ref,
  create,
  update,
  addPayment,
  removePayment,
  addNote,
  paid,
  balance,
  isOpen,
  clashes,
  bookedRanges,
  summary,
  customers,
  describe,
  recordsCsv,
  paymentsCsv,
  kindForCollection: (col) => Object.keys(KINDS).find((k) => KINDS[k].collection === col) || null,
};
