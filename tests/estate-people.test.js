// npm test
// People and tickets: warnings, assumed ticket expiries, obligations, access.
const H = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const people = require("../api/_lib/estate/people");
const E = require("../api/_lib/estate");

const PEOPLE = E.REGISTERS.people;
const TICKETS = E.REGISTERS.tickets;

// A stand-in context: fixed today and in-memory registers.
function fakeCtx(data, today = "2026-12-20") {
  return { today, load: async (name) => data[name] || [] };
}

test("ticket expiry: own date first, then the assumed lapse, otherwise none", () => {
  assert.equal(people.renewBy({ ticketType: "first-aid", issued: "2024-03-01" }), "2027-03-01");
  assert.equal(people.renewBy({ ticketType: "emergency-first-aid", issued: "2024-02-29" }), "2027-02-28");
  assert.equal(people.renewBy({ ticketType: "food-hygiene-2", issued: "2023-01-10" }), "2026-01-10");
  assert.equal(people.renewBy({ ticketType: "dbs", issued: "2025-05-05" }), "2028-05-05");
  assert.equal(people.renewBy({ ticketType: "first-aid", issued: "2024-03-01", expires: "2026-12-31" }), "2026-12-31");
  assert.equal(people.renewBy({ ticketType: "pa6", issued: "2010-01-01" }), null);
  assert.equal(people.renewBy({ ticketType: "first-aid" }), null);
});

test("a ticket can't expire before it was issued", () => {
  const ok = require("../api/_lib/estate/core").create(TICKETS, { person: "PE-X", ticketType: "pa1", issued: "2026-01-01" });
  assert.equal(ok.ticketType, "pa1");
  assert.throws(() => require("../api/_lib/estate/core").create(TICKETS, { person: "PE-X", ticketType: "pa1", issued: "2026-01-01", expires: "2025-01-01" }), /before the issue/);
});

test("warnings: contract, right to work, chainsaw, apprenticeship, housing", async () => {
  const p = { id: "PE-A", name: "Sam Example", role: "Forestry apprentice", business: "woodlands", employmentType: "apprentice", endDate: "2026-11-30", housing: "TN-1", status: "current" };
  const ctx = fakeCtx({ tickets: [], tenancies: [{ id: "TN-1", tenant: "Sam Example", tenancyType: "ast" }] });
  const d = await PEOPLE.derive(p, ctx);
  const text = d._warnings.join("\n");
  assert.match(text, /Employment Rights Act 1996/);
  assert.match(text, /£60,000/);
  assert.match(text, /chainsaw/i);
  assert.match(text, /apprenticeship end date/);
  assert.match(text, /service occupancy/);
  assert.equal(d._flag, "No contract");

  // All in order: contract, RTW, a live chainsaw ticket, service occupancy, end date ahead.
  const good = { ...p, contractHeld: true, rightToWorkChecked: true, endDate: "2027-09-01" };
  const ctx2 = fakeCtx({
    tickets: [{ id: "TK-1", person: "PE-A", ticketType: "chainsaw-cs30", issued: "2025-06-01" }],
    tenancies: [{ id: "TN-1", tenant: "Sam Example", tenancyType: "service" }],
  });
  const d2 = await PEOPLE.derive(good, ctx2);
  assert.deepEqual(d2._warnings, []);
  assert.equal(d2._flag, undefined);
  assert.equal(d2.tickets, 1);

  // Staff housing marked on a tenancy of another type is fine too.
  const d3 = await PEOPLE.derive(good, fakeCtx({ tickets: ctx2Tickets(), tenancies: [{ id: "TN-1", tenancyType: "periodic", staffHousing: true }] }));
  assert.deepEqual(d3._warnings, []);

  // Only RTW missing: that is the flag. Left: no warnings. Contractors owe no RTW or contract here.
  assert.equal((await PEOPLE.derive({ ...good, rightToWorkChecked: false }, ctx2))._flag, "No RTW check");
  assert.deepEqual((await PEOPLE.derive({ ...p, status: "left" }, ctx))._warnings, []);
  const board = await PEOPLE.derive({ id: "PE-B", name: "Board Member", employmentType: "board", business: "board", toConfirm: true }, ctx);
  assert.deepEqual(board._warnings, []);
  assert.equal(board._flag, "To confirm");
});

function ctx2Tickets() {
  return [{ id: "TK-1", person: "PE-A", ticketType: "chainsaw-cs30", issued: "2025-06-01" }];
}

test("obligations: expiries (newest ticket only), apprenticeship end, missing paperwork", async () => {
  const ctx = fakeCtx({
    people: [
      { id: "PE-A", name: "Alex Example", employmentType: "employee", status: "current", contractHeld: false, rightToWorkChecked: true },
      { id: "PE-B", name: "Bo Example", employmentType: "apprentice", status: "current", contractHeld: true, rightToWorkChecked: false, endDate: "2027-08-31" },
      { id: "PE-C", name: "Cal Example", employmentType: "employee", status: "left", contractHeld: false },
    ],
    tickets: [
      { id: "TK-1", person: "PE-A", ticketType: "first-aid", issued: "2021-01-15" },
      { id: "TK-2", person: "PE-A", ticketType: "first-aid", issued: "2024-01-15" },
      { id: "TK-3", person: "PE-B", ticketType: "pa1", issued: "2025-01-01" },
      { id: "TK-4", person: "PE-C", ticketType: "dbs", issued: "2020-01-01" },
    ],
  });
  const items = await people.obligations(ctx);
  const titles = items.map((o) => o.title);
  const tickets = items.filter((o) => o.ref.reg === "tickets");
  assert.equal(tickets.length, 1, "old first aid replaced, PA1 has no expiry, leaver skipped");
  assert.equal(tickets[0].ref.id, "TK-2");
  assert.equal(tickets[0].date, "2027-01-15");
  assert.ok(tickets[0].note, "assumed expiry is noted");
  assert.ok(titles.includes("No written contract: Alex Example"));
  assert.ok(titles.includes("No right-to-work check: Bo Example"));
  assert.ok(titles.includes("Apprenticeship ends: Bo Example"));
  assert.ok(!titles.some((t) => /Cal Example/.test(t)));
  assert.ok(items.every((o) => o.owner === "Office" && o.kind === "people"));
  assert.equal(items.find((o) => /No written contract/.test(o.title)).date, "2026-12-20");

  const s = await people.summary(ctx);
  assert.equal(s.current, 2);
  assert.equal(s.missingContracts, 1);
  assert.equal(s.missingRtw, 1);
  assert.equal(s.ticketsExpiring, 1);
});

test("people API: add with tickets, record page, and access is restricted", async () => {
  const owner = await H.signIn();
  const made = await H.estate("item", { method: "POST", query: { reg: "people" }, body: { name: "Jo Example", role: "Forester", business: "woodlands", employmentType: "employee", status: "current", startDate: "2025-04-01" }, cookie: owner });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const id = made.body.record.id;
  const t = await H.estate("item", { method: "POST", query: { reg: "tickets" }, body: { person: id, ticketType: "first-aid", issued: "2024-01-10" }, cookie: owner });
  assert.equal(t.status, 200, JSON.stringify(t.body));

  const page = await H.estate("item", { query: { reg: "people", id }, cookie: owner });
  assert.equal(page.body.record.tickets, 1);
  assert.equal(page.body.record._flag, "No contract");
  assert.equal(page.body.related.tickets.length, 1);
  assert.equal(page.body.related.tickets[0].renewBy, "2027-01-10");

  const ticketPage = await H.estate("item", { query: { reg: "tickets", id: t.body.record.id }, cookie: owner });
  assert.equal(ticketPage.body.related.person.name, "Jo Example");
  assert.equal(ticketPage.body.record._person, "Jo Example");

  assert.equal((await H.estate("item", { method: "PATCH", query: { reg: "people", id }, body: { manager: id }, cookie: owner })).status, 400);

  const summary = await H.estate("summary", { cookie: owner });
  assert.ok(summary.body.people.headcount.woodlands.total >= 1);

  // An estate-only manager sees property but not people or tickets.
  const admin = require("../api/admin");
  await H.call(admin, { method: "POST", query: { r: "users" }, cookie: owner, body: { name: "Lettings", email: "lettings-pe@example.com", password: "lets-lets-lets", businesses: ["estate"] } });
  const kate = await H.signIn("lettings-pe@example.com", "lets-lets-lets");
  assert.equal((await H.estate("list", { query: { reg: "people" }, cookie: kate })).status, 403);
  assert.equal((await H.estate("item", { query: { reg: "people", id }, cookie: kate })).status, 403);
  assert.equal((await H.estate("list", { query: { reg: "tickets" }, cookie: kate })).status, 403);
  const meta = await H.estate("meta", { cookie: kate });
  assert.ok(!meta.body.registers.some((r) => r.area === "people"));
  const sum = await H.estate("summary", { cookie: kate });
  assert.equal(sum.body.people, undefined);
  assert.ok(!sum.body.calendar.next.some((o) => o.module === "people"));
});
