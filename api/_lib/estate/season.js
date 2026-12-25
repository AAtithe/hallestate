// When outdoor work can be done, and which dates that gives inside an
// agreement year. Work is stored as a season, not a date, so it can be placed
// again whenever an agreement's start moves.
//
// The months are working defaults for the north of England. The agreement's
// own wording wins where it differs.

const core = require("./core");

const SEASONS = {
  any: { label: "Any time" },
  "leaf-on": { label: "Leaves on (10 May to 30 September)", from: "05-10", to: "09-30" },
  winter: { label: "Winter, outside nesting (1 October to end of February)", from: "10-01", to: "02-28" },
  "late-summer": { label: "Late summer (1 August to 30 September)", from: "08-01", to: "09-30" },
  "year-start": { label: "First two months of the agreement year" },
  "year-end": { label: "Last two months of the agreement year" },
};
const SEASON_OPTIONS = Object.entries(SEASONS).map(([k, v]) => [k, v.label]);

function addDays(iso, n) {
  const t = new Date(`${iso}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
const later = (a, b) => (a > b ? a : b);
const sooner = (a, b) => (a < b ? a : b);

function isWeekend(iso) {
  return [0, 6].includes(new Date(`${iso}T00:00:00Z`).getUTCDay());
}
function nextWorkday(iso) {
  let d = iso;
  while (isWeekend(d)) d = addDays(d, 1);
  return d;
}
function workdays(from, to) {
  let n = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) if (!isWeekend(d)) n++;
  return n;
}

// The stretches of a season between two dates, both included. A winter season
// in a January to December year gives two: January and February, then October
// to December.
function windows(season, from, to) {
  const s = SEASONS[season] || SEASONS.any;
  if (season === "year-start") return [{ from, to: sooner(to, addDays(core.addMonthsExact(from, 2), -1)) }];
  if (season === "year-end") return [{ from: later(from, core.addMonthsExact(addDays(to, 1), -2)), to }];
  if (!s.from) return [{ from, to }];
  const out = [];
  for (let y = Number(from.slice(0, 4)) - 1; y <= Number(to.slice(0, 4)); y++) {
    const wraps = s.to < s.from;
    // The day before 1 March, so leap years keep 29 February.
    const end = s.to === "02-28" ? addDays(`${y + 1}-03-01`, -1) : `${wraps ? y + 1 : y}-${s.to}`;
    const a = later(from, `${y}-${s.from}`);
    const b = sooner(to, end);
    if (a <= b) out.push({ from: a, to: b });
  }
  return out;
}

// The first leaf-on stretch with room for `days` working days, else the
// longest one there is.
function leafOn(from, to, days = 1) {
  const all = windows("leaf-on", from, to).map((w) => ({ ...w, days: workdays(w.from, w.to) }));
  if (!all.length) return null;
  return all.find((w) => w.days >= days) || all.reduce((m, w) => (w.days > m.days ? w : m));
}

module.exports = { SEASONS, SEASON_OPTIONS, addDays, nextWorkday, workdays, windows, leafOn };
