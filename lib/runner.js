'use strict';
// Runs Insurance and keeps it up to date (the Docker image's entry point):
//
//   node runner.js /config
//
// Same design as the Dashboard's and the gateway's runners, so every part of the
// suite behaves alike: start server.js with TDC_CONFIG_DIR=/config, restart it if
// it stops, and once a day (UPDATE_HOUR, local time) check GitHub for a newer
// REGULAR release. A new version is downloaded into /config/code/<version>,
// checked against the release's SHA256SUMS, must accept these settings
// (`server.js --check`) and must answer /health within a minute; otherwise the
// runner goes back to the version that was working and never tries it again.
//
// Updates from the Dashboard (CONTRACT §10): every 30 seconds the runner reads
//   /config/shared/update.json   { "autoUpdate": true, "pin": null, "request": null | "update-now" | "roll-back" }
// acts on a request once, clears it, and writes
//   /config/shared/version.json  { "running", "previous", "lastCheck", "result" }
// AUTO_UPDATE or UPDATE_PIN set in the YAML win over update.json.
//
// Settings (environment, or /config/.env):
//   AUTO_UPDATE   on or off (not set: update.json decides; default on)
//   UPDATE_PIN    a version like 0.2.0 to stay on (not set: update.json "pin")
//   UPDATE_HOUR   0-23, default 3 (3 am)
//   SHARED_DIR    default /config/shared
//   UPDATE_REPO   default MULLET156/TDC-Insurance
//   UPDATE_API    default https://api.github.com (tests point this elsewhere)
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { untar, safeName } = require('./tar');

const BAKED = path.resolve(__dirname, '..');
const TAR_PREFIX = 'tdc-insurance';
const VERSION_RE = /^\d+\.\d+\.\d+$/;

function log(msg) { console.log(`[runner ${new Date().toISOString()}] ${msg}`); }

// 1 if a > b, -1 if a < b, 0 if equal (x.y.z; anything else counts as older).
function compareVersions(a, b) {
  const p = (v) => (VERSION_RE.test(String(v)) ? String(v).split('.').map(Number) : [-1, -1, -1]);
  const x = p(a); const y = p(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}

const versionOf = (dir) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version; } catch { return null; }
};

// /health of the module on this machine (it listens on 127.0.0.1 only).
function getHealth(env, timeoutMs = 3000) {
  const port = Number(env.PORT || 3108);
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(Buffer.concat(chunks)) : null); } catch { resolve(null); } });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

const onOff = (v) => {
  const t = String(v ?? '').trim().toLowerCase();
  if (['on', 'yes', 'true', '1'].includes(t)) return true;
  if (['off', 'no', 'false', '0'].includes(t)) return false;
  return null;
};

function createRunner({ configDir, env = process.env, fetchImpl = globalThis.fetch, nodeBin = process.execPath, startupMs = 60000, quiet = false, health = getHealth, now = () => new Date() } = {}) {
  const say = quiet ? () => {} : log;
  const codeDir = path.join(configDir, 'code');
  const stateFile = path.join(codeDir, 'state.json');
  const sharedDir = env.SHARED_DIR || path.join(configDir, 'shared');
  const updateFile = path.join(sharedDir, 'update.json');
  const versionFile = path.join(sharedDir, 'version.json');
  const repo = env.UPDATE_REPO || 'MULLET156/TDC-Insurance';
  const api = (env.UPDATE_API || 'https://api.github.com').replace(/\/+$/, '');
  const childEnv = () => ({ ...env, TDC_CONFIG_DIR: configDir, TDC_PARENT_PID: String(process.pid) });
  const said = new Set(); // problems logged once
  const once = (key, msg) => { if (!said.has(key)) { said.add(key); say(msg); } };

  const readState = () => {
    try { return { current: null, previous: null, bad: [], ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch { return { current: null, previous: null, bad: [] }; }
  };
  const writeState = (s) => {
    fs.mkdirSync(codeDir, { recursive: true });
    fs.writeFileSync(stateFile + '.tmp', JSON.stringify(s, null, 2));
    fs.renameSync(stateFile + '.tmp', stateFile);
  };
  const patchState = (p) => writeState({ ...readState(), ...p });

  // ------------------------------------------------------------ update.json (from the Dashboard)
  function readUpdateFile() {
    let text; let stat;
    try { text = fs.readFileSync(updateFile, 'utf8'); stat = fs.statSync(updateFile); } catch (e) {
      if (e.code !== 'ENOENT') once(`read:${e.code}`, `update.json can't be read (${e.code})`);
      return null;
    }
    let data;
    try { data = JSON.parse(text); } catch { once(`bad:${text.length}`, "update.json isn't valid JSON; ignoring it"); return null; }
    if (!data || typeof data !== 'object') return null;
    const request = ['update-now', 'roll-back'].includes(data.request) ? data.request : null;
    return {
      autoUpdate: typeof data.autoUpdate === 'boolean' ? data.autoUpdate : null,
      pin: VERSION_RE.test(String(data.pin || '')) ? String(data.pin) : null,
      request,
      // Same request written again later counts as new (file time changes).
      fingerprint: request ? crypto.createHash('sha256').update(`${text}\n${stat.mtimeMs}`).digest('hex') : null,
      raw: data,
    };
  }

  // YAML (environment) wins over update.json.
  function effective() {
    const u = readUpdateFile();
    const envAuto = onOff(env.AUTO_UPDATE);
    const envPin = VERSION_RE.test(String(env.UPDATE_PIN || '')) ? String(env.UPDATE_PIN) : null;
    return {
      autoUpdate: envAuto !== null ? envAuto : u && u.autoUpdate !== null ? u.autoUpdate : true,
      pin: envPin || (u && u.pin) || null,
      fromYaml: { autoUpdate: envAuto !== null, pin: !!envPin },
      update: u,
    };
  }

  // Clear the request so it isn't acted on again. Our copy of the handled
  // fingerprint also stops a repeat if the folder can't be written to.
  function clearRequest(u) {
    try {
      const tmp = `${updateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ ...u.raw, request: null }, null, 2));
      fs.renameSync(tmp, updateFile);
    } catch (e) {
      once(`clear:${e.code}`, `can't clear the request in update.json (${e.code}); it won't be acted on twice`);
    }
  }

  let lastCheck = null;
  let lastResult = '';
  function writeVersionFile() {
    const s = readState();
    const report = {
      running: activeDir().version,
      previous: s.previousVersion || null,
      lastCheck,
      result: lastResult,
    };
    try {
      fs.writeFileSync(`${versionFile}.${process.pid}.tmp`, JSON.stringify(report, null, 2));
      fs.renameSync(`${versionFile}.${process.pid}.tmp`, versionFile);
    } catch (e) {
      once(`version:${e.code}`, `can't write version.json (${e.code})`);
    }
    return report;
  }

  // ------------------------------------------------------------ versions on disk
  // The folder to run: a downloaded version if it's set and present, else the image's own.
  // (A pin or roll-back may choose a downloaded version OLDER than the image's.)
  function activeDir() {
    const s = readState();
    const baked = versionOf(BAKED);
    if (s.current) {
      const dir = path.join(codeDir, s.current);
      if (versionOf(dir) === s.current && (s.chosen || compareVersions(s.current, baked) > 0)) return { dir, version: s.current };
    }
    return { dir: BAKED, version: baked };
  }

  async function getRelease(tag) {
    const url = tag ? `${api}/repos/${repo}/releases/tags/v${tag}` : `${api}/repos/${repo}/releases/latest`;
    const res = await fetchImpl(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'tdc-insurance-runner' }, signal: AbortSignal.timeout(30000) });
    if (res.status === 404 && tag) throw new Error(`There is no release v${tag}`);
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${tag ? `release v${tag}` : 'the latest release'}`);
    const rel = await res.json();
    const version = String(rel.tag_name || '').replace(/^v/, '');
    const asset = (n) => (rel.assets || []).find((a) => a.name === n);
    const tarName = `${TAR_PREFIX}-${version}.tar.gz`;
    const tarAsset = asset(tarName);
    const sums = asset('SHA256SUMS');
    return { version, prerelease: !!(rel.prerelease || rel.draft), tarUrl: tarAsset && tarAsset.browser_download_url, sumsUrl: sums && sums.browser_download_url, tarName };
  }

  async function download(url) {
    const res = await fetchImpl(url, { headers: { 'User-Agent': 'tdc-insurance-runner' }, signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  // Download, verify and unpack a release; check it against these settings. Returns the folder.
  async function install(update) {
    if (!update.tarUrl || !update.sumsUrl) throw new Error(`Release v${update.version} has no Insurance download or SHA256SUMS`);
    const dest = path.join(codeDir, update.version);
    if (versionOf(dest) === update.version) return dest; // already here (e.g. the previous version)
    const [tgz, sums] = await Promise.all([download(update.tarUrl), download(update.sumsUrl)]);
    const want = String(sums).split(/\r?\n/).map((l) => l.trim().split(/\s+/))
      .find((p) => p[1] === update.tarName || p[1] === `*${update.tarName}`);
    const got = crypto.createHash('sha256').update(tgz).digest('hex');
    if (!want || want[0].toLowerCase() !== got) throw new Error(`Checksum mismatch for ${update.tarName}`);
    const tmp = dest + '.tmp';
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const f of untar(zlib.gunzipSync(tgz))) {
      const rel = safeName(f.name);
      if (!rel) throw new Error(`Unsafe file name in download: ${f.name}`);
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
      fs.writeFileSync(path.join(tmp, rel), f.data);
    }
    if (versionOf(tmp) !== update.version) throw new Error("The download's version doesn't match the release");
    const check = spawnSync(nodeBin, [path.join(tmp, 'server.js'), '--check'], { encoding: 'utf8', timeout: 30000, env: { ...env, TDC_CONFIG_DIR: configDir } });
    if (check.status !== 0) throw new Error(`v${update.version} doesn't accept these settings: ${(check.stderr || check.stdout).trim()}`);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(tmp, dest);
    return dest;
  }

  // ------------------------------------------------------------ the running module
  let child = null;
  let stopping = false;

  function start() {
    const { dir, version } = activeDir();
    say(`starting Insurance v${version}${dir === BAKED ? '' : ' (downloaded)'}`);
    const started = Date.now();
    const c = spawn(nodeBin, [path.join(dir, 'server.js')], { env: childEnv(), stdio: quiet ? 'ignore' : 'inherit', windowsHide: true });
    child = { proc: c, version, started };
    c.on('exit', (code, signal) => {
      if (stopping || !child || child.proc !== c) return;
      const quick = Date.now() - started < startupMs;
      say(`Insurance v${version} stopped (${signal || code})`);
      if (quick && markBadAndGoBack(version)) return start();
      setTimeout(() => !stopping && start(), quick ? 10000 : 1000);
    });
    return c;
  }

  // Mark a downloaded version bad and go back to the one before. True if it switched.
  function markBadAndGoBack(version) {
    const s = readState();
    if (s.current !== version) return false;
    say(`v${version} didn't start properly; going back to ${s.previous ? `v${s.previous}` : 'the built-in version'}`);
    writeState({ ...s, current: s.previous, previous: null, chosen: false, bad: [...new Set([...(s.bad || []), version])] });
    lastResult = `rolled-back:${version}`;
    writeVersionFile();
    return true;
  }

  async function waitHealthy(ms, version) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const h = await health(env);
      if (h && h.version === version) return true;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return false;
  }

  function stopChild() {
    return new Promise((resolve) => {
      if (!child || child.proc.exitCode !== null) return resolve();
      const c = child.proc;
      child = null;
      c.once('exit', resolve);
      c.kill('SIGTERM');
      setTimeout(() => c.exitCode === null && c.kill('SIGKILL'), 10000);
    });
  }

  // Switch to `target` (a version folder in /config/code, or null for the image's own),
  // confirm /health, or go back. Returns true if the switch held.
  async function switchTo(target, { chosen }) {
    const s = readState();
    const from = activeDir().version;
    writeState({ ...s, current: target, previous: s.current, previousVersion: from, chosen });
    await stopChild();
    start();
    const want = target || versionOf(BAKED);
    if (await waitHealthy(startupMs, want)) return true;
    if (target) {
      markBadAndGoBack(target);
      await stopChild();
      start();
    }
    return false;
  }

  function tidy() {
    const s = readState();
    const keep = new Set([s.current, s.previous].filter(Boolean));
    try {
      for (const d of fs.readdirSync(codeDir)) if (/^\d+\.\d+\.\d+(\.tmp)?$/.test(d) && !keep.has(d)) fs.rmSync(path.join(codeDir, d), { recursive: true, force: true });
    } catch { /* nothing downloaded yet */ }
  }

  /**
   * One update check. force: "update-now" from the Dashboard (runs even when
   * automatic updates are off). Returns what happened, as written to version.json.
   */
  async function checkForUpdate({ force = false } = {}) {
    const eff = effective();
    const running = activeDir().version;
    lastCheck = now().toISOString();
    try {
      if (eff.pin) {
        if (eff.pin === running) return finish(`pinned:${running}`);
        if (eff.pin === versionOf(BAKED)) {
          say(`going to the pinned v${eff.pin} (the image's own)`);
          return finish((await switchTo(null, { chosen: true })) ? `pinned:${eff.pin}` : `failed:pin ${eff.pin}`);
        }
        const rel = await getRelease(eff.pin);
        say(`installing the pinned v${rel.version} (running v${running})`);
        await install(rel);
        const ok = await switchTo(rel.version, { chosen: true });
        if (ok) tidy();
        return finish(ok ? `pinned:${rel.version}` : `rolled-back:${rel.version}`);
      }
      if (!eff.autoUpdate && !force) return finish('off');
      const rel = await getRelease(null);
      if (rel.prerelease || compareVersions(rel.version, running) <= 0) return finish('current');
      if ((readState().bad || []).includes(rel.version)) return finish(`skipped:${rel.version}`);
      say(`installing v${rel.version} (running v${running})`);
      await install(rel);
      const ok = await switchTo(rel.version, { chosen: false });
      if (ok) { say(`v${rel.version} is running`); tidy(); }
      return finish(ok ? `updated:${rel.version}` : `rolled-back:${rel.version}`);
    } catch (e) {
      return finish(`failed:${e.message}`);
    }
  }

  /** "roll-back" from the Dashboard: go back to the version before, and don't reinstall this one. */
  async function rollBack() {
    const s = readState();
    const running = activeDir().version;
    lastCheck = now().toISOString();
    if (!s.current) return finish(`failed:nothing to roll back to (v${running} is the image's own version)`);
    say(`rolling back from v${running} (asked in the Dashboard)`);
    writeState({ ...s, bad: [...new Set([...(s.bad || []), running])] });
    const target = s.previous && versionOf(path.join(codeDir, s.previous)) === s.previous ? s.previous : null;
    const ok = await switchTo(target, { chosen: !!target });
    return finish(ok ? `rolled-back:${running}` : `failed:roll-back from ${running}`);
  }

  function finish(result) {
    lastResult = result;
    if (!/^(current|off|pinned:)/.test(result)) say(`update: ${result}`);
    writeVersionFile();
    return result;
  }

  // ------------------------------------------------------------ timers
  let busy = false;
  async function pollUpdateFile() {
    if (busy) return null;
    const eff = effective();
    const u = eff.update;
    if (!u || !u.request || readState().handled === u.fingerprint) return null;
    busy = true;
    try {
      patchState({ handled: u.fingerprint });
      clearRequest(u);
      say(`Dashboard asked: ${u.request}`);
      return u.request === 'roll-back' ? await rollBack() : await checkForUpdate({ force: true });
    } finally { busy = false; }
  }

  let timers = [];
  let lastDay = null;
  function schedule() {
    const hour = Math.min(23, Math.max(0, Number(env.UPDATE_HOUR ?? 3) || 0));
    timers.push(setInterval(() => {
      const d = now();
      const day = d.toDateString();
      if (d.getHours() === hour && lastDay !== day && !busy) {
        lastDay = day;
        busy = true;
        checkForUpdate().finally(() => { busy = false; });
      }
    }, 5 * 60000));
    timers.push(setInterval(() => { pollUpdateFile().catch((e) => say(`update.json: ${e.message}`)); }, 30000));
    for (const t of timers) t.unref();
  }

  async function stop() {
    stopping = true;
    for (const t of timers) clearInterval(t);
    timers = [];
    await stopChild();
  }

  return { start, stop, schedule, checkForUpdate, rollBack, pollUpdateFile, activeDir, readState, writeVersionFile, effective, compareVersions };
}

module.exports = { createRunner, compareVersions, getHealth, TAR_PREFIX };
