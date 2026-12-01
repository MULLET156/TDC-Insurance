'use strict';
// Settings the Dashboard writes for this module (CONTRACT §8):
//   /config/shared/module.env   MODULE_SECRET, GATEWAY_KEY, ANTHROPIC_API_KEY (and
//                               GATEWAY_URL if the gateway runs elsewhere)
// Read at startup and re-read every 30 seconds, so a new or changed key takes
// effect without a restart. When the file has a value, it wins over .env and
// the environment; .env stays for laptops and tests.
//
// Values are never logged, printed or shown. Only the NAMES of changed settings are.
const fs = require('node:fs');
const crypto = require('node:crypto');

// Only these may come from module.env. Safety settings (TDC_DEMO_ONLY, WRITE_PATNUMS)
// never do, so a written file can't turn a test setup into a real one.
const SHARED_KEYS = ['MODULE_SECRET', 'GATEWAY_KEY', 'GATEWAY_URL', 'ANTHROPIC_API_KEY'];

function parseEnvText(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

/**
 * @param {object} o
 * @param {string} o.file        path of module.env (may not exist)
 * @param {object} [o.env]       process.env (fallback values)
 * @param {Function} [o.onChange] called with the names of settings that changed
 */
function createSettings({ file, env = process.env, intervalMs = 30000, onChange = () => {}, log = (m) => console.log(m) }) {
  let fromFile = {};
  let lastHash = null;
  let problem = '';
  const current = () => Object.fromEntries(SHARED_KEYS.map((k) => [k, get(k)]));

  function get(name) {
    if (SHARED_KEYS.includes(name) && fromFile[name]) return fromFile[name];
    return env[name] || '';
  }

  /** Reads the file again; returns the names that changed. */
  function reload() {
    let text = null;
    try {
      text = fs.readFileSync(file, 'utf8');
      problem = '';
    } catch (e) {
      if (e.code !== 'ENOENT') {
        // Keep the last good values; say so once.
        if (problem !== e.code) log(`module.env can't be read (${e.code}); keeping the settings it had`);
        problem = e.code;
        return [];
      }
      problem = '';
    }
    const hash = text === null ? null : crypto.createHash('sha256').update(text).digest('hex');
    if (hash === lastHash) return [];
    lastHash = hash;
    const before = current();
    const parsed = text === null ? {} : parseEnvText(text);
    fromFile = Object.fromEntries(SHARED_KEYS.filter((k) => parsed[k]).map((k) => [k, parsed[k]]));
    const after = current();
    const changed = SHARED_KEYS.filter((k) => before[k] !== after[k]);
    if (changed.length) {
      log(`module.env ${text === null ? 'is gone' : 'read'}: ${changed.join(', ')} ${text === null ? 'back to .env' : 'changed'}`);
      onChange(changed);
    }
    return changed;
  }

  let timer = null;
  return {
    get,
    reload,
    start() { reload(); timer = setInterval(reload, intervalMs); timer.unref(); },
    stop() { clearInterval(timer); },
    /** For the Settings page: which settings are set and where from. Never values. */
    describe: () => SHARED_KEYS.map((k) => ({ name: k, set: !!get(k), from: fromFile[k] ? 'Dashboard' : env[k] ? '.env' : '' })),
    file,
  };
}

module.exports = { createSettings, parseEnvText, SHARED_KEYS };
