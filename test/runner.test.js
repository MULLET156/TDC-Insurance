'use strict';
// The Docker side (CONTRACT §10): the self-updating runner, update.json requests
// from the Dashboard, version.json, pins, and the release download. A stand-in
// for GitHub serves real release files; the runner really starts the module.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { createRunner, compareVersions } = require('../lib/runner');
const { tar, untar } = require('../lib/tar');
const { buildTar } = require('../scripts/build-release');

const BAKED = require('../package.json').version;
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'insurance-runner-')); t.after(() => { try { fs.chmodSync(path.join(d, 'shared'), 0o755); } catch { /* */ } fs.rmSync(d, { recursive: true, force: true }); }); return d; };

function releaseTar(version, { broken = false } = {}) {
  const files = untar(zlib.gunzipSync(buildTar().data)).map((f) => {
    if (f.name === 'package.json') return { name: f.name, data: Buffer.from(JSON.stringify({ ...JSON.parse(f.data), version })) };
    if (broken && f.name === 'server.js') return { name: f.name, data: Buffer.from('process.exit(3)') };
    return f;
  });
  return zlib.gzipSync(tar(files));
}

async function fakeGitHub(t) {
  const state = { latest: null, byTag: {}, files: {} };
  const srv = http.createServer((req, res) => {
    let rel = null;
    if (req.url === '/repos/MULLET156/TDC-Insurance/releases/latest') rel = state.latest;
    const m = req.url.match(/^\/repos\/MULLET156\/TDC-Insurance\/releases\/tags\/v(.+)$/);
    if (m) rel = state.byTag[m[1]];
    if (rel !== null || req.url.includes('/releases/')) {
      if (!rel) return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(rel));
    }
    const f = state.files[req.url];
    if (!f) return res.writeHead(404).end();
    res.writeHead(200); return res.end(f);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  state.publish = (version, tgz, { badSum = false, prerelease = false, latest = true } = {}) => {
    const name = `tdc-insurance-${version}.tar.gz`;
    const sum = badSum ? '0'.repeat(64) : crypto.createHash('sha256').update(tgz).digest('hex');
    state.files[`/dl/${version}/${name}`] = tgz;
    state.files[`/dl/${version}/SHA256SUMS`] = Buffer.from(`${sum}  ${name}\n`);
    const rel = { tag_name: `v${version}`, prerelease, draft: false, assets: [{ name, browser_download_url: `${base}/dl/${version}/${name}` }, { name: 'SHA256SUMS', browser_download_url: `${base}/dl/${version}/SHA256SUMS` }] };
    state.byTag[version] = rel;
    if (latest) state.latest = rel;
  };
  return { base, state };
}

async function setup(t, env = {}) {
  const dir = tmp(t);
  fs.mkdirSync(path.join(dir, 'shared'));
  const gh = await fakeGitHub(t);
  const port = await freePort();
  const runner = createRunner({
    configDir: dir,
    env: { PATH: process.env.PATH, TDC_DEMO_ONLY: 'on', PORT: String(port), GATEWAY_URL: 'http://127.0.0.1:9', UPDATE_API: gh.base, ...env },
    startupMs: 20000, quiet: true,
  });
  t.after(() => runner.stop());
  const health = async () => {
    for (let i = 0; i < 150; i++) {
      try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) return r.json(); } catch { /* starting */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('Insurance never answered');
  };
  const writeUpdate = (obj) => fs.writeFileSync(path.join(dir, 'shared', 'update.json'), JSON.stringify(obj));
  const readJson = (f) => JSON.parse(fs.readFileSync(path.join(dir, 'shared', f), 'utf8'));
  return { dir, gh, runner, health, writeUpdate, readJson };
}

test('versions compare numerically; test builds never count as newer', () => {
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('0.9.0-test.1', '0.1.0'), -1);
});

test('the release download has the app and nothing private', () => {
  const names = buildTar().names;
  for (const n of ['package.json', 'server.js', 'runner.js', 'lib/runner.js', 'lib/shared-config.js', 'public/insurance.js', 'vendor/opendental-core/tools.js', 'scripts/healthcheck.js']) assert.ok(names.includes(n), n);
  assert.ok(!names.some((n) => /^test\/|\.env$|^data\/|^docs\//.test(n)));
});

test('Dashboard "update-now": installs even with automatic updates off, clears the request, writes version.json', async (t) => {
  const { gh, runner, health, writeUpdate, readJson } = await setup(t);
  runner.start();
  assert.equal((await health()).version, BAKED);
  gh.state.publish('98.0.0', releaseTar('98.0.0'));

  writeUpdate({ autoUpdate: false, pin: null, request: null });
  assert.equal(await runner.checkForUpdate(), 'off', 'nightly check respects autoUpdate: false');
  assert.equal(readJson('version.json').result, 'off');

  writeUpdate({ autoUpdate: false, pin: null, request: 'update-now' });
  assert.equal(await runner.pollUpdateFile(), 'updated:98.0.0');
  assert.equal((await health()).version, '98.0.0');
  assert.equal(readJson('update.json').request, null, 'request cleared');
  assert.equal(readJson('update.json').autoUpdate, false, 'the rest of update.json kept');
  const v = readJson('version.json');
  assert.equal(v.running, '98.0.0');
  assert.equal(v.previous, BAKED);
  assert.equal(v.result, 'updated:98.0.0');
  assert.ok(Date.parse(v.lastCheck));
  assert.equal(await runner.pollUpdateFile(), null, 'not acted on twice');
});

test('Dashboard "roll-back": back to the version before, and that release is not reinstalled', async (t) => {
  const { gh, runner, health, writeUpdate, readJson } = await setup(t);
  runner.start();
  await health();
  gh.state.publish('98.0.0', releaseTar('98.0.0'));
  assert.equal(await runner.checkForUpdate(), 'updated:98.0.0');
  writeUpdate({ autoUpdate: true, pin: null, request: 'roll-back' });
  assert.equal(await runner.pollUpdateFile(), 'rolled-back:98.0.0');
  assert.equal((await health()).version, BAKED);
  assert.equal(readJson('version.json').running, BAKED);
  assert.equal(readJson('version.json').previous, '98.0.0');
  assert.equal(await runner.checkForUpdate(), 'skipped:98.0.0');
  // Nothing older than the image's own: says so, changes nothing.
  writeUpdate({ autoUpdate: true, pin: null, request: 'roll-back' });
  assert.match(await runner.pollUpdateFile(), /^failed:nothing to roll back to/);
});

test('a pin installs that version (even an older one); UPDATE_PIN in the YAML wins over update.json', async (t) => {
  const { gh, runner, health, writeUpdate } = await setup(t, { UPDATE_PIN: '97.0.0' });
  runner.start();
  await health();
  gh.state.publish('97.0.0', releaseTar('97.0.0'), { latest: false });
  gh.state.publish('98.0.0', releaseTar('98.0.0'));
  writeUpdate({ autoUpdate: true, pin: '98.0.0', request: null });
  assert.equal(runner.effective().pin, '97.0.0');
  assert.equal(await runner.checkForUpdate(), 'pinned:97.0.0');
  assert.equal((await health()).version, '97.0.0');
  assert.equal(await runner.checkForUpdate(), 'pinned:97.0.0', 'stays');
});

test('AUTO_UPDATE in the YAML wins over update.json', async (t) => {
  const { gh, runner, health, writeUpdate } = await setup(t, { AUTO_UPDATE: 'on' });
  runner.start();
  await health();
  gh.state.publish('98.0.0', releaseTar('98.0.0'));
  writeUpdate({ autoUpdate: false, pin: null, request: null });
  assert.equal(await runner.checkForUpdate(), 'updated:98.0.0');
});

test('a broken release or a bad checksum: back to the working version, never retried', async (t) => {
  const { gh, runner, health, readJson } = await setup(t);
  runner.start();
  await health();
  gh.state.publish('98.0.0', releaseTar('98.0.0'), { badSum: true });
  assert.match(await runner.checkForUpdate(), /^failed:Checksum mismatch/);
  gh.state.publish('99.0.0', releaseTar('99.0.0', { broken: true }));
  assert.match(await runner.checkForUpdate(), /^failed:v99\.0\.0 doesn't accept these settings|^rolled-back:99\.0\.0$/);
  assert.equal((await health()).version, BAKED);
  assert.match(readJson('version.json').result, /99\.0\.0/);
});

test('shared folder that cannot be written: a request is still acted on only once', async (t) => {
  const { dir, gh, runner, health, writeUpdate } = await setup(t);
  runner.start();
  await health();
  gh.state.publish('98.0.0', releaseTar('98.0.0'));
  writeUpdate({ autoUpdate: false, pin: null, request: 'update-now' });
  // If /config/shared can't be written (a wrong mount or owner), every write there fails.
  const shared = path.join(dir, 'shared');
  const real = { writeFileSync: fs.writeFileSync, renameSync: fs.renameSync };
  const ro = (fn) => (p, ...rest) => { if (String(p).startsWith(shared)) throw Object.assign(new Error('read-only file system'), { code: 'EROFS' }); return fn(p, ...rest); };
  fs.writeFileSync = ro(real.writeFileSync); fs.renameSync = ro(real.renameSync);
  t.after(() => Object.assign(fs, real));
  assert.equal(await runner.pollUpdateFile(), 'updated:98.0.0');
  assert.equal(await runner.pollUpdateFile(), null, 'not acted on twice');
  assert.equal(JSON.parse(fs.readFileSync(path.join(shared, 'update.json'), 'utf8')).request, 'update-now', 'could not be cleared');
  assert.ok(!fs.existsSync(path.join(shared, 'version.json')), 'could not be written');
});
