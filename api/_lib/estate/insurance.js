// Insurance: the estate's policies, what each covers, when each renews, and
// the gaps between what we own and run and what is insured.
//
// The farm and estate policy renews each 1 April through a broker. Two
// trading businesses have been found to carry only property owner's
// liability, which does not cover trading, and a disrepair claim turned out
// to be uninsured. So this module is less about storing policies than about
// checking them against the property register, the people register and the
// list of businesses, and saying plainly what is not covered.

const core = require("./core");

const COVER_TYPES = [
  ["farm-estate", "Farm and estate"],
  ["property-owners", "Property owner's"],
  ["employers-liability", "Employers' liability"],
  ["public-liability", "Public liability"],
  ["products-liability", "Products liability"],
  ["legal-expenses", "Legal expenses"],
  ["motor", "Motor"],
  ["engineering", "Engineering inspection"],
  ["cyber", "Cyber"],
  ["professional", "Professional indemnity"],
  ["holiday-let", "Holiday let"],
  ["business-combined", "Business combined"],
  ["other", "Other"],
];

const BUSINESSES = [
  ["estate", "Estate"],
  ["halecat", "Halecat"],
  ["woodlands", "Woodlands"],
  ["orchards", "Orchards"],
  ["warmth", "Warmth"],
  ["juice", "Juice"],
  ["gin", "Gin"],
];
const BUSINESS_KEYS = BUSINESSES.map((b) => b[0]);

// Sections a package policy can carry besides its main cover type. A farm and
// estate or business combined policy usually includes employers' and public
// liability, but not always, so it is recorded rather than assumed.
const SECTIONS = ["employers-liability", "public-liability", "products-liability", "legal-expenses", "rent-guarantee", "business-interruption", "money", "goods-in-transit"];

// Businesses that make or sell goods, so need products liability as well as
// public liability.
const PRODUCT_BUSINESSES = ["orchards", "juice", "gin", "warmth"];

// The people register's businesses, mapped onto the insurance ones: the
// estate office staff are employed by the estate.
const PEOPLE_BUSINESS = { estate: "estate", office: "estate", halecat: "halecat", woodlands: "woodlands", orchards: "orchards" };
const STAFF_TYPES = ["employee", "apprentice"];

const RENEW_NOTICE_DAYS = 60;

// Tenancy types that are residential lettings, where a tenant dispute or rent
// arrears is the usual legal cost.
const LET_TYPES = ["ast", "periodic", "regulated", "service", "ahah-1986", "fbt", "licence"];

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

function live(list) {
  return (list || []).filter((r) => !r.archived);
}

function norm(s) {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function addDays(iso, n) {
  const t = new Date(`${iso}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

function label(list, key) {
  const o = list.find((x) => x[0] === key);
  return o ? o[1] : key;
}

function poundsText(p) {
  return `£${(p / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}

// A policy is current if it has started and its renewal date has not passed.
// The renewal date is the day new cover must be in place, so cover runs up
// to and including the day before; on the renewal date itself it still counts
// (the renewed policy starts that day and may not be recorded yet).
function isCurrent(p, today) {
  if (p.archived) return false;
  if (p.starts && p.starts > today) return false;
  if (p.renewal && p.renewal < today) return false;
  return true;
}
function isExpired(p, today) {
  return !p.archived && Boolean(p.renewal) && p.renewal < today;
}

// Does the policy give this kind of cover, as its main type or as a section?
function gives(p, type) {
  return p.coverType === type || (p.includes || []).includes(type);
}

// Does the policy name this property, by id or name?
function namesProperty(p, prop) {
  const keys = [norm(prop.id), norm(prop.name)].filter(Boolean);
  return (p.covers || []).some((c) => keys.includes(norm(c)));
}

// A policy with no businesses listed is taken to be the estate's.
function businessesOf(p) {
  return (p.businesses || []).length ? p.businesses : ["estate"];
}

// --------------------------------------------------------------------------
// Gaps
// --------------------------------------------------------------------------

async function loadIf(ctx, name) {
  return ctx.registers && ctx.registers[name] ? live(await ctx.load(name)) : null;
}

async function gaps(ctx) {
  const today = ctx.today;
  const policies = live(await ctx.load("policies"));
  const current = policies.filter((p) => isCurrent(p, today));
  const properties = await loadIf(ctx, "properties");
  const tenancies = await loadIf(ctx, "tenancies");
  const people = await loadIf(ctx, "people");

  // Properties no current policy names. Sporting rights and bare land have no
  // buildings, but they still need liability cover naming them, so all kinds
  // are listed and the kind shown.
  const uncoveredProperties = [];
  if (properties) {
    for (const prop of properties) {
      if (!current.some((p) => namesProperty(p, prop))) uncoveredProperties.push({ id: prop.id, name: prop.name, kind: prop.kind || null });
    }
  }

  // Staff per business from the people register, where we have it.
  const staff = {};
  if (people) {
    for (const person of people) {
      if (person.status === "left" || !STAFF_TYPES.includes(person.employmentType)) continue;
      const b = PEOPLE_BUSINESS[person.business];
      if (b) staff[b] = (staff[b] || 0) + 1;
    }
  }

  const businesses = [];
  for (const [key, name] of BUSINESSES) {
    const mine = current.filter((p) => businessesOf(p).includes(key));
    const el = mine.some((p) => gives(p, "employers-liability"));
    const pl = mine.some((p) => gives(p, "public-liability"));
    const prod = mine.some((p) => gives(p, "products-liability"));
    const onlyPropertyOwners = !pl && mine.some((p) => p.coverType === "property-owners");
    const issues = [];
    const employs = people ? staff[key] || 0 : null;
    if (!el) {
      if (employs) issues.push({ kind: "employers-liability", severity: "required", text: `No employers' liability, and ${employs} staff on the people register. It is a legal requirement (Employers' Liability (Compulsory Insurance) Act 1969), with fines for each day without it.` });
      else issues.push({ kind: "employers-liability", severity: "check", text: "No employers' liability recorded. Needed by law if this business employs anyone, even part time or seasonal." });
    }
    if (!pl) {
      issues.push({ kind: "public-liability", severity: "required", text: onlyPropertyOwners
        ? "Only property owner's liability, which covers the buildings, not the trading. A claim from a customer or visitor would not be met."
        : "No public liability recorded." });
    }
    if (PRODUCT_BUSINESSES.includes(key) && !prod) {
      issues.push({ kind: "products-liability", severity: "required", text: "Sells goods but no products liability recorded." });
    }
    businesses.push({ key, name, staff: employs, policies: mine.map((p) => ({ id: p.id, title: p.title, coverType: p.coverType || null })), issues });
  }

  // Policies out of date or due soon.
  const expired = policies.filter((p) => isExpired(p, today)).map(brief(today));
  const renewing = current.filter((p) => p.renewal && core.daysBetween(today, p.renewal) <= RENEW_NOTICE_DAYS).map(brief(today));

  // Let dwellings with no legal expenses or rent guarantee cover. Advisory:
  // not a legal requirement, but the disrepair claim showed what it costs. A
  // legal expenses policy that names no properties is taken to cover the
  // whole lettings portfolio.
  const lettingsAdvisory = [];
  if (properties && tenancies) {
    const lec = current.filter((p) => gives(p, "legal-expenses") || gives(p, "rent-guarantee"));
    const letIds = new Set(tenancies
      .filter((t) => ["current", "holding-over", "in-dispute"].includes(t.status || "current") && (!t.tenancyType || LET_TYPES.includes(t.tenancyType)))
      .map((t) => t.property));
    for (const prop of properties) {
      if (prop.kind !== "dwelling" || !letIds.has(prop.id)) continue;
      const covered = lec.some((p) => !(p.covers || []).length || namesProperty(p, prop));
      if (!covered) lettingsAdvisory.push({ id: prop.id, name: prop.name });
    }
  }

  const businessIssues = businesses.reduce((n, b) => n + b.issues.length, 0);
  return {
    today,
    checked: { properties: properties ? properties.length : null, people: Boolean(people), tenancies: Boolean(tenancies) },
    uncoveredProperties,
    businesses,
    expired,
    renewing,
    lettingsAdvisory,
    counts: {
      uncoveredProperties: uncoveredProperties.length,
      noEmployersLiability: businesses.filter((b) => b.issues.some((i) => i.kind === "employers-liability")).length,
      noEmployersLiabilityWithStaff: businesses.filter((b) => b.issues.some((i) => i.kind === "employers-liability" && i.severity === "required")).length,
      noPublicLiability: businesses.filter((b) => b.issues.some((i) => i.kind === "public-liability")).length,
      noProductsLiability: businesses.filter((b) => b.issues.some((i) => i.kind === "products-liability")).length,
      businessIssues,
      expired: expired.length,
      renewing: renewing.length,
      lettingsAdvisory: lettingsAdvisory.length,
    },
  };
}

function brief(today) {
  return (p) => ({
    id: p.id,
    title: p.title,
    insurer: p.insurer || null,
    broker: p.broker || null,
    coverType: p.coverType || null,
    renewal: p.renewal || null,
    days: p.renewal ? core.daysBetween(today, p.renewal) : null,
    premium: p.premium || 0,
  });
}

// --------------------------------------------------------------------------
// The register
// --------------------------------------------------------------------------

async function derivePolicy(p, ctx) {
  const today = ctx.today;
  const warnings = [];
  let flag = null;
  const out = { current: isCurrent(p, today), daysToRenewal: p.renewal ? core.daysBetween(today, p.renewal) : null };
  if (isExpired(p, today)) {
    warnings.push(`Renewal date passed ${-out.daysToRenewal} days ago. Record the renewed policy, or archive this one if the cover has gone.`);
    flag = "Expired";
  } else if (p.renewal && out.daysToRenewal <= RENEW_NOTICE_DAYS) {
    warnings.push(`Renews in ${out.daysToRenewal} days. Ask ${p.broker || "the broker"} for terms and check the schedule of properties is right.`);
    flag = "Renews soon";
  }
  if (!p.renewal) warnings.push("No renewal date.");
  if (p.coverType === "property-owners" && (p.businesses || []).some((b) => b !== "estate")) {
    warnings.push("Property owner's liability does not cover trading. The businesses named need their own public liability.");
  }
  // Names in the schedule that do not match a property: usually a typing
  // difference, but it can mean a building is not in fact on the policy.
  if ((p.covers || []).length && ctx.registers && ctx.registers.properties) {
    const props = live(await ctx.load("properties"));
    const unknown = p.covers.filter((c) => !props.some((x) => norm(x.id) === norm(c) || norm(x.name) === norm(c)));
    if (unknown.length) warnings.push(`Not matched to a property: ${unknown.join(", ")}. Use the name as it is in the property register.`);
  }
  if (!flag && p.toConfirm) flag = "To confirm";
  out._warnings = warnings;
  if (flag) out._flag = flag;
  return out;
}

function validatePolicy(rec) {
  if (rec.starts && rec.renewal && rec.renewal < rec.starts) core.fail("The renewal date is before the start date.");
  // Business and section names are a fixed list; tidy case so "Gin" matches.
  rec.businesses = (rec.businesses || []).map(norm);
  const badB = rec.businesses.filter((b) => !BUSINESS_KEYS.includes(b));
  if (badB.length) core.fail(`Businesses must be from: ${BUSINESS_KEYS.join(", ")}. Not: ${badB.join(", ")}.`);
  rec.includes = (rec.includes || []).map(norm);
  const badS = rec.includes.filter((s) => !SECTIONS.includes(s));
  if (badS.length) core.fail(`Sections must be from: ${SECTIONS.join(", ")}. Not: ${badS.join(", ")}.`);
}

const policiesReg = {
  name: "policies",
  label: "Insurance",
  singular: "Policy",
  prefix: "PO",
  tab: false, // the Insurance tab opens the gaps page, which links here
  columns: ["coverType", "insurer", "renewal", "premium"],
  help: "Every insurance policy: what it covers, which properties and businesses are named, and when it renews.",
  title: (r) => r.title || r.policyNumber,
  fields: [
    { key: "title", label: "Name", type: "text", required: true, placeholder: "e.g. Farm and estate policy" },
    { key: "coverType", label: "Cover", type: "select", options: COVER_TYPES },
    { key: "insurer", label: "Insurer", type: "text" },
    { key: "broker", label: "Broker", type: "text" },
    { key: "policyNumber", label: "Policy number", type: "text" },
    { key: "starts", label: "Starts", type: "date" },
    { key: "renewal", label: "Renewal", type: "date", help: "The date new cover must be in place." },
    { key: "premium", label: "Annual premium", type: "money", group: "Money" },
    { key: "excess", label: "Excess", type: "money", group: "Money" },
    { key: "sumsInsured", label: "Sums insured", type: "textarea", group: "Money" },
    { key: "covers", label: "Properties covered", type: "list", group: "What it covers", help: "One per line, by the name in the property register." },
    { key: "businesses", label: "Businesses", type: "list", group: "What it covers", help: `One per line: ${BUSINESS_KEYS.join(", ")}. Blank means the estate.` },
    { key: "includes", label: "Also includes", type: "list", group: "What it covers", help: `Sections in a package policy, one per line: ${SECTIONS.join(", ")}.` },
    { key: "exclusions", label: "Exclusions and conditions", type: "textarea", group: "What it covers" },
    { key: "documentUrl", label: "Schedule or policy document", type: "url", group: "Other" },
    { key: "toConfirm", label: "To confirm", type: "bool", group: "Other", help: "Loaded from an old document; someone still has to check it." },
  ],
  derive: derivePolicy,
  validate: validatePolicy,
};

// --------------------------------------------------------------------------
// Routes, calendar and overview
// --------------------------------------------------------------------------

const routes = {
  "GET insurancegaps": async ({ ctx }) => ({
    ...(await gaps(ctx)),
    coverTypes: COVER_TYPES,
    businessNames: BUSINESSES,
    sections: SECTIONS,
  }),
};

async function obligations(ctx) {
  const out = [];
  for (const p of live(await ctx.load("policies"))) {
    if (!p.renewal) continue;
    const ref = { reg: "policies", id: p.id };
    const owner = p.broker || undefined;
    if (isExpired(p, ctx.today)) {
      out.push({ date: p.renewal, title: `Insurance expired: ${p.title}`, kind: "insurance", ref, owner, note: "Check the cover was renewed and record the new policy." });
      continue;
    }
    out.push({ date: addDays(p.renewal, -RENEW_NOTICE_DAYS), title: `Ask the broker for renewal terms: ${p.title}`, kind: "insurance", ref, owner, note: "Check the schedule of properties, sums insured and businesses before it renews." });
    out.push({ date: p.renewal, title: `Insurance renews: ${p.title}`, kind: "insurance", ref, owner, note: p.premium ? `Last premium ${poundsText(p.premium)}` : undefined });
  }
  return out;
}

async function summary(ctx) {
  const g = await gaps(ctx);
  const current = live(await ctx.load("policies")).filter((p) => isCurrent(p, ctx.today));
  return {
    policies: current.length,
    annualPremium: current.reduce((t, p) => t + (p.premium || 0), 0),
    renewingSoon: g.renewing,
    expired: g.counts.expired,
    uncoveredProperties: g.counts.uncoveredProperties,
    businessIssues: g.counts.businessIssues,
    noEmployersLiabilityWithStaff: g.counts.noEmployersLiabilityWithStaff,
    noPublicLiability: g.counts.noPublicLiability,
    lettingsAdvisory: g.counts.lettingsAdvisory,
    toConfirm: current.filter((p) => p.toConfirm).length,
  };
}

async function related(regName, rec, ctx) {
  if (regName !== "policies") return undefined;
  const props = await loadIf(ctx, "properties");
  if (!props) return { properties: [] };
  return {
    properties: props
      .filter((x) => namesProperty(rec, x))
      .map((x) => ({ id: x.id, _title: x.name, kind: x.kind, postcode: x.postcode })),
  };
}

module.exports = {
  area: "estate",
  registers: [policiesReg],
  routes,
  obligations,
  summary,
  related,
  helpers: { gaps, isCurrent, isExpired, gives, namesProperty, COVER_TYPES, BUSINESSES, SECTIONS, label },
};
