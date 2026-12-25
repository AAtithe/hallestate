// The field app's backend: what /field/ needs out on the estate, and where
// what it records ends up.
//
//   GET  fielddata  parcels with lean boundaries, land use, compartment and
//                   grants (with options and commitments), and which kinds
//                   of record this person may make
//   POST fieldsync  one record made on a phone, sent with an idempotency key
//
// A phone may send the same record twice: the signal drops after the server
// saved it but before the answer arrived, so the phone tries again. Every
// record carries a key the phone made when it was captured. The first send
// takes a lock on that key (store.insert, which is atomic in Redis); a
// repeat gets the first answer back. Record and photo ids are worked out
// from the key too, so even a send that failed half way and is tried again
// writes the same records rather than new ones.
//
// Where records go:
//   evidence     the grant evidence register (evidence.js), checked against
//                the grant's options and commitments like any evidence
//   tree-safety  this module's treeSafety register (maintenance group)
//   woodland-plot  the woodland condition plots (woodcondition.js)
//   felling, hazard, note
//                this module's fieldRecords register (land group)
// A photo is stored like any uploaded document (docstore: SharePoint, Blob
// or local files) and linked to the record it belongs to, so it shows in the
// record's Documents panel and only people who can see that record can open
// it.
//
// Property inspections (repairs.js) are for let houses and need a property,
// so tree inspections have their own register here instead.

const crypto = require("crypto");
const core = require("./core");
const docstore = require("../docstore");
const P = require("../permissions");
const { store } = require("../store");
const Geo = require("../../../assets/js/field");

const LOCKS = "fieldsync";
// A lock older than this belongs to a send that died; the next try takes over.
const STALE_MS = 2 * 60 * 1000;
// One photo and all of them together, after base64 decoding. Vercel takes at
// most 4.5 MB in a request and base64 adds a third. The phone sends
// 1600-pixel JPEGs of about 300 to 600 KB.
const PHOTO_MAX = 2.5 * 1000 * 1000;
const PHOTOS_TOTAL_MAX = 3.2 * 1000 * 1000;
const PHOTOS_PER_RECORD = 4;
// Records made offline can wait a while for signal, but not for ever.
const OLDEST_DAYS = 120;
// Great Britain, generously, as the map module has it.
const BOUNDS = { latMin: 49, latMax: 61, lngMin: -9, lngMax: 2 };
// Boundaries sent to phones are simplified to this many metres; a phone's
// GPS is no better.
const SIMPLIFY_METRES = 1.5;
// The Forestry Act 1967 lets an owner fell up to 5 cubic metres a calendar
// quarter without a licence (no more than 2 of them sold). Other exemptions
// (dangerous trees, small diameters, gardens) exist; this is only a prompt.
const UNLICENSED_M3_PER_QUARTER = 5;

const RISKS = [
  ["low", "Low"],
  ["moderate", "Moderate"],
  ["high", "High"],
  ["very-high", "Very high"],
];
// Days to act by default for each risk rating, when no date is given.
const ACT_WITHIN_DAYS = { "very-high": 7, high: 30, moderate: 90, low: 365 };

const TREE_ACTIONS = [
  ["none", "No action"],
  ["monitor", "Monitor"],
  ["deadwood", "Remove deadwood"],
  ["crown-reduce", "Crown reduce or lift"],
  ["pollard", "Pollard"],
  ["fell", "Fell"],
  ["close-access", "Close access and sign"],
  ["further-inspection", "Further inspection"],
];

const TARGETS = [
  ["road", "Road"],
  ["footpath", "Public footpath or bridleway"],
  ["track", "Estate track"],
  ["building", "Building"],
  ["parking", "Car park or yard"],
  ["garden", "Garden"],
  ["field", "Field or wood only"],
];

const FELLING_TYPES = [
  ["thinning", "Thinning"],
  ["clear-fell", "Clear fell"],
  ["selective", "Selective"],
  ["coppice", "Coppice"],
  ["safety", "Safety"],
  ["windblow", "Windblow clearance"],
  ["other", "Other"],
];

const HAZARD_TYPES = [
  ["fallen-tree", "Fallen tree"],
  ["hanging-branch", "Hanging branch"],
  ["fence-wall", "Fence or wall down"],
  ["gate", "Gate"],
  ["water", "Flooding or blocked drain"],
  ["track", "Track damage"],
  ["fly-tipping", "Fly-tipping"],
  ["livestock", "Livestock out"],
  ["other", "Other"],
];

const RECORD_KINDS = [
  ["felling", "Felling"],
  ["hazard", "Hazard"],
  ["note", "Note"],
];

// Every kind the phone can send, the register it lands in, and who may.
const TYPES = {
  evidence: { label: "Grant evidence", reg: "evidence", groups: ["grants", "land"] },
  "tree-safety": { label: "Tree safety", reg: "treeSafety", groups: ["maintenance"] },
  felling: { label: "Felling", reg: "fieldRecords", groups: ["land"] },
  hazard: { label: "Hazard", reg: "fieldRecords", groups: ["land", "maintenance"] },
  note: { label: "Note", reg: "fieldRecords", groups: ["land", "maintenance"] },
  "woodland-plot": { label: "Woodland plot", reg: "woodlandPlots", groups: ["grants"] },
};

function canType(user, type) {
  return P.canAny(user, TYPES[type].groups, "edit");
}

// --------------------------------------------------------------------------
// Shared fields: where, when, who, photos
// --------------------------------------------------------------------------

const WHERE_FIELDS = [
  { key: "date", label: "Date", type: "date", required: true, group: "When and where" },
  { key: "time", label: "Time", type: "text", max: 5, group: "When and where" },
  { key: "parcel", label: "Parcel", type: "ref", ref: "parcels", group: "When and where" },
  { key: "compartment", label: "Compartment", type: "text", max: 40, group: "When and where" },
  { key: "gridRef", label: "Grid reference", type: "text", max: 20, group: "When and where" },
  { key: "lat", label: "Latitude", type: "number", min: -90, max: 90, group: "When and where" },
  { key: "lng", label: "Longitude", type: "number", min: -180, max: 180, group: "When and where" },
  { key: "accuracy", label: "GPS accuracy (m)", type: "number", min: 0, max: 100000, group: "When and where" },
  { key: "heading", label: "Facing (degrees)", type: "number", min: 0, max: 360, group: "When and where" },
  { key: "recordedBy", label: "Recorded by", type: "text", group: "When and where" },
  { key: "photos", label: "Photos", type: "list", group: "Proof", help: "Links to the photos, which are kept in the documents library." },
  { key: "fieldKey", label: "Field app key", type: "text", computed: true },
];

function hhmm(v) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || "")) ? String(v) : null;
}

function validateWhere(rec, ctx) {
  if (rec.date && ctx && ctx.today && rec.date > ctx.today) core.fail("A field record can't be dated in the future.");
  if ((rec.lat == null) !== (rec.lng == null)) core.fail("Give both latitude and longitude, or neither.");
  if (rec.time && !hhmm(rec.time)) core.fail("Time must be like 14:05.");
}

function addDays(iso, n) {
  const t = new Date(`${iso}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

function quarterOf(iso) {
  const m = Number(String(iso).slice(5, 7));
  return `${String(iso).slice(0, 4)}-Q${Math.floor((m - 1) / 3) + 1}`;
}

function label(list, v) {
  const hit = list.find((o) => o[0] === v);
  return hit ? hit[1] : v || "";
}

// --------------------------------------------------------------------------
// Registers
// --------------------------------------------------------------------------

// When a tree's action is due: the date given, else by its risk rating.
function actionDue(rec) {
  if (!rec.action || rec.action === "none" || rec.actionDone) return null;
  if (rec.actionBy) return rec.actionBy;
  return rec.date ? addDays(rec.date, ACT_WITHIN_DAYS[rec.risk] || 90) : null;
}

const treeSafety = {
  name: "treeSafety",
  label: "Tree safety",
  singular: "Tree inspection",
  prefix: "TSI",
  columns: ["date", "parcel", "species", "risk", "action", "actionBy", "actionDone"],
  help: "Tree safety inspections from the field app: the tree, its defects, what it could fall on, the risk and what is to be done. A dated record of a reasonable inspection is the estate's defence if a tree causes harm.",
  title: (r) => `${r.species || "Tree"}${r.treeTag ? ` ${r.treeTag}` : ""}, ${label(RISKS, r.risk) || "unrated"} risk${r.date ? ` (${r.date})` : ""}`,
  fields: [
    { key: "species", label: "Species", type: "text", max: 80, group: "Tree" },
    { key: "treeTag", label: "Tree tag or number", type: "text", max: 40, group: "Tree" },
    { key: "dbhCm", label: "Stem diameter (cm)", type: "number", min: 1, max: 1000, group: "Tree", help: "At breast height, 1.3 m." },
    { key: "defects", label: "Defects", type: "list", max: 80, group: "Tree" },
    { key: "target", label: "Could fall on", type: "select", options: TARGETS, group: "Risk" },
    { key: "risk", label: "Risk", type: "select", options: RISKS, required: true, group: "Risk" },
    { key: "action", label: "Action", type: "select", options: TREE_ACTIONS, required: true, group: "Risk" },
    { key: "actionBy", label: "Action by", type: "date", group: "Risk", help: "Left blank, the calendar uses 7 days for very high risk, 30 for high, 90 for moderate and a year for low." },
    { key: "actionDone", label: "Action done", type: "date", group: "Risk" },
    { key: "remarks", label: "Notes", type: "textarea", max: 4000, group: "Risk" },
    ...WHERE_FIELDS,
  ],
  derive(rec, ctx) {
    const out = {};
    const warnings = [];
    const due = actionDue(rec);
    if (due) out.actionDue = due;
    if (due && due < ctx.today) out._flag = "Action overdue";
    else if (due && (rec.risk === "high" || rec.risk === "very-high")) out._flag = `${label(RISKS, rec.risk)} risk`;
    if (!(rec.photos || []).length) warnings.push("No photo. A dated photo of the defect is the best record.");
    if (rec.lat == null && !rec.gridRef) warnings.push("No location. Add a grid reference so the tree can be found again.");
    if (rec.action && rec.action !== "none" && rec.action !== "monitor" && !rec.actionDone && (rec.target === "road" || rec.target === "footpath")) {
      warnings.push("This tree could fall on a road or public path. Consider closing access until the work is done.");
    }
    out._warnings = warnings;
    return out;
  },
  validate: validateWhere,
};

const fieldRecords = {
  name: "fieldRecords",
  label: "Field records",
  singular: "Field record",
  prefix: "FLD",
  columns: ["kind", "date", "parcel", "summary", "status"],
  help: "Felling records, hazards and notes made in the field app, with the place, time and photos.",
  title: (r) => `${label(RECORD_KINDS, r.kind)}${r.summary ? `: ${r.summary}` : ""}${r.date ? ` (${r.date})` : ""}`.slice(0, 120),
  fields: [
    { key: "kind", label: "Kind", type: "select", options: RECORD_KINDS, required: true, group: "Record" },
    { key: "summary", label: "Summary", type: "text", max: 120, group: "Record" },
    { key: "status", label: "Status", type: "select", options: [["open", "Open"], ["closed", "Closed"]], group: "Record" },
    { key: "remarks", label: "Notes", type: "textarea", max: 4000, group: "Record" },
    { key: "hazardType", label: "Hazard", type: "select", options: HAZARD_TYPES, group: "Hazard" },
    { key: "severity", label: "Severity", type: "select", options: RISKS, group: "Hazard" },
    { key: "species", label: "Species", type: "text", max: 80, group: "Felling" },
    { key: "fellingType", label: "Felling type", type: "select", options: FELLING_TYPES, group: "Felling" },
    { key: "stems", label: "Stems", type: "number", min: 0, max: 100000, group: "Felling" },
    { key: "volumeM3", label: "Volume, estimate (m³)", type: "number", min: 0, max: 100000, group: "Felling" },
    { key: "licenceRef", label: "Felling licence", type: "text", max: 60, group: "Felling" },
    ...WHERE_FIELDS,
  ],
  async derive(rec, ctx) {
    const out = {};
    const warnings = [];
    if (rec.kind === "hazard" && rec.status !== "closed") out._flag = rec.severity === "high" || rec.severity === "very-high" ? "Hazard, act now" : "Hazard open";
    if (rec.kind === "felling") {
      if (typeof rec.volumeM3 !== "number") warnings.push("No volume. Give an estimate in cubic metres.");
      if (!rec.licenceRef && rec.date) {
        const all = await ctx.load("fieldRecords");
        const q = quarterOf(rec.date);
        const total = all
          .filter((r) => !r.archived && r.kind === "felling" && !r.licenceRef && r.date && quarterOf(r.date) === q)
          .reduce((s, r) => s + (Number(r.volumeM3) || 0), 0);
        out.unlicensedQuarterM3 = Math.round(total * 10) / 10;
        if (total > UNLICENSED_M3_PER_QUARTER) {
          warnings.push(`${out.unlicensedQuarterM3} m³ (estimated) felled in ${q} with no licence given. Without a felling licence the Forestry Act allows ${UNLICENSED_M3_PER_QUARTER} m³ a quarter, no more than 2 m³ of it sold, unless an exemption applies. Add the licence reference or check the exemption.`);
          out._flag = "Check licence";
        }
      }
      if (rec.licenceRef && rec.parcel && ctx.registers.parcels) {
        const p = (await ctx.load("parcels")).find((x) => x.id === rec.parcel);
        if (p && p.fellingLicenceExpires && rec.date && rec.date > p.fellingLicenceExpires) {
          warnings.push(`The parcel's felling licence expired on ${p.fellingLicenceExpires}, before this felling.`);
          out._flag = "Licence expired";
        }
      }
    }
    if (rec.kind !== "note" && !(rec.photos || []).length) warnings.push("No photo.");
    out._warnings = warnings;
    return out;
  },
  validate: validateWhere,
};

// --------------------------------------------------------------------------
// Parcels for the phone
// --------------------------------------------------------------------------

function round6(v) {
  return Math.round(v * 1e6) / 1e6;
}

// The land module's map parcels, slimmed for a phone: simplified rings at six
// decimal places (about 10 cm), what the field team needs to know about the
// place, and no rents or tenants' names.
async function fieldParcels(ctx) {
  if (!ctx.registers.parcels) return [];
  const land = require("./land");
  const [list, records] = await Promise.all([land.mapParcels(ctx), ctx.load("parcels")]);
  const byId = new Map(records.map((r) => [r.id, r]));
  return list.map((p) => {
    const rec = byId.get(p.id) || {};
    const rings = [];
    const per = [];
    let k = 0;
    for (const n of p.ringsPerPolygon || []) {
      const lean = p.rings.slice(k, k + n).map((ring) => Geo.simplifyRing(ring || [], SIMPLIFY_METRES).map((pt) => [round6(pt[0]), round6(pt[1])]));
      k += n;
      // An outer ring with under three corners is no shape: drop it and its
      // holes. A hole that small is simply left out.
      if (!lean.length || lean[0].length < 3) continue;
      const group = [lean[0], ...lean.slice(1).filter((r) => r.length >= 3)];
      rings.push(...group);
      per.push(group.length);
    }
    return {
      id: p.id,
      name: p.name,
      parcelId: p.parcelId,
      landUse: p.landUse,
      compartment: p.compartment,
      management: p.management,
      species: p.species,
      hectares: p.hectares,
      inHand: p.inHand,
      holding: p.holding,
      designations: p.designations || [],
      fellingLicence: rec.fellingLicence || null,
      fellingLicenceExpires: rec.fellingLicenceExpires || null,
      grants: (p.grants || []).map((g) => g.id),
      rings,
      ringsPerPolygon: per,
      centroid: p.centroid,
    };
  });
}

// Grants the field team can log evidence against: active ones (and ones
// waiting to start), with their options and commitments in the agreement's
// own wording.
async function fieldGrants(ctx) {
  if (!ctx.registers.grants) return [];
  return (await ctx.load("grants"))
    .filter((g) => !g.archived && ["active", "pending"].includes(g.status))
    .map((g) => ({
      id: g.id,
      title: g.title || g.agreementNumber || g.id,
      scheme: g.scheme || null,
      agreementNumber: g.agreementNumber || null,
      options: g.options || [],
      commitments: g.commitments || [],
      parcels: g.parcels || [],
      starts: g.starts || null,
      ends: g.ends || null,
    }))
    .sort((a, b) => a.title.localeCompare(b.title));
}

async function fieldData({ user, ctx }) {
  const can = {};
  for (const t of Object.keys(TYPES)) can[t] = canType(user, t);
  const map = require("./map");
  const [parcels, grants, woodlandSurveys] = await Promise.all([fieldParcels(ctx), can.evidence ? fieldGrants(ctx) : [], can["woodland-plot"] ? require("./woodcondition").fieldSurveys(ctx) : []]);
  return {
    generatedAt: new Date().toISOString(),
    today: ctx.today,
    user: { name: user.name || null, email: user.email },
    can,
    centre: map.CENTRE,
    parcels,
    grants,
    woodlandSurveys,
    photosStored: Boolean(docstore.configured()),
    choices: { risks: RISKS, treeActions: TREE_ACTIONS, targets: TARGETS, fellingTypes: FELLING_TYPES, hazardTypes: HAZARD_TYPES, actWithinDays: ACT_WITHIN_DAYS },
  };
}

// --------------------------------------------------------------------------
// Sync: checking what the phone sent
// --------------------------------------------------------------------------

const KEY = /^[A-Za-z0-9_-]{16,64}$/;
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

function str(v, max) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim().slice(0, max);
  return s || null;
}

function num(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

// A real JPEG: starts with the SOI marker and a marker segment, ends with
// EOI. The phone always sends JPEG (it re-encodes every photo to shrink it),
// so nothing else is accepted.
function isJpeg(buf) {
  if (buf.length < 125) return false;
  if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return false;
  // Some encoders pad after EOI; look for it near the end.
  const tail = buf.subarray(Math.max(0, buf.length - 64));
  for (let i = tail.length - 2; i >= 0; i--) if (tail[i] === 0xff && tail[i + 1] === 0xd9) return true;
  return false;
}

function readPhotos(list) {
  const raw = Array.isArray(list) ? list : [];
  if (raw.length > PHOTOS_PER_RECORD) core.fail(`At most ${PHOTOS_PER_RECORD} photos a record.`);
  let total = 0;
  return raw.map((p, i) => {
    let b64 = String((p && p.dataBase64) || "");
    const comma = b64.indexOf(",");
    if (b64.startsWith("data:") && comma > 0) b64 = b64.slice(comma + 1);
    b64 = b64.replace(/\s+/g, "");
    if (!b64) core.fail(`Photo ${i + 1} is empty.`);
    if (b64.length > Math.ceil(PHOTO_MAX / 3) * 4 + 8) core.fail(`Photo ${i + 1} is over 2.5 MB.`);
    if (!B64.test(b64)) core.fail(`Photo ${i + 1} did not arrive whole.`);
    const buf = Buffer.from(b64, "base64");
    if (buf.length > PHOTO_MAX) core.fail(`Photo ${i + 1} is over 2.5 MB.`);
    if (!isJpeg(buf)) core.fail(`Photo ${i + 1} is not a JPEG photo.`);
    total += buf.length;
    if (total > PHOTOS_TOTAL_MAX) core.fail("The photos come to more than 3.2 MB together. Send fewer.");
    return buf;
  });
}

function nearestOption(list, text) {
  const n = String(text || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!n) return null;
  const exact = list.find((o) => o.trim().toLowerCase().replace(/\s+/g, " ") === n);
  if (exact) return exact;
  // "WD2" chosen against "WD2 Woodland improvement": the option code is
  // enough, as long as it names only one option.
  const code = n.split(" ")[0];
  const byCode = list.filter((o) => o.trim().toLowerCase().split(/\s+/)[0] === code);
  return byCode.length === 1 ? byCode[0] : null;
}

// Checks the whole send before anything is written. Returns what save needs.
async function check(body, user, ctx) {
  const b = body && typeof body === "object" ? body : {};
  const key = String(b.key || "");
  if (!KEY.test(key)) core.fail("The record has no valid key. Update the field app and try again.");
  const type = String(b.type || "");
  if (!TYPES[type]) core.fail("Unknown kind of record.");
  const reg = ctx.registers[TYPES[type].reg];
  if (!reg) core.fail(`The ${TYPES[type].label.toLowerCase()} register is not available.`);

  const captured = Date.parse(String(b.capturedAt || ""));
  if (!Number.isFinite(captured)) core.fail("The record has no capture time.");
  if (captured > Date.now() + 10 * 60 * 1000) core.fail("The capture time is in the future. Check the phone's clock.");
  if (captured < Date.now() - OLDEST_DAYS * 86400000) core.fail(`The record is over ${OLDEST_DAYS} days old. Enter it in the backend instead.`);
  const date = String(b.date || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) core.fail("The record has no date.");
  if (date > ctx.today) core.fail("The record is dated in the future. Check the phone's date.");

  const lat = num(b.lat);
  const lng = num(b.lng);
  if (Number.isNaN(lat) || Number.isNaN(lng)) core.fail("The position is not a number.");
  if ((lat === null) !== (lng === null)) core.fail("The position needs latitude and longitude.");
  if (lat !== null && (lat < BOUNDS.latMin || lat > BOUNDS.latMax || lng < BOUNDS.lngMin || lng > BOUNDS.lngMax)) core.fail("The position is not in Great Britain.");
  const accuracy = num(b.accuracy);
  const heading = num(b.heading);

  // The parcel: the one the phone named if it exists, else the one the
  // point falls in.
  let parcel = null;
  let parcels = [];
  if (ctx.registers.parcels) {
    parcels = await fieldParcels(ctx);
    const named = b.parcel ? parcels.find((p) => p.id === String(b.parcel)) : null;
    if (b.parcel && !named) core.fail("That parcel is not on the estate map any more. Choose another.");
    if (named) parcel = named;
    else if (lat !== null) {
      const hit = Geo.parcelAt(parcels, lat, lng);
      parcel = hit ? hit.parcel : null;
    }
  }

  const photos = readPhotos(b.photos);
  const f = b.fields && typeof b.fields === "object" ? b.fields : {};
  const where = {
    date,
    time: hhmm(b.time),
    parcel: parcel ? parcel.id : null,
    compartment: str(f.compartment, 40) || (parcel && parcel.compartment) || null,
    gridRef: lat !== null ? Geo.gridRefFor(lat, lng, 10) : null,
    lat: lat === null ? null : round6(lat),
    lng: lng === null ? null : round6(lng),
    accuracy: accuracy === null || Number.isNaN(accuracy) ? null : Math.max(0, Math.min(100000, Math.round(accuracy))),
    heading: heading === null || Number.isNaN(heading) ? null : ((Math.round(heading) % 360) + 360) % 360,
    recordedBy: user.name ? `${user.name} (${user.email})` : user.email,
  };

  let input;
  if (type === "evidence") {
    const g = (await ctx.load("grants")).find((x) => x.id === String(f.grant || "") && !x.archived);
    if (!g) core.fail("Choose the grant this is evidence for.");
    let option = str(f.option, 120);
    if ((g.options || []).length) {
      if (!option) core.fail(`Choose the option: ${g.options.join("; ")}.`);
      option = nearestOption(g.options, option);
      if (!option) core.fail(`Choose one of the options in ${g.title}: ${g.options.join("; ")}.`);
    }
    const evidence = require("./evidence");
    let commitment = str(f.commitment, 300);
    if (commitment && (g.commitments || []).length) {
      commitment = evidence.helpers.matchCommitment(g, commitment);
      if (!commitment) core.fail(`Choose one of the commitments in ${g.title}.`);
    }
    input = {
      grant: g.id,
      date,
      commitment,
      option,
      parcel: parcel ? parcel.parcelId || parcel.name : null,
      activity: str(f.activity, 2000),
      quantity: str(f.quantity, 200),
      who: where.recordedBy,
      gridRef: where.gridRef,
      lat: where.lat,
      lng: where.lng,
    };
    if (!input.activity && !photos.length) core.fail("Say what was done, or add a photo.");
  } else if (type === "tree-safety") {
    input = {
      ...where,
      species: str(f.species, 80),
      treeTag: str(f.treeTag, 40),
      dbhCm: f.dbhCm === "" || f.dbhCm == null ? null : f.dbhCm,
      defects: Array.isArray(f.defects) ? f.defects.slice(0, 20) : [],
      target: f.target || null,
      risk: f.risk,
      action: f.action,
      actionBy: f.actionBy || null,
      remarks: str(f.notes, 4000),
    };
    if (!input.risk) core.fail("Give the risk rating.");
    if (!input.action) core.fail("Say what is to be done, or No action.");
    if (input.actionBy && input.actionBy < date) core.fail("The action date is before the inspection.");
  } else if (type === "woodland-plot") {
    const allowed = reg.fields.filter((x) => !(x.key in where) && !["photos", "fieldKey", "remarks"].includes(x.key)).map((x) => x.key);
    input = { ...where, remarks: str(f.notes, 4000) };
    for (const k of allowed) if (f[k] !== undefined) input[k] = f[k];
    if (!input.survey) core.fail("Choose the wood being assessed.");
    const missing = require("../../../assets/js/wca-rules").plotMissing(input);
    if (missing.length) core.fail(`Still needed: ${missing.join("; ")}.`);
  } else {
    input = { ...where, kind: type, remarks: str(f.notes, 4000), status: type === "note" ? null : "open" };
    if (type === "felling") {
      Object.assign(input, {
        species: str(f.species, 80),
        fellingType: f.fellingType || null,
        stems: f.stems === "" || f.stems == null ? null : f.stems,
        volumeM3: f.volumeM3 === "" || f.volumeM3 == null ? null : f.volumeM3,
        licenceRef: str(f.licenceRef, 60),
        status: "closed",
      });
      if (!input.species) core.fail("Give the species felled.");
      if (input.volumeM3 === null) core.fail("Give an estimate of the volume in cubic metres.");
      input.summary = `${input.species}, ${input.volumeM3} m³${input.stems ? `, ${input.stems} stems` : ""}`;
    } else if (type === "hazard") {
      Object.assign(input, { hazardType: f.hazardType || null, severity: f.severity || null });
      if (!input.hazardType) core.fail("Say what the hazard is.");
      input.summary = `${label(HAZARD_TYPES, input.hazardType)}${parcel ? `, ${parcel.name}` : ""}`;
    } else {
      if (!input.remarks && !photos.length) core.fail("The note is empty.");
      input.summary = (input.remarks || "Photo").split(/\r?\n/)[0].slice(0, 80);
    }
  }

  // core.create cleans and checks every field against the register, so a bad
  // select value or number fails here, before the lock and before any write.
  const rec = core.create(reg, input, { by: user.email, ctx, id: "CHECK" });
  if (reg.validateAsync) await reg.validateAsync(rec, ctx);
  return { key, type, reg, input, photos, parcel, date, time: where.time };
}

// --------------------------------------------------------------------------
// Sync: saving
// --------------------------------------------------------------------------

const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

// The same key from the same person always gives the same id, so a retry
// writes over its own first attempt instead of adding a second record.
function idFor(prefix, seed) {
  const bytes = crypto.createHash("sha256").update(seed).digest();
  let out = "";
  for (let i = 0; i < 6; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return `${prefix}-${out}`;
}

async function freeId(col, prefix, seed, key) {
  const id = idFor(prefix, seed);
  const there = await store.get(col, id);
  // Six characters can collide with an unrelated record; never overwrite one.
  if (there && there.fieldKey !== key) return core.newId(prefix);
  return id;
}

function lockId(user, key) {
  return `FS-${crypto.createHash("sha256").update(`${user.email}|${key}`).digest("hex").slice(0, 40)}`;
}

async function audit(user, action, ref, detail) {
  try {
    await store.log("activity", { at: new Date().toISOString(), by: user.email, action, ref: ref || undefined, detail: detail || undefined }, 2000);
  } catch (err) {
    console.error("Activity log failed", err);
  }
}

function photoName(c, n, total) {
  const where = c.parcel ? ` ${c.parcel.name}` : "";
  const t = c.time ? ` ${c.time.replace(":", "")}` : "";
  return docstore.sanitiseName(`${c.date}${t} ${TYPES[c.type].label}${where}${total > 1 ? ` ${n + 1}` : ""}.jpg`, 120);
}

// Stores one photo and its document record, linked to the record it shows.
async function savePhoto(c, buf, n, recLink, user, ctx) {
  const E = require("./index");
  const docsReg = ctx.registers.docs;
  const seed = `${user.email}|${c.key}|photo${n}`;
  const docId = await freeId(E.collection("docs"), docsReg.prefix, seed, c.key);
  const existing = await store.get(E.collection("docs"), docId);
  if (existing && existing.key) return existing;
  const provider = docstore.configured();
  if (!provider) core.fail("No document store is set up, so photos can't be kept. Send the record without its photos, or ask the office to connect SharePoint.");
  const filename = photoName(c, n, c.photos.length);
  const storageKey =
    provider === "sharepoint" ? `Field photos/${c.date.slice(0, 7)}/${filename}` : provider === "blob" ? `docs/field/${docId}/${crypto.randomBytes(8).toString("hex")}-${filename.replace(/[^A-Za-z0-9._-]/g, "_")}` : filename;
  const stored = await docstore.put({ storage: provider, key: storageKey, buffer: buf, contentType: "image/jpeg" });
  const doc = core.create(
    docsReg,
    { title: filename.replace(/\.jpg$/, ""), docType: "photo", date: c.date, description: `Taken in the field app${c.parcel ? ` in ${c.parcel.name}` : ""}.` },
    { by: user.email, ctx, id: docId },
  );
  Object.assign(doc, {
    links: [recLink],
    filename,
    uploadedBy: user.email,
    storage: stored.storage,
    key: stored.key,
    size: stored.size,
    contentType: "image/jpeg",
    sha256: stored.sha256,
    fieldKey: c.key,
  });
  if (stored.iv) Object.assign(doc, { iv: stored.iv, tag: stored.tag, salt: stored.salt });
  if (stored.url) doc.webUrl = stored.url;
  await store.put(E.collection("docs"), doc);
  ctx.forget("docs");
  return doc;
}

async function save(c, user, ctx) {
  const E = require("./index");
  const col = E.collection(c.reg.name);
  const recId = await freeId(col, c.reg.prefix, `${user.email}|${c.key}|record`, c.key);
  const link = `${c.reg.name}:${recId}`;
  const docs = [];
  for (let i = 0; i < c.photos.length; i++) docs.push(await savePhoto(c, c.photos[i], i, link, user, ctx));
  const input = { ...c.input, photos: docs.map((d) => `/api/estate?r=docdownload&id=${d.id}&inline=1`) };
  const rec = core.create(c.reg, input, { by: user.email, ctx, id: recId });
  rec.fieldKey = c.key;
  rec.history[0].detail = "From the field app";
  await store.put(col, rec);
  ctx.forget(c.reg.name);
  return { reg: c.reg.name, id: rec.id, title: E.title(c.reg, rec), photos: docs.map((d) => d.id) };
}

async function fieldSync({ res, user, body, ctx }) {
  const type = String((body && body.type) || "");
  if (TYPES[type] && !canType(user, type)) {
    res.status(403).json({ error: `You can't add ${TYPES[type].label.toLowerCase()} records. Ask the owner for access.` });
    return undefined;
  }
  const key = String((body && body.key) || "");
  const id = KEY.test(key) ? lockId(user, key) : null;
  // A repeat of a send that already worked: the same answer, nothing written.
  if (id) {
    const done = await store.get(LOCKS, id);
    if (done && done.state === "done") return { ...done.result, duplicate: true };
  }
  const c = await check(body, user, ctx);
  const lock = { id, key, by: user.email, state: "pending", startedAt: new Date().toISOString() };
  if (!(await store.insert(LOCKS, lock))) {
    const there = await store.get(LOCKS, id);
    if (there && there.state === "done") return { ...there.result, duplicate: true };
    if (there && Date.now() - Date.parse(there.startedAt) < STALE_MS) {
      res.status(409).json({ error: "This record is already being saved. The app will check again shortly." });
      return undefined;
    }
    await store.put(LOCKS, lock);
  }
  let result;
  try {
    result = await save(c, user, ctx);
  } catch (err) {
    // Let the phone try again straight away; the ids it will get are the same.
    await store.remove(LOCKS, id);
    throw err;
  }
  await store.put(LOCKS, { ...lock, state: "done", doneAt: new Date().toISOString(), result });
  await audit(user, "field app record", result.id, `${TYPES[c.type].label}: ${result.title}${c.photos.length ? `, ${c.photos.length} photo${c.photos.length > 1 ? "s" : ""}` : ""}`);
  return result;
}

// --------------------------------------------------------------------------
// Calendar, overview, digest
// --------------------------------------------------------------------------

async function loadSafe(ctx, name) {
  if (!ctx.registers[name]) return [];
  return (await ctx.load(name)).filter((r) => !r.archived);
}

async function obligations(ctx) {
  const out = [];
  for (const t of await loadSafe(ctx, "treeSafety")) {
    const due = actionDue(t);
    if (!due) continue;
    out.push({
      date: due,
      title: `Tree work: ${label(TREE_ACTIONS, t.action)}, ${t.species || "tree"}${t.treeTag ? ` ${t.treeTag}` : ""} (${label(RISKS, t.risk)} risk)`,
      kind: "tree",
      ref: { reg: "treeSafety", id: t.id },
      note: t.gridRef ? `At ${t.gridRef}.` : undefined,
    });
  }
  for (const r of await loadSafe(ctx, "fieldRecords")) {
    if (r.kind !== "hazard" || r.status === "closed" || !r.date) continue;
    const days = r.severity === "very-high" || r.severity === "high" ? 1 : 14;
    out.push({ date: addDays(r.date, days), title: `Hazard: ${r.summary || label(HAZARD_TYPES, r.hazardType)}`, kind: "hazard", ref: { reg: "fieldRecords", id: r.id }, note: r.gridRef ? `At ${r.gridRef}.` : undefined });
  }
  return out;
}

async function summary(ctx) {
  const trees = await loadSafe(ctx, "treeSafety");
  const recs = await loadSafe(ctx, "fieldRecords");
  const year = ctx.today.slice(0, 4);
  const open = trees.filter((t) => actionDue(t));
  return {
    treesOpen: open.length,
    treesOverdue: open.filter((t) => actionDue(t) < ctx.today).length,
    treesHighRisk: open.filter((t) => t.risk === "high" || t.risk === "very-high").length,
    hazardsOpen: recs.filter((r) => r.kind === "hazard" && r.status !== "closed").length,
    fellingThisYearM3: Math.round(recs.filter((r) => r.kind === "felling" && String(r.date || "").startsWith(year)).reduce((s, r) => s + (Number(r.volumeM3) || 0), 0) * 10) / 10,
    fellingIsEstimate: true,
    recordsThisMonth: [...trees, ...recs].filter((r) => String(r.date || "").slice(0, 7) === ctx.today.slice(0, 7)).length,
  };
}

async function digest(ctx) {
  const s = await summary(ctx);
  if (!s.treesOpen && !s.hazardsOpen) return [];
  return [`Field: ${s.treesOpen} tree jobs open (${s.treesOverdue} overdue, ${s.treesHighRisk} high risk), ${s.hazardsOpen} hazards open.`];
}

module.exports = {
  area: "estate",
  registers: [treeSafety, fieldRecords],
  routes: {
    "GET fielddata": fieldData,
    "POST fieldsync": fieldSync,
  },
  obligations,
  summary,
  digest,
  // Shared with the woodland condition plots.
  WHERE_FIELDS,
  validateWhere,
  // For tests.
  TYPES,
  canType,
  isJpeg,
  idFor,
  lockId,
  actionDue,
  fieldParcels,
  nearestOption,
  LOCKS,
};
