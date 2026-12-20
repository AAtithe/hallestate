// Property and tenancies. STUB: Agent A builds this out (see README "Estate registers").
module.exports = {
  area: "estate",
  registers: [
    {
      name: "properties",
      label: "Properties",
      singular: "Property",
      prefix: "PR",
      columns: ["name", "kind", "postcode"],
      title: (r) => r.name,
      fields: [
        { key: "name", label: "Name", type: "text", required: true },
        { key: "kind", label: "Kind", type: "select", options: ["dwelling", "farm", "land", "commercial", "sporting", "other"], required: true },
        { key: "postcode", label: "Postcode", type: "text" },
      ],
    },
    {
      name: "tenancies",
      label: "Tenancies",
      singular: "Tenancy",
      prefix: "TN",
      columns: ["tenant", "property", "rent"],
      title: (r) => r.tenant,
      fields: [
        { key: "property", label: "Property", type: "ref", ref: "properties", required: true },
        { key: "tenant", label: "Tenant", type: "text", required: true },
        { key: "rent", label: "Rent a year", type: "money" },
      ],
    },
  ],
};
