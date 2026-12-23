// node --test tests/estate-tax.test.js
// The tax module: IHT relief classification, the capped 100% allowance and
// 50% relief with two owners, settings, MTD quarters and deadlines, the VAT
// option to tax check, heritage report dates in the calendar, and that it all
// stays owner only.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");

const T = require("../api/_lib/estate/tax");
const E = require("../api/_lib/estate");
const Perm = require("../api/_lib/permissions");

// Until the lead adds "tax" to index.js MODULES, put it in place here the same
// way, before the router is first loaded. It stays out of the permission maps:
// owner only.
if (!E.MODULES.some((m) => m.name === "tax")) {
  E.MODULES.push({ name: "tax", ...T });
  for (const reg of T.registers) E.REGISTERS[reg.name] = { ...reg, area: reg.area || T.area, module: "tax" };
}

let owner;
test.before(async () => { owner = await H.signIn(); });
const api = (r, opts = {}) => H.estate(r, { ...opts, cookie: owner });
async function add(reg, body) {
  const res = await api("item", { method: "POST", query: { reg }, body });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.record;
}

const M = (pounds) => pounds * 100; // pounds to pence

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

function prop(kind, tenancies = [], extra = {}) {
  return T.classify({ assetType: "property", kind, tenancies, ...extra });
}
function parcel(landUse, extra = {}) {
  return T.classify({ assetType: "parcel", kind: "land", landUse, tenancies: [], ...extra });
}

test("classify: agricultural land let on an FBT or in hand gets APR", () => {
  const fbt = prop("farm", [{ tenancyType: "fbt", startDate: "2015-03-25" }]);
  assert.equal(fbt.relief, "apr");
  assert.ok(fbt.reasons.some((r) => r.includes("s.116(2)(c)")));
  assert.ok(fbt.review.some((r) => r.includes("7 year") || r.includes("s.117")));

  const inHand = prop("land", []);
  assert.equal(inHand.relief, "apr");
  assert.ok(inHand.review.some((r) => r.includes("farmed in hand")));

  // A farm in hand run as a trade: BPR may reach value above agricultural value.
  assert.equal(prop("farm", [], { override: { tradingBusiness: true } }).relief, "apr-bpr");
  // Farmhouse test is manual: flagged until marked.
  assert.ok(prop("farm", []).review.some((r) => r.includes("character appropriate")));
  assert.ok(!prop("farm", [], { override: { farmhouse: "character-appropriate", ownershipTest: "met" } }).review.some((r) => r.includes("farmhouse")));
});

test("classify: 1986 Act tenancies before 1 September 1995 get the lower rate", () => {
  assert.equal(prop("farm", [{ tenancyType: "ahah-1986", startDate: "1979-11-11" }]).relief, "apr-50");
  const noDate = prop("farm", [{ tenancyType: "ahah-1986" }]);
  assert.equal(noDate.relief, "apr-50");
  assert.ok(noDate.review.some((r) => r.includes("no start date")));
  const succession = prop("farm", [{ tenancyType: "ahah-1986", startDate: "1995-09-01" }]);
  assert.equal(succession.relief, "apr");
  assert.ok(succession.review.some((r) => r.includes("1 September 1995")));
});

test("classify: lets that are investments get no relief, with reasons", () => {
  const cottage = prop("dwelling", [{ tenancyType: "ast" }]);
  assert.equal(cottage.relief, "none");
  assert.ok(cottage.reasons[0].includes("s.105(3)"));
  assert.equal(prop("commercial", [{ tenancyType: "business-1954-protected" }]).relief, "none");
  assert.equal(prop("sporting", [{ tenancyType: "licence" }]).relief, "none");
  // Farmland let on a business tenancy is not occupied for agriculture.
  assert.equal(prop("land", [{ tenancyType: "business-1954-out" }]).relief, "none");
});

test("classify: farm cottages, holiday lets, heritage and overrides", () => {
  const service = prop("dwelling", [{ tenancyType: "service" }]);
  assert.equal(service.relief, "none");
  assert.ok(service.review.some((r) => r.includes("farm employee")));
  assert.equal(prop("dwelling", [{ tenancyType: "service" }], { override: { agriculturalWorker: true } }).relief, "apr");

  const holiday = prop("dwelling", [], { override: { tradingBusiness: true } });
  assert.equal(holiday.relief, "bpr");
  assert.ok(holiday.reasons.some((r) => r.includes("Pawson")));
  assert.ok(holiday.review.length);

  assert.equal(prop("dwelling", [{ tenancyType: "ast" }], { conditionallyExempt: true }).relief, "heritage");
  const manual = prop("commercial", [{ tenancyType: "business-1954-out" }], { override: { relief: "bpr" } });
  assert.equal(manual.relief, "bpr");
  assert.ok(manual.reasons[0].startsWith("Set by hand"));
});

test("classify: woodland, moss and parcels", () => {
  const wood = parcel("woodland");
  assert.equal(wood.relief, "none");
  assert.ok(wood.review.length);
  assert.equal(parcel("woodland", { override: { tradingBusiness: true } }).relief, "bpr");
  assert.equal(parcel("woodland", { override: { woodlandElection: true } }).relief, "woodland");
  assert.equal(parcel("moss-wetland", { environmentalGrant: true }).relief, "apr");
  assert.equal(parcel("moss-wetland").relief, "none");
  assert.equal(parcel("pasture", { inHand: true }).relief, "apr");
  assert.equal(parcel("pasture", { tenancies: [{ tenancyType: "fbt", startDate: "2020-01-01" }] }).relief, "apr");
});

// ---------------------------------------------------------------------------
// The estimate
// ---------------------------------------------------------------------------

function settingsWith(values = {}, owners) {
  const s = T.defaultSettings();
  Object.assign(s.values, values);
  s.owners = owners || [
    { key: "tom", name: "Tom", type: "individual", defaultShare: 50, transferredNrbPercent: 0, transferredRnrbPercent: 0, transferredAllowance: 0, otherNetAssets: 0 },
    { key: "jack", name: "Jack", type: "individual", defaultShare: 50, transferredNrbPercent: 0, transferredRnrbPercent: 0, transferredAllowance: 0, otherNetAssets: 0 },
  ];
  return s;
}
function asset(id, relief, value, agValue, shares, extra = {}) {
  return { id, name: id, relief, value, agValue, shares, counted: true, residence: false, ...extra };
}

test("IHT: the allowance at 100%, 50% above it, split between two owners", () => {
  const s = settingsWith();
  const assets = [
    // £3m farm let on an FBT, agricultural value £2.4m, owned half each.
    asset("farm", "apr", M(3000000), M(2400000), { tom: 50, jack: 50 }),
    // £400k let cottage, Tom alone.
    asset("cottage", "none", M(400000), null, { tom: 100 }),
  ];
  const m = T.computeIht(assets, s, "2026-12-23");
  assert.equal(m.capped, true);
  const [tom, jack] = m.owners;
  // Jack: £1.5m share, £1.2m qualifying; £1m at 100% + £0.2m at 50% = £1.1m relief.
  assert.equal(jack.gross, M(1500000));
  assert.equal(jack.qualifying100, M(1200000));
  assert.equal(jack.allowanceUsed, M(1000000));
  assert.equal(jack.relief, M(1100000));
  assert.equal(jack.chargeable, M(400000));
  // £400k less £325k nil rate band = £75k at 40% = £30k.
  assert.equal(jack.taxable, M(75000));
  assert.equal(jack.tax, M(30000));
  // Tom: the cottage adds £400k chargeable: (£1.9m - £1.1m - £325k) x 40%.
  assert.equal(tom.chargeable, M(800000));
  assert.equal(tom.tax, M(190000));
  assert.equal(m.totals.tax, M(220000));
  // The hope value (£600k) gets no APR: only agricultural value is relieved.
  assert.equal(jack.lines.find((l) => l[0] === "Chargeable estate")[1], M(400000));
});

test("IHT: settings change the answer (allowance, transfer, rate, regime date)", () => {
  const assets = [asset("farm", "apr", M(3000000), M(2400000), { tom: 50, jack: 50 })];
  // A £2.5m allowance covers each £1.2m in full.
  const big = T.computeIht(assets, settingsWith({ allowance: M(2500000) }), "2026-12-23");
  assert.equal(big.owners[0].relief, M(1200000));
  assert.equal(big.owners[0].tax, 0);

  // Transferred allowance only counts while the setting says it is transferable.
  const s = settingsWith();
  s.owners[0].transferredAllowance = M(200000);
  assert.equal(T.computeIht(assets, s, "2026-12-23").owners[0].relief, M(1200000));
  s.values.allowanceTransferable = false;
  assert.equal(T.computeIht(assets, s, "2026-12-23").owners[0].relief, M(1100000));

  // A different relief rate above the allowance.
  assert.equal(T.computeIht(assets, settingsWith({ reliefAbove: 0 }), "2026-12-23").owners[0].relief, M(1000000));
  // Before the regime starts, 100% without a cap.
  const old = T.computeIht(assets, settingsWith(), "2026-01-01");
  assert.equal(old.capped, false);
  assert.equal(old.owners[0].relief, M(1200000));
});

test("IHT: let-before-1995 relief does not use the allowance; heritage and RNRB taper", () => {
  const s = settingsWith({}, [{ key: "tom", name: "Tom", type: "individual", defaultShare: 100, transferredNrbPercent: 100, transferredRnrbPercent: 100, transferredAllowance: 0, otherNetAssets: 0 }]);
  const assets = [
    asset("old", "apr-50", M(1000000), M(800000), { tom: 100 }),
    asset("hall", "heritage", M(2000000), null, { tom: 100 }),
    asset("house", "none", M(600000), null, { tom: 100 }, { residence: true }),
  ];
  const o = T.computeIht(assets, s, "2026-12-23").owners[0];
  assert.equal(o.allowanceUsed, 0);
  assert.equal(o.relief, M(400000)); // 50% of £800k
  assert.equal(o.heritage, M(2000000));
  // Estate £3.6m: taper (3.6m - 2m) x 50% = £800k wipes out the £350k band.
  assert.equal(o.residenceBand, 0);
  // Chargeable £3.6m - £2m - £400k = £1.2m; less £650k nil rate band = £550k; tax £220k.
  assert.equal(o.chargeable, M(1200000));
  assert.equal(o.tax, M(220000));
});

test("IHT: sensitivity shows what a change of letting does", () => {
  const s = settingsWith();
  const facts = { assetType: "property", kind: "farm", tenancies: [{ tenancyType: "ahah-1986", startDate: "1980-01-01" }] };
  const assets = [{ ...asset("old", "apr-50", M(2000000), M(2000000), { tom: 50, jack: 50 }), reliefLabel: "x", facts }];
  const out = T.sensitivity(assets, s, "2026-12-23");
  const relet = out.find((x) => x.scenario.includes("FBT"));
  assert.ok(relet, JSON.stringify(out));
  assert.ok(relet.change < 0);
  assert.ok(out.find((x) => x.scenario.includes("business or residential")).change > 0);
});

test("settings: saved through the route, stamped as checked, validated", async () => {
  let res = await api("taxsettings");
  assert.equal(res.status, 200);
  const allowance = res.body.settings.find((x) => x.key === "allowance");
  assert.equal(allowance.value, M(1000000));
  assert.ok(allowance.source.includes("Check"));

  res = await api("taxsettings", { method: "POST", body: {
    values: { allowance: M(2500000) },
    owners: [
      { key: "tom", name: "Tom", defaultShare: 60, spouse: "" },
      { key: "jack", name: "Jack", defaultShare: 40 },
    ],
  } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const saved = res.body.settings.find((x) => x.key === "allowance");
  assert.equal(saved.value, M(2500000));
  assert.match(saved.checked, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(saved.by, "owner@example.com");
  assert.equal(res.body.owners.length, 2);

  res = await api("taxsettings", { method: "POST", body: { owners: [{ key: "tom", name: "Tom", defaultShare: 60 }] } });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /100%/);
  res = await api("taxsettings", { method: "POST", body: { values: { ihtRate: 140 } } });
  assert.equal(res.status, 400);
});

test("IHT route: properties and overrides, needs review, shares from settings", async () => {
  const farm = await add("properties", { name: "Low Farm", kind: "farm", capitalValue: M(2000000) });
  await add("tenancies", { property: farm.id, tenant: "A Farmer", tenancyType: "fbt", startDate: "2012-03-25", rent: M(30000) });
  await add("ihtAssets", { property: farm.id, agriculturalValue: M(1500000), ownershipTest: "met", farmhouse: "n-a", owners: ["tom=50", "jack=50"] });
  const bad = await api("item", { method: "POST", query: { reg: "ihtAssets" }, body: { property: farm.id, owners: ["tom=50"] } });
  assert.equal(bad.status, 400);

  const res = await api("taxiht");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.body.label, /not advice/);
  const a = res.body.assets.find((x) => x.id === farm.id);
  assert.equal(a.relief, "apr");
  assert.equal(a.agValue, M(1500000));
  assert.deepEqual(a.shares, { tom: 50, jack: 50 });
  const tom = res.body.model.owners.find((o) => o.key === "tom");
  assert.equal(tom.qualifying100, M(750000));
});

// ---------------------------------------------------------------------------
// MTD
// ---------------------------------------------------------------------------

test("MTD: quarter boundaries and deadlines", () => {
  assert.equal(T.taxYearOf("2026-04-05"), 2025);
  assert.equal(T.taxYearOf("2026-04-06"), 2026);
  const q = T.quarters(2026, "tax");
  assert.deepEqual(q.map((x) => [x.start, x.end, x.due]), [
    ["2026-04-06", "2026-07-05", "2026-08-07"],
    ["2026-07-06", "2026-10-05", "2026-11-07"],
    ["2026-10-06", "2027-01-05", "2027-02-07"],
    ["2027-01-06", "2027-04-05", "2027-05-07"],
  ]);
  const c = T.quarters(2026, "calendar");
  assert.deepEqual(c.map((x) => [x.start, x.end, x.due]), [
    ["2026-04-01", "2026-06-30", "2026-08-07"],
    ["2026-07-01", "2026-09-30", "2026-11-07"],
    ["2026-10-01", "2026-12-31", "2027-02-07"],
    ["2027-01-01", "2027-03-31", "2027-05-07"],
  ]);
  assert.equal(q[0].key, "2026-27 Q1");
  assert.equal(T.finalDeclarationDue(2026), "2028-01-31");
});

test("MTD: figures by owner and quarter, VAT out of rent, costs only while let, CSV", async () => {
  const shop = await add("properties", { name: "Moss Howe Unit 9", kind: "commercial", optionToTax: true, optedOn: "2020-01-10", hmrcNotified: "2020-01-20" });
  const t = await add("tenancies", { property: shop.id, tenant: "Unit Nine Ltd", tenancyType: "business-1954-out", rent: M(12000), vatOnRent: true, startDate: "2025-01-01" });
  await add("ihtAssets", { property: shop.id, owners: ["tom=100"] });
  await add("rentReceipts", { tenancy: t.id, date: "2026-07-05", amount: M(1200) }); // Q1, £1,000 + VAT
  await add("rentReceipts", { tenancy: t.id, date: "2026-07-06", amount: M(1200) }); // Q2
  await add("repairs", { property: shop.id, title: "Roof", reported: "2026-05-01", completed: "2026-06-01", cost: M(300), status: "done" });
  const vacant = await add("properties", { name: "Empty Barn", kind: "commercial" });
  // Not let: its repair belongs to the estate in hand, not the letting.
  await add("repairs", { property: vacant.id, title: "Door", reported: "2026-05-01", completed: "2026-06-02", cost: M(80), status: "done" });
  await add("taxEntries", { date: "2026-05-01", category: "premisesRunningCosts", amount: M(500), property: shop.id });
  await add("taxEntries", { date: "2026-05-02", category: "professionalFees", amount: M(100), property: vacant.id, owner: "jack" });

  const res = await api("taxmtd", { query: { year: "2026" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.body.submission, /HMRC developer registration/);
  const tom = res.body.owners.find((o) => o.key === "tom");
  const jack = res.body.owners.find((o) => o.key === "jack");
  assert.equal(tom.quarters[0].figures.rentIncome, M(1000));
  assert.equal(tom.quarters[1].figures.rentIncome, M(1000));
  assert.equal(tom.quarters[1].ytd.rentIncome, M(2000));
  assert.equal(tom.quarters[0].figures.premisesRunningCosts, M(500));
  assert.equal(tom.quarters[0].figures.repairsAndMaintenance, M(300));
  assert.equal(tom.quarters[0].profit, M(1000) - M(500) - M(300));
  assert.ok(res.body.leftOut.some((l) => l.reg === "repairs" && l.amount === M(80)));
  assert.equal(jack.quarters[0].figures.rentIncome, 0);
  assert.equal(jack.quarters[0].figures.professionalFees, M(100));
  assert.equal(tom.quarters[0].due, "2026-08-07");

  const csv = await api("taxmtdcsv", { query: { year: "2026" } });
  assert.equal(csv.status, 200);
  assert.match(csv.text, /owner,tax_year,quarter/);
  assert.match(csv.text, /Tom,2026-27,Q2,2026-07-06,2026-10-05,2026-11-07,income,Rent income,1000.00,2000.00/);
});

test("MTD: deadlines reach the calendar once an owner has a start date, and can be marked sent", async () => {
  let res = await api("taxsettings", { method: "POST", body: { owners: [
    { key: "tom", name: "Tom", defaultShare: 60, mtdFrom: "2026-04-06" },
    { key: "jack", name: "Jack", defaultShare: 40 },
  ] } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const today = require("../assets/js/stays").today();
  const cal = await api("calendar", { query: { from: "2000-01-01", to: "2100-01-01" } });
  const mtd = cal.body.items.filter((i) => i.module === "tax" && i.title.startsWith("MTD quarterly update"));
  assert.ok(mtd.length >= 1, JSON.stringify(cal.body.items.filter((i) => i.module === "tax")));
  assert.ok(mtd.every((i) => i.title.endsWith("Tom")));
  const first = mtd[0];
  const period = first.title.match(/(\d{4}-\d{2} Q\d)/)[1];
  res = await api("taxmtdmark", { method: "POST", body: { owner: "tom", period } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const again = await api("calendar", { query: { from: "2000-01-01", to: "2100-01-01" } });
  assert.ok(!again.body.items.some((i) => i.title === first.title), `still there on ${today}`);
});

// ---------------------------------------------------------------------------
// VAT and heritage
// ---------------------------------------------------------------------------

test("VAT: commercial units charging VAT need an option on file; residential use on an opted building", () => {
  const s = T.defaultSettings();
  const props = [
    { id: "P1", name: "Unit 1", kind: "commercial", optionToTax: true },
    { id: "P2", name: "Unit 2", kind: "commercial" },
    { id: "P3", name: "Flat over Unit 1", kind: "commercial", optionToTax: true },
  ];
  const tens = [
    { id: "T1", property: "P1", tenant: "One Ltd", tenancyType: "business-1954-out", vatOnRent: true, status: "current" },
    { id: "T2", property: "P2", tenant: "Two Ltd", tenancyType: "business-1954-out", vatOnRent: true, status: "current" },
    { id: "T3", property: "P3", tenant: "A Tenant", tenancyType: "ast", status: "current" },
  ];
  let out = T.vatCheckFrom(props, tens, [], s, "2026-12-23");
  assert.deepEqual(out.missing.map((m) => m.property).sort(), ["P1", "P2", "P3"]);
  const options = [
    { id: "O1", property: "P1", dateOpted: "2020-01-01", notifiedOn: "2020-03-01" },
    { id: "O2", property: "P3", dateOpted: "2021-01-01", notifiedOn: "2021-01-10" },
  ];
  out = T.vatCheckFrom(props, tens, options, s, "2026-12-23");
  assert.deepEqual(out.missing.map((m) => m.property), ["P2"]);
  assert.equal(out.residential.length, 1);
  assert.match(out.residential[0].why, /Sch 10 para 5/);
  assert.equal(out.late.length, 1); // P1 notified after 30 days
  assert.equal(out.ok, false);
  // A revoked option no longer counts.
  out = T.vatCheckFrom(props, tens, [{ ...options[0], revokedOn: "2026-01-01" }, options[1]], s, "2026-12-23");
  assert.ok(out.missing.some((m) => m.property === "P1"));
});

test("VAT route and option record warnings", async () => {
  const unit = await add("properties", { name: "Halecat Unit 2", kind: "commercial" });
  await add("tenancies", { property: unit.id, tenant: "Potter Ltd", tenancyType: "business-1954-out", rent: M(8000), vatOnRent: true, startDate: "2024-01-01" });
  let res = await api("taxvat");
  assert.ok(res.body.missing.some((m) => m.property === unit.id));
  const opt = await add("optionsToTax", { property: unit.id, dateOpted: "2024-01-01" });
  const item = await api("item", { query: { reg: "optionsToTax", id: opt.id } });
  assert.ok(item.body.record._warnings.some((w) => w.includes("VAT1614A") || w.includes("notified")));
  assert.ok(item.body.record._warnings.some((w) => w.includes("not marked opted")));
  assert.equal(item.body.record.notifyBy, "2024-01-31");
  res = await api("taxvat");
  assert.ok(!res.body.missing.some((m) => m.property === unit.id));
  const bad = await api("item", { method: "POST", query: { reg: "optionsToTax" }, body: { property: unit.id, dateOpted: "2024-01-01", notifiedOn: "2023-12-01" } });
  assert.equal(bad.status, 400);
});

test("heritage: report dates go to the calendar through the obligations hook", async () => {
  const hall = await add("properties", { name: "The Hall", kind: "other", conditionallyExempt: true });
  const u = await add("heritageUndertakings", { title: "Hall and park", property: hall.id, undertakings: ["public-access", "maintenance"], publicAccessDays: 28, hmrcReference: "HER/123", reportingFrequency: "every-5-years", lastReport: "2023-06-30" });
  const item = await api("item", { query: { reg: "heritageUndertakings", id: u.id } });
  assert.equal(item.body.record.nextReport, "2028-06-30");
  assert.ok(item.body.record._warnings.some((w) => w.includes("heritage assets register")));
  const cal = await api("calendar", { query: { from: "2000-01-01", to: "2100-01-01" } });
  const hit = cal.body.items.find((i) => i.ref && i.ref.id === u.id);
  assert.ok(hit);
  assert.equal(hit.date, "2028-06-30");
  assert.equal(hit.kind, "heritage");
  const sum = await api("summary");
  assert.equal(typeof sum.body.tax.estimatedTax, "number");
});

test("owner only: no permission group opens the tax module", () => {
  const member = { role: "member", permissions: Object.fromEntries(Perm.GROUP_KEYS.map((k) => [k, "edit"])) };
  for (const reg of T.registers) assert.equal(Perm.canRegister(member, reg.name, "view"), false, reg.name);
  assert.equal(Perm.canModule(member, "tax", "view"), false);
  for (const key of Object.keys(T.routes)) assert.equal(Perm.canRoute(member, key.split(" ")[0], key, "tax"), false, key);
  assert.equal(Perm.canRoute({ role: "owner" }, "GET", "GET taxiht", "tax"), true);
});
