// Short emails the backend can send a customer when a record moves on, only
// when the person making the change ticks "email the customer". Each business
// sends from its own address and replies come back to its own inbox.

const { sendEmail, isEmailConfigured, isValidEmail } = require("./email");

const FROM = {
  halecat: () => process.env.HALECAT_FROM_EMAIL || process.env.RESEND_FROM_EMAIL,
  woodlands: () => process.env.WOODLANDS_FROM_EMAIL || process.env.RESEND_FROM_EMAIL,
  orchards: () => process.env.ORCHARDS_FROM_EMAIL || process.env.RESEND_FROM_EMAIL,
};
const REPLY = {
  halecat: () => process.env.HALECAT_BOOKINGS_TO,
  woodlands: () => process.env.WOODLANDS_ORDERS_TO || "sales@witherslackwoodlands.co.uk",
  orchards: () => process.env.ORCHARDS_ORDERS_TO || "juice@witherslackorchards.co.uk",
};
const SIGN = {
  halecat: ["Elaine", "Halecat House", "Witherslack, Grange-over-Sands, Cumbria LA11 6RT", "015395 52387"],
  woodlands: ["Witherslack Woodlands", "The Yard, Halecat, Witherslack, Grange-over-Sands LA11 6RT", "015395 52353"],
  orchards: ["Witherslack Orchards", "Halecat, Witherslack, Grange-over-Sands, Cumbria LA11 6RT"],
};

function longDate(iso) {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}
function money(p) {
  return `£${(p / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// The email for this record in its new status, or null if there isn't one.
function message(rec, balance) {
  const d = rec.details;
  const first = (rec.customer.name || "").split(/\s+/)[0] || "there";
  const owing = balance !== null && balance > 0 ? `The balance to pay is ${money(balance)}.` : null;
  let subject;
  let body;

  if (rec.kind === "booking" && rec.status === "confirmed") {
    subject = "Your stay at Halecat House is confirmed";
    body = [
      `We're looking forward to having you at Halecat House from ${longDate(d.arrival)} to ${longDate(d.departure)}.`,
      rec.amount !== null ? `The price for your stay is ${money(rec.amount)}.` : null,
      owing,
      "We'll send directions and everything you need to know nearer the time.",
    ];
  } else if (rec.kind === "booking" && rec.status === "declined") {
    subject = "Your Halecat booking request";
    body = [
      `Thank you for asking about Halecat House from ${longDate(d.arrival)}. I'm sorry, but we can't take that booking.`,
      "If other dates would work, have a look at the calendar on our website or ring me and I'll see what I can do.",
    ];
  } else if (rec.kind === "firewood" && rec.status === "scheduled" && d.scheduledFor) {
    subject = "Your firewood delivery";
    body = [
      d.method === "collect"
        ? `Your ${d.bags} ${d.bags === 1 ? "bag" : "bags"} of ${d.productLabel.toLowerCase()} will be ready to collect from the yard on ${longDate(d.scheduledFor)}.`
        : `We'll deliver your ${d.bags} ${d.bags === 1 ? "bag" : "bags"} of ${d.productLabel.toLowerCase()} on ${longDate(d.scheduledFor)}.`,
      rec.amount !== null ? `The total is ${money(rec.amount)}.` : null,
      owing,
      "You can pay by card, BACS or cheque (payable to Witherslack Woodlands).",
    ];
  } else if (rec.kind === "shop" && rec.status === "packed" && d.fulfilment === "collect") {
    subject = "Your Witherslack Orchards order is ready";
    body = ["Your order is packed and ready to collect from the yard at Halecat, Monday to Friday.", owing];
  } else if (rec.kind === "shop" && rec.status === "fulfilled" && d.fulfilment !== "collect") {
    subject = "Your Witherslack Orchards order is on its way";
    body = [
      "Your order has left us.",
      d.tracking ? `Tracking: ${d.tracking}` : null,
      d.items.some((l) => l.alcohol) ? "There's damson gin in your parcel, so ID may be checked on delivery." : null,
    ];
  } else {
    return null;
  }

  return {
    subject,
    text: [`Dear ${first},`, "", ...body.filter(Boolean).flatMap((l) => [l, ""]), ...SIGN[rec.business]].join("\n"),
  };
}

// Returns "sent", or why it wasn't.
async function notifyCustomer(rec, balance) {
  const m = message(rec, balance);
  if (!m) return "no email for this change";
  if (!isEmailConfigured()) return "email is not set up";
  if (!isValidEmail(rec.customer.email)) return "no email address on file";
  await sendEmail({ from: FROM[rec.business](), to: rec.customer.email, replyTo: REPLY[rec.business]() || undefined, subject: m.subject, text: m.text });
  return "sent";
}

module.exports = { message, notifyCustomer };
