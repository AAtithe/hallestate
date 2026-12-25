// The work programme: work placed by agreement year and season, payouts at
// the end of the year, and one change of start moving everything. All data is
// invented. "Today" is fixed by the starts chosen: they are far in the future.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../api/_lib/estate/season");
const G = require("../api/_lib/estate/grants").helpers;
const P = require("../api/_lib/estate/programme").helpers;
const E = require("../api/_lib/estate");
const { store } = require("../api/_lib/store");
const { create } = require("../api/_lib/estate/core");

test("seasons are placed inside any agreement year", () => {
  const w = (s, a, b) => S.windows(s, a, b).map((x) => `${x.from} ${x.to}`);
  assert.deepEqual(w("winter", "2041-01-01", "2041-12-31"), ["2041-01-01 2041-02-28", "2041-10-01 2041-12-31"]);
  assert.deepEqual(w("winter", "2043-07-01", "2044-06-30"), ["2043-10-01 2044-02-29"]); // leap year
  assert.deepEqual(w("leaf-on", "2041-07-01", "2042-06-30"), ["2041-07-01 2041-09-30", "2042-05-10 2042-06-30"]);
  assert.deepEqual(w("year-start", "2041-04-01", "2042-03-31"), ["2041-04-01 2041-05-31"]);
  assert.deepEqual(w("year-end", "2041-04-01", "2042-03-31"), ["2042-02-01 2042-03-31"]);
  assert.equal(S.leafOn("2041-09-20", "2042-09-19", 20).from, "2042-05-10"); // ten days left is not enough
});

test("payout on the last day of the agreement year follows the start", () => {
  const pay = (g) => G.schedule({ annualPayment: 100, ...g }).slice(0, 2).map((p) => p.date);
  assert.deepEqual(pay({ starts: "2041-01-01", ends: "2050-12-31", payoutLagDays: 0 }), ["2041-12-31", "2042-12-31"]);
  assert.deepEqual(pay({ starts: "2041-04-01", ends: "2051-03-31", payoutLagDays: 0 }), ["2042-03-31", "2043-03-31"]);
  assert.deepEqual(pay({ starts: "2041-01-01", ends: "2050-12-31", payoutLagDays: 60 }), ["2042-03-01", "2043-03-01"]);
  assert.equal(P.moved("2050-12-31", "2041-01-01", "2041-04-01"), "2051-03-31");
  assert.equal(P.moved("2050-12-31", "2041-01-01", "2041-01-15"), "2051-01-14");
});

test("work falls due once, every year, or by the end of a later year", () => {
  const years = G.agreementYears({ starts: "2041-01-01", ends: "2044-12-31" });
  const due = (item, today = "2040-12-24") => P.occurrences({ id: "x", title: "x", season: "any", ...item }, years, today).map((o) => `${o.year} ${o.due} ${o.status}`);
  assert.deepEqual(due({ repeats: "once", firstYear: 1, lastYear: 3 }), ["3 2043-12-31 coming"]);
  assert.deepEqual(due({ repeats: "yearly", firstYear: 3, season: "leaf-on" }), ["3 2043-09-30 coming", "4 2044-09-30 coming"]);
  assert.deepEqual(due({ repeats: "yearly", firstYear: 1, lastYear: 2, done: [{ year: 1, on: "2041-05-01" }] }, "2043-01-01"), ["1 2041-12-31 done", "2 2042-12-31 overdue"]);
});

const post = (r, body, cookie, query) => H.estate(r, { method: "POST", body, cookie, query });
let owner;
const show = async () => (await H.estate("programme", { query: { grant: "GR-PLAN" }, cookie: owner })).body;
const surveyDates = async () => (await store.list(E.collection("woodlandSurveys"))).sort((a, b) => a.name.localeCompare(b.name)).map((s) => s.plannedFor);

test("setting assumed dates, then moving them, moves everything together", async () => {
  owner = await H.signIn();
  const put = async (reg, input, id) => store.put(E.collection(reg), create(E.REGISTERS[reg], input, { by: "test", id }));
  await put("grants", { title: "Fell Wood scheme", scheme: "cs-higher-tier", status: "pending", annualPayment: 1000000, agent: "A. Agent" }, "GR-PLAN");
  const shift = (body) => post("grantshift", { id: "GR-PLAN", assumed: true, ...body }, owner);

  const first = { starts: "2041-01-01", firstPayout: "2041-12-31" };
  assert.equal((await shift(first)).body.committed, false);
  assert.equal((await show()).years.length, 0); // a dry run saves nothing
  assert.equal((await shift({ ...first, commit: true })).status, 200);
  assert.equal((await post("programmestart", { grant: "GR-PLAN" }, owner)).body.added, 17);
  assert.match((await post("programmestart", { grant: "GR-PLAN" }, owner)).body.error, /already has work/);
  await post("grantschedule", { id: "GR-PLAN" }, owner);

  let p = await show();
  assert.deepEqual([p.grant.starts, p.grant.ends, p.years[0].payout, p.grant.datesAssumed], ["2041-01-01", "2050-12-31", "2041-12-31", true]);
  const assess = (x) => x.work.find((w) => /condition assessments/.test(w.title)).windows;
  assert.deepEqual(assess(p), [{ from: "2041-05-10", to: "2041-09-30" }]);
  assert.ok(p.work.filter((w) => w.year === 1).every((w) => w.due <= p.years[0].payout));

  // Two woods planned in May; one of them already has a plot.
  for (const [name, on] of [["Wood A", "2041-05-10"], ["Wood B", "2041-05-13"]]) await put("woodlandSurveys", { name, grant: "GR-PLAN", areaHa: 5, plannedFor: on, surveyor: "Sam" }, `WCA-${name.slice(-1)}`);
  await put("woodlandPlots", { survey: "WCA-B", date: "2026-06-01" }, "WCP-1");

  // A three month slip leaves the summer alone.
  const small = (await shift({ starts: "2041-04-01" })).body;
  assert.deepEqual([small.after.ends, small.after.firstPayout, small.payments, small.assessments.moves.length], ["2051-03-31", "2042-03-31", 10, 0]);

  // A slip to October puts the unstarted wood into the next summer.
  const big = await shift({ starts: "2041-10-01", commit: true });
  assert.deepEqual(big.body.assessments.moves.map((m) => [m.name, m.to]), [["Wood A", "2042-05-12"]]); // 10 May 2042 is a Saturday
  assert.deepEqual(await surveyDates(), ["2042-05-12", "2041-05-13"]);
  p = await show();
  assert.deepEqual([p.grant.ends, p.years[0].payout], ["2051-09-30", "2042-09-30"]);
  assert.deepEqual(assess(p), [{ from: "2042-05-10", to: "2042-09-30" }]);
  const pays = (await store.list(E.collection("grantPayments"))).map((x) => x.date).sort();
  assert.deepEqual([pays.length, pays[0], pays[9]], [10, "2042-09-30", "2051-09-30"]);

  // The payout can move on its own.
  await shift({ starts: "2041-10-01", firstPayout: "2042-12-01", commit: true });
  assert.equal((await show()).years[1].payout, "2043-12-01");
});

test("assumed dates are flagged, done work is kept, and paid agreements are fixed", async () => {
  const item = (await H.estate("item", { query: { reg: "grants", id: "GR-PLAN" }, cookie: owner })).body.record;
  assert.equal(item._flag, "Dates assumed");
  const ctx = E.context({ today: "2041-09-01" });
  const obs = await E.MODULES.find((m) => m.name === "programme").obligations(ctx);
  assert.ok(obs.some((o) => o.title === "Confirm the start date: Fell Wood scheme" && o.date === "2041-10-01"));
  assert.ok(obs.some((o) => o.title === "Payout due: Fell Wood scheme, year 1"));

  const w = (await show()).work[0];
  const today = E.context().today;
  assert.equal((await post("programmedone", { id: w.id, year: w.key, on: today }, owner)).status, 200);
  assert.equal((await show()).work.find((x) => x.id === w.id && x.key === w.key).status, "done");
  assert.deepEqual((await post("grantshift", { id: "GR-PLAN", starts: "2041-11-01" }, owner)).body.doneEarly, [w.title]);
  await post("programmedone", { id: w.id, year: w.key, on: null }, owner);

  await post("item", { grant: "GR-PLAN", kind: "received", date: today, amount: 5 }, owner, { reg: "grantPayments" });
  assert.match((await post("grantshift", { id: "GR-PLAN", starts: "2042-01-01" }, owner)).body.error, /already been received/);
});

test("the weekly email covers the programme, links to this site and leaves tax out", async (t) => {
  const real = global.fetch;
  Object.assign(process.env, { CRON_SECRET: "cron-secret-for-tests", RESEND_API_KEY: "re_test", ESTATE_DIGEST_TO: "a@example.com, b@example.com", ESTATE_FROM_EMAIL: "Estate <office@example.com>", ESTATE_ADMIN_URL: "https://office.example.com/" });
  t.after(() => {
    global.fetch = real;
    for (const k of ["CRON_SECRET", "RESEND_API_KEY", "ESTATE_DIGEST_TO", "ESTATE_FROM_EMAIL", "ESTATE_ADMIN_URL"]) delete process.env[k];
  });
  const sent = [];
  global.fetch = async (url, opts) => {
    sent.push({ url, ...JSON.parse(opts.body) });
    return { ok: true, json: async () => ({ id: "m1" }) };
  };
  await store.put(E.collection("optionsToTax"), create(E.REGISTERS.optionsToTax, { property: "PR-1", dateOpted: E.context().today }, { by: "test", id: "OTT-1" }));
  const tax = await E.MODULES.find((m) => m.name === "tax").obligations(E.context());
  assert.ok(tax.length, "there is a tax deadline to leave out");
  const res = await H.call(require("../api/estate"), { query: { r: "digest" }, headers: { authorization: "Bearer cron-secret-for-tests" } });
  assert.deepEqual([res.status, res.body.sent, sent.length], [200, true, 1]);
  assert.deepEqual([sent[0].to, sent[0].from], [["a@example.com", "b@example.com"], "Estate <office@example.com>"]);
  assert.match(sent[0].text, /Fell Wood scheme: the start on 2041-10-01 is assumed/);
  assert.match(sent[0].text, /Woodland assessments: 0 of 2 finished/);
  assert.match(sent[0].text, /https:\/\/office\.example\.com\/admin\/#\/calendar/);
  assert.doesNotMatch(sent[0].text, /MTD|option to tax|Heritage undertaking/i);
});
