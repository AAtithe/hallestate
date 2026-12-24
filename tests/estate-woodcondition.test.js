// Woodland condition: the Sylva scoring thresholds, the schedule, plots from
// the field app, the finishing check, MAGIC data and the pack. The woods here
// are invented squares.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const W = require("../assets/js/wca-rules");
const { store } = require("../api/_lib/store");
const E = require("../api/_lib/estate");
const { create } = require("../api/_lib/estate/core");

const goodPlot = {
  woodType: "b", browsing: "no", invasivesSeen: "no", nativeSpecies: ["Oak", "Ash", "Hazel", "Holly", "Rowan"], nativeCanopyPct: 95, understorey: "yes", nativeUnderstoreyPct: 90,
  regenYoung: true, regenSaplings: true, regenSeedlings: true, deadTreesPct: 2, diebackPct: 0, pests: "3", ancientFlora: "yes", nvcCommunity: "yes",
  storeyUpper: true, storeyMiddle: true, storeyLower: true, deadwood: "yes", deadBranches: "no",
};
const goodWood = { areaHa: 24, broadleafHa: 24, coniferHa: 0, openSpacePct: 12, landCoverPct: 45, walkDate: "2027-05-01", ageYoung: true, ageIntermediate: true, ageOld: true, veterans: 60 };
const five = (over = {}, from = 0) => Array.from({ length: 5 }, (_, i) => ({ ...goodPlot, ...(i >= from ? over : {}) }));
const one = (wood, plots) => W.score({ ...goodWood, ...wood }, plots).results[0];
const q = (key, wood, plots = five()) => one(wood, plots).scores[key];

test("a perfect wood scores 45 and the bands match Sylva's", () => {
  const r = one({}, five());
  assert.equal(r.total, 45);
  assert.equal(r.band, "good");
  assert.deepEqual([15, 25, 26, 35, 36, 45].map(W.band), ["poor", "poor", "moderate", "moderate", "good", "good"]);
});

test("whole-wood thresholds", () => {
  assert.deepEqual([9, 10, 19, 20, 39, 40].map((v) => q("openSpace", { openSpacePct: v })), [1, 3, 3, 2, 2, 1]);
  assert.equal(q("openSpace", { openSpacePct: 5, areaHa: 9, broadleafHa: 9 }), 3); // small woods are let off
  assert.deepEqual([9.9, 10, 20, 20.1].map((v) => q("landCover", { landCoverPct: v })), [1, 2, 2, 3]);
  assert.deepEqual([23, 24, 47, 48].map((v) => q("veterans", { veterans: v })), [1, 2, 2, 3]);
  assert.deepEqual([5, 5.1, 20, 20.1].map((v) => q("size", { broadleafHa: v })), [1, 2, 2, 3]);
  assert.equal(q("disturbance", { enrichment: true }), 2);
  assert.equal(q("disturbance", { soilDamage: true, soilDamageOver20pct: true }), 1);
  assert.equal(q("age", { ageOld: false }), 2);
});

test("plot thresholds", () => {
  assert.equal(q("browsing", {}, five({ browsing: "yes" }, 4)), 2);
  assert.equal(q("browsing", {}, five({ browsing: "yes" }, 3)), 1); // two in five is 40%
  assert.equal(q("invasives", {}, five({ invasivesSeen: "yes", otherInvasivePct: 5 }, 4)), 2);
  assert.equal(q("invasives", {}, five({ invasivesSeen: "yes", otherInvasivePct: 10 })), 1);
  assert.equal(q("invasives", {}, five({ invasivesSeen: "yes", laurelRhododendron: true }, 4)), 1);
  assert.equal(q("invasives", { walkOtherInvasives: true }), 2);
  assert.equal(q("invasives", { walkLaurelRhododendron: true }), 1);
  assert.deepEqual([["a", "b"], ["a", "b", "c"], ["a", "b", "c", "d", "e"]].map((s) => q("nativeCount", {}, five({ nativeSpecies: s }))), [1, 2, 3]);
  assert.deepEqual([50, 51, 80, 81].map((v) => q("nativeCover", {}, five({ nativeCanopyPct: v }))), [1, 2, 2, 3]);
  assert.equal(q("nativeCover", {}, five({ nativeUnderstoreyPct: 49 })), 1);
  assert.equal(q("nativeCover", {}, five({ understorey: "no", nativeUnderstoreyPct: null })), 3);
  assert.equal(q("health", {}, five({ diebackPct: 5 }, 4)), 2);
  assert.equal(q("health", {}, five({ pests: "1" }, 4)), 1); // one plot with ash dieback is enough
  assert.equal(q("health", {}, five({ deadTreesPct: 26 })), 1);
  assert.equal(q("groundFlora", {}, five({ ancientFlora: "no" }, 3)), 2);
  assert.equal(q("groundFlora", {}, five({ nvcCommunity: "no" }, 2)), 1);
  assert.equal(q("structure", {}, five({ storeyUpper: false, storeyMiddle: false }, 4)), 1); // the worst plot counts
  assert.equal(q("deadwood", {}, five({ deadwood: "no" }, 2)), 2);
  assert.equal(q("deadwood", {}, five({ deadwood: "no" }, 1)), 1);
});

test("no score until everything is in, and conifer is scored apart", () => {
  assert.deepEqual(W.score(goodWood, five().slice(1)).results, []);
  const half = W.score({ ...goodWood, veterans: null }, five({ pests: null }, 4));
  assert.equal(half.complete, false);
  assert.match(half.missing.join(), /veteran tree count.*1 more plot.*answers missing/);
  const mixed = { ...goodWood, broadleafHa: 20, coniferHa: 4 };
  assert.equal(W.score(mixed, five()).needed, 10);
  assert.match(W.score(mixed, [...five(), ...five()]).missing.join(), /conifer/);
  const both = W.score(mixed, [...five(), ...five({ woodType: "c", nativeCanopyPct: 10 })]);
  assert.deepEqual(both.results.map((r) => [r.type, r.scores.nativeCover]), [["b", 3], ["c", 1]]);
  assert.deepEqual([29.9, 30].map((a) => W.plotsNeeded(a)), [5, 10]);
});

// A square of about `m` metres a side.
function square(lng, lat, m) {
  const a = m / 111320;
  const b = a / Math.cos((lat * Math.PI) / 180);
  return { type: "Polygon", coordinates: [[[lng, lat], [lng + b, lat], [lng + b, lat + a], [lng, lat + a], [lng, lat]]] };
}

let owner;
let surveys;
async function put(reg, input, id) {
  const rec = create(E.REGISTERS[reg], input, { by: "test", id });
  await store.put(E.collection(reg), rec);
  return rec;
}

test("the schedule plans one assessment a wood inside the season", async () => {
  owner = await H.signIn();
  await put("grants", { title: "Fell Wood scheme", scheme: "cs-higher-tier", status: "active", starts: "2026-01-01" }, "GR-WOODS");
  await put("parcels", { name: "Big Wood", landUse: "woodland", grants: ["GR-WOODS"], geometry: JSON.stringify(square(-1.5, 52, 600)) }, "LP-BIG");
  await put("parcels", { name: "Small Wood", landUse: "woodland", grants: ["GR-WOODS"], geometry: JSON.stringify(square(-1.52, 52, 200)) }, "LP-SMALL");
  await put("parcels", { name: "Hay Field", landUse: "meadow", grants: ["GR-WOODS"], geometry: JSON.stringify(square(-1.54, 52, 200)) }, "LP-HAY");
  await put("parcels", { name: "No Edge Wood", landUse: "woodland", grants: ["GR-WOODS"] }, "LP-NONE");
  const plan = (body) => H.estate("woodlandschedule", { method: "POST", cookie: owner, body: { grant: "GR-WOODS", from: "2027-05-01", to: "2027-05-14", plotsPerDay: 5, surveyors: "Sam", ...body } });

  assert.match((await plan({ from: "2027-01-10" })).body.error, /April and October/);
  const dry = (await plan({})).body;
  assert.equal(dry.committed, false);
  assert.deepEqual(dry.items.map((i) => [i.name, i.plotsNeeded, i.plannedFor, i.until]), [["Big Wood", 10, "2027-05-03", "2027-05-04"], ["Small Wood", 5, "2027-05-05", "2027-05-05"]]); // 1 May is a Saturday
  assert.deepEqual(dry.noArea, ["No Edge Wood"]);
  assert.equal((await H.estate("woodlandboard", { cookie: owner })).body.surveys.length, 0);
  const without = (await plan({ leaveOut: ["LP-SMALL"] })).body;
  assert.deepEqual([without.items.length, without.leftOut, without.alreadyPlanned], [1, 1, 0]);

  const late = await plan({ to: "2027-05-04", commit: true });
  assert.equal(late.status, 400);
  assert.match(late.body.error, /1 of the woods would not be done/);
  assert.equal((await plan({ commit: true })).body.committed, true);
  assert.equal((await plan({ commit: true })).body.items.length, 0); // never twice
  surveys = (await H.estate("woodlandboard", { cookie: owner })).body.surveys;
  assert.deepEqual(surveys.map((s) => s.stage), ["planned", "planned"]);
});

test("the field app files plots against the wood, and refuses gaps", async () => {
  const data = (await H.estate("fielddata", { cookie: owner })).body;
  assert.equal(data.can["woodland-plot"], true);
  const small = data.woodlandSurveys.find((s) => s.name === "Small Wood");
  assert.equal(small.parcel, "LP-SMALL");
  const today = new Date().toISOString();
  const send = (n, fields) => H.estate("fieldsync", { method: "POST", cookie: owner, body: { key: `woodland-plot-key-${n}`, type: "woodland-plot", capturedAt: today, date: today.slice(0, 10), lat: 52.0005, lng: -1.519, fields: { survey: small.id, plot: String(n), ...fields } } });

  assert.match((await send(0, { ...goodPlot, pests: undefined })).body.error, /pests and diseases/);
  for (let n = 1; n <= 5; n++) assert.equal((await send(n, goodPlot)).status, 200);
  assert.equal((await send(5, goodPlot)).body.duplicate, true);
  const row = (await H.estate("woodlandboard", { cookie: owner })).body.surveys.find((s) => s.id === small.id);
  assert.equal(row.plotsDone, 5);
  assert.equal(row.stage, "in-progress");
});

test("an assessment can only be finished once every answer is in", async () => {
  const id = surveys.find((s) => s.name === "Small Wood").id;
  const patch = (body) => H.estate("item", { method: "PATCH", query: { reg: "woodlandSurveys", id }, cookie: owner, body });
  const today = E.context().today;
  const early = await patch({ completedOn: today });
  assert.equal(early.status, 400);
  assert.match(early.body.error, /Still needed: .*woodland walk/);
  assert.match((await patch({ broadleafHa: 4, coniferHa: 4 })).body.error, /more than the total/);
  assert.equal((await patch({ ...goodWood, areaHa: 4, broadleafHa: 4, walkDate: today, completedOn: today })).status, 200);
  const item = (await H.estate("item", { query: { reg: "woodlandSurveys", id }, cookie: owner })).body;
  assert.equal(item.record.stage, "complete");
  assert.equal(item.record.score.results[0].total, 43); // a 4 hectare wood scores 1 for size
  assert.equal(item.related.woodlandPlots.length, 5);
  const cal = (await H.estate("calendar", { cookie: owner })).body.items;
  assert.ok(cal.some((o) => o.title === "Enter on Sylva: Small Wood"));
  assert.ok(cal.some((o) => o.title === "Woodland assessment: Big Wood"));
});

test("the MAGIC check measures overlaps and sends no estate details", async (t) => {
  const esri = (geo) => ({ rings: geo.coordinates });
  const asked = [];
  let fail = false;
  t.mock.method(global, "fetch", async (url) => {
    asked.push(String(url));
    if (fail) return { ok: false, status: 503 };
    const f = (attributes, geo) => ({ attributes, geometry: esri(geo) });
    let features = [];
    if (/SSSI_Units/.test(url)) features = [f({ SSSI_NAME: "Test Fell", NUMBER: 7, CONDITION: "UNFAVOURABLE RECOVERING", COND_DATE: Date.UTC(2021, 0, 25) }, square(-1.51, 52, 5000)), f({ SSSI_NAME: "Far Moss", NUMBER: 1 }, square(-1.4, 52, 100))];
    if (/Ancient/.test(url)) { const half = square(-1.5, 52, 600); half.coordinates[0][1][0] = half.coordinates[0][2][0] = (half.coordinates[0][0][0] + half.coordinates[0][1][0]) / 2; features = [f({ STATUS: "ASNW" }, half)]; }
    if (/Priority_Habitats/.test(url)) features = [f({ MainHabs: "Deciduous woodland" }, square(-1.7, 51.9, 14400)), f({ MainHabs: "Grass moorland" }, square(-1.7, 51.8, 60000))];
    return { ok: true, json: async () => ({ features }) };
  });
  const id = surveys.find((s) => s.name === "Big Wood").id;
  const run = () => H.estate("woodlandmagic", { method: "POST", cookie: owner, body: { survey: id } });
  fail = true;
  assert.match((await run()).body.error, /did not answer/);
  assert.equal((await store.get(E.collection("woodlandSurveys"), id)).magic, undefined);
  fail = false;
  const m = (await run()).body.magic;
  assert.deepEqual(m.sssi.map((u) => [u.site, u.unit, u.condition, u.assessed, u.pct]), [["Test Fell", 7, "Unfavourable recovering", "2021-01-25", 100]]);
  assert.ok(Math.abs(m.ancient[0].pct - 50) < 2, `ancient ${m.ancient[0].pct}`);
  assert.ok(m.landCoverPct > 30 && m.landCoverPct < 75, `cover ${m.landCoverPct}`); // moorland is not counted
  assert.equal((await store.get(E.collection("woodlandSurveys"), id)).landCoverPct, m.landCoverPct);
  assert.ok(asked.length && asked.every((u) => !/Big|WCA-|GR-/.test(u)));
});

test("the pack carries scores, answers and shapes, without surveyors' names", async () => {
  const get = async (format) => (await H.estate("woodlandpack", { query: { format }, cookie: owner })).text;
  const summary = await get("summary");
  assert.match(summary, /Small Wood.*43,good/);
  assert.match(summary, /Test Fell unit 7: Unfavourable recovering \(2021-01-25\), 100%/);
  const answers = await get("answers");
  assert.equal(answers.trim().split("\r\n").filter((l) => l.startsWith("Small Wood")).length, 5);
  const geo = JSON.parse(await get("geojson"));
  assert.deepEqual([geo.features.filter((f) => f.properties.kind === "wood").length, geo.features.filter((f) => f.properties.kind === "plot").length], [2, 5]);
  for (const text of [summary, answers, JSON.stringify(geo)]) assert.doesNotMatch(text, /owner@example.com|Sam/);
});

test("only people with grants access can use it", () => {
  const P = require("../api/_lib/permissions");
  const user = (permissions) => ({ role: "member", email: "a@b.co", permissions });
  assert.equal(P.canRoute(user({ land: "edit" }), "GET", "GET woodlandboard", "woodcondition"), false);
  assert.equal(P.canRoute(user({ grants: "view" }), "GET", "GET woodlandboard", "woodcondition"), true);
  assert.equal(P.canRoute(user({ grants: "view" }), "POST", "POST woodlandschedule", "woodcondition"), false);
  assert.equal(require("../api/_lib/estate/field").canType(user({ grants: "edit" }), "woodland-plot"), true);
});
