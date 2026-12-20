// The board's risk register, decisions, risk matrix and board pack.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../api/_lib/estate/core");
const E = require("../api/_lib/estate");
const G = require("../api/_lib/estate/governance");
const { today } = require("../assets/js/stays");

const TODAY = today();
const past = (m) => core.addMonthsExact(TODAY, -m);
const ahead = (m) => core.addMonthsExact(TODAY, m);

test("scores and ratings follow the bands", () => {
  assert.equal(G.score({ likelihood: 3, impact: 4 }), 12);
  assert.equal(G.score({ likelihood: 3 }), null);
  assert.equal(G.rating(null), "unscored");
  assert.equal(G.rating(1), "low");
  assert.equal(G.rating(4), "low");
  assert.equal(G.rating(5), "medium");
  assert.equal(G.rating(9), "medium");
  assert.equal(G.rating(10), "high");
  assert.equal(G.rating(15), "high");
  assert.equal(G.rating(16), "critical");
  assert.equal(G.rating(25), "critical");
});

test("risk fields are checked and derived values warn", async () => {
  const reg = E.REGISTERS.risks;
  assert.throws(() => core.create(reg, { title: "x", likelihood: 6 }), /at most 5/);
  assert.throws(() => core.create(reg, { title: "x", likelihood: 2.5 }), /whole number/);
  assert.throws(() => core.create(reg, { title: "x", category: "weather" }), /not one of the choices/);
  const rec = core.create(reg, { title: "Disrepair claim", likelihood: 4, impact: 5, reviewDate: "2020-01-01", status: "open" });
  const ctx = E.context({ today: TODAY });
  const d = await E.derived(reg, rec, ctx);
  assert.equal(d.score, 20);
  assert.equal(d.rating, "critical");
  assert.equal(d._flag, "Critical");
  assert.equal(d._warnings.length, 2);
  const ok = await E.derived(reg, { ...rec, actions: "Instruct surveyor", reviewDate: ahead(2), toConfirm: true }, ctx);
  assert.equal(ok._warnings, undefined);
  assert.equal(ok._flag, "Critical, to confirm");
});

test("matrix counts by likelihood and impact", () => {
  const m = G.matrix([{ likelihood: 1, impact: 5 }, { likelihood: 1, impact: 5 }, { likelihood: 5, impact: 2 }, { likelihood: null, impact: 3 }]);
  assert.equal(m[0][4], 2);
  assert.equal(m[4][1], 1);
  assert.equal(m.flat().reduce((a, b) => a + b, 0), 3);
});

test("risk matrix, obligations, indicators and board pack through the API", async () => {
  const owner = await H.signIn();
  const add = async (reg, body) => {
    const res = await H.estate("item", { method: "POST", query: { reg }, body, cookie: owner });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.record;
  };

  // Something in other registers so the pack has figures to show.
  const prop = await add("properties", { name: "Test Cottage", kind: "dwelling" });
  await add("tenancies", { property: prop.id, tenant: "A. Tenant", tenancyType: "ast", rent: 600000, startDate: past(6), status: "current" });
  await add("obligations", { title: "Confirmation statement", category: "governance", due: past(1), status: "open" });

  const critical = await add("risks", { title: "Housing disrepair claim", category: "legal", likelihood: 4, impact: 5, status: "open", reviewDate: past(1), indicator: "compliance-gaps" });
  await add("risks", { title: "Grant payment gap", category: "financial", likelihood: 2, impact: 3, status: "treated", indicator: "grant-gaps" });
  await add("risks", { title: "Old risk", category: "operational", likelihood: 5, impact: 5, status: "closed" });
  const action = await add("decisions", { title: "Appoint an Estate Manager", meeting: past(2), owner: "Board", due: ahead(0), status: "in-progress" });
  await add("decisions", { title: "Done thing", due: past(1), status: "done" });

  // The record page shows the live indicator value.
  const item = await H.estate("item", { query: { reg: "risks", id: critical.id }, cookie: owner });
  assert.equal(item.body.record.rating, "critical");
  assert.equal(item.body.record.indicatorLabel, "Compliance gaps");
  assert.equal(typeof item.body.record.indicatorValue, "number");
  assert.ok(item.body.record.indicatorValue > 0, "the let cottage has no certificates");

  const mx = await H.estate("riskmatrix", { cookie: owner });
  assert.equal(mx.status, 200, JSON.stringify(mx.body));
  assert.equal(mx.body.matrix[3][4], 1);
  assert.equal(mx.body.matrix[1][2], 1);
  assert.equal(mx.body.matrix[4][4], 0, "closed risks stay off the matrix");
  assert.equal(mx.body.risks.length, 3);
  assert.equal(mx.body.risks[0].score, 25);
  assert.equal(mx.body.byRating.critical, 1);

  const cal = await H.estate("calendar", { cookie: owner });
  const gov = cal.body.items.filter((o) => o.module === "governance");
  assert.ok(gov.some((o) => o.ref.id === action.id && o.urgency === "due"));
  assert.ok(gov.some((o) => o.ref.id === critical.id && o.urgency === "overdue"));
  assert.ok(!gov.some((o) => /Done thing|Old risk/.test(o.title)));

  const pack = await H.estate("boardpack", { cookie: owner });
  assert.equal(pack.status, 200, JSON.stringify(pack.body));
  const p = pack.body;
  assert.equal(p.date, TODAY);
  for (const m of ["properties", "compliance", "governance"]) assert.ok(p.modules[m] && !p.modules[m].error, `${m} summary`);
  assert.equal(p.modules.properties.tenancies, 1);
  assert.ok(p.calendar.overdue >= 2);
  assert.ok(p.calendar.overdueItems.some((o) => o.title === "Confirmation statement"));
  assert.equal(p.risks.open, 2);
  assert.equal(p.risks.byRating.critical, 1);
  assert.equal(p.risks.top[0].title, "Housing disrepair claim");
  assert.deepEqual(p.decisionsDue.map((d) => d.title), ["Appoint an Estate Manager"]);

  const sum = await H.estate("summary", { cookie: owner });
  assert.equal(sum.body.governance.risksOpen, 2);
  assert.equal(sum.body.governance.reviewsOverdue, 1);
  assert.equal(sum.body.governance.decisionsDue, 1);
});
