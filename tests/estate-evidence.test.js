// Grant evidence: coverage by commitment and agreement year, at risk and gap
// rules, the calendar items and the quick log route. All data is invented.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const E = require("../api/_lib/estate");
const EV = require("../api/_lib/estate/evidence");

// These scenarios are written around fixed dates, so the clock stands still.
test.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T10:00:00Z") });

const evReg = E.REGISTERS.evidence;

function fakeCtx(today, data) {
  return { today, registers: E.REGISTERS, load: async (name) => data[name] || [], forget() {} };
}

// Started 1 March 2024: year 1 to 2025-03-01, year 2 to 2026-03-01, year 3
// current on 2026-12-20 and more than six months in (from 2026-09-01).
const grant = {
  id: "GR-FELL",
  title: "Fell Wood Higher Tier",
  status: "active",
  starts: "2024-03-01",
  ends: "2029-02-28",
  commitments: ["Grey squirrel control", "Ride management", "Bracken control"],
  parcels: ["SD4382 1234", "SD4382 5678"],
};

const evidence = [
  { id: "EV-1", grant: "GR-FELL", date: "2024-06-10", commitment: "grey squirrel control", quantity: "9 grey squirrels" },
  { id: "EV-2", grant: "GR-FELL", date: "2025-05-01", commitment: "Grey squirrel control" },
  { id: "EV-3", grant: "GR-FELL", date: "2026-04-02", commitment: "Grey Squirrel Control", quantity: "14 grey squirrels" },
  { id: "EV-4", grant: "GR-FELL", date: "2024-08-01", commitment: "Ride management", quantity: "1.2 km of ride cut" },
  { id: "EV-5", grant: "GR-FELL", date: "2025-07-01", commitment: "Ride management" },
  { id: "EV-6", grant: "GR-FELL", date: "2025-02-01", commitment: "Bracken control" },
  { id: "EV-7", grant: "GR-FELL", date: "2025-09-01", commitment: "Hedge laying" },
  { id: "EV-8", grant: "GR-FELL", date: "2026-05-01", commitment: "Bracken control", archived: true },
];

test("agreement years run from the start in twelve-month steps", () => {
  const ys = EV.helpers.agreementYears(grant, "2026-12-20");
  assert.equal(ys.length, 5);
  assert.deepEqual(ys.map((y) => y.state), ["finished", "finished", "current", "future", "future"]);
  assert.equal(ys[2].from, "2026-03-01");
  assert.equal(ys[2].atRiskFrom, "2026-09-01");
  assert.equal(ys[4].to, "2029-03-01");
  // No end date: up to the current year only.
  assert.equal(EV.helpers.agreementYears({ starts: "2024-03-01" }, "2026-12-20").length, 3);
});

test("coverage counts per commitment and year, ignoring case, with gaps and at risk", () => {
  const live = evidence.filter((e) => !e.archived);
  const c = EV.helpers.grantCoverage(grant, live, "2026-12-20");
  const squirrel = c.commitments[0];
  assert.deepEqual(squirrel.years.slice(0, 3).map((y) => y.count), [1, 1, 1]);
  assert.equal(squirrel.years[2].last, "2026-04-02");
  assert.deepEqual(squirrel.years.map((y) => y.status), ["covered", "covered", "covered", "future", "future"]);
  const ride = c.commitments[1];
  assert.deepEqual(ride.years.slice(0, 3).map((y) => y.status), ["covered", "covered", "at-risk"]);
  const bracken = c.commitments[2];
  assert.deepEqual(bracken.years.slice(0, 3).map((y) => y.status), ["covered", "gap", "at-risk"]);
  assert.equal(c.other.count, 1);
  assert.deepEqual(c.missingThisYear.map((m) => m.commitment), ["Ride management", "Bracken control"]);
  assert.ok(c.missingThisYear.every((m) => m.atRisk));
  assert.deepEqual(c.gaps, [{ commitment: "Bracken control", year: 2 }]);

  // Under six months into the year: waiting, not at risk.
  const early = EV.helpers.grantCoverage(grant, live, "2026-05-20");
  assert.equal(early.commitments[1].years[2].status, "waiting");
  assert.equal(early.atRisk, 0);
});

test("obligations and summary", async () => {
  const soon = { ...grant, id: "GR-MOSS", title: "Moss Mid Tier", starts: "2022-02-01", ends: "2027-01-31", commitments: ["Scrub control"] };
  const ended = { ...grant, id: "GR-OLD", title: "Old HLS", status: "ended" };
  const ctx = fakeCtx("2026-12-20", { grants: [grant, soon, ended], evidence });
  const obs = await EV.obligations(ctx);
  assert.ok(obs.some((o) => o.date === "2026-09-01" && /No evidence yet: Ride management \(Fell Wood Higher Tier, year 3\)/.test(o.title)));
  assert.ok(obs.some((o) => o.date === "2026-12-20" && /Evidence gap: Bracken control \(Fell Wood Higher Tier, year 2\)/.test(o.title)));
  // Moss: no evidence at all, four finished years, ends in 42 days.
  assert.equal(obs.filter((o) => /Evidence gap: Scrub control/.test(o.title)).length, 4);
  assert.ok(obs.some((o) => o.date === "2027-01-31" && /Moss Mid Tier ends in 42 days with 4 evidence gaps/.test(o.title)));
  assert.ok(!obs.some((o) => /Old HLS/.test(o.title)));

  const s = await EV.summary(ctx);
  assert.equal(s.recordsThisYear, 1); // EV-3; EV-8 is archived
  assert.equal(s.commitmentsTotal, 4);
  assert.equal(s.commitmentsCovered, 1);
  assert.equal(s.atRisk, 3);
  assert.equal(s.gaps, 5);
});

test("a record warns when its commitment or parcel is not in the agreement", async () => {
  const ctx = fakeCtx("2026-12-20", { grants: [grant] });
  const d = await evReg.derive({ grant: "GR-FELL", date: "2026-06-01", commitment: "Hedge laying", parcel: "SD9999 0001" }, ctx);
  assert.equal(d._flag, "Check commitment");
  assert.ok(d._warnings.some((w) => /not one of the commitments/.test(w)));
  assert.ok(d._warnings.some((w) => /Parcel SD9999 0001 is not listed/.test(w)));
  assert.ok(d._warnings.some((w) => /No photos or document/.test(w)));
  assert.equal(d.agreementYear, 3);
  const ok = await evReg.derive({ grant: "GR-FELL", date: "2026-06-01", commitment: "ride MANAGEMENT", photos: ["https://example.com/p.jpg"] }, ctx);
  assert.deepEqual(ok._warnings, []);
});

test("routes: log evidence checks the commitment, coverage reports it", async () => {
  const cookie = await H.signIn();
  const g = await H.estate("item", { method: "POST", query: { reg: "grants" }, cookie, body: { title: "Beck Wood", status: "active", starts: "2025-01-01", ends: "2029-12-31", commitments: ["Deer control", "Ride management"] } });
  assert.equal(g.status, 200, JSON.stringify(g.body));
  const id = g.body.record.id;

  const bad = await H.estate("evidencelog", { method: "POST", cookie, body: { grant: id, date: "2026-11-01", commitment: "Hedge laying" } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /Choose one of the commitments/);

  const future = await H.estate("evidencelog", { method: "POST", cookie, body: { grant: id, date: "2099-01-01", commitment: "Deer control" } });
  assert.equal(future.status, 400);

  const good = await H.estate("evidencelog", { method: "POST", cookie, body: { grant: id, date: "2026-11-01", commitment: "deer control", quantity: "3 roe does", photos: "https://example.com/a.jpg" } });
  assert.equal(good.status, 200, JSON.stringify(good.body));
  assert.equal(good.body.record.commitment, "Deer control");

  const cov = await H.estate("evidencecoverage", { cookie, query: { grant: id } });
  assert.equal(cov.status, 200);
  const row = cov.body.grants[0];
  assert.equal(row.id, id);
  const deer = row.commitments.find((c) => c.commitment === "Deer control");
  const thisYear = deer.years.find((y) => y.year === row.currentYear);
  assert.equal(thisYear.count, 1);
  assert.equal(thisYear.last, "2026-11-01");
  assert.ok(cov.body.missingThisYear.some((m) => m.grant === id && m.commitment === "Ride management"));
});
