// Live settings for each business: prices, sold out, delivery charges, closed
// dates. The JSON files in the repository are the starting point. Anything
// changed in the backend is saved as an override on top, so the team can
// change a price or close a week without a developer or a redeploy.
//
// Only the fields listed here can be changed from the backend. Structure (which
// products exist, which stays are offered) still lives in the JSON files.

const { store, isStoreConfigured } = require("./store");
const { isIso } = require("../../assets/js/stays");

const DEFAULTS = {
  halecat: () => require("../../halecat/booking.json"),
  woodlands: () => require("../../woodlands/firewood.json"),
  orchards: () => require("../../orchards/shop.json"),
};

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

// A price in pounds, or null for "on request". Up to £100,000 and whole pence.
function price(value) {
  if (value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100000) throw new Error("A price must be between £0 and £100,000, or blank.");
  return Math.round(n * 100) / 100;
}
function whole(value, min, max, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} must be a whole number from ${min} to ${max}.`);
  return n;
}
function text(value, max) {
  return String(value == null ? "" : value).trim().slice(0, max);
}
function date(value, label) {
  if (!isIso(value)) throw new Error(`${label} must be a date.`);
  return value;
}

// Each validator takes the requested override and the defaults, and returns
// a clean override containing only fields that may change.
const VALIDATE = {
  halecat(input, base) {
    const out = {};
    if ("minNoticeDays" in input) out.minNoticeDays = whole(input.minNoticeDays, 0, 60, "Notice");
    if ("horizonMonths" in input) out.horizonMonths = whole(input.horizonMonths, 1, 36, "Booking horizon");
    if ("maxGuests" in input) out.maxGuests = whole(input.maxGuests, 1, 30, "Most guests");
    if ("maxDogs" in input) out.maxDogs = whole(input.maxDogs, 0, 6, "Most dogs");
    if ("blocked" in input) {
      if (!Array.isArray(input.blocked) || input.blocked.length > 200) throw new Error("Closed dates must be a list.");
      out.blocked = input.blocked.map((b) => {
        const start = date(b && b.start, "Closed from");
        const end = date(b && b.end, "Open again");
        if (end <= start) throw new Error("A closure must end after it starts.");
        return { start, end, note: text(b.note, 120) || undefined };
      });
    }
    if ("stayPrices" in input) {
      out.stayPrices = {};
      for (const s of base.stays) {
        if (input.stayPrices && s.id in input.stayPrices) out.stayPrices[s.id] = price(input.stayPrices[s.id]);
      }
    }
    return out;
  },
  woodlands(input, base) {
    const out = {};
    if ("maxBags" in input) out.maxBags = whole(input.maxBags, 1, 20, "Most bags");
    if ("deliveryNote" in input) out.deliveryNote = text(input.deliveryNote, 200);
    if ("freeAreas" in input) {
      if (!Array.isArray(input.freeAreas)) throw new Error("Free delivery villages must be a list.");
      out.freeAreas = input.freeAreas.map((a) => text(a, 60)).filter(Boolean).slice(0, 30);
    }
    if ("products" in input) {
      out.products = {};
      for (const p of base.products) {
        const given = input.products && input.products[p.id];
        if (given && "pricePerBag" in given) out.products[p.id] = { pricePerBag: price(given.pricePerBag) };
      }
    }
    if ("deliveryDistricts" in input) {
      out.deliveryDistricts = {};
      for (const [district, charge] of Object.entries(input.deliveryDistricts || {}).slice(0, 60)) {
        const d = text(district, 6).toUpperCase();
        if (!/^[A-Z]{1,2}\d[A-Z\d]?$/.test(d)) throw new Error(`${district} is not a postcode district.`);
        out.deliveryDistricts[d] = price(charge);
      }
    }
    return out;
  },
  orchards(input, base) {
    const out = {};
    if ("maxPerItem" in input) out.maxPerItem = whole(input.maxPerItem, 1, 100, "Most of one item");
    if ("christmas" in input) {
      const c = input.christmas || {};
      out.christmas = {
        lastOrderForDelivery: date(c.lastOrderForDelivery, "Last order for delivery"),
        lastCollection: date(c.lastCollection, "Last collection"),
      };
    }
    if ("products" in input) {
      out.products = {};
      for (const p of base.products) {
        const given = input.products && input.products[p.id];
        if (!given) continue;
        const o = {};
        if ("price" in given) o.price = price(given.price);
        if ("available" in given) o.available = given.available === true;
        out.products[p.id] = o;
      }
    }
    if ("fulfilment" in input) {
      out.fulfilment = {};
      for (const f of base.fulfilment) {
        const given = input.fulfilment && input.fulfilment[f.id];
        if (given && "price" in given) out.fulfilment[f.id] = { price: price(given.price) };
      }
    }
    return out;
  },
};

function byId(list, overrides, fields) {
  return list.map((item) => {
    const o = (overrides || {})[item.id];
    if (!o) return item;
    const next = { ...item };
    for (const f of fields) if (f in o) next[f] = o[f];
    return next;
  });
}

// The defaults with the saved override laid on top.
function merge(business, base, o) {
  const c = clone(base);
  if (!o) return c;
  if (business === "halecat") {
    for (const k of ["minNoticeDays", "horizonMonths", "maxGuests", "maxDogs"]) if (k in o) c[k] = o[k];
    if (o.blocked) c.blocked = (base.blocked || []).concat(o.blocked);
    c.stays = c.stays.map((s) => (o.stayPrices && s.id in o.stayPrices ? { ...s, price: o.stayPrices[s.id] } : s));
  } else if (business === "woodlands") {
    for (const k of ["maxBags", "deliveryNote", "freeAreas"]) if (k in o) c[k] = o[k];
    if (o.deliveryDistricts) c.deliveryDistricts = o.deliveryDistricts;
    c.products = byId(c.products, o.products, ["pricePerBag"]);
  } else if (business === "orchards") {
    for (const k of ["maxPerItem", "christmas"]) if (k in o) c[k] = o[k];
    c.products = byId(c.products, o.products, ["price", "available"]);
    c.fulfilment = byId(c.fulfilment, o.fulfilment, ["price"]);
  }
  return c;
}

function defaults(business) {
  if (!DEFAULTS[business]) throw new Error(`Unknown business ${business}`);
  return clone(DEFAULTS[business]());
}

function validate(business, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Settings must be an object.");
  return VALIDATE[business](input, defaults(business));
}

// A short per-instance cache keeps public pages fast without hiding a change
// for more than half a minute.
const cache = new Map();
const TTL = 30 * 1000;

async function overrides(business) {
  if (!isStoreConfigured()) return null;
  const hit = cache.get(business);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  let value = null;
  try {
    value = await store.getDoc(`settings:${business}`);
  } catch (err) {
    // The site keeps working from the defaults if the database is unreachable.
    console.error("Settings read failed", business, err);
    return null;
  }
  cache.set(business, { at: Date.now(), value });
  return value;
}

async function load(business) {
  return merge(business, defaults(business), await overrides(business));
}

async function save(business, input) {
  const clean = validate(business, input);
  const current = (await store.getDoc(`settings:${business}`)) || {};
  const next = { ...current, ...clean };
  await store.setDoc(`settings:${business}`, next);
  cache.delete(business);
  return next;
}

async function reset(business) {
  await store.setDoc(`settings:${business}`, {});
  cache.delete(business);
}

module.exports = { load, save, reset, merge, validate, defaults, overrides, clearCache: () => cache.clear() };
