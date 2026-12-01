'use strict';
// Builds the download the runner installs (lib/runner.js):
//   dist/tdc-insurance-<version>.tar.gz   the app, without tests or docs
//   dist/SHA256SUMS                              its checksum
// Reproducible: fixed times and order. `node scripts/build-release.js`
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { tar } = require('../lib/tar');
const { TAR_PREFIX } = require('../lib/runner');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
// What Insurance needs to run. Never .env, data/ or tests.
const INCLUDE = ['package.json', 'server.js', 'runner.js', 'lib', 'public', 'vendor', 'scripts'];
const SKIP = /(^|\/)(\.env|data|certs|node_modules|dist)(\/|$)|\.test\.js$|(^|\/)\./;

function walk(rel) {
  const abs = path.join(ROOT, rel);
  if (fs.statSync(abs).isFile()) return [rel];
  return fs.readdirSync(abs).flatMap((n) => walk(`${rel}/${n}`));
}

function buildTar() {
  const names = INCLUDE.flatMap(walk).map((n) => n.split(path.sep).join('/')).filter((n) => !SKIP.test(n)).sort();
  const entries = names.map((name) => ({ name, data: fs.readFileSync(path.join(ROOT, name)) }));
  return { data: zlib.gzipSync(tar(entries), { level: 9 }), names };
}

const tarName = () => `${TAR_PREFIX}-${require('../package.json').version}.tar.gz`;

if (require.main === module) {
  fs.mkdirSync(DIST, { recursive: true });
  for (const old of fs.readdirSync(DIST)) if (old.startsWith(`${TAR_PREFIX}-`)) fs.rmSync(path.join(DIST, old));
  const { data, names } = buildTar();
  const name = tarName();
  fs.writeFileSync(path.join(DIST, name), data);
  fs.writeFileSync(path.join(DIST, 'SHA256SUMS'), `${crypto.createHash('sha256').update(data).digest('hex')}  ${name}\n`);
  console.log(`dist/${name}  ${(data.length / 1024).toFixed(1)} KB, ${names.length} files\ndist/SHA256SUMS`);
}

module.exports = { buildTar, tarName };
