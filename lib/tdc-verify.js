'use strict';
// Copy this file into your module. It checks that a request really came
// through the TDC Dashboard (CONTRACT §3). Node.js built-ins only.
//
//   const { verifyTdcRequest } = require('./tdc-verify');
//   const who = verifyTdcRequest(process.env.MODULE_SECRET, req);
//   if (!who) { res.writeHead(401); res.end('Unauthorized'); return; }
//   // who = { user, name, roles: [...], base }
//   const office = officeFromHeaders(req);
//   // office = { tz, days, closed, prov }; each is null when the Dashboard didn't send it
//   // prov = { 1: 'blue', … }: use var(--tdc-prov-blue) / var(--tdc-prov-blue-tint)
const crypto = require('node:crypto');

const MAX_SKEW_MS = 30 * 1000;

// Signature = hex HMAC-SHA256, keyed with the MODULE_SECRET text exactly as
// written in .env, over these six lines joined with "\n":
//   time, METHOD, pathAndQuery (req.url as the module receives it), user, roles, base
function tdcSignature(secret, time, method, pathAndQuery, user, roles, base) {
  const msg = [time, method.toUpperCase(), pathAndQuery, user, roles, base].join('\n');
  return crypto.createHmac('sha256', String(secret)).update(msg, 'utf8').digest('hex');
}

function verifyTdcRequest(secret, req, now = Date.now()) {
  if (!secret) return null;
  const h = req.headers;
  const time = h['x-tdc-time'];
  const sig = h['x-tdc-sig'];
  if (typeof time !== 'string' || !/^\d{1,16}$/.test(time)) return null;
  if (typeof sig !== 'string' || !/^[0-9a-f]{64}$/.test(sig)) return null;
  if (Math.abs(now - Number(time)) > MAX_SKEW_MS) return null; // too old or from the future
  const user = h['x-tdc-user'] || '';
  const roles = h['x-tdc-roles'] || '';
  const base = h['x-tdc-base'] || '';
  const expected = tdcSignature(secret, time, req.method, req.url, user, roles, base);
  // Constant-time compare (both are 32 bytes once decoded from hex).
  if (!crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'))) return null;
  let name = h['x-tdc-name'] || user;
  if (name.includes('%')) { try { name = decodeURIComponent(name); } catch { /* keep as is */ } }
  return { user, name, roles: roles ? roles.split(',') : [], base };
}

// True if the user has at least one of the allowed roles.
function hasRole(who, allowed) {
  return !!who && who.roles.some((r) => allowed.includes(r));
}

// CONTRACT §3 X-TDC-Office, set in Dashboard → Settings → Office:
//   "tz=America/Los_Angeles;days=1,2,3,4;closed=2026-12-24,2026-12-25"
// Returns { tz, days, closed, prov }. A part that's missing or not valid is null:
// then use your own default. "closed=" with nothing after it means no closed dates ([]). Not signed (it grants nothing), so it's only
// used for dates and times, never for permissions.
function officeFromHeaders(req) {
  const out = { tz: null, days: null, closed: null, prov: null };
  const raw = req && req.headers && req.headers['x-tdc-office'];
  if (typeof raw !== 'string' || raw.length > 2000) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    const val = part.slice(i + 1).trim();
    if (key === 'closed') { // present but empty = no closed dates
      out.closed = val.split(',').map((d) => d.trim()).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 60);
      continue;
    }
    if (!val) continue;
    if (key === 'prov') { // provider colours: "1:blue,2:teal" → { 1: 'blue', 2: 'teal' }
      const prov = {};
      for (const pair of val.split(',')) {
        const m = /^(\d{1,10}):(blue|teal|purple|magenta|brown|slate)$/.exec(pair.trim());
        if (m) prov[Number(m[1])] = m[2];
      }
      if (Object.keys(prov).length) out.prov = prov;
      continue;
    }
    if (key === 'tz') {
      try { new Intl.DateTimeFormat('en-US', { timeZone: val }); out.tz = val; } catch { /* not a time zone */ }
    } else if (key === 'days') {
      const days = [...new Set(val.split(',').map(Number))].filter((n) => Number.isInteger(n) && n >= 0 && n <= 6).sort();
      if (days.length) out.days = days;
    }
  }
  return out;
}

// CONTRACT §1 demo/real check. Which Open Dental is the gateway connected to?
// → 'demo' | 'real' | 'not-set', or null when the gateway doesn't answer.
// Reads "opendental" from GATEWAY_URL/health; during the switch-over an older
// gateway's "stage" ("design" = demo, "live" = real) or "fake" counts too.
async function gatewayDatabase(gatewayUrl, { timeoutMs = 5000 } = {}) {
  try {
    const res = await fetch(new URL('/health', gatewayUrl), { signal: AbortSignal.timeout(timeoutMs) });
    const h = await res.json();
    if (['demo', 'real', 'not-set'].includes(h.opendental)) return h.opendental;
    if (h.stage === 'design' || h.fake === true) return 'demo';
    if (h.stage === 'live' || h.fake === false) return 'real';
    return null;
  } catch { return null; }
}

// With TDC_DEMO_ONLY=on (laptops, tests, CI), a module serves patient pages
// only while this says true. Check at startup and every 5 minutes; when it's
// false, show a clear message instead of patient pages and clear any cache.
// TDC_STAGE=design still means TDC_DEMO_ONLY=on during the switch-over.
function demoOnly(env = process.env) {
  return String(env.TDC_DEMO_ONLY || '').toLowerCase() === 'on' || env.TDC_STAGE === 'design';
}
async function patientPagesAllowed(gatewayUrl, env = process.env) {
  if (!demoOnly(env)) return true;
  return (await gatewayDatabase(gatewayUrl)) === 'demo';
}

module.exports = { verifyTdcRequest, tdcSignature, hasRole, officeFromHeaders, gatewayDatabase, demoOnly, patientPagesAllowed, MAX_SKEW_MS };
