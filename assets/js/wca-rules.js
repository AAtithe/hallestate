// Woodland Condition Assessment rules, shared by the backend, the estate
// office and the field app so all three always agree on a score.
//
// The method is the England Woodland Biodiversity Group's assessment, as
// scored by the Sylva Foundation app (https://woodlandcondition.sylva.org.uk/).
// The thresholds below were read from that app's own scoring code in December
// 2026. If Sylva changes the app, change them here and in
// tests/estate-woodcondition.test.js together.
//
// Fifteen indicators score 1 to 3 and are added up: 25 or less is poor, 26 to
// 35 moderate, 36 or more good. Broadleaved and conifer woodland in the same
// wood are scored separately. Some answers cover the whole wood (desk and
// woodland walk); the rest come from plots of 10 metres radius.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.EstateWCA = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var SYLVA_URL = "https://woodlandcondition.sylva.org.uk/";
  var MAGIC_URL = "https://magic.defra.gov.uk/MagicMap.html";

  var YES_NO = [["yes", "Yes"], ["no", "No"]];
  var WOOD_TYPES = [["b", "Broadleaved, mixed and yew"], ["c", "Conifer"]];
  var PESTS = [["3", "None"], ["2", "Low risk only"], ["1", "High risk"]];

  var NATIVE_SPECIES = ["Alder", "Alder buckthorn", "Ash", "Aspen", "Beech", "Birch, downy", "Birch, silver", "Blackthorn", "Bramble", "Cherry, wild", "Cherry, bird", "Crab apple", "Dog rose", "Dogwood", "Elder", "Elm, wych", "Field maple", "Gorse", "Guelder rose", "Hawthorn", "Hazel", "Holly", "Hornbeam", "Juniper", "Lime, small-leaved", "Lime, large-leaved", "Oak, pedunculate", "Oak, sessile", "Purging buckthorn", "Rowan", "Spindle", "Whitebeam", "Wild privet", "Willow, goat", "Willow, grey", "Yew"];

  var INVASIVES = ["American skunk cabbage", "Himalayan balsam", "Japanese knotweed", "Shallon", "Snowberry", "Variegated yellow archangel", "Other"];

  var INDICATORS = [
    { key: "age", n: 1, label: "Age distribution of trees" },
    { key: "browsing", n: 2, label: "Browsing damage" },
    { key: "invasives", n: 3, label: "Invasive plants" },
    { key: "nativeCount", n: 4, label: "Number of native species" },
    { key: "nativeCover", n: 5, label: "Cover of native species" },
    { key: "openSpace", n: 6, label: "Open space" },
    { key: "landCover", n: 7, label: "Favourable land cover within 5.6 km" },
    { key: "regeneration", n: 8, label: "Regeneration" },
    { key: "health", n: 9, label: "Tree health" },
    { key: "groundFlora", n: 10, label: "Ground flora" },
    { key: "structure", n: 11, label: "Vertical structure" },
    { key: "veterans", n: 12, label: "Veteran trees" },
    { key: "deadwood", n: 13, label: "Deadwood" },
    { key: "size", n: 14, label: "Size of woodland" },
    { key: "disturbance", n: 15, label: "Woodland disturbance" },
  ];

  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function yes(v) { return v === "yes"; }
  function sum(list, fn) { return list.reduce(function (s, x) { return s + (Number(fn(x)) || 0); }, 0); }
  function mean(list, fn) { return list.length ? sum(list, fn) / list.length : 0; }
  function share(list, fn) { return list.length ? list.filter(fn).length / list.length : 0; }

  // Sylva's guidance: at least five plots, ten in a wood of 30 hectares or
  // more or where broadleaves and conifers or age classes vary.
  function plotsNeeded(areaHa, mixed) { return Number(areaHa) >= 30 || mixed ? 10 : 5; }

  // Ground flora can only be read from April to October.
  function inSeason(iso) {
    var m = Number(String(iso || "").slice(5, 7));
    return m >= 4 && m <= 10;
  }

  // Surveys go best with leaves on: species, canopy cover, crown dieback and
  // browsing can all be seen. Bare trees hide most of that.
  function leavesOn(iso) {
    var md = String(iso || "").slice(5, 10);
    return md >= "05-10" && md <= "09-30";
  }

  function band(total) { return total < 26 ? "poor" : total < 36 ? "moderate" : "good"; }

  // The answers a plot still lacks, in the order of the form.
  function plotMissing(p) {
    var out = [];
    function need(ok, label) { if (!ok) out.push(label); }
    need(p.woodType === "b" || p.woodType === "c", "woodland type");
    need(p.browsing === "yes" || p.browsing === "no", "browsing damage");
    need(p.invasivesSeen === "yes" || p.invasivesSeen === "no", "invasive plants");
    if (p.invasivesSeen === "yes") need(p.laurelRhododendron || isNum(p.otherInvasivePct), "which invasive plants, and their cover");
    need(isNum(p.nativeCanopyPct), "native share of the canopy");
    need(p.understorey === "yes" || p.understorey === "no", "understorey");
    if (p.understorey === "yes") need(isNum(p.nativeUnderstoreyPct), "native share of the understorey");
    need(isNum(p.deadTreesPct), "dead trees");
    need(isNum(p.diebackPct), "crown dieback");
    need(p.pests === "1" || p.pests === "2" || p.pests === "3", "pests and diseases");
    need(p.ancientFlora === "yes" || p.ancientFlora === "no", "ancient woodland plants");
    need(p.nvcCommunity === "yes" || p.nvcCommunity === "no", "recognisable plant community");
    need(p.deadwood === "yes" || p.deadwood === "no", "deadwood");
    need(p.deadBranches === "yes" || p.deadBranches === "no", "dead branches, stumps and cavities");
    return out;
  }

  function surveyMissing(s) {
    var out = [];
    if (!(s.areaHa > 0)) out.push("total area");
    if (!isNum(s.broadleafHa) || !isNum(s.coniferHa)) out.push("area split between broadleaf and conifer");
    else if (!(s.broadleafHa + s.coniferHa > 0)) out.push("area split between broadleaf and conifer");
    if (!isNum(s.openSpacePct)) out.push("open space");
    if (!isNum(s.landCoverPct)) out.push("favourable land cover within 5.6 km");
    if (!s.walkDate) out.push("the woodland walk");
    if (!isNum(s.veterans)) out.push("veteran tree count");
    return out;
  }

  function regenClasses(p) { return (p.regenYoung ? 1 : 0) + (p.regenSaplings ? 1 : 0) + (p.regenSeedlings ? 1 : 0); }
  function storeys(p) { return p.storeyComplex ? 3 : (p.storeyUpper ? 1 : 0) + (p.storeyMiddle ? 1 : 0) + (p.storeyLower ? 1 : 0) + (p.storeyShrub ? 1 : 0); }
  function clamp(n) { return Math.max(1, Math.min(3, n)); }

  // Plots of one woodland type, all plots, and the whole-wood answers.
  function indicators(s, mine, all, typeHa) {
    var q = {};
    q.age = clamp((s.ageYoung ? 1 : 0) + (s.ageIntermediate ? 1 : 0) + (s.ageOld ? 1 : 0));

    // No browsed plot of this type scores 3; otherwise the share is taken
    // over every plot in the wood, as the Sylva app does.
    q.browsing = !mine.some(function (p) { return yes(p.browsing); }) ? 3 : share(all, function (p) { return yes(p.browsing); }) < 0.4 ? 2 : 1;

    // Laurel or rhododendron anywhere is an outright fail.
    var laurel = Boolean(s.walkLaurelRhododendron) || all.some(function (p) { return yes(p.invasivesSeen) && p.laurelRhododendron; });
    var cover = mean(all, function (p) { return yes(p.invasivesSeen) ? p.otherInvasivePct : 0; });
    q.invasives = laurel || cover >= 10 ? 1 : cover > 0 || s.walkOtherInvasives ? 2 : 3;

    var species = mean(mine, function (p) { return (p.nativeSpecies || []).length; });
    q.nativeCount = species >= 5 ? 3 : species >= 3 ? 2 : 1;

    var canopy = mean(mine, function (p) { return p.nativeCanopyPct; });
    var under = mine.filter(function (p) { return yes(p.understorey); });
    var underPct = mean(under, function (p) { return p.nativeUnderstoreyPct; });
    q.nativeCover = canopy > 80 && (!under.length || underPct > 80) ? 3 : canopy <= 50 || (under.length && underPct < 50) ? 1 : 2;

    var open = s.openSpacePct;
    q.openSpace = s.areaHa < 10 && open < 10 ? 3 : open < 10 ? 1 : open < 20 ? 3 : open < 40 ? 2 : 1;
    q.landCover = s.landCoverPct > 20 ? 3 : s.landCoverPct >= 10 ? 2 : 1;

    q.regeneration = clamp(mine.reduce(function (m, p) { return Math.max(m, regenClasses(p)); }, 0));

    var dead = mean(mine, function (p) { return p.deadTreesPct; });
    var dieback = mean(mine, function (p) { return p.diebackPct; });
    var high = mine.some(function (p) { return p.pests === "1"; });
    var clean = mine.every(function (p) { return p.pests === "3"; });
    q.health = dead < 10 && dieback === 0 && clean ? 3 : dead > 25 || high ? 1 : 2;

    q.groundFlora = share(mine, function (p) { return yes(p.nvcCommunity); }) < 0.5 ? 1 : share(mine, function (p) { return yes(p.ancientFlora); }) < 0.8 ? 2 : 3;
    q.structure = clamp(mine.reduce(function (m, p) { return Math.min(m, storeys(p)); }, 3));

    var perHa = s.veterans / s.areaHa;
    q.veterans = perHa < 1 ? 1 : perHa < 2 ? 2 : 3;
    var deadwood = share(all, function (p) { return yes(p.deadwood) || yes(p.deadBranches); });
    q.deadwood = deadwood >= 0.5 ? 3 : deadwood >= 0.25 ? 2 : 1;
    q.size = typeHa <= 5 ? 1 : typeHa <= 20 ? 2 : 3;
    q.disturbance = s.enrichmentOver1ha || s.soilDamageOver20pct ? 1 : s.enrichment || s.soilDamage ? 2 : 3;
    return q;
  }

  // Scores a survey. `missing` lists what stops it being finished; results
  // are only given when nothing that feeds the score is missing, so a part
  // done survey can never be mistaken for a poor wood.
  function score(s, plots) {
    var missing = surveyMissing(s);
    var needed = s.plotsNeeded || plotsNeeded(s.areaHa, s.broadleafHa > 0 && s.coniferHa > 0);
    var bad = plots.filter(function (p) { return plotMissing(p).length; });
    var good = plots.filter(function (p) { return !plotMissing(p).length; });
    if (good.length < needed) missing.push((needed - good.length) + " more plot" + (needed - good.length === 1 ? "" : "s"));
    if (bad.length) missing.push(bad.length + " plot" + (bad.length === 1 ? "" : "s") + " with answers missing");
    WOOD_TYPES.forEach(function (t) {
      var ha = t[0] === "b" ? s.broadleafHa : s.coniferHa;
      if (ha > 0 && !good.some(function (p) { return p.woodType === t[0]; })) missing.push("a plot in the " + (t[0] === "b" ? "broadleaved" : "conifer") + " woodland");
    });
    var out = { needed: needed, done: good.length, missing: missing, complete: !missing.length, results: [] };
    if (!out.complete) return out;
    WOOD_TYPES.forEach(function (t) {
      var ha = t[0] === "b" ? s.broadleafHa : s.coniferHa;
      if (!(ha > 0)) return;
      var q = indicators(s, good.filter(function (p) { return p.woodType === t[0]; }), good, ha);
      var total = INDICATORS.reduce(function (n, i) { return n + q[i.key]; }, 0);
      out.results.push({ type: t[0], label: t[1], hectares: ha, total: total, band: band(total), scores: q });
    });
    return out;
  }

  return {
    SYLVA_URL: SYLVA_URL, MAGIC_URL: MAGIC_URL, YES_NO: YES_NO, WOOD_TYPES: WOOD_TYPES, PESTS: PESTS,
    NATIVE_SPECIES: NATIVE_SPECIES, INVASIVES: INVASIVES, INDICATORS: INDICATORS,
    plotsNeeded: plotsNeeded, inSeason: inSeason, leavesOn: leavesOn, band: band, plotMissing: plotMissing, surveyMissing: surveyMissing, score: score,
  };
});
