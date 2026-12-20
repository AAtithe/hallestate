// Compliance calendar, certificates and dated obligations. STUB: Agent B builds this out.
module.exports = {
  area: "estate",
  registers: [
    {
      name: "obligations",
      label: "Obligations",
      singular: "Obligation",
      prefix: "OB",
      columns: ["title", "due"],
      title: (r) => r.title,
      fields: [
        { key: "title", label: "What", type: "text", required: true },
        { key: "due", label: "Due", type: "date" },
      ],
    },
  ],
  async obligations(ctx) {
    return (await ctx.load("obligations")).filter((o) => !o.archived && o.due).map((o) => ({ date: o.due, title: o.title, kind: "obligation", ref: { reg: "obligations", id: o.id } }));
  },
};
