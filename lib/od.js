'use strict';
// Open Dental, only through the gateway with this module's own key, using the
// shared core/ code (CONTRACT §7). No Open Dental calls are written here: this
// file picks which core tools and reports the module uses and trims what comes
// back to what the pages need. Nothing from Open Dental is written to disk.
const crypto = require('node:crypto');
const { createGatewayClient } = require('../vendor/opendental-core/gateway-client');
const { buildTools } = require('../vendor/opendental-core/tools');

// Reading tools (core/tools.js).
const READ_TOOLS = new Set(['od_search_patients', 'od_get_patient', 'od_get_commlogs']);
// Insurance write tools (core/insurance-tools.js, requested from the Connector:
// docs/connector-requests.md #3). Only writer.js uses these, and only after Confirm.
// Claude never gets them.
const WRITE_TOOLS = new Set([
  'od_ins_create_plan', 'od_ins_update_plan', 'od_ins_add_coverage', 'od_ins_update_coverage', 'od_ins_set_benefits', 'od_add_commlog',
]);
const INS_READ_TOOLS = new Set(['od_ins_find_plans']);
// Sets Open Dental's own Insurance Verification date (opendental-claude#56, agreed 2026-12-01).
// Optional: when the core has it, writer.js uses it along with the commlog.
const OPTIONAL_WRITE_TOOLS = new Set(['od_ins_mark_verified']);

const byName = (list) => new Map(list.map((t) => [t.name, t]));

/** The vendored core's insurance tools, once the Connector has added them. */
function loadInsuranceTools() {
  try {
    const mod = require('../vendor/opendental-core/insurance-tools');
    return typeof mod.buildInsuranceTools === 'function' ? mod.buildInsuranceTools : null;
  } catch { return null; }
}

function patientSummary(p) {
  if (!p || typeof p !== 'object') return null;
  return {
    PatNum: Number(p.PatNum),
    LName: p.LName || '',
    FName: p.FName || '',
    Preferred: p.Preferred || '',
    Birthdate: String(p.Birthdate || '').slice(0, 10),
    PatStatus: p.PatStatus || '',
  };
}

/** "D. Applewood" (DESIGN.md: first initial, preferred name's if any, then last name). */
function shortName(p) {
  if (!p) return '';
  const initial = String(p.Preferred || p.FName || '').trim().charAt(0);
  return initial ? `${initial.toUpperCase()}. ${p.LName}` : String(p.LName || '');
}

const missingReport = (e) => e && (e.status === 403 || e.status === 404 || /unknown report|not allowed|not permitted/i.test(e.message || ''));

/**
 * @param {object} o
 * @param {Function} [o.buildInsuranceTools]  tests inject a stand-in; otherwise the vendored core's, if present
 */
function createOd({ url, key, fetch, now = () => Date.now(), buildInsuranceTools = loadInsuranceTools() }) {
  const client = createGatewayClient({ url, key, fetch, timeoutMs: 45000 });
  const reads = byName(buildTools(client));
  const ins = buildInsuranceTools ? byName(buildInsuranceTools(client, { allowWrites: true })) : new Map();

  async function read(name, args = {}) {
    if (READ_TOOLS.has(name)) return reads.get(name).run(args);
    if (INS_READ_TOOLS.has(name) && ins.has(name)) return ins.get(name).run(args);
    throw new Error(`Not a reading tool: ${name}`);
  }
  /** Writes are available only once the core has the insurance tools. */
  const canWrite = () => [...WRITE_TOOLS].every((n) => ins.has(n));
  const has = (name) => ins.has(name);
  async function write(name, args) {
    if (!WRITE_TOOLS.has(name) && !OPTIONAL_WRITE_TOOLS.has(name)) throw new Error(`Not a writing tool: ${name}`);
    if (!ins.has(name)) throw Object.assign(new Error('Saving insurance to Open Dental needs the Connector\'s insurance tools, which aren\'t installed yet. Nothing was written.'), { code: 'no_write_tools' });
    return ins.get(name).run(args);
  }

  // Memory-only cache for patient names (tiles and history must answer fast).
  const names = new Map();
  const NAME_TTL = 15 * 60 * 1000;
  function remember(p) { if (p && p.PatNum) names.set(Number(p.PatNum), { name: shortName(p), at: now() }); }
  function cachedName(patNum) {
    const hit = names.get(Number(patNum));
    if (!hit || now() - hit.at > NAME_TTL) { names.delete(Number(patNum)); return null; }
    return hit.name;
  }

  async function getPatient(patNum) {
    const r = await read('od_get_patient', { pat_num: Number(patNum) });
    const p = patientSummary(r.results);
    remember(p);
    return p;
  }

  async function searchPatients(q) {
    q = String(q || '').trim();
    if (!q) return [];
    if (/^\d{1,9}$/.test(q)) {
      try { const p = await getPatient(Number(q)); return p ? [p] : []; } catch (e) { if (e.status === 404 || e.code === 'not_found') return []; throw e; }
    }
    let last; let first;
    if (q.includes(',')) [last, first] = q.split(',').map((s) => s.trim());
    else {
      const parts = q.split(/\s+/);
      if (parts.length > 1) { first = parts[0]; last = parts.slice(1).join(' '); } else last = q;
    }
    const args = { max_rows: 25 };
    if (last) args.last_name = last;
    if (first) args.first_name = first;
    const r = await read('od_search_patients', args);
    const rows = (Array.isArray(r.results) ? r.results : []).map(patientSummary).filter(Boolean);
    rows.forEach(remember);
    return rows;
  }

  async function report(name, params, opts) { return client.runReport(name, params, opts); }

  /**
   * A commlog for this patient with exactly this text, if one exists (every page, not just
   * Open Dental's first 100). Used before retrying a commlog so a retry never adds a second one.
   */
  async function findCommlog(patNum, note) {
    const norm = (t) => String(t || '').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
    const r = await read('od_get_commlogs', { pat_num: Number(patNum), max_rows: 10000 });
    const rows = Array.isArray(r.results) ? r.results : (r.results && Array.isArray(r.results.rows) ? r.results.rows : []);
    const want = norm(note);
    const hit = rows.filter((c) => norm(c.Note) === want).pop();
    return hit ? Number(hit.CommlogNum) || null : null;
  }

  /**
   * Everything Open Dental has about one patient's insurance, as raw rows.
   * Uses the full reports when the gateway has them (docs/connector-requests.md #2);
   * otherwise what the existing reports give. `level` says which.
   */
  async function insuranceRows(patNum) {
    const pat = String(Number(patNum));
    const plannedP = report('patient_treatment_plan', { patient: pat }).then((r) => r.rows).catch(() => null);
    const xraysP = report('xray_history', { patients: pat }).then((r) => r.rows).catch(() => []);
    let coverage = null; let benefits = [];
    try {
      coverage = (await report('insurance_coverage', { patient: pat })).rows;
      const plans = [...new Set(coverage.map((c) => Number(c.PlanNum)).filter(Boolean))];
      const patplans = [...new Set(coverage.map((c) => Number(c.PatPlanNum)).filter(Boolean))];
      if (plans.length) benefits = (await report('insurance_benefits', { plans: plans.join(','), patplans: patplans.join(',') })).rows;
    } catch (e) {
      if (!missingReport(e)) throw e;
      coverage = null;
    }
    if (coverage) return { level: 'full', coverage, benefits, xrays: await xraysP, planned: await plannedP };
    const remaining = (await report('insurance_remaining', { patients: pat })).rows;
    return { level: 'basic', remaining, xrays: await xraysP, planned: await plannedP };
  }

  /** Last "Benefits verified" date per patient, if the gateway has the report. */
  async function lastVerified(params) {
    try { return (await report('insurance_verified', params)).rows; } catch (e) { if (missingReport(e)) return null; throw e; }
  }

  async function findPlans(args) {
    if (!ins.has('od_ins_find_plans')) return null;
    const r = await ins.get('od_ins_find_plans').run(args);
    return Array.isArray(r.results) ? r.results : [];
  }

  // Coverage categories (no patient data), memory only, 10 minutes. [] if not allowed yet.
  let cats = null;
  async function covcats() {
    if (!cats || now() - cats.at > 10 * 60 * 1000) {
      let list = [];
      try { list = (await client.getAll('/covcats', {}, { allRows: true })).rows.map((c) => ({ CovCatNum: Number(c.CovCatNum), Description: String(c.Description || '') })); } catch { list = []; }
      cats = { at: now(), list };
    }
    return cats.list;
  }

  function reset() { names.clear(); cats = null; }
  return { client, read, write, canWrite, has, findCommlog, getPatient, searchPatients, report, insuranceRows, lastVerified, findPlans, covcats, cachedName, remember, reset, health: () => client.health() };
}

/**
 * Demo or real Open Dental (CONTRACT §1): the gateway's /health says
 * "opendental": "demo" | "real" | "not-set". Older gateways only say "stage"
 * ("design" = demo, "live" = real) or "fake": true (demo).
 */
function openDentalKind(h) {
  if (!h || typeof h !== 'object') return 'not-set';
  if (['demo', 'real', 'not-set'].includes(h.opendental)) return h.opendental;
  if (h.fake === true || h.stage === 'design') return 'demo';
  if (h.stage === 'live') return 'real';
  return 'not-set';
}

/**
 * The gateway connection, rebuilt when the Dashboard changes GATEWAY_KEY or
 * GATEWAY_URL in module.env (CONTRACT §8), so a new key works without a restart.
 */
function createSwitchableOd({ getUrl, getKey, fetch, now, buildInsuranceTools }) {
  let inner = null;
  let builtFor = '';
  function current() {
    const url = getUrl() || 'http://127.0.0.1:8787';
    const key = getKey();
    if (!key) {
      inner = null; builtFor = '';
      throw Object.assign(new Error('This module has no gateway key yet. Ryan: switch Insurance on in Dashboard → Settings → Modules; the gateway then adds its key (on a laptop: GATEWAY_KEY in .env).'), { code: 'not_configured' });
    }
    const id = crypto.createHash('sha256').update(`${url}\n${key}`).digest('hex');
    if (!inner || builtFor !== id) {
      inner = createOd({ url, key, fetch, now, ...(buildInsuranceTools !== undefined ? { buildInsuranceTools } : {}) });
      builtFor = id;
    }
    return inner;
  }
  const call = (name) => (...args) => {
    let od;
    try { od = current(); } catch (e) { return Promise.reject(e); }
    return od[name](...args);
  };
  return {
    read: call('read'), write: call('write'), getPatient: call('getPatient'), searchPatients: call('searchPatients'),
    report: call('report'), findCommlog: call('findCommlog'), insuranceRows: call('insuranceRows'), lastVerified: call('lastVerified'), findPlans: call('findPlans'), covcats: call('covcats'), health: call('health'),
    canWrite: () => { try { return current().canWrite(); } catch { return false; } },
    has: (n) => { try { return current().has(n); } catch { return false; } },
    cachedName: (n) => (inner ? inner.cachedName(n) : null),
    reset() { inner = null; builtFor = ''; },
    remember: (p) => inner && inner.remember(p),
    configured: () => !!getKey(),
  };
}

module.exports = { createOd, createSwitchableOd, openDentalKind, READ_TOOLS, WRITE_TOOLS, OPTIONAL_WRITE_TOOLS, patientSummary, shortName, loadInsuranceTools };
