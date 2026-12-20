// CSV import and templates. STUB: Agent E builds this out.
const core = require("./core");

function template(reg) {
  return ["id", ...reg.fields.filter((f) => !f.computed).map((f) => f.key)].join(",") + "\r\n";
}

async function run() {
  core.fail("Import is not built yet.");
}

module.exports = { template, run };
