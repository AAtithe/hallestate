// People who work on the estate. STUB: Agent D builds this out.
module.exports = {
  area: "people",
  registers: [
    {
      name: "people",
      label: "People",
      singular: "Person",
      prefix: "PE",
      columns: ["name", "role"],
      title: (r) => r.name,
      fields: [
        { key: "name", label: "Name", type: "text", required: true },
        { key: "role", label: "Role", type: "text" },
      ],
    },
  ],
};
