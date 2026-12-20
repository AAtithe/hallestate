// GET /api/settings?site=halecat|woodlands|orchards
// The live prices and rules for a business's public forms: the JSON file in
// the repository with any changes made in the estate backend laid on top.
// The forms fall back to the JSON file if this cannot be reached.

const settings = require("./_lib/settings");

const SITES = ["halecat", "woodlands", "orchards"];

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }
  const site = (req.query && req.query.site) || new URL(req.url, "http://x").searchParams.get("site");
  if (!SITES.includes(site)) return res.status(400).json({ error: "Unknown site" });

  const live = await settings.load(site);
  // Usual stay prices are for the backend to fill in a quote, not for the page.
  // Closure notes are private too: the page only needs the dates.
  if (site === "halecat") {
    live.stays = live.stays.map(({ price, ...s }) => s);
    live.blocked = (live.blocked || []).map(({ start, end }) => ({ start, end }));
  }
  // A minute in shared caches: a price change shows almost at once.
  res.setHeader("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=300");
  return res.status(200).json(live);
};
