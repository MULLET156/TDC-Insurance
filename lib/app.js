'use strict';
// All routes for the Insurance module (CONTRACT.md v1).
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { verifyTdcRequest, hasRole, officeFromHeaders } = require('./tdc-verify');
const pages = require('./pages');
const { fromOpenDental } = require('./breakdown');
const { compareBooklet, compareCard } = require('./compare');
const { readDocument, CARD, BOOKLET, EOB, KINDS } = require('./drafting');
const { confirmDraft, writeAllowed, ConfirmError, CONFIRM_ROLES, VERIFY } = require('./writer');
const { DEFAULT_MODEL } = require('./claude');
const { openDentalKind, shortName } = require('./od');
const { RELATIONSHIP } = require('../vendor/opendental-core/insurance-tools');
/** What a coverage held when the person looked, as the write tool's expect. */
const coverageExpect = (p) => ({ subscriber_id: p.subscriberId || '', relationship: RELATIONSHIP[p.relationshipCode] || '' });

const VERSION = require('../package.json').version;
const VIEW_ROLES = ['owner', 'admin', 'doctor', 'hygienist', 'front'];
const SETTINGS_ROLES = ['owner', 'admin'];
const STAGE_EVERY_MS = 5 * 60 * 1000;
// After a failed gateway check (e.g. the whole suite restarting at once): try again every 5 s for
// 2 minutes, and only log it if the gateway is still down after that (TDC-Insurance#21).
const RETRY_MS = 5 * 1000;
const RETRY_WINDOW_MS = 2 * 60 * 1000;
const VERIFY_DAYS = 30;
const MAX_UPLOAD = 25 * 1024 * 1024; // CONTRACT §2 pass-through limit

const MANIFEST = {
  contract: 1,
  id: 'insurance',
  name: 'Insurance',
  version: VERSION,
  description: 'Read insurance cards, explain benefit booklets and EOBs in plain words, show benefit breakdowns, save to Open Dental after Confirm, and print a sheet for the patient',
  icon: 'shield', // CONTRACT §4 (TDC-Office-Plan #206)
  opendental: 'write', // CONTRACT §4
  uses: ['ai'], // CONTRACT §4 (#273): the Dashboard sends the AI keys (BAA-ticked only)
  roles: VIEW_ROLES,
  nav: [
    { label: 'Patients', path: '/' },
    { label: 'History', path: '/history' },
  ],
  tiles: [
    { id: 'verify', title: 'Insurance to verify', path: '/tiles/verify', roles: VIEW_ROLES, refreshSeconds: 300 },
  ],
};

const STATIC = {
  '/static/insurance.js': ['insurance.js', 'text/javascript; charset=utf-8'],
  '/static/insurance.css': ['insurance.css', 'text/css; charset=utf-8'],
};

const officeToday = (now = new Date()) => now.toLocaleDateString('en-CA', { timeZone: pages.getTimeZone() });

/** The next clinic day after `today` (yyyy-MM-dd), from X-TDC-Office days/closed; default Mon–Fri. */
function nextClinicDay(today, office = {}) {
  const days = office.days && office.days.length ? office.days : [1, 2, 3, 4, 5];
  const closed = new Set(office.closed || []);
  const d = new Date(`${today}T12:00:00Z`);
  for (let i = 0; i < 21; i++) {
    d.setUTCDate(d.getUTCDate() + 1);
    const ymd = d.toISOString().slice(0, 10);
    if (days.includes(d.getUTCDay()) && !closed.has(ymd)) return ymd;
  }
  return null;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'timeout' })), ms).unref())]);
}

/**
 * @param {object} o
 * @param {Function} [o.getSecret]  current MODULE_SECRET (module.env can change it)
 * @param {boolean}  [o.demoOnly]   TDC_DEMO_ONLY=on: only ever the demo Open Dental
 * @param {object} o.od, o.claude, o.store
 * @param {number[]|'all'} o.writePatNums  the only patients Confirm may write to on real data
 */
function createApp({ secret, getSecret = () => secret, demoOnly = false, od, claude, store, writePatNums = 'all', settings = null, log = (l) => console.log(l), now = () => Date.now(), today = () => officeToday(), retryMs = RETRY_MS, retryWindowMs = RETRY_WINDOW_MS }) {
  demoOnly = demoOnly === true;
  const currentSecret = () => { const s = String(getSecret() || ''); return /^[0-9a-fA-F]{64,}$/.test(s) ? s : ''; };

  // ------------------------------------------------------------ demo or real (CONTRACT §1)
  const state = { paused: 'Checking the Open Dental gateway…', openDental: null, lastCheck: 0, checking: null, demoOnly, downSince: 0, logged: '' };
  let retryTimer = null;
  async function checkStage() {
    if (state.checking) return state.checking;
    state.checking = (async () => {
      let why = ''; let unreachable = false;
      try {
        const kind = openDentalKind(await od.health());
        if (state.openDental && state.openDental !== kind && od.reset) od.reset();
        if (demoOnly && kind !== 'demo') {
          why = kind === 'real'
            ? 'This is a test setup (TDC_DEMO_ONLY=on), but the gateway is connected to a real Open Dental. Patient pages are off so a test setup can never touch real patients.'
            : 'This is a test setup (TDC_DEMO_ONLY=on), and the gateway isn\'t connected to the demo Open Dental.';
        } else if (kind === 'not-set') {
          why = 'Open Dental isn\'t connected yet. Choose the demo database or your Open Dental in Dashboard → Settings → Connections.';
        }
        state.openDental = why ? null : kind;
      } catch (e) {
        why = e.code === 'not_configured' ? e.message
          : e.code === 'unreachable' ? 'The Open Dental gateway can\'t be reached.'
            : `The Open Dental gateway didn't answer properly (${e.message}).`;
        unreachable = e.code !== 'not_configured';
        state.openDental = null;
      } finally {
        const t = now();
        if (why) {
          // A gateway that can't be reached is usually just starting: retry quickly, log only if it lasts.
          if (unreachable && !state.downSince) state.downSince = t;
          const lasting = !unreachable || t - state.downSince >= retryWindowMs;
          if (lasting && state.logged !== why) {
            log(JSON.stringify({ time: new Date(t).toISOString(), event: 'paused', reason: why.slice(0, 60) }));
            state.logged = why;
          }
          if (od.reset) od.reset();
          tileCache.clear();
          clearTimeout(retryTimer);
          if (unreachable && t - state.downSince < retryWindowMs) { retryTimer = setTimeout(checkStage, retryMs); retryTimer.unref(); }
        } else {
          if (state.logged) log(JSON.stringify({ time: new Date(t).toISOString(), event: 'resumed' }));
          state.downSince = 0; state.logged = '';
          clearTimeout(retryTimer);
        }
        state.paused = why;
        state.lastCheck = now();
        state.checking = null;
      }
    })();
    return state.checking;
  }
  async function ensureStage() {
    if (state.paused && now() - state.lastCheck > retryMs) await checkStage();
    return !state.paused;
  }
  const policy = () => ({ openDental: state.openDental, writePatNums });

  // ------------------------------------------------------------ memory-only bits
  const flashes = new Map();
  const results = new Map(); // read-back results, 10 minutes
  const writing = new Set();
  const tileCache = new Map();
  function sweep() {
    for (const [k, v] of results) if (now() - v.at > 10 * 60 * 1000) results.delete(k);
    for (const [k, v] of tileCache) if (now() - v.at > 10 * 60 * 1000) tileCache.delete(k);
  }

  const nameOf = (patNum) => od.cachedName(patNum) || `Patient #${patNum}`;
  async function warmNames(patNums) {
    const missing = [...new Set(patNums)].filter((n) => !od.cachedName(n)).slice(0, 20);
    await Promise.all(missing.map((n) => od.getPatient(n).catch(() => null)));
  }

  // ------------------------------------------------------------ helpers
  function send(res, status, body, type = 'text/html; charset=utf-8') {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
  }
  const json = (res, status, obj) => send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8');
  function redirect(res, location) { res.writeHead(303, { Location: location, 'Cache-Control': 'no-store' }); res.end(); }
  const pageOpts = (who) => ({ canSettings: hasRole(who, SETTINGS_ROLES) });
  const canConfirm = (who) => hasRole(who, CONFIRM_ROLES);
  function writeNote(patNum) {
    const a = writeAllowed(policy(), patNum);
    return a.ok ? '' : a.why.replace(', so nothing was written', ', so Confirm will write nothing');
  }
  async function breakdown(patNum) { return fromOpenDental(await od.insuranceRows(patNum), { today: today() }); }

  // ------------------------------------------------------------ "to verify" (tile and home)
  async function toVerify(office) {
    const date = nextClinicDay(today(), office);
    if (!date) return { date: null, rows: [] };
    const hit = tileCache.get(`verify:${date}`);
    if (hit && now() - hit.at < 120 * 1000) return hit.value;
    const sched = (await od.report('daysheet', { date })).rows;
    const pats = [...new Map(sched.map((r) => [Number(r.PatNum), r])).values()];
    // Newest of: the "Benefits verified" commlog (insurance_verified) and Open Dental's own
    // Insurance Verification date (insurance_remaining.LastVerified, the same the Daysheet shows).
    const ids = pats.map((r) => Number(r.PatNum)).join(',');
    const [fromCommlog, fromInsVerify] = pats.length ? await Promise.all([
      od.lastVerified({ date }).catch(() => null),
      od.report('insurance_remaining', { patients: ids }).then((r) => r.rows).catch(() => null),
    ]) : [null, null];
    const odLast = new Map();
    for (const r of [...(fromCommlog || []), ...(fromInsVerify || [])]) {
      const n = Number(r.PatNum); const d = String(r.LastVerified || '').slice(0, 10);
      if (d && (!odLast.has(n) || d > odLast.get(n))) odLast.set(n, d);
    }
    const ours = store.lastWritten([CARD, BOOKLET, VERIFY]);
    const cutoff = new Date(`${today()}T12:00:00Z`); cutoff.setUTCDate(cutoff.getUTCDate() - VERIFY_DAYS);
    const cut = cutoff.toISOString().slice(0, 10);
    const rows = [];
    for (const r of pats) {
      const n = Number(r.PatNum);
      const last = [odLast.get(n) || '', String(ours[n] || '').slice(0, 10)].sort().pop() || '';
      if (last && last >= cut) continue;
      const name = shortName({ LName: r.LName, FName: r.FName, Preferred: r.Preferred });
      od.remember && od.remember({ PatNum: n, LName: r.LName, FName: r.FName, Preferred: r.Preferred });
      rows.push({ PatNum: n, name, time: r.Time || '', last });
    }
    const value = { date, rows };
    tileCache.set(`verify:${date}`, { at: now(), value });
    return value;
  }

  async function verifyTile(office) {
    const base = { title: 'Insurance to verify', link: '/', updated: new Date(now()).toISOString() };
    if (!(await ensureStage())) return { ...base, value: 'Paused', status: 'warn', items: [{ text: 'Insurance is paused (Open Dental check).' }] };
    try {
      const v = await withTimeout(toVerify(office), 2500);
      return {
        ...base,
        value: v.date ? `${v.rows.length} to check` : '—',
        status: v.rows.length ? 'warn' : 'ok', // worth a look, never red (DESIGN.md tile colours)
        items: v.rows.slice(0, 8).map((r) => ({ text: `${r.time ? `${r.time} ` : ''}${r.name}${r.last ? '' : ' · never'}`, href: `/patient/${r.PatNum}` })),
      };
    } catch (e) {
      return { ...base, value: '—', status: 'warn', items: [{ text: e.code === 'timeout' ? 'Open Dental is slow to answer; try again shortly.' : 'Couldn\'t read tomorrow\'s schedule right now.' }] };
    }
  }

  // ------------------------------------------------------------ drafts
  function newDraft(kind, patNum, who, extra) {
    return { id: store.newId(), kind, patNum, version: 1, createdAt: new Date(now()).toISOString(), by: { user: who.user, name: who.name }, steps: {}, ...extra };
  }

  async function makeDraft({ kind, patNum, who, doc, planNum }) {
    const bd = await breakdown(patNum);
    if (kind === CARD) {
      const { match } = compareCard(doc, bd.plans);
      const usable = match && match.planNum;
      return newDraft(CARD, patNum, who, {
        fields: doc,
        plan: { choice: usable ? 'existing' : 'new', planNum: usable ? match.planNum : null },
        coverage: {
          action: usable && match.patPlanNum ? 'update' : 'add', patPlanNum: usable ? match.patPlanNum : null,
          ordinal: usable ? match.ordinal : (bd.plans.length ? 2 : 1),
          relationship: usable && match.relationshipCode !== null ? match.relationshipCode : 0,
          subscriber: usable && match.subscriber && match.subscriber !== patNum ? match.subscriber : 'self',
          expect: usable ? coverageExpect(match) : null,
        },
      });
    }
    if (kind === BOOKLET) {
      const plan = bd.plans.find((p) => p.planNum && p.planNum === Number(planNum)) || bd.plans.find((p) => p.planNum) || null;
      const covcats = plan ? await od.covcats() : [];
      const differences = plan ? compareBooklet(doc, plan, covcats) : [];
      return newDraft(BOOKLET, patNum, who, {
        doc, planNum: plan ? plan.planNum : null, patPlanNum: plan ? plan.patPlanNum : null, carrier: plan ? plan.carrier : '', patientsOnPlan: plan ? plan.patientsOnPlan || 0 : 0,
        covcats, differences, selected: differences.filter((d) => d.change).map((d) => d.key), sharedOk: false,
        noPlan: !plan,
      });
    }
    return newDraft(EOB, patNum, who, { doc });
  }

  async function draftView(draft) {
    let current = { match: null, differences: [], plans: [] }; let candidates = null;
    if (draft.kind === CARD) {
      const bd = await breakdown(draft.patNum);
      current = { ...compareCard(draft.fields, bd.plans), plans: bd.plans };
      candidates = await od.findPlans({ carrier_name: draft.fields.carrier, group_num: draft.fields.groupNumber || undefined }).catch(() => null);
    }
    return { candidates, current, canWrite: od.canWrite(), writeNote: writeNote(draft.patNum) };
  }

  function applyEdits(draft, form) {
    if (draft.kind === CARD) {
      const f = draft.fields;
      for (const [k, max] of [['carrier', 100], ['memberId', 40], ['groupNumber', 40], ['groupName', 100], ['payerId', 20], ['phone', 30], ['subscriberName', 80], ['claimsAddress', 200]]) {
        if (form.has(k)) f[k] = String(form.get(k) || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, max);
      }
      const plan = form.get('plan');
      if (plan === 'new') draft.plan = { choice: 'new', planNum: null };
      else if (/^\d{1,9}$/.test(plan || '')) draft.plan = { choice: 'existing', planNum: Number(plan) };
      // "coverage", not "action": the buttons are named action (TDC-Insurance live test, 2026-12-02).
      const action = String(form.get('coverage') || '');
      const c = draft.coverage;
      if (action === 'add') { c.action = 'add'; c.patPlanNum = null; c.expect = null; }
      else if (/^update:\d{1,9}$/.test(action)) {
        const n = Number(action.slice(7));
        if (c.patPlanNum !== n) { c.expect = null; } // a different coverage: writer re-reads what to expect
        c.action = 'update'; c.patPlanNum = n;
      }
      if (['1', '2'].includes(form.get('ordinal'))) c.ordinal = Number(form.get('ordinal'));
      if (/^\d$/.test(form.get('relationship') || '')) c.relationship = Number(form.get('relationship'));
      const sub = String(form.get('subscriber') || '').trim();
      c.subscriber = /^\d{1,9}$/.test(sub) && Number(sub) !== draft.patNum ? Number(sub) : 'self';
    } else if (draft.kind === BOOKLET) {
      const keys = new Set((draft.differences || []).filter((d) => d.change).map((d) => d.key));
      draft.selected = form.getAll('sel').filter((k) => keys.has(k));
      draft.sharedOk = form.get('sharedOk') === '1';
    }
  }

  async function fillExpect(draft) {
    // For an update, Open Dental must still hold what the person saw: read it now if unknown.
    if (draft.kind !== CARD || draft.coverage.action !== 'update' || draft.coverage.expect) return;
    const bd = await breakdown(draft.patNum);
    const p = bd.plans.find((x) => x.patPlanNum === Number(draft.coverage.patPlanNum));
    if (!p) throw new ConfirmError('That coverage is no longer on this patient. Pick "Add this coverage" or check Open Dental.');
    draft.coverage.expect = coverageExpect(p);
  }

  function historyEntry(draft, result, who, extra = {}) {
    const changed = draft.kind === BOOKLET ? (draft.differences || []).filter((d) => d.change && draft.selected.includes(d.key)).map((d) => d.what)
      : draft.kind === CARD ? [draft.plan.choice === 'new' ? 'new plan' : 'existing plan', draft.coverage.action === 'update' ? 'coverage updated' : 'coverage added']
        : ['commlog'];
    return {
      at: new Date(now()).toISOString(), kind: draft.kind, patNum: draft.patNum,
      planNum: Number(draft.steps?.planNum || draft.plan?.planNum || draft.planNum) || null,
      result, by: { user: who.user, name: who.name }, changed,
      ...(Number.isFinite(draft.readSeconds) ? { readSeconds: draft.readSeconds } : {}), ...extra,
    };
  }

  async function runConfirm(res, who, draft) {
    writing.add(draft.id);
    const flashKey = `${who.user}:${draft.id}`;
    try {
      const save = async (d) => { store.saveDraft(d); };
      await fillExpect(draft);
      const result = await confirmDraft({ od, draft, who, policy: policy(), save, today: today() });
      store.deleteDraft(draft.id);
      store.addHistory(historyEntry(draft, 'written', who, { readBackOk: result.allOk }));
      tileCache.clear();
      const rid = crypto.randomBytes(9).toString('base64url');
      results.set(rid, { result, patNum: draft.patNum, user: who.user, at: now() });
      sweep();
      return redirect(res, `${who.base}/done/${rid}`);
    } catch (e) {
      store.saveDraft(draft); // keeps the steps already written, so they aren't written twice
      flashes.set(flashKey, e instanceof ConfirmError || e.code === 'no_write_tools' ? e.message
        : e.code === 'changed' ? 'Open Dental changed since this was read. Nothing more was written; reload and check again.'
          : e.status === 429 || /rate limit/i.test(e.message || '') ? 'Open Dental is busy (too many requests this minute). Wait a minute and press Confirm again; nothing is written twice.'
            : e.code === 'not_applied' ? `${e.message} Nothing more was written.`
              : e.code === 'too_many' ? `${e.message} Nothing was changed.`
              : `Open Dental said: ${e.message}`);
      log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'confirm-failed', user: who.user, code: e.code || e.name }));
      return redirect(res, `${who.base}/draft/${draft.id}`);
    } finally {
      writing.delete(draft.id);
    }
  }

  // ------------------------------------------------------------ routes
  async function handle(req, res, who) {
    const url = new URL(req.url, 'http://module.local');
    const p = url.pathname;
    const M = req.method;

    if (p === '/manifest.json' && M === 'GET') return json(res, 200, MANIFEST);
    if (STATIC[p] && M === 'GET') {
      const [file, type] = STATIC[p];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'max-age=300' });
      return res.end(fs.readFileSync(path.join(__dirname, '..', 'public', file)));
    }
    if (!hasRole(who, VIEW_ROLES)) {
      if (p.startsWith('/tiles/')) return json(res, 403, { error: 'not allowed' });
      return send(res, 403, pages.messagePage(who, pageOpts(who), { title: 'Not allowed', text: 'Insurance is for the front desk, admins, doctors, hygienists and the owner.' }));
    }
    if (p === '/tiles/verify' && M === 'GET') return json(res, 200, await verifyTile(officeFromHeaders(req)));

    if (p === '/settings') {
      if (!hasRole(who, SETTINGS_ROLES)) return send(res, 403, pages.messagePage(who, pageOpts(who), { title: 'Not allowed', text: 'Settings are for the owner and admins.' }));
      let saved = false; let claudeTest = null;
      if (M === 'POST') {
        const form = new URLSearchParams(await readBody(req, 16 * 1024));
        if (form.get('action') === 'test-claude') {
          try {
            const r = await readDocument({ claude, kind: CARD, model: store.getSettings().model, upload: { text: 'INVENTED TEST CARD. Example Dental PPO. Member ID TEST123. Group FAKE-1.' } });
            claudeTest = { ok: true, text: `Model ${store.getSettings().model || DEFAULT_MODEL}: read carrier "${r.carrier}", member ID "${r.memberId}".` };
          } catch (e) { claudeTest = { ok: false, text: e.message }; }
          return send(res, 200, pages.settingsPage(who, pageOpts(who), { settings: store.getSettings(), defaultModel: DEFAULT_MODEL, openDental: state.openDental, demoOnly, writePatNums, saved, keys: settings ? settings.describe() : [], canWrite: od.canWrite(), claudeTest }));
        }
        const model = String(form.get('model') || '').trim();
        if (model && !/^[a-z0-9][a-z0-9.\-_]{1,79}$/i.test(model)) return send(res, 400, pages.messagePage(who, pageOpts(who), { title: 'Not saved', text: 'That doesn\'t look like a Claude model name.' }));
        store.saveSettings({ model });
        saved = true;
      } else if (M !== 'GET') return send(res, 405, 'Method not allowed', 'text/plain');
      return send(res, 200, pages.settingsPage(who, pageOpts(who), { settings: store.getSettings(), defaultModel: DEFAULT_MODEL, openDental: state.openDental, demoOnly, writePatNums, saved, keys: settings ? settings.describe() : [], canWrite: od.canWrite() }));
    }

    if (p === '/history' && M === 'GET') {
      const all = hasRole(who, SETTINGS_ROLES) && url.searchParams.get('all') === '1';
      const entries = store.listHistory({ user: all ? null : who.user, limit: 200 });
      if (await ensureStage()) await warmNames(entries.map((e) => e.patNum)).catch(() => {});
      return send(res, 200, pages.historyPage(who, pageOpts(who), { entries, nameOf, all }));
    }

    // Everything below shows or changes patient information.
    if (!(await ensureStage())) return send(res, 503, pages.pausedPage(who, pageOpts(who), state.paused));

    if (p === '/' && M === 'GET') {
      const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
      const results2 = q ? await od.searchPatients(q) : null;
      const drafts = store.listDrafts().filter(() => canConfirm(who));
      await warmNames(drafts.map((d) => d.patNum)).catch(() => {});
      const verify = await withTimeout(toVerify(officeFromHeaders(req)), 4000).catch(() => null);
      return send(res, 200, pages.homePage(who, { current: '/', ...pageOpts(who) }, { search: q, results: results2, error: '', verify, drafts: drafts.map((d) => ({ ...d, name: nameOf(d.patNum) })) }));
    }

    let m;
    if ((m = p.match(/^\/patient\/(\d{1,9})(\/read|\/print|\/verify)?$/))) {
      const patNum = Number(m[1]);
      const patient = await od.getPatient(patNum).catch((e) => { if (e.status === 404 || e.code === 'not_found') return null; throw e; });
      if (!patient) return send(res, 404, pages.messagePage(who, pageOpts(who), { title: 'No such patient', text: `There is no patient #${patNum}.` }));
      const sub = m[2] || '';

      if (!sub && M === 'GET') {
        const bd = await breakdown(patNum);
        const drafts = canConfirm(who) ? store.listDrafts().filter((d) => d.patNum === patNum) : [];
        const notice = url.searchParams.get('discarded') ? 'Discarded. Nothing was written.' : '';
        return send(res, 200, pages.breakdownPage(who, pageOpts(who), { patient, bd, canConfirm: canConfirm(who), canWrite: od.canWrite(), drafts, notice, error: '' }));
      }
      if (sub === '/print' && M === 'GET') {
        return send(res, 200, pages.printPage(who, pageOpts(who), { patient, bd: await breakdown(patNum), today: today() }));
      }
      if (!canConfirm(who)) return send(res, 403, pages.messagePage(who, pageOpts(who), { title: 'Not allowed', text: 'Reading cards and documents is for the front desk, admins and the owner. Doctors and hygienists can view and print.' }));

      if (sub === '/read' && M === 'GET') {
        const kind = KINDS.includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : CARD;
        const bd = kind === BOOKLET ? await breakdown(patNum) : { plans: [] };
        return send(res, 200, pages.readPage(who, pageOpts(who), { patient, kind, plans: bd.plans.filter((x) => x.planNum), error: '' }));
      }
      if (sub === '/read' && M === 'POST') {
        // JSON from public/insurance.js: { kind, mediaType, base64 } or { kind, text }. Memory only:
        // the photo or document is sent to Claude and then forgotten; never stored or logged.
        let body;
        try { body = JSON.parse(await readBody(req, MAX_UPLOAD)); } catch (e) { if (e.status === 413) throw e; return json(res, 400, { error: 'That upload could not be read.' }); }
        const kind = KINDS.includes(body.kind) ? body.kind : null;
        if (!kind) return json(res, 400, { error: 'Unknown document type.' });
        const planNum = Number(body.planNum) || null;
        try {
          const started = Date.now(); const stats = {};
          const doc = await readDocument({ claude, kind, upload: { mediaType: String(body.mediaType || ''), base64: body.base64 ? String(body.base64) : '', text: body.text }, model: store.getSettings().model, stats });
          body = null;
          const readSeconds = Math.max(1, Math.round((Date.now() - started) / 1000));
          // Seconds and call count only: no patient, no document content (#12).
          log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'read', kind, seconds: readSeconds, calls: stats.calls }));
          const draft = { ...(await makeDraft({ kind, patNum, who, doc, planNum })), readSeconds };
          store.saveDraft(draft);
          const view = await draftView(draft);
          return json(res, 200, { url: `${who.base}/draft/${draft.id}`, html: pages.draftForm(who, draft, { ...view, canConfirm: true }) });
        } catch (e) {
          body = null;
          log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'read-failed', user: who.user, kind, code: e.code || e.name }));
          return json(res, 422, { error: e.message });
        }
      }
      if (sub === '/verify' && M === 'POST') {
        const form = new URLSearchParams(await readBody(req, 8 * 1024));
        // Check first; save nothing that can't be written (TDC-Insurance#6).
        const allowed = writeAllowed(policy(), patNum);
        const why = !allowed.ok ? allowed.why.replace(', so nothing was written', '. Nothing was written')
          : !od.canWrite() ? 'Saving to Open Dental isn\'t available yet. Nothing was written.' : '';
        if (why) {
          const bd0 = await breakdown(patNum);
          return send(res, 200, pages.breakdownPage(who, pageOpts(who), { patient, bd: bd0, canConfirm: true, canWrite: od.canWrite(), drafts: store.listDrafts().filter((d) => d.patNum === patNum), notice: '', error: why }));
        }
        const bd = await breakdown(patNum);
        const draft = newDraft(VERIFY, patNum, who, { note: String(form.get('note') || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 300), patPlanNums: bd.plans.map((p) => p.patPlanNum).filter(Boolean) });
        store.saveDraft(draft);
        return runConfirm(res, who, draft);
      }
      return send(res, 405, 'Method not allowed', 'text/plain');
    }

    if ((m = p.match(/^\/draft\/([A-Za-z0-9_-]{6,30})$/))) {
      if (!canConfirm(who)) return send(res, 403, pages.messagePage(who, pageOpts(who), { title: 'Not allowed', text: 'Drafts are for the front desk, admins and the owner.' }));
      const draft = store.getDraft(m[1]);
      if (!draft) return send(res, 404, pages.messagePage(who, pageOpts(who), { title: 'Draft not found', text: 'It may have been confirmed or discarded already. Check History.' }));
      const flashKey = `${who.user}:${draft.id}`;
      if (M === 'GET') {
        const patient = await od.getPatient(draft.patNum).catch(() => null);
        const flash = flashes.get(flashKey) || ''; flashes.delete(flashKey);
        return send(res, 200, pages.draftPage(who, pageOpts(who), { draft, patient, flash, ...(await draftView(draft)), canConfirm: true }));
      }
      if (M !== 'POST') return send(res, 405, 'Method not allowed', 'text/plain');
      const form = new URLSearchParams(await readBody(req, 64 * 1024));
      const action = String(form.get('action') || 'save');
      if (writing.has(draft.id)) { flashes.set(flashKey, 'This is being saved right now. Wait a moment.'); return redirect(res, `${who.base}/draft/${draft.id}`); }
      if (Number(form.get('version')) !== draft.version) {
        flashes.set(flashKey, 'Someone else changed this while you had it open. This is the newest version; check it and try again.');
        return redirect(res, `${who.base}/draft/${draft.id}`);
      }
      if (action === 'discard') {
        store.deleteDraft(draft.id);
        store.addHistory(historyEntry(draft, 'discarded', who));
        return redirect(res, `${who.base}/patient/${draft.patNum}?discarded=1`);
      }
      const started = draft.steps && Object.keys(draft.steps).length > 0;
      if (!started) applyEdits(draft, form); // once anything is written, the form can't change what's left
      draft.version += 1;
      store.saveDraft(draft);
      if (action !== 'confirm') return redirect(res, `${who.base}/draft/${draft.id}`);
      return runConfirm(res, who, draft);
    }

    if ((m = p.match(/^\/done\/([A-Za-z0-9_-]{6,30})$/)) && M === 'GET') {
      const r = results.get(m[1]);
      if (!r || r.user !== who.user) return send(res, 404, pages.messagePage(who, pageOpts(who), { title: 'Already closed', status: 'ok', text: 'This result is no longer shown here. Check History, or Open Dental.' }));
      const patient = await od.getPatient(r.patNum).catch(() => null);
      return send(res, 200, pages.donePage(who, pageOpts(who), { result: r.result, patient, patNum: r.patNum }));
    }

    return send(res, 404, pages.messagePage(who, pageOpts(who), { title: 'Not found', text: 'There is no page here.' }));
  }

  const server = http.createServer((req, res) => {
    const start = now();
    let user = '-';
    res.on('finish', () => {
      // CONTRACT §8: one line per request; no query string, no bodies, no names.
      log(JSON.stringify({ time: new Date(now()).toISOString(), user, method: req.method, path: req.url.split('?')[0], status: res.statusCode, ms: now() - start }));
    });
    if (req.method === 'GET' && req.url === '/health') return json(res, 200, { ok: true, version: VERSION, contract: 1 });
    const key = currentSecret();
    const who = key ? verifyTdcRequest(key, req) : null;
    if (!who) { req.resume(); return send(res, 401, 'Unauthorized', 'text/plain'); }
    user = who.user;
    const office = officeFromHeaders(req);
    if (office.tz && office.tz !== pages.getTimeZone() && pages.setTimeZone(office.tz)) process.env.TZ = office.tz;
    handle(req, res, who).catch((err) => {
      log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'error', user, path: req.url.split('?')[0], code: err.code || err.name, status: err.status || 500 }));
      if (res.headersSent) return res.destroy();
      if (err.status === 413) return send(res, 413, 'Too large', 'text/plain');
      const text = err.code === 'unreachable' ? 'Open Dental (the gateway) can\'t be reached right now. Try again in a minute.'
        : err.status === 429 || /rate limit/i.test(err.message || '') ? 'Open Dental is busy (too many requests this minute). Wait a minute and try again.'
          : `Something went wrong: ${err.message}`;
      return send(res, 502, pages.messagePage(who, pageOpts(who), { title: 'Couldn\'t load this page', text }));
    });
    return undefined;
  });
  server.requestTimeout = 180000; // Claude reading a long PDF can take a while

  let timer = null;
  return {
    server, state, checkStage,
    /** The Dashboard switched Open Dental (CONTRACT §8 recheck): forget everything, check again. */
    async recheck() {
      if (od.reset) od.reset();
      tileCache.clear();
      state.openDental = null;
      await checkStage();
    },
    start() { timer = setInterval(() => { checkStage(); sweep(); store.prune(); }, STAGE_EVERY_MS); timer.unref(); return checkStage(); },
    stop() { clearInterval(timer); clearTimeout(retryTimer); },
  };
}

module.exports = { createApp, MANIFEST, VIEW_ROLES, officeToday, nextClinicDay };
