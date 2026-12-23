// GoCardless webhooks: POST /api/gocardless-webhook
//
// Its own function, not a route in api/estate.js, because the signature is
// over the exact bytes GoCardless sent: the body must reach the module
// unparsed. The module checks the Webhook-Signature header itself.

const { isStoreConfigured } = require("./_lib/store");
const E = require("./_lib/estate");
const DD = require("./_lib/estate/directdebit");

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed." });
  if (!isStoreConfigured()) return res.status(503).json({ error: "The estate database is not connected yet." });
  try {
    const out = await DD.webhook({ req, res, ctx: E.context() });
    if (out !== undefined && !res.headersSent) res.status(200).json(out);
  } catch (err) {
    console.error("GoCardless webhook failed", err.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong." });
  }
};

module.exports.config = { api: { bodyParser: false } };
