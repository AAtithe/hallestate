// GET /api/availability
// Booked dates for Halecat House: the bookings diary's iCal feed(s), bookings
// confirmed in the estate backend, and closures set in the backend or in
// halecat/booking.json. Dates only, never names.

const settings = require("./_lib/settings");
const { today } = require("../assets/js/stays");
const { fetchBooked, feedUrls } = require("./_lib/ical");
const { confirmedRanges } = require("./_lib/halecat");

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const urls = feedUrls();
  const from = today();
  let booked = [];
  if (urls.length) {
    try {
      booked = await fetchBooked(urls, from);
    } catch (err) {
      console.error("Availability feed failed", err);
      res.setHeader("Cache-Control", "no-store");
      return res.status(502).json({ error: "We couldn't load the calendar just now." });
    }
  }
  const config = await settings.load("halecat");
  const confirmed = await confirmedRanges(from);
  if (confirmed === null) {
    // The backend holds bookings the diary may not, so never guess.
    res.setHeader("Cache-Control", "no-store");
    return res.status(502).json({ error: "We couldn't load the calendar just now." });
  }

  // Shared caches hold this for five minutes, so a busy day costs few reads.
  res.setHeader("Cache-Control", "public, max-age=0, s-maxage=300, stale-while-revalidate=1800");
  return res.status(200).json({
    live: urls.length > 0,
    booked: booked.concat(confirmed, (config.blocked || []).map(({ start, end }) => ({ start, end }))),
  });
};
