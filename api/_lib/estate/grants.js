// Grants and agri-environment agreements. STUB: Agent C builds this out.
module.exports = {
  area: "estate",
  registers: [
    {
      name: "grants",
      label: "Grants",
      singular: "Grant",
      prefix: "GR",
      columns: ["scheme", "agreement", "ends"],
      title: (r) => r.title || r.agreement,
      fields: [
        { key: "title", label: "Name", type: "text", required: true },
        { key: "scheme", label: "Scheme", type: "text" },
        { key: "agreement", label: "Agreement number", type: "text" },
        { key: "ends", label: "Ends", type: "date" },
      ],
    },
  ],
};
