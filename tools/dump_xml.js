// node tools/dump_xml.js <projekt.diade> <wyjscie.xml>
const path = require("path");
const { configWithDefaults } = require("../dist14/interop.js");
const { runHost } = require("../dist14/host.js");
(async () => {
  const [proj, out] = process.argv.slice(2);
  const config = configWithDefaults({});
  const r = await runHost(config, path.resolve(proj), { action: "inspect", dumpXml: path.resolve(out) }, 600);
  console.log(JSON.stringify({ ok: r.ok, error: r.error, dialogs: r.dialogs, log: r.log }, null, 1));
})().catch(e => { console.error(e); process.exit(1); });
