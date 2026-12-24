// Insurance: current and expired policies, the gaps check against
// properties, businesses and lettings, the calendar and overview. All data is
// invented.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const E = require("../api/_lib/estate");
const INS = require("../api/_lib/estate/insurance");

// These scenarios are written around fixed dates, so the clock stands still.
test.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T10:00:00Z") });

const polReg = E.REGISTERS.policies;
const TODAY = "2026-12-20";

function fakeCtx(data) {
  return { today: TODAY, registers: E.REGISTERS, load: async (name) => data[name] || [], forget() {} };
}

const properties = [
  { id: "PR-HALL", name: "Witherslack Hall", kind: "other" },
  { id: "PR-ROSE", name: "Rose Cottage", kind: "dwelling" },
  { id: "PR-BECK", name: "Beck Cottage", kind: "dwelling" },
  { id: "PR-MOSS", name: "Moss Howe Unit 3", kind: "commercial" },
  { id: "PR-OLD", name: "Sold Barn", kind: "other", archived: true },
];
const tenancies = [
  { id: "TN-1", property: "PR-ROSE", tenant: "A Tenant", tenancyType: "ast", status: "current" },
  { id: "TN-2", property: "PR-BECK", tenant: "B Tenant", tenancyType: "ast", status: "ended" },
];
const people = [
  { id: "PE-1", name: "Forester One", business: "woodlands", employmentType: "employee", status: "current" },
  { id: "PE-2", name: "Office One", business: "office", employmentType: "employee" },
  { id: "PE-3", name: "Old Hand", business: "orchards", employmentType: "employee", status: "left" },
];
const policies = [
  { id: "PO-FE", title: "Farm and estate", coverType: "farm-estate", insurer: "Fell Mutual", broker: "Dale Brokers", starts: "2026-04-01", renewal: "2027-04-01", premium: 1850000,
    covers: ["witherslack hall", "PR-ROSE", "Beck Cottage", "Nowhere House"], businesses: ["estate", "woodlands"], includes: ["employers-liability", "public-liability"] },
  { id: "PO-PO", title: "Juice and gin units", coverType: "property-owners", starts: "2026-02-01", renewal: "2027-02-01", premium: 120000, covers: [], businesses: ["juice", "gin"] },
  { id: "PO-MV", title: "Estate vehicles", coverType: "motor", starts: "2025-11-01", renewal: "2026-11-01", premium: 300000 },
  { id: "PO-AR", title: "Archived old policy", coverType: "public-liability", renewal: "2027-06-01", businesses: ["orchards"], archived: true },
];

test("current and expired depend on start and renewal dates", () => {
  assert.equal(INS.helpers.isCurrent(policies[0], TODAY), true);
  assert.equal(INS.helpers.isCurrent(policies[2], TODAY), false);
  assert.equal(INS.helpers.isExpired(policies[2], TODAY), true);
  assert.equal(INS.helpers.isCurrent({ starts: "2027-01-01", renewal: "2028-01-01" }, TODAY), false);
  assert.equal(INS.helpers.isCurrent({ renewal: TODAY }, TODAY), true);
  assert.ok(INS.helpers.namesProperty(policies[0], properties[0]));
  assert.ok(INS.helpers.namesProperty(policies[0], properties[1]));
});

test("gaps: properties, businesses, renewals and lettings", async () => {
  const g = await INS.helpers.gaps(fakeCtx({ policies, properties, tenancies, people }));
  assert.deepEqual(g.uncoveredProperties.map((p) => p.id), ["PR-MOSS"]);

  const by = Object.fromEntries(g.businesses.map((b) => [b.key, b]));
  assert.deepEqual(by.estate.issues, []);
  assert.equal(by.estate.staff, 1); // office counts as the estate
  assert.deepEqual(by.woodlands.issues, []);
  // Juice: property owner's only, so no public liability for trading.
  const juicePl = by.juice.issues.find((i) => i.kind === "public-liability");
  assert.match(juicePl.text, /Only property owner's liability/);
  assert.ok(by.juice.issues.some((i) => i.kind === "products-liability"));
  assert.equal(by.juice.issues.find((i) => i.kind === "employers-liability").severity, "check");
  // Orchards: the only staff member has left, and the archived policy counts for nothing.
  assert.equal(by.orchards.staff, 0);
  assert.equal(by.orchards.issues.find((i) => i.kind === "public-liability").text, "No public liability recorded.");
  // Halecat has no products to sell.
  assert.ok(!by.halecat.issues.some((i) => i.kind === "products-liability"));

  assert.deepEqual(g.expired.map((p) => p.id), ["PO-MV"]);
  assert.deepEqual(g.renewing.map((p) => p.id), ["PO-PO"]);
  assert.equal(g.renewing[0].days, 43);
  // Rose is let with no legal expenses cover; Beck's tenancy has ended.
  assert.deepEqual(g.lettingsAdvisory.map((p) => p.id), ["PR-ROSE"]);

  // A portfolio-wide legal expenses policy clears the advisory.
  const lec = { id: "PO-LE", title: "Landlord legal expenses", coverType: "legal-expenses", renewal: "2027-09-01", covers: [] };
  const g2 = await INS.helpers.gaps(fakeCtx({ policies: [...policies, lec], properties, tenancies, people }));
  assert.equal(g2.lettingsAdvisory.length, 0);
});

test("employers' liability is required when the business has staff", async () => {
  const noEl = policies.map((p) => (p.id === "PO-FE" ? { ...p, includes: ["public-liability"] } : p));
  const g = await INS.helpers.gaps(fakeCtx({ policies: noEl, properties, tenancies, people }));
  const wood = g.businesses.find((b) => b.key === "woodlands").issues.find((i) => i.kind === "employers-liability");
  assert.equal(wood.severity, "required");
  assert.match(wood.text, /1969/);
  assert.equal(g.counts.noEmployersLiabilityWithStaff, 2);
});

test("without the other registers the check still runs", async () => {
  const ctx = { today: TODAY, registers: { policies: polReg }, load: async (n) => (n === "policies" ? policies : []), forget() {} };
  const g = await INS.helpers.gaps(ctx);
  assert.equal(g.checked.properties, null);
  assert.deepEqual(g.uncoveredProperties, []);
  assert.equal(g.businesses.find((b) => b.key === "juice").staff, null);
});

test("derived warnings, validation, obligations and summary", async () => {
  const ctx = fakeCtx({ policies, properties });
  const fe = await polReg.derive(policies[0], ctx);
  assert.ok(fe._warnings.some((w) => /Not matched to a property: Nowhere House/.test(w)));
  const po = await polReg.derive(policies[1], ctx);
  assert.equal(po._flag, "Renews soon");
  assert.ok(po._warnings.some((w) => /does not cover trading/.test(w)));
  const mv = await polReg.derive(policies[2], ctx);
  assert.equal(mv._flag, "Expired");

  assert.throws(() => polReg.validate({ businesses: ["brewery"] }), /Businesses must be from/);
  assert.throws(() => polReg.validate({ starts: "2027-01-01", renewal: "2026-01-01" }), /before the start/);
  const rec = { businesses: ["Gin "], includes: ["Public-Liability"] };
  polReg.validate(rec);
  assert.deepEqual(rec.businesses, ["gin"]);
  assert.deepEqual(rec.includes, ["public-liability"]);

  const obs = await INS.obligations(ctx);
  assert.ok(obs.some((o) => o.date === "2027-01-31" && /Ask the broker for renewal terms: Farm and estate/.test(o.title)));
  assert.ok(obs.some((o) => o.date === "2027-04-01" && /Insurance renews: Farm and estate/.test(o.title)));
  assert.ok(obs.some((o) => o.date === "2026-11-01" && /Insurance expired: Estate vehicles/.test(o.title)));
  assert.ok(!obs.some((o) => /Archived/.test(o.title)));

  const s = await INS.summary(fakeCtx({ policies, properties, tenancies, people }));
  assert.equal(s.policies, 2);
  assert.equal(s.annualPremium, 1970000);
  assert.equal(s.renewingSoon.length, 1);
  assert.equal(s.expired, 1);
  assert.equal(s.uncoveredProperties, 1);
});

test("routes: add a policy and read the gaps", async () => {
  const cookie = await H.signIn();
  const res = await H.estate("item", { method: "POST", query: { reg: "policies" }, cookie, body: { title: "Gin public and products", coverType: "public-liability", renewal: "2027-08-01", businesses: "gin", includes: "products-liability", premium: 45000 } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const g = await H.estate("insurancegaps", { cookie });
  assert.equal(g.status, 200);
  const gin = g.body.businesses.find((b) => b.key === "gin");
  assert.ok(!gin.issues.some((i) => i.kind === "public-liability" || i.kind === "products-liability"));
  assert.ok(Array.isArray(g.body.coverTypes));
});
