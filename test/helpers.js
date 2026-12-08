'use strict';
// Test helpers: a fake Open Dental gateway, a stand-in for the Connector's insurance
// tools (exactly as asked in docs/connector-requests.md), and a fake Claude.
// No network. MADE-UP DATA ONLY: invented patients, carriers and card details.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tdcSignature } = require('../lib/tdc-verify');
const { createApp } = require('../lib/app');
const { createOd } = require('../lib/od');
const { createClaude } = require('../lib/claude');
const { createStore } = require('../lib/store');

const SECRET = 'ab'.repeat(32);
const GW_KEY = 'odg_test_insurance_key_9999';
const TODAY = '2026-11-16'; // a Monday

const jsonResponse = (status, body) => new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A made-up office. level "full" = the Connector's insurance reports exist; "basic" = only the old ones. */
function fakeGateway({ opendental = 'demo', level = 'full' } = {}) {
  const o = {
    health: { ok: true, version: 'test', opendental },
    level,
    down: false,
    calls: [],
    patients: [
      { PatNum: 101, LName: 'Applewood', FName: 'Dana', Preferred: '', Birthdate: '1980-01-02', PatStatus: 'Patient' },
      { PatNum: 102, LName: 'Applegate', FName: 'Sam', Preferred: 'Sammy', Birthdate: '1975-03-04', PatStatus: 'Patient' },
      { PatNum: 103, LName: 'Birchfield', FName: 'Lee', Preferred: '', Birthdate: '1991-07-08', PatStatus: 'Patient' },
      { PatNum: 8133, LName: 'Testpatient', FName: 'Rae', Preferred: '', Birthdate: '1990-05-06', PatStatus: 'Patient' },
    ],
    carriers: [
      { CarrierNum: 1, CarrierName: 'Example Dental PPO', ElectID: '99001', Phone: '800-555-0100', Address: 'PO Box 1', City: 'Sometown', State: 'OR', Zip: '97000' },
      { CarrierNum: 2, CarrierName: 'Sample Mutual Dental', ElectID: '99002', Phone: '800-555-0200', Address: '', City: '', State: '', Zip: '' },
    ],
    plans: [
      { PlanNum: 1, CarrierNum: 1, GroupName: 'Coastal Schools', GroupNum: 'FAKE-100', MonthRenew: 0, PlanType: '' },
      { PlanNum: 2, CarrierNum: 2, GroupName: 'Riverside Mill', GroupNum: 'FAKE-200', MonthRenew: 0, PlanType: '' },
    ],
    subs: [
      { InsSubNum: 11, PlanNum: 1, Subscriber: 101, SubscriberID: 'FAKE101', DateEffective: '2024-01-01' },
      { InsSubNum: 12, PlanNum: 1, Subscriber: 102, SubscriberID: 'FAKE102', DateEffective: '2024-01-01' },
      { InsSubNum: 13, PlanNum: 2, Subscriber: 8133, SubscriberID: 'FAKE8133', DateEffective: '2024-01-01' },
    ],
    patplans: [
      { PatPlanNum: 21, PatNum: 101, InsSubNum: 11, Ordinal: 1, Relationship: 0 },
      { PatPlanNum: 22, PatNum: 102, InsSubNum: 12, Ordinal: 1, Relationship: 0 },
      { PatPlanNum: 23, PatNum: 8133, InsSubNum: 13, Ordinal: 1, Relationship: 0 },
    ],
    covcats: [
      { CovCatNum: 1, Description: 'Diagnostic' }, { CovCatNum: 2, Description: 'X-Ray' }, { CovCatNum: 3, Description: 'Preventive' },
      { CovCatNum: 4, Description: 'Restorative' }, { CovCatNum: 5, Description: 'Endo' }, { CovCatNum: 6, Description: 'Perio' },
      { CovCatNum: 7, Description: 'Crowns' }, { CovCatNum: 8, Description: 'Oral Surgery' },
    ],
    benefits: [],
    used: { 11: 400, 12: 0, 13: 100 }, // by InsSubNum, this benefit year
    dedMet: { 11: 50, 12: 0, 13: 0 },
    planned: { 101: [{ ProcNum: 501, ProcCode: 'D2740', Descript: 'crown - porcelain/ceramic', ToothNum: '30', Surf: '', Fee: 1200, AptNum: 0 }, { ProcNum: 502, ProcCode: 'D1110', Descript: 'prophylaxis - adult', ToothNum: '', Surf: '', Fee: 100, AptNum: 0 }] },
    schedule: { '2026-11-17': [{ PatNum: 101, LName: 'Applewood', FName: 'Dana', Time: '08:00' }, { PatNum: 103, LName: 'Birchfield', FName: 'Lee', Time: '09:00' }] },
    commlogs: [],
    insverify: [], // Open Dental's Insurance Verification dates set by od_ins_mark_verified
    failNextWrite: null, // a tool name: that tool fails once (to test retries)
    writes: [], // every insurance write: { tool, args }
  };
  let nb = 1000;
  const bft = (b) => o.benefits.push({ BenefitNum: nb++, PlanNum: 0, PatPlanNum: 0, CovCatNum: 0, BenefitType: 5, Percent: -1, MonetaryAmt: -1, TimePeriod: 0, QuantityQualifier: 0, Quantity: 0, CodeNum: 0, CodeGroupNum: 0, CoverageLevel: 1, ProcCode: '', ...b });
  bft({ PlanNum: 1, MonetaryAmt: 1500, TimePeriod: 2 });
  bft({ PlanNum: 1, BenefitType: 2, MonetaryAmt: 50, TimePeriod: 2 });
  bft({ PlanNum: 1, BenefitType: 1, CovCatNum: 3, Percent: 100, CoverageLevel: 0 });
  bft({ PlanNum: 1, BenefitType: 1, CovCatNum: 4, Percent: 80, CoverageLevel: 0 });
  bft({ PlanNum: 1, BenefitType: 1, CovCatNum: 7, Percent: 50, CoverageLevel: 0 });
  bft({ PlanNum: 1, ProcCode: 'D0274', CodeNum: 274, Quantity: 1, QuantityQualifier: 1, TimePeriod: 2 });
  bft({ PlanNum: 2, MonetaryAmt: 1000, TimePeriod: 2 });

  const carrierOf = (plan) => o.carriers.find((c) => c.CarrierNum === plan.CarrierNum);
  const patientsOnPlan = (planNum) => new Set(o.patplans.filter((pp) => o.subs.find((s) => s.InsSubNum === pp.InsSubNum && s.PlanNum === planNum)).map((pp) => pp.PatNum)).size;
  const name = (n) => { const p = o.patients.find((x) => x.PatNum === n); return p ? `${p.LName}, ${p.FName}` : ''; };
  const annualMax = (planNum) => (o.benefits.find((b) => b.PlanNum === planNum && b.BenefitType === 5 && !b.CodeNum && !b.CovCatNum && b.MonetaryAmt > 0) || {}).MonetaryAmt ?? null;
  const dedInd = (planNum) => (o.benefits.find((b) => b.PlanNum === planNum && b.BenefitType === 2 && !b.CodeNum && !b.CovCatNum && b.CoverageLevel !== 2) || {}).MonetaryAmt ?? null;

  function coverageRows(patNum) {
    return o.patplans.filter((pp) => pp.PatNum === patNum).map((pp) => {
      const s = o.subs.find((x) => x.InsSubNum === pp.InsSubNum);
      const pl = o.plans.find((x) => x.PlanNum === s.PlanNum);
      const c = carrierOf(pl);
      return {
        PatPlanNum: pp.PatPlanNum, Ordinal: pp.Ordinal, Relationship: pp.Relationship, PatID: '',
        InsSubNum: s.InsSubNum, Subscriber: s.Subscriber, SubscriberName: name(s.Subscriber), SubscriberID: s.SubscriberID, DateEffective: s.DateEffective, DateTerm: '0001-01-01',
        PlanNum: pl.PlanNum, GroupName: pl.GroupName, GroupNum: pl.GroupNum, MonthRenew: pl.MonthRenew, PlanType: pl.PlanType, PlanNote: '',
        CarrierNum: c.CarrierNum, CarrierName: c.CarrierName, ElectID: c.ElectID, Phone: c.Phone, Address: c.Address, City: c.City, State: c.State, Zip: c.Zip,
        PatientsOnPlan: patientsOnPlan(pl.PlanNum), BenefitYearStart: '2026-01-01', AnnualMax: annualMax(pl.PlanNum), Used: o.used[s.InsSubNum] || 0,
        DeductibleInd: dedInd(pl.PlanNum), DeductibleMet: o.dedMet[s.InsSubNum] || 0,
      };
    });
  }

  function reportRows(name2, p) {
    switch (name2) {
      case 'insurance_coverage': return o.level === 'full' ? coverageRows(Number(p.patient)) : null;
      case 'insurance_benefits': {
        if (o.level !== 'full') return null;
        const plans = String(p.plans || '').split(',').map(Number);
        return o.benefits.filter((b) => plans.includes(b.PlanNum)).map((b) => ({ ...b, CovCatName: (o.covcats.find((c) => c.CovCatNum === b.CovCatNum) || {}).Description || '' }));
      }
      case 'insurance_verified': return o.level === 'full' ? [] : null;
      case 'insurance_remaining': return coverageRows(Number(p.patients)).filter((r) => r.Ordinal === 1).map((r) => ({ PatNum: Number(p.patients), LName: '', FName: '', Carrier: r.CarrierName, GroupName: r.GroupName, BenefitYearStart: r.BenefitYearStart, AnnualMax: r.AnnualMax, Used: r.Used, Remaining: r.AnnualMax === null ? null : r.AnnualMax - r.Used, IsEstimate: true, AsOf: TODAY }));
      case 'xray_history': return [{ PatNum: Number(p.patients), Category: 'BWX', LastDate: '2026-02-01', Limit: '1 per calendar year', NextCovered: '2027-01-01', CoveredNow: false, AsOf: TODAY }];
      case 'patient_treatment_plan': return o.planned[Number(p.patient)] || [];
      case 'daysheet': return o.schedule[p.date] || [];
      default: return null;
    }
  }

  async function fetchImpl(url, init = {}) {
    if (o.down) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const u = new URL(url);
    const method = init.method || 'GET';
    const q = Object.fromEntries(u.searchParams);
    const body = init.body ? JSON.parse(init.body) : {};
    o.calls.push({ method, path: u.pathname });
    if (u.pathname === '/health') return jsonResponse(200, o.health);
    if ((init.headers || {}).Authorization !== `Bearer ${GW_KEY}`) return jsonResponse(401, { error: { message: 'bad key' } });
    let m;
    if ((m = u.pathname.match(/^\/v1\/reports\/(\w+)$/))) {
      const rows = reportRows(m[1], body.params || {});
      return rows === null ? jsonResponse(404, { error: { message: `Unknown report ${m[1]}` } }) : jsonResponse(200, { rows, truncated: false });
    }
    const p = u.pathname.replace(/^\/v1\/od/, '');
    if (p === '/patients' && method === 'GET') {
      const l = String(q.LName || '').toLowerCase(); const f = String(q.FName || '').toLowerCase();
      return jsonResponse(200, o.patients.filter((x) => (!l || x.LName.toLowerCase().startsWith(l)) && (!f || x.FName.toLowerCase().startsWith(f))));
    }
    if ((m = p.match(/^\/patients\/(\d+)$/))) {
      const x = o.patients.find((r) => r.PatNum === Number(m[1]));
      return x ? jsonResponse(200, { ...x, SSN: '000-00-0000' }) : jsonResponse(404, { error: { message: 'Patient not found' } });
    }
    if (p === '/covcats') return jsonResponse(200, o.level === 'full' ? o.covcats : []);
    if (p === '/commlogs' && method === 'GET') return jsonResponse(200, o.commlogs.filter((c) => c.PatNum === Number(q.PatNum)));
    return jsonResponse(403, { error: { message: `Not allowed for this key: ${method} ${p}` } });
  }

  // ---- the Connector's insurance tools (core 0.31.0), as strict as the real ones:
  // unknown fields refused, the API's words for coded values, expect on every update.
  const W = require('../vendor/opendental-core/insurance-tools');
  const bad = (m) => Object.assign(new Error(`${m} Nothing was changed.`), { code: 'bad_input' });
  const only = (name, obj, keys) => { for (const k of Object.keys(obj || {})) if (!keys.includes(k)) throw bad(`${name} has an unknown field "${k}".`); return obj || {}; };
  const oneOf = (name, v, list) => { if (!list.includes(v)) throw bad(`${name} must be one of: ${list.join(', ')}.`); return list.indexOf(v); };
  const checkExpect = (expect, now) => { for (const [k, v] of Object.entries(expect)) if (String(v ?? '').toLowerCase() !== String(now[k] ?? '').toLowerCase()) throw Object.assign(new Error('Open Dental changed since you looked.'), { code: 'changed' }); };
  function buildInsuranceTools() {
    const tool = (n, keys, run) => ({ name: n, run: async (a) => {
      only('input', a, keys);
      if (o.failNextWrite === n) { o.failNextWrite = null; throw Object.assign(new Error('Fake failure for the test'), { status: 500 }); }
      if (o.savedButNotApplied === n) { o.savedButNotApplied = null; o.writes.push({ tool: n, args: JSON.parse(JSON.stringify(a)) }); await run(a); throw Object.assign(new Error('Open Dental accepted the change but the log doesn\'t show it.'), { code: 'not_applied' }); }
      if (n !== 'od_ins_find_plans') o.writes.push({ tool: n, args: JSON.parse(JSON.stringify(a)) });
      return { results: await run(a) };
    } });
    const pat = (n) => { if (!o.patients.some((p) => p.PatNum === Number(n))) throw Object.assign(new Error('Patient not found'), { code: 'not_found' }); };
    return [
      tool('od_ins_find_plans', ['carrier_name', 'group_num', 'elect_id'], (a) => o.plans.filter((pl) => {
        const c = carrierOf(pl);
        return (!a.carrier_name || c.CarrierName.toLowerCase().includes(String(a.carrier_name).toLowerCase().slice(0, 6))) && (!a.group_num || pl.GroupNum === a.group_num);
      }).map((pl) => ({ PlanNum: pl.PlanNum, CarrierNum: pl.CarrierNum, CarrierName: carrierOf(pl).CarrierName, GroupName: pl.GroupName, GroupNum: pl.GroupNum, ElectID: carrierOf(pl).ElectID, PatientsOnPlan: patientsOnPlan(pl.PlanNum) }))),
      tool('od_ins_create_plan', ['carrier_name', 'elect_id', 'phone', 'address', 'city', 'state', 'zip', 'group_name', 'group_num', 'month_renew', 'plan_type'], (a) => {
        let c = o.carriers.find((x) => x.CarrierName === a.carrier_name);
        if (c && a.group_num && o.plans.some((pl) => pl.CarrierNum === c.CarrierNum && pl.GroupNum === a.group_num)) throw Object.assign(new Error('That carrier already has a plan with that group number.'), { code: 'exists' });
        const createdCarrier = !c;
        if (!c) { c = { CarrierNum: o.carriers.length + 1, CarrierName: a.carrier_name, ElectID: a.elect_id || '', Phone: a.phone || '', Address: a.address || '', City: '', State: '', Zip: '' }; o.carriers.push(c); }
        const pl = { PlanNum: 100 + o.plans.length, CarrierNum: c.CarrierNum, GroupName: a.group_name || '', GroupNum: a.group_num || '', MonthRenew: 0, PlanType: '' };
        o.plans.push(pl);
        return { PlanNum: pl.PlanNum, CarrierNum: c.CarrierNum, createdCarrier };
      }),
      tool('od_ins_add_coverage', ['pat_num', 'plan_num', 'subscriber_pat_num', 'subscriber_id', 'relationship', 'ordinal', 'date_effective'], (a) => {
        pat(a.pat_num);
        const rel = oneOf('relationship', a.relationship, W.RELATIONSHIP);
        if (a.relationship === 'Self' && a.subscriber_pat_num !== a.pat_num) throw bad('relationship "Self" means the patient is the subscriber.');
        if (a.relationship !== 'Self' && a.subscriber_pat_num === a.pat_num) throw bad('the patient is the subscriber, so relationship must be "Self".');
        if (o.patplans.some((pp) => pp.PatNum === a.pat_num && pp.Ordinal === a.ordinal)) throw bad(`Patient ${a.pat_num} already has coverage as number ${a.ordinal}.`);
        let sub = o.subs.find((x) => x.PlanNum === a.plan_num && x.Subscriber === a.subscriber_pat_num && x.SubscriberID === a.subscriber_id);
        if (!sub) { sub = { InsSubNum: 200 + o.subs.length, PlanNum: a.plan_num, Subscriber: a.subscriber_pat_num, SubscriberID: a.subscriber_id, DateEffective: TODAY }; o.subs.push(sub); }
        if (o.patplans.some((pp) => pp.PatNum === a.pat_num && pp.InsSubNum === sub.InsSubNum)) throw Object.assign(new Error('The patient already has this coverage.'), { code: 'exists' });
        const pp = { PatPlanNum: 300 + o.patplans.length, PatNum: a.pat_num, InsSubNum: sub.InsSubNum, Ordinal: a.ordinal, Relationship: rel };
        o.patplans.push(pp);
        return { InsSubNum: sub.InsSubNum, PatPlanNum: pp.PatPlanNum, Ordinal: a.ordinal, Relationship: a.relationship };
      }),
      tool('od_ins_update_coverage', ['pat_num', 'pat_plan_num', 'changes', 'expect'], (a) => {
        pat(a.pat_num);
        const ch = only('changes', a.changes, ['subscriber_id', 'relationship', 'ordinal', 'date_effective', 'date_term']);
        if (!Object.keys(ch).length) throw bad('changes is empty.');
        for (const k of Object.keys(ch)) if (!a.expect || !(k in a.expect)) throw bad(`expect needs ${k}.`);
        const pp = o.patplans.find((x) => x.PatPlanNum === a.pat_plan_num && x.PatNum === a.pat_num);
        if (!pp) throw Object.assign(new Error('That coverage is not on this patient.'), { code: 'forbidden' });
        const s2 = o.subs.find((x) => x.InsSubNum === pp.InsSubNum);
        checkExpect(Object.fromEntries(Object.keys(ch).map((k) => [k, a.expect[k]])), { subscriber_id: s2.SubscriberID, relationship: W.RELATIONSHIP[pp.Relationship], ordinal: pp.Ordinal });
        if ('subscriber_id' in ch) s2.SubscriberID = ch.subscriber_id;
        if ('relationship' in ch) pp.Relationship = oneOf('relationship', ch.relationship, W.RELATIONSHIP);
        return { PatPlanNum: pp.PatPlanNum, InsSubNum: s2.InsSubNum, SubscriberID: s2.SubscriberID, Relationship: W.RELATIONSHIP[pp.Relationship] };
      }),
      tool('od_ins_update_plan', ['plan_num', 'changes', 'expect'], () => ({})),
      tool('od_ins_set_benefits', ['plan_num', 'changes'], (a) => {
        const KEYS = ['benefit_type', 'coverage_level', 'cov_cat_num', 'percent', 'monetary_amt', 'time_period', 'quantity_qualifier', 'quantity', 'proc_code', 'code_group_num'];
        const ENUM = { benefit_type: ['BenefitType', W.BENEFIT_TYPE], coverage_level: ['CoverageLevel', W.COVERAGE_LEVEL], time_period: ['TimePeriod', W.TIME_PERIOD], quantity_qualifier: ['QuantityQualifier', W.QUANTITY_QUALIFIER] };
        const NUM = { cov_cat_num: 'CovCatNum', percent: 'Percent', monetary_amt: 'MonetaryAmt', quantity: 'Quantity', code_group_num: 'CodeGroupNum' };
        const toRow = (set) => {
          const row = {};
          for (const [k, v] of Object.entries(set)) {
            if (ENUM[k]) row[ENUM[k][0]] = oneOf(k, v, ENUM[k][1]);
            else if (NUM[k]) { if (typeof v !== 'number') throw bad(`${k} must be a number.`); row[NUM[k]] = v; }
            else if (k === 'proc_code') { row.ProcCode = v; row.CodeNum = 1; }
          }
          return row;
        };
        // check everything first (like the real tool), then save
        const steps = a.changes.map((c, i) => {
          only(`changes[${i}]`, c, ['benefit_num', 'set', 'expect']);
          const set = only(`changes[${i}].set`, c.set, KEYS);
          const row = toRow(set);
          if (c.benefit_num === undefined) {
            if (!set.benefit_type || !set.coverage_level) throw bad('a new benefit needs benefit_type and coverage_level.');
            if (c.expect !== undefined) throw bad('expect is only for updates.');
            return { row };
          }
          const b = o.benefits.find((x) => x.BenefitNum === c.benefit_num && x.PlanNum === a.plan_num && !x.PatPlanNum);
          if (!b) throw Object.assign(new Error('No such plan-level benefit.'), { code: 'forbidden' });
          for (const k of Object.keys(set)) if (!c.expect || !(k in c.expect)) throw bad(`expect needs ${k}.`);
          const now = Object.fromEntries(Object.keys(set).map((k) => [k, ENUM[k] ? ENUM[k][1][b[ENUM[k][0]]] : k === 'proc_code' ? b.ProcCode : b[NUM[k]]]));
          checkExpect(c.expect, now);
          return { b, row };
        });
        for (const st of steps) { if (st.b) Object.assign(st.b, st.row); else bft({ PlanNum: a.plan_num, ...st.row }); }
        return { benefits: o.benefits.filter((b) => b.PlanNum === a.plan_num) };
      }),
      tool('od_ins_mark_verified', ['pat_num', 'pat_plan_num', 'kind', 'date'], (a) => {
        pat(a.pat_num);
        if (!o.patplans.some((pp) => pp.PatPlanNum === a.pat_plan_num && pp.PatNum === a.pat_num)) throw Object.assign(new Error('That coverage is not on this patient.'), { code: 'forbidden' });
        oneOf('kind', a.kind, ['enrollment', 'benefits']);
        o.insverify.push({ PatPlanNum: a.pat_plan_num, kind: a.kind, date: TODAY });
        return { PatPlanNum: a.pat_plan_num, kind: a.kind, DateLastVerified: TODAY };
      }),
      tool('od_add_commlog', ['pat_num', 'note', 'comm_type', 'mode'], (a) => {
        pat(a.pat_num);
        if (typeof a.note !== 'string' || !a.note.trim() || a.note.length > 2000) throw bad('note must be 1-2000 characters.');
        const c = { CommlogNum: 700 + o.commlogs.length, PatNum: a.pat_num, Note: a.note };
        o.commlogs.push(c);
        return { CommlogNum: c.CommlogNum };
      }),
    ];
  }

  return { o, fetch: fetchImpl, buildInsuranceTools };
}

/** A fake Claude: answers each record tool with what the test set. Remembers what it was sent. */
function fakeClaude(answers = {}) {
  const calls = [];
  async function fetchImpl(url, init) {
    const body = JSON.parse(init.body);
    calls.push(body);
    // Like Claude 5.5: a forced tool choice is refused (TDC-Office-Plan #252), and so are sampling settings with thinking.
    if (body.tool_choice && ['any', 'tool'].includes(body.tool_choice.type)) return jsonResponse(400, { type: 'error', error: { type: 'invalid_request_error', message: 'tool_choice "tool" is not supported with this model' } });
    const tool = body.tools[0].name;
    // textFirst: answer the first call in text only (no tool call), like a model that ignores the hint once.
    if (answers.textFirst && calls.length === 1) return jsonResponse(200, { content: [{ type: 'thinking', thinking: '…', signature: 'x' }, { type: 'text', text: 'Here is what I see.' }] });
    const input = answers[tool];
    if (input === undefined) return jsonResponse(500, { error: { type: 'api_error', message: 'no answer set' } });
    return jsonResponse(200, { content: [{ type: 'tool_use', id: 't1', name: tool, input }] });
  }
  return { calls, fetch: fetchImpl, answers };
}

function tmpDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'insurance-test-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

/** The module on a random port, wired to the fakes. */
async function startApp(t, { gateway = fakeGateway(), claude = fakeClaude(), writeTools = true, demoOnly = true, writePatNums = [8133], appOpts = {} } = {}) {
  const dir = tmpDir(t);
  const od = createOd({ url: 'http://127.0.0.1:8787', key: GW_KEY, fetch: gateway.fetch, buildInsuranceTools: writeTools ? gateway.buildInsuranceTools : null });
  const store = createStore({ dir });
  const logs = [];
  const app = createApp({ secret: SECRET, demoOnly, od, claude: createClaude({ apiKey: 'test-key', fetch: claude.fetch }), store, writePatNums, log: (l) => logs.push(l), today: () => TODAY, ...appOpts });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  await app.start();
  t.after(() => { app.stop(); app.server.close(); });
  const port = app.server.address().port;

  async function request(method, p, { user = 'jfront', name = 'Jo Front', roles = 'front', body, type, headers = {} } = {}) {
    const time = String(Date.now());
    const base = '/m/insurance';
    const h = { 'x-tdc-user': user, 'x-tdc-name': name, 'x-tdc-roles': roles, 'x-tdc-base': base, 'x-tdc-time': time, 'x-tdc-sig': tdcSignature(SECRET, time, method, p, user, roles, base), 'x-tdc-office': 'tz=America/Los_Angeles;days=1,2,3,4', ...headers };
    if (body !== undefined) h['content-type'] = type || (typeof body === 'string' ? 'application/x-www-form-urlencoded' : 'application/json');
    const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), redirect: 'manual' });
    return { status: res.status, text: await res.text(), location: res.headers.get('location') || '' };
  }
  const form = (obj) => new URLSearchParams(obj).toString();
  return { app, od, store, gateway, claude, logs, request, form, port, dir };
}

module.exports = { fakeGateway, fakeClaude, startApp, tmpDir, SECRET, GW_KEY, TODAY };
