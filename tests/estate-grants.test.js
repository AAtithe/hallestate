// Grants: payment gaps, shortfall, the expected payment schedule, income by
// year and the calendar items. All figures are invented.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const G = require("../api/_lib/estate/grants");
const E = require("../api/_lib/estate");

const grantsReg = E.REGISTERS.grants;

// A stand-in context: fixed today and in-memory registers.
function fakeCtx(today, data) {
  return {
    today,
    load: async (name) => data[name] || [],
    forget() {},
  };
}

function grant(over) {
  return { id: "GR-A", title: "Fell Wood", status: "active", scheme: "cs-higher-tier", commitments: ["Bracken control"], archived: false, ...over };
}

test("a successor starting after the end shows as a payment gap", async () => {
  const old = grant({ id: "GR-OLD", starts: "2022-01-01", ends: "2027-01-31", annualPayment: 500000 });
  const next = grant({ id: "GR-NEW", title: "Fell Wood renewal", status: "pending", starts: "2027-04-01", ends: "2037-03-31", replaces: "GR-OLD" });
  const ctx = fakeCtx("2026-12-20", { grants: [old, next] });
  const d = await grantsReg.derive(old, ctx);
  assert.equal(d.gapDays, 59);
  assert.equal(d._flag, "Gap");
  assert.ok(d._warnings.some((w) => /Payment gap: 59 days/.test(w)));
  assert.ok(!d._warnings.some((w) => /no follow-on/.test(w)));

  // Back to back: no gap, no warning.
  const seamless = { ...next, starts: "2027-02-01" };
  const d2 = await grantsReg.derive(old, fakeCtx("2026-12-20", { grants: [old, seamless] }));
  assert.equal(d2.gapDays, 0);
  assert.ok(!d2._warnings.some((w) => /gap/i.test(w)));

  // Nothing follows on and it ends within 90 days.
  const d3 = await grantsReg.derive(old, fakeCtx("2026-12-20", { grants: [old] }));
  assert.equal(d3._flag, "Ends soon");
  assert.equal(d3.daysToEnd, 42);
  assert.ok(d3._warnings.some((w) => /Ends in 42 days/.test(w)));

  // An ended successor does not count.
  const d4 = await grantsReg.derive(old, fakeCtx("2026-12-20", { grants: [old, { ...next, status: "ended" }] }));
  assert.equal(d4._flag, "Ends soon");
});

test("shortfall is expected to date less received, and other warnings", async () => {
  const g = grant({ starts: "2024-01-01", ends: "2030-12-31", annualPayment: 300000, commitments: [], capitalDeadline: "2027-01-15", nextClaimDue: "2027-01-05", toConfirm: true });
  const payments = [
    { id: "P1", grant: "GR-A", kind: "expected", date: "2025-01-01", amount: 300000 },
    { id: "P2", grant: "GR-A", kind: "expected", date: "2026-01-01", amount: 300000 },
    { id: "P3", grant: "GR-A", kind: "expected", date: "2027-01-01", amount: 300000 },
    { id: "P4", grant: "GR-A", kind: "received", date: "2025-02-10", amount: 290000 },
    { id: "P5", grant: "GR-OTHER", kind: "received", date: "2026-02-10", amount: 300000 },
  ];
  const d = await grantsReg.derive(g, fakeCtx("2026-12-20", { grants: [g], grantPayments: payments }));
  assert.equal(d.expectedToDate, 600000);
  assert.equal(d.receivedToDate, 290000);
  assert.equal(d.shortfall, 310000);
  assert.equal(d.yearsLeft, 4);
  assert.ok(d._warnings.some((w) => /Capital works must be done in 26 days/.test(w)));
  assert.ok(d._warnings.some((w) => /Claim due in 16 days/.test(w)));
  assert.ok(d._warnings.some((w) => /No commitments/.test(w)));
  assert.ok(d._warnings.some((w) => /1 expected payment not received/.test(w)));
  assert.equal(d._flag, "To confirm");
});

test("the schedule has one payment a year, pro rata for a short last year, dated by rule", () => {
  const g = { id: "GR-A", starts: "2025-01-01", ends: "2027-06-30", annualPayment: 365000 };
  const s = G.helpers.schedule(g);
  assert.deepEqual(s.map((x) => x.year), [1, 2, 3]);
  assert.deepEqual(s.map((x) => x.date), ["2026-01-01", "2027-01-01", "2028-01-01"]);
  assert.equal(s[0].amount, 365000);
  assert.equal(s[2].amount, 181000);
  const dated = G.helpers.schedule({ ...g, paymentMonthDay: "03-31" });
  assert.deepEqual(dated.map((x) => x.date), ["2025-03-31", "2026-03-31", "2027-03-31"]);
});

test("income by year is pro rata by days and ignores ended agreements", () => {
  const list = [
    grant({ id: "A", starts: "2020-01-01", ends: "2027-06-30", annualPayment: 365000, status: "active" }),
    grant({ id: "B", starts: "2027-07-01", ends: "2037-06-30", annualPayment: 730000, status: "pending" }),
    grant({ id: "C", starts: "2020-01-01", ends: "2030-12-31", annualPayment: 999900, status: "ended" }),
    grant({ id: "D", starts: "2020-01-01", annualPayment: 100000, status: "active" }),
  ];
  const rows = G.helpers.incomeByYear(list, 2027, 3);
  assert.equal(rows.length, 3);
  const y27 = rows[0];
  assert.equal(y27.year, 2027);
  assert.equal(y27.grants.find((x) => x.id === "A").amount, 181000);
  assert.equal(y27.grants.find((x) => x.id === "B").amount, 368000);
  assert.ok(!y27.grants.some((x) => x.id === "C"));
  assert.equal(y27.grants.find((x) => x.id === "D").openEnded, true);
  assert.equal(y27.total, 181000 + 368000 + 100000);
  assert.equal(y27.pending, 368000);
  // 2028 is a leap year: B pays its full annual sum.
  assert.equal(rows[1].grants.find((x) => x.id === "B").amount, 730000);
});

test("obligations: end dates, gaps, capital, claims and unpaid expected payments", async () => {
  const old = grant({ id: "GR-OLD", starts: "2020-01-01", ends: "2027-03-31", annualPayment: 200000, capitalDeadline: "2027-02-28", nextClaimDue: "2027-05-15", agent: "A. Agent" });
  const next = grant({ id: "GR-NEW", title: "Fell Wood renewal", status: "pending", starts: "2027-06-01", ends: "2037-05-31", replaces: "GR-OLD" });
  const ended = grant({ id: "GR-END", status: "ended", ends: "2027-01-01" });
  const payments = [
    { id: "P1", grant: "GR-OLD", kind: "expected", date: "2026-08-01", amount: 200000 },
    { id: "P2", grant: "GR-OLD", kind: "expected", date: "2025-08-01", amount: 200000 },
    { id: "P3", grant: "GR-OLD", kind: "received", date: "2025-08-20", amount: 195000 },
    { id: "P4", grant: "GR-OLD", kind: "expected", date: "2026-12-01", amount: 200000 },
  ];
  const items = await G.obligations(fakeCtx("2026-12-20", { grants: [old, next, ended], grantPayments: payments }));
  const titles = items.map((o) => `${o.date} ${o.title}`);
  assert.ok(titles.includes("2027-03-31 Fell Wood ends"));
  assert.ok(titles.includes("2027-04-01 Payment gap of 61 days before Fell Wood renewal"));
  assert.ok(titles.includes("2027-02-28 Capital works deadline: Fell Wood"));
  assert.ok(titles.includes("2027-05-15 Claim due: Fell Wood"));
  // Only the 2026-08 payment is overdue: 2025 was paid, 2026-12 is too recent.
  const unpaid = items.filter((o) => /not received/.test(o.title));
  assert.equal(unpaid.length, 1);
  assert.equal(unpaid[0].date, "2026-08-01");
  assert.equal(unpaid[0].owner, "A. Agent");
  assert.ok(!items.some((o) => o.ref.id === "GR-END"));
});

test("estate API: schedule generation is idempotent, summary and income", async () => {
  const owner = await H.signIn();
  const made = await H.estate("item", { method: "POST", query: { reg: "grants" }, cookie: owner, body: {
    title: "Test Beck Woodland", scheme: "cs-higher-tier", status: "active", starts: "2024-01-01", ends: "2028-12-31", annualPayment: 120000, commitments: "Keep rides open",
  } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const id = made.body.record.id;

  const first = await H.estate("grantschedule", { method: "POST", body: { id }, cookie: owner });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.created, 5);
  const again = await H.estate("grantschedule", { method: "POST", body: { id }, cookie: owner });
  assert.equal(again.body.created, 0);

  const list = await H.estate("list", { query: { reg: "grantPayments", "f.grant": id }, cookie: owner });
  assert.equal(list.body.records.length, 5);

  const paid = await H.estate("item", { method: "POST", query: { reg: "grantPayments" }, cookie: owner, body: { grant: id, kind: "received", date: "2025-01-20", amount: 120000 } });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));

  const item = await H.estate("item", { query: { reg: "grants", id }, cookie: owner });
  assert.equal(item.body.related.payments.length, 6);
  assert.equal(item.body.record.receivedToDate, 120000);

  const bad = await H.estate("item", { method: "POST", query: { reg: "grants" }, cookie: owner, body: { title: "Backwards", starts: "2027-01-01", ends: "2026-01-01" } });
  assert.equal(bad.status, 400);

  const income = await H.estate("grantincome", { query: { from: "2026", years: "4" }, cookie: owner });
  assert.equal(income.status, 200);
  assert.equal(income.body.years.length, 4);
  assert.equal(income.body.years[0].grants.find((g) => g.id === id).amount, 120000);
  assert.equal(income.body.years[3].grants.length, 0);

  const summary = await H.estate("summary", { cookie: owner });
  assert.ok(summary.body.grants.active >= 1);
  assert.ok(summary.body.grants.annualIncome >= 120000);
});
