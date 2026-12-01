#!/usr/bin/env node
'use strict';
// Docker entry point: `node runner.js /config`. Starts Insurance with the
// settings in /config and keeps it up to date, also when asked in the Dashboard
// (lib/runner.js, CONTRACT §10). On a laptop, use `npm start` instead.
const path = require('node:path');
const { createRunner } = require('./lib/runner');

const configDir = path.resolve(process.argv[2] || '/config');
require('./lib/env').loadEnv(path.join(configDir, '.env'));
const log = (m) => console.log(`[runner ${new Date().toISOString()}] ${m}`);
const r = createRunner({ configDir });
r.start();
r.schedule(); // nightly check (if automatic updates are on) and update.json every 30 seconds
r.writeVersionFile();
const auto = r.effective();
log(auto.pin ? `pinned to v${auto.pin}${auto.fromYaml.pin ? ' (YAML)' : ' (Dashboard)'}` : `automatic updates ${auto.autoUpdate ? 'on' : 'off'}${auto.fromYaml.autoUpdate ? ' (YAML)' : ''}`);
// Also check a couple of minutes after starting, so a restart picks up a release or a pin.
setTimeout(() => r.checkForUpdate().catch((e) => log(`update check failed: ${e.message}`)), 120000).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => r.stop().then(() => process.exit(0)));
