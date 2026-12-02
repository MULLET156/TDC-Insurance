'use strict';
// TDC Insurance: starts the module.
//   On a laptop:  npm start  (or double-click start.cmd); settings in .env
//   In Docker:    node runner.js /config  (the runner starts this file)
//                 settings from the YAML and /config/shared/module.env (CONTRACT §8, §10)
//   node server.js --check   are the settings usable? (used by the runner before an update)
process.env.TZ = process.env.TZ || 'America/Los_Angeles'; // until the Dashboard sends the office's

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadEnv } = require('./lib/env');

const configDir = process.env.TDC_CONFIG_DIR ? path.resolve(process.env.TDC_CONFIG_DIR) : null;
loadEnv(path.join(__dirname, '.env'));
if (configDir) loadEnv(path.join(configDir, '.env'));

const { createApp } = require('./lib/app');
const { createSwitchableOd } = require('./lib/od');
const { createClaude } = require('./lib/claude');
const { watchRecheck } = require('./lib/recheck');
const { createStore } = require('./lib/store');
const { createSettings } = require('./lib/shared-config');
const { parseWritePatNums } = require('./lib/writer');

const env = process.env;
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'];

function fail(msg) {
  console.error(`Insurance can't start: ${msg}`);
  process.exit(1);
}

// ---- settings
const problems = [];
// CONTRACT §1: TDC_DEMO_ONLY=on on laptops, in tests and CI (only ever the demo Open Dental).
// Unset in the office (demo or real). The retired TDC_STAGE is still accepted: design = on.
const demoText = String(env.TDC_DEMO_ONLY || '').trim().toLowerCase();
const stageText = String(env.TDC_STAGE || '').trim().toLowerCase();
if (demoText && !['on', 'off'].includes(demoText)) problems.push('TDC_DEMO_ONLY must be "on" or left out.');
if (stageText && !['design', 'live'].includes(stageText)) problems.push('TDC_STAGE (retired) must be "design" or "live"; use TDC_DEMO_ONLY=on instead.');
const demoOnly = demoText ? demoText === 'on' : stageText === 'design';
const port = Number(env.PORT || 3108);
if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push('PORT must be a number from 1 to 65535.');
const host = env.HOST || '127.0.0.1';
// CONTRACT §1: modules listen on 127.0.0.1 only; the Dashboard passes requests through.
if (!LOOPBACK.includes(host)) problems.push('HOST must be 127.0.0.1: only the Dashboard may reach this module.');
let writePatNums = [8133];
try { writePatNums = parseWritePatNums(env.WRITE_PATNUMS); } catch (e) { problems.push(e.message); }
const dataDir = path.resolve(__dirname, String(env.DATA_DIR || (configDir ? path.join(configDir, 'data') : 'data')).replace(/^~(?=$|[\\/])/, os.homedir()));
const sharedFile = env.MODULE_ENV_FILE || (configDir ? path.join(configDir, 'shared', 'module.env') : '/config/shared/module.env');
for (const f of ['drafts.json', 'history.json', 'settings.json']) {
  try { JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); } catch (e) { if (e.code !== 'ENOENT') problems.push(`${f} can't be read: ${e.message}`); }
}

if (process.argv.includes('--check')) {
  if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
  console.log(`Settings OK (${demoOnly ? 'demo only' : 'demo or real Open Dental'}, port ${port}).`);
  process.exit(0);
}
if (problems.length) fail(problems.join('\n'));

// Started by runner.js: stop if the runner goes away, so a leftover copy can never hold the port.
if (env.TDC_PARENT_PID) {
  const parent = Number(env.TDC_PARENT_PID);
  setInterval(() => { try { process.kill(parent, 0); } catch { process.exit(0); } }, 5000).unref();
}

// ---- keys: module.env from the Dashboard wins over .env, re-read every 30 seconds
let app = null;
const settings = createSettings({
  file: sharedFile,
  onChange(changed) {
    if (app && changed.some((k) => k === 'GATEWAY_KEY' || k === 'GATEWAY_URL')) app.checkStage();
  },
});
settings.start();

const od = createSwitchableOd({ getUrl: () => settings.get('GATEWAY_URL'), getKey: () => settings.get('GATEWAY_KEY') });
const claude = createClaude({ getApiKey: () => settings.get('ANTHROPIC_API_KEY') });
const store = createStore({ dir: dataDir, draftHours: Number(env.DRAFT_HOURS || 24) });

for (const [k, what] of [['MODULE_SECRET', 'the Dashboard can\'t open this module'], ['GATEWAY_KEY', 'patient pages stay paused'], ['ANTHROPIC_API_KEY', 'reading cards and documents shows an error']]) {
  if (!settings.get(k)) console.warn(`Waiting for ${k} (Dashboard → Settings, or .env on a laptop); until then ${what}.`);
}

try {
  app = createApp({ getSecret: () => settings.get('MODULE_SECRET'), demoOnly, od, claude, store, writePatNums, settings });
} catch (e) { fail(e.message); }

// CONTRACT §8: the Dashboard's recheck file, next to module.env.
const recheck = watchRecheck({ file: path.join(path.dirname(sharedFile), 'recheck'), onRecheck: () => app.recheck(), log: (l) => console.log(l) });

app.server.listen(port, host, async () => {
  console.log(`Insurance listening on http://${host}:${port}/  (${demoOnly ? 'TDC_DEMO_ONLY: demo Open Dental only' : 'demo or real Open Dental'}, writes on real data: ${writePatNums === 'all' ? 'any patient' : `PatNum ${writePatNums.join(', ')} only (demo database: any)`})`);
  await app.start();
  recheck.start();
  console.log(app.state.paused ? `Paused: ${app.state.paused}` : `Open Dental: ${app.state.openDental === 'demo' ? 'the demo database' : 'the practice\'s own'}.`);
  if (!od.canWrite()) console.log('Saving to Open Dental waits for the Connector\'s insurance tools (docs/connector-requests.md); everything else works.');
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { app.stop(); recheck.stop(); settings.stop(); app.server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
