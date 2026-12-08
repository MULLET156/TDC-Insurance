'use strict';
// The whole module with a fake gateway and a fake Claude. Invented data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, fakeGateway, fakeClaude } = require('./helpers');

const PHOTO = Buffer.from('not really a jpeg, invented test bytes').toString('base64');
const CARD_ANSWER = {
  carrier: 'Example Dental PPO', payer_id: '99001', group_number: 'FAKE-100', group_name: 'Coastal Schools', member_id: 'NEW555',
  subscriber_name: 'DANA APPLEWOOD', plan_type: 'PPO', phone: '800-555-0100', claims_address: 'PO Box 1', unclear: ['member id'], is_dental: true,
};
const BOOKLET_ANSWER = {
  carrier: 'Example Dental PPO', benefit_year: 'calendar', annual_max: 2000, deductible_individual: 50, deductible_family: null,
  coverage: [{ category: 'preventive', percent: 100 }, { category: 'restorative', percent: 80 }, { category: 'crowns', percent: 60 }, { category: 'endo', percent: 80 }],
  frequencies: [{ item: 'bitewings', count: 1, per: '12_months', text: 'Bitewings once in any 12 months' }, { item: 'pano', count: 1, per: 'n_years', n: 5, text: 'Panoramic once every 5 years' }],
  waiting_periods: [{ category: 'crowns', months: 12 }], missing_tooth_clause: true, downgrades: 'Posterior composites paid as amalgam',
  plain_summary: ['Your plan pays up to $2,000 a year.', 'Cleanings are covered in full.'],
};
const EOB_ANSWER = {
  carrier: 'Example Dental PPO', claim_number: 'C-1', lines: [{ date: '2026-11-01', code: 'D2740', tooth: '30', billed: 1200, allowed: 1000, paid: 500, patient_owes: 500, reason_codes: ['45'] }],
  total_paid: 500, total_patient_owes: 500, reasons: [{ code: '45', plain: 'The fee is above what the plan allows; the office writes off the difference.' }], plain_summary: ['Insurance paid half the crown.'],
};

const draftIdFrom = (url) => url.split('/').pop();

test('health, signature, manifest', async (t) => {
  const a = await startApp(t);
  const h = await fetch(`http://127.0.0.1:${a.port}/health`).then((r) => r.json());
  assert.deepEqual({ ok: h.ok, contract: h.contract }, { ok: true, contract: 1 });
  const unsigned = await fetch(`http://127.0.0.1:${a.port}/`);
  assert.equal(unsigned.status, 401);
  const m = JSON.parse((await a.request('GET', '/manifest.json', { user: 'dashboard', roles: 'system' })).text);
  assert.equal(m.id, 'insurance');
  assert.equal(m.opendental, 'write');
  assert.deepEqual(m.uses, ['ai']);
  assert.equal(m.contract, 1);
  assert.ok(m.tiles.some((x) => x.id === 'verify'));
  assert.ok(!m.roles.includes('assistant'));
});

test('roles: assistants are kept out; doctors view and print but cannot read cards', async (t) => {
  const a = await startApp(t);
  assert.equal((await a.request('GET', '/patient/101', { roles: 'assistant' })).status, 403);
  assert.equal((await a.request('GET', '/patient/101', { roles: 'doctor' })).status, 200);
  assert.equal((await a.request('GET', '/patient/101/print', { roles: 'hygienist' })).status, 200);
  assert.equal((await a.request('GET', '/patient/101/read?kind=card', { roles: 'doctor' })).status, 403);
  assert.equal((await a.request('POST', '/patient/101/read', { roles: 'doctor', body: { kind: 'card', mediaType: 'image/jpeg', base64: PHOTO } })).status, 403);
  assert.equal((await a.request('GET', '/settings', { roles: 'front' })).status, 403);
  assert.equal((await a.request('GET', '/settings', { roles: 'admin' })).status, 200);
});

test('breakdown (full reports): maximum, deductible, coverage, limits, estimate for planned work', async (t) => {
  const a = await startApp(t);
  const r = await a.request('GET', '/patient/101', { roles: 'doctor' });
  assert.equal(r.status, 200);
  assert.match(r.text, /Example Dental PPO/);
  // Benefits left, shared design: $1,100 of $1,500 (1500 max − 400 used), green (at or above $500).
  assert.match(r.text, /class="tdc-benefits" data-status="ok"[\s\S]*?\$1,100<\/span> of \$1,500 left/);
  assert.match(r.text, /--tdc-pct:73\.3%/);
  assert.match(r.text, /not a live check with the insurer/);
  assert.match(r.text, /\$50\.00 of \$50\.00/); // deductible met
  assert.match(r.text, /Crowns<\/th><td class="ins-mono">50%/);
  assert.match(r.text, /used by 2 patients/);
  // Crown: 50% of 1200 = 600 insurance, 600 patient. Prophy: 100% preventive.
  assert.match(r.text, /D2740[\s\S]*?\$600\.00[\s\S]*?\$600\.00/);
});

test('breakdown (only the old reports): partial, says so, no crash', async (t) => {
  const a = await startApp(t, { gateway: fakeGateway({ level: 'basic' }) });
  const r = await a.request('GET', '/patient/101', { roles: 'front' });
  assert.equal(r.status, 200);
  assert.match(r.text, /Partial breakdown/);
  assert.match(r.text, /\$1,100<\/span> of \$1,500 left/);
  assert.match(r.text, /not known/); // no coverage % yet
});

test('patient sheet: one page, ends with the exact notice, nothing stored', async (t) => {
  const a = await startApp(t);
  const r = await a.request('GET', '/patient/101/print', { roles: 'doctor' });
  assert.equal(r.status, 200);
  assert.ok(r.text.includes('This sheet is for reference only. It is an estimate based on the information we have, not a guarantee of payment. Please contact your insurance company to confirm your benefits.'));
  assert.match(r.text, /\/shared\/logo-horizontal\.png/);
  assert.deepEqual(fs.readdirSync(a.dir).filter((f) => !f.endsWith('.json')), []);
});

test('card: read → check → Confirm updates the existing coverage, writes a commlog, reads back; photo never stored', async (t) => {
  const claude = fakeClaude({ record_card: CARD_ANSWER });
  const a = await startApp(t, { claude });
  const r = await a.request('POST', '/patient/101/read', { body: { kind: 'card', mediaType: 'image/jpeg', base64: PHOTO } });
  assert.equal(r.status, 200, r.text);
  const { url, html } = JSON.parse(r.text);
  assert.match(html, /NEW555/);
  assert.match(html, /Different/); // member ID differs from FAKE101
  // Claude got the photo, and NO Open Dental tools: just the record tool.
  assert.equal(claude.calls.length, 1);
  assert.deepEqual(claude.calls[0].tools.map((x) => x.name), ['record_card']);
  assert.equal(claude.calls[0].messages[0].content[0].type, 'image');
  // The photo is nowhere on disk and not in the logs.
  const disk = fs.readdirSync(a.dir).map((f) => fs.readFileSync(path.join(a.dir, f), 'utf8')).join('\n');
  assert.ok(!disk.includes(PHOTO));
  assert.ok(!a.logs.join('\n').includes(PHOTO));

  const id = draftIdFrom(url);
  const draft = a.store.getDraft(id);
  assert.equal(draft.coverage.action, 'update');
  assert.equal(draft.plan.choice, 'existing');
  // Real Open Dental and patient 101: refused (writes go to 8133 only).
  a.app.state.openDental = 'real';
  let c = await a.request('POST', `/draft/${id}`, { body: a.form({ version: draft.version, action: 'confirm', plan: '1' }) });
  assert.equal(c.status, 303);
  assert.equal(a.gateway.o.writes.length, 0);
  assert.match((await a.request('GET', `/draft/${id}`)).text, /test patient/);
  // Demo: allowed.
  a.app.state.openDental = 'demo';
  const v = a.store.getDraft(id).version;
  c = await a.request('POST', `/draft/${id}`, { body: a.form({ version: v, action: 'confirm', plan: '1', ordinal: '1', relationship: '0', subscriber: '', memberId: 'NEW555', carrier: 'Example Dental PPO', groupNumber: 'FAKE-100' }) });
  assert.equal(c.status, 303);
  assert.match(c.location, /\/done\//);
  assert.deepEqual(a.gateway.o.writes.map((w) => w.tool), ['od_ins_update_coverage', 'od_add_commlog', 'od_ins_mark_verified']);
  assert.deepEqual(a.gateway.o.insverify.map((v) => [v.PatPlanNum, v.kind]), [[21, 'enrollment']]);
  // Only what changed, with what Open Dental showed for it (opendental-claude#56).
  assert.deepEqual(a.gateway.o.writes[0].args.changes, { subscriber_id: 'NEW555' });
  assert.deepEqual(a.gateway.o.writes[0].args.expect, { subscriber_id: 'FAKE101' });
  assert.equal(a.gateway.o.subs.find((s) => s.InsSubNum === 11).SubscriberID, 'NEW555');
  const done = await a.request('GET', c.location.replace('/m/insurance', ''));
  assert.match(done.text, /Saved and checked/);
  assert.equal(a.store.getDraft(id), null);
  // History: who and what, no member ID, no names.
  const hist = fs.readFileSync(path.join(a.dir, 'history.json'), 'utf8');
  assert.ok(!hist.includes('NEW555') && !hist.includes('Applewood'));
  assert.match(hist, /"result": "written"/);
});

test('card for a patient with no insurance: new plan + add coverage; a retry never writes twice', async (t) => {
  const claude = fakeClaude({ record_card: { ...CARD_ANSWER, carrier: 'Brand New Dental', group_number: 'NEW-1', payer_id: '11111' } });
  const g = fakeGateway();
  const a = await startApp(t, { claude, gateway: g });
  const r = await a.request('POST', '/patient/103/read', { body: { kind: 'card', mediaType: 'image/png', base64: PHOTO } });
  const id = draftIdFrom(JSON.parse(r.text).url);
  let d = a.store.getDraft(id);
  assert.equal(d.plan.choice, 'new');
  assert.equal(d.coverage.action, 'add');
  g.o.failNextWrite = 'od_add_commlog'; // fails after the plan and coverage were written
  let c = await a.request('POST', `/draft/${id}`, { body: a.form({ version: d.version, action: 'confirm', plan: 'new', coverage: 'add', ordinal: '1', relationship: '0' }) });
  assert.match(c.location, /\/draft\//);
  assert.deepEqual(g.o.writes.map((w) => w.tool), ['od_ins_create_plan', 'od_ins_add_coverage']);
  assert.equal(g.o.writes[1].args.relationship, 'Self');
  d = a.store.getDraft(id);
  assert.ok(d.steps.planNum && d.steps.coverage);
  c = await a.request('POST', `/draft/${id}`, { body: a.form({ version: d.version, action: 'confirm' }) });
  assert.match(c.location, /\/done\//);
  assert.deepEqual(g.o.writes.map((w) => w.tool), ['od_ins_create_plan', 'od_ins_add_coverage', 'od_add_commlog', 'od_ins_mark_verified']);
  assert.equal(g.o.patplans.filter((pp) => pp.PatNum === 103).length, 1);
});

test('booklet: differences flagged, shared plan needs a tick, Confirm updates only ticked lines and reads back', async (t) => {
  const claude = fakeClaude({ record_benefits: BOOKLET_ANSWER });
  const g = fakeGateway();
  const a = await startApp(t, { claude, gateway: g });
  const r = await a.request('POST', '/patient/101/read', { body: { kind: 'booklet', text: 'Invented plan summary text.' } });
  assert.equal(r.status, 200, r.text);
  const { url, html } = JSON.parse(r.text);
  assert.match(html, /used by 2 patients/);
  assert.match(html, /Annual maximum/);
  assert.match(html, /\$1,500/); // before
  assert.match(html, /\$2,000/); // after
  const id = draftIdFrom(url);
  const d = a.store.getDraft(id);
  const keys = d.differences.filter((x) => x.change).map((x) => x.key).sort();
  assert.deepEqual(keys, ['annualMax', 'cov:crowns', 'cov:endo', 'freq:D0274', 'freq:D0330']);
  assert.ok(d.differences.find((x) => x.key === 'deductible').same);
  // Without the "all 2 patients" tick: refused, nothing written.
  let c = await a.request('POST', `/draft/${id}`, { body: `version=${d.version}&action=confirm&sel=annualMax&sel=cov%3Acrowns` });
  assert.equal(g.o.writes.length, 0);
  assert.match((await a.request('GET', `/draft/${id}`)).text, /used by 2 patients/);
  const v = a.store.getDraft(id).version;
  c = await a.request('POST', `/draft/${id}`, { body: `version=${v}&action=confirm&sel=annualMax&sel=cov%3Acrowns&sharedOk=1` });
  assert.match(c.location, /\/done\//);
  assert.deepEqual(g.o.writes.map((w) => w.tool), ['od_ins_set_benefits', 'od_add_commlog', 'od_ins_mark_verified']);
  assert.equal(g.o.writes[0].args.changes.length, 2); // one call for the plan
  assert.deepEqual(g.o.insverify.map((v) => [v.PatPlanNum, v.kind]), [[21, 'benefits']]);
  assert.deepEqual(g.o.writes[0].args.changes[0], { benefit_num: 1000, set: { monetary_amt: 2000 }, expect: { monetary_amt: 1500 } });
  assert.equal(g.o.benefits.find((b) => b.PlanNum === 1 && b.BenefitType === 1 && b.CovCatNum === 7).Percent, 60);
  assert.match(g.o.commlogs[0].Note, /^Benefits verified 11\/16\/2026 by Jo Front/);
  assert.match(g.o.commlogs[0].Note, /Waiting period: Crowns: 12 months/);
  const done = await a.request('GET', c.location.replace('/m/insurance', ''));
  assert.match(done.text, /Saved and checked/);
});

test('booklet: Open Dental changed in between → refused, nothing more written', async (t) => {
  const claude = fakeClaude({ record_benefits: BOOKLET_ANSWER });
  const g = fakeGateway();
  const a = await startApp(t, { claude, gateway: g });
  const { url } = JSON.parse((await a.request('POST', '/patient/8133/read', { body: { kind: 'booklet', text: 'Invented.' } })).text);
  const id = draftIdFrom(url);
  g.o.benefits.find((b) => b.PlanNum === 2 && b.MonetaryAmt === 1000).MonetaryAmt = 1250; // someone edited it in Open Dental
  const d = a.store.getDraft(id);
  const c = await a.request('POST', `/draft/${id}`, { body: `version=${d.version}&action=confirm&sel=annualMax` });
  assert.match(c.location, /\/draft\//);
  assert.equal(g.o.commlogs.length, 0);
  assert.match((await a.request('GET', `/draft/${id}`)).text, /changed since this was read/);
});

test('EOB: plain-language summary, Confirm adds one commlog', async (t) => {
  const claude = fakeClaude({ record_eob: EOB_ANSWER });
  const g = fakeGateway();
  const a = await startApp(t, { claude, gateway: g });
  const fileB64 = Buffer.from('%PDF-1.4 invented').toString('base64');
  const r = await a.request('POST', '/patient/101/read', { body: { kind: 'eob', mediaType: 'application/pdf', base64: fileB64 } });
  const { url, html } = JSON.parse(r.text);
  assert.match(html, /writes off the difference/);
  assert.equal(claude.calls[0].messages[0].content[0].type, 'document');
  const id = draftIdFrom(url);
  const c = await a.request('POST', `/draft/${id}`, { body: `version=${a.store.getDraft(id).version}&action=confirm` });
  assert.match(c.location, /\/done\//);
  assert.equal(g.o.commlogs.length, 1);
  assert.match(g.o.commlogs[0].Note, /Insurance paid \$500\.00; patient owes \$500\.00/);
});

test('no Connector write tools yet: Confirm explains and writes nothing', async (t) => {
  const claude = fakeClaude({ record_eob: EOB_ANSWER });
  const g = fakeGateway();
  const a = await startApp(t, { claude, gateway: g, writeTools: false });
  const { url, html } = JSON.parse((await a.request('POST', '/patient/101/read', { body: { kind: 'eob', text: 'Invented EOB' } })).text);
  assert.match(html, /Saving waits for the Connector/);
  const id = draftIdFrom(url);
  const c = await a.request('POST', `/draft/${id}`, { body: `version=${a.store.getDraft(id).version}&action=confirm` });
  assert.match(c.location, /\/draft\//);
  assert.equal(g.o.commlogs.length, 0);
  assert.match((await a.request('GET', `/draft/${id}`)).text, /waits for the Connector/);
});

test('Mark benefits verified: commlog, and the tile stops listing the patient', async (t) => {
  const g = fakeGateway();
  const a = await startApp(t, { gateway: g });
  let tile = JSON.parse((await a.request('GET', '/tiles/verify')).text);
  assert.equal(tile.title, 'Insurance to verify');
  assert.equal(tile.status, 'warn');
  assert.equal(tile.value, '2 to check'); // Tue Nov 17: 101 and 103
  const c = await a.request('POST', '/patient/101/verify', { body: a.form({ note: 'Spoke to the plan' }) });
  assert.match(c.location, /\/done\//);
  assert.match(g.o.commlogs[0].Note, /^Benefits verified 11\/16\/2026 by Jo Front \(TDC Insurance\): Spoke to the plan/);
  tile = JSON.parse((await a.request('GET', '/tiles/verify')).text);
  assert.equal(tile.value, '1 to check');
  assert.ok(tile.items.every((i) => !/phone|\d{3}-\d{4}/.test(i.text)));
});

test('a stale form (someone else saved) is refused', async (t) => {
  const claude = fakeClaude({ record_eob: EOB_ANSWER });
  const a = await startApp(t, { claude });
  const { url } = JSON.parse((await a.request('POST', '/patient/101/read', { body: { kind: 'eob', text: 'x' } })).text);
  const id = draftIdFrom(url);
  const c = await a.request('POST', `/draft/${id}`, { body: 'version=999&action=confirm' });
  assert.match(c.location, /\/draft\//);
  assert.equal(a.gateway.o.commlogs.length, 0);
});

test('TDC_DEMO_ONLY and a real gateway: patient pages pause; logs hold no names or bodies', async (t) => {
  const a = await startApp(t, { gateway: fakeGateway({ opendental: 'real' }), demoOnly: true });
  const r = await a.request('GET', '/patient/101');
  assert.equal(r.status, 503);
  assert.match(r.text, /real Open Dental/);
  const all = a.logs.join('\n');
  assert.ok(!all.includes('Applewood'));
  assert.ok(!all.includes('q='));
});

test('uploads are checked before anything goes to Claude', async (t) => {
  const claude = fakeClaude({ record_card: CARD_ANSWER });
  const a = await startApp(t, { claude });
  const bad = await a.request('POST', '/patient/101/read', { body: { kind: 'card', mediaType: 'application/zip', base64: PHOTO } });
  assert.equal(bad.status, 422);
  const empty = await a.request('POST', '/patient/101/read', { body: { kind: 'card' } });
  assert.equal(empty.status, 422);
  assert.equal(claude.calls.length, 0);
});

test('Mark benefits verified also sets Open Dental\'s verification date; without that tool, the commlog alone', async (t) => {
  const g = fakeGateway();
  const a = await startApp(t, { gateway: g });
  await a.request('POST', '/patient/101/verify', { body: a.form({ note: '' }) });
  assert.deepEqual(g.o.insverify.map((v) => [v.PatPlanNum, v.kind]), [[21, 'benefits']]);

  const g2 = fakeGateway();
  const without = () => g2.buildInsuranceTools().filter((x) => x.name !== 'od_ins_mark_verified');
  const a2 = await startApp(t, { gateway: { ...g2, buildInsuranceTools: without } });
  const c = await a2.request('POST', '/patient/101/verify', { body: a2.form({ note: '' }) });
  assert.match(c.location, /\/done\//);
  assert.equal(g2.o.commlogs.length, 1);
  assert.equal(g2.o.insverify.length, 0);
});

test('frequency rules are compared by what they mean, not how Open Dental stores them', () => {
  const { freqMeaning, compareBooklet } = require('../lib/compare');
  assert.equal(freqMeaning({ Quantity: 12, QuantityQualifier: 5, TimePeriod: 0 }), freqMeaning({ Quantity: 1, QuantityQualifier: 1, TimePeriod: 5 }));
  assert.equal(freqMeaning({ Quantity: 5, QuantityQualifier: 4 }), freqMeaning({ Quantity: 60, QuantityQualifier: 5 }));
  assert.notEqual(freqMeaning({ Quantity: 1, QuantityQualifier: 1, TimePeriod: 2 }), freqMeaning({ Quantity: 1, QuantityQualifier: 1, TimePeriod: 5 }));
  const plan = { benefits: [{ BenefitNum: 1, PlanNum: 1, PatPlanNum: 0, BenefitType: 5, ProcCode: 'D0274', Quantity: 12, QuantityQualifier: 5, TimePeriod: 0 }] };
  const doc = { annualMax: null, deductibleIndividual: null, deductibleFamily: null, coverage: [], waitingPeriods: [], missingToothClause: null, downgrades: '', benefitYear: 'calendar',
    frequencies: [{ item: 'bitewings', code: 'D0274', count: 1, per: '12_months', n: null, text: 'once in 12 months' }] };
  const d = compareBooklet(doc, plan, []);
  assert.equal(d.length, 1);
  assert.equal(d[0].same, true);
  assert.equal(d[0].change, null);
});

test('booklet: new rows are added with the API\'s words (frequency and coverage)', async (t) => {
  const claude = fakeClaude({ record_benefits: BOOKLET_ANSWER });
  const g = fakeGateway();
  const a = await startApp(t, { claude, gateway: g });
  const { url } = JSON.parse((await a.request('POST', '/patient/8133/read', { body: { kind: 'booklet', text: 'Invented.' } })).text);
  const id = draftIdFrom(url);
  const d = a.store.getDraft(id);
  const pano = d.differences.find((x) => x.key === 'freq:D0330').change;
  assert.deepEqual(pano, { set: { benefit_type: 'Limitations', proc_code: 'D0330', coverage_level: 'None', quantity: 5, quantity_qualifier: 'Years', time_period: 'None' } });
  const crowns = d.differences.find((x) => x.key === 'cov:crowns').change;
  assert.deepEqual(crowns, { set: { benefit_type: 'CoInsurance', cov_cat_num: 7, percent: 60, time_period: 'None', coverage_level: 'None' } });
  const c = await a.request('POST', `/draft/${id}`, { body: `version=${d.version}&action=confirm&sel=freq%3AD0330&sel=cov%3Acrowns&sel=annualMax` });
  assert.match(c.location, /\/done\//);
  const done = await a.request('GET', c.location.replace('/m/insurance', ''));
  assert.match(done.text, /Saved and checked/);
});

test('card: "Self" with someone else as subscriber is caught before anything is written', async (t) => {
  const claude = fakeClaude({ record_card: { ...CARD_ANSWER, carrier: 'Brand New Dental', group_number: 'NEW-2' } });
  const g = fakeGateway();
  const a = await startApp(t, { claude, gateway: g });
  const { url } = JSON.parse((await a.request('POST', '/patient/103/read', { body: { kind: 'card', mediaType: 'image/png', base64: PHOTO } })).text);
  const id = draftIdFrom(url);
  const d = a.store.getDraft(id);
  await a.request('POST', `/draft/${id}`, { body: a.form({ version: d.version, action: 'confirm', plan: 'new', ordinal: '1', relationship: '0', subscriber: '101' }) });
  assert.equal(g.o.writes.length, 0); // refused before anything was written
  assert.match((await a.request('GET', `/draft/${id}`)).text, /&quot;Self&quot; means the patient is the subscriber|"Self" means the patient is the subscriber/);
});

test('booklet: a retry after a failure writes nothing twice', async (t) => {
  const claude = fakeClaude({ record_benefits: BOOKLET_ANSWER });
  const g = fakeGateway();
  const a = await startApp(t, { claude, gateway: g });
  const { url } = JSON.parse((await a.request('POST', '/patient/8133/read', { body: { kind: 'booklet', text: 'Invented.' } })).text);
  const id = draftIdFrom(url);
  g.o.failNextWrite = 'od_add_commlog'; // benefits saved, then the commlog fails
  let d = a.store.getDraft(id);
  let c = await a.request('POST', `/draft/${id}`, { body: `version=${d.version}&action=confirm&sel=annualMax&sel=freq%3AD0330` });
  assert.match(c.location, /\/draft\//);
  assert.equal(g.o.writes.filter((w) => w.tool === 'od_ins_set_benefits').length, 1);
  const rows = g.o.benefits.length;
  d = a.store.getDraft(id);
  c = await a.request('POST', `/draft/${id}`, { body: `version=${d.version}&action=confirm` });
  assert.match(c.location, /\/done\//);
  assert.equal(g.o.writes.filter((w) => w.tool === 'od_ins_set_benefits').length, 1); // not sent again
  assert.equal(g.o.benefits.length, rows); // the new pano row wasn't added twice
  assert.equal(g.o.commlogs.length, 1);
});

test('benefits left: amber below the low line, alert chip without a maximum', () => {
  const { benefitsLeft } = require('../lib/pages');
  assert.match(benefitsLeft({ annualMax: 1500, used: 1455, remaining: 45, carrier: 'Example' }), /data-status="warn"[\s\S]*\$45<\/span> of \$1,500 left/);
  assert.match(benefitsLeft({ annualMax: 1500, used: 0, remaining: 1500 }), /data-status="ok"/);
  assert.match(benefitsLeft({ annualMax: null }), /tdc-chip" data-status="alert">No ins max on file/);
  process.env.INSURANCE_LOW = '50';
  assert.match(benefitsLeft({ annualMax: 1500, remaining: 45 }), /data-status="warn"/);
  assert.match(benefitsLeft({ annualMax: 1500, remaining: 60 }), /data-status="ok"/);
  delete process.env.INSURANCE_LOW;
});

test('Claude 5.5: no forced tool choice; a text-only answer gets one reminder, then works', async (t) => {
  const claude = fakeClaude({ record_card: CARD_ANSWER, textFirst: true });
  const a = await startApp(t, { claude });
  const r = await a.request('POST', '/patient/101/read', { body: { kind: 'card', mediaType: 'image/jpeg', base64: PHOTO } });
  assert.equal(r.status, 200, r.text);
  assert.equal(claude.calls.length, 2);
  assert.deepEqual(claude.calls[0].tool_choice, { type: 'auto' });
  assert.ok(claude.calls[0].max_tokens >= 16000);
  // The reminder sends the first answer back unchanged (thinking included).
  assert.equal(claude.calls[1].messages[1].role, 'assistant');
  assert.equal(claude.calls[1].messages[1].content[0].type, 'thinking');
  assert.match(claude.calls[1].messages[2].content, /Call record_card/);
});

test('Claude never calls the tool: a plain error, nothing kept', async (t) => {
  const claude = fakeClaude({});
  claude.answers.textFirst = true;
  const a = await startApp(t, { claude });
  const r = await a.request('POST', '/patient/101/read', { body: { kind: 'eob', text: 'Invented' } });
  assert.equal(r.status, 422);
  assert.match(JSON.parse(r.text).error, /Claude/);
  assert.equal(a.store.listDrafts().length, 0);
});

test('recheck file (CONTRACT §8): clears what was remembered, checks demo/real again, deletes the file', async (t) => {
  const { watchRecheck } = require('../lib/recheck');
  const g = fakeGateway();
  const a = await startApp(t, { gateway: g });
  assert.equal(a.app.state.openDental, 'demo');
  const file = path.join(a.dir, 'recheck');
  fs.writeFileSync(file, '');
  g.o.health.opendental = 'real'; // the Dashboard switched the gateway to the real Open Dental
  const w = watchRecheck({ file, onRecheck: () => a.app.recheck() });
  assert.equal(await w.tick(), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(a.app.state.openDental, null); // TDC_DEMO_ONLY: real → paused
  assert.match(a.app.state.paused, /real Open Dental/);
  assert.equal(await w.tick(), false); // nothing to do without the file
});

test('commlog saved but not confirmed (opendental-claude#71): Confirm again finds it, no duplicate', async (t) => {
  const claude = fakeClaude({ record_eob: EOB_ANSWER });
  const g = fakeGateway();
  const a = await startApp(t, { claude, gateway: g });
  const { url } = JSON.parse((await a.request('POST', '/patient/101/read', { body: { kind: 'eob', text: 'Invented' } })).text);
  const id = draftIdFrom(url);
  g.o.savedButNotApplied = 'od_add_commlog';
  let c = await a.request('POST', `/draft/${id}`, { body: `version=${a.store.getDraft(id).version}&action=confirm` });
  assert.match(c.location, /\/draft\//);
  assert.equal(g.o.commlogs.length, 1);
  assert.match((await a.request('GET', `/draft/${id}`)).text, /checks the chart first/);
  c = await a.request('POST', `/draft/${id}`, { body: `version=${a.store.getDraft(id).version}&action=confirm` });
  assert.match(c.location, /\/done\//);
  assert.equal(g.o.commlogs.length, 1); // found, not written again
});

test('booklet "basic 80%, major 50%": each covered category compared; nothing dropped silently', async (t) => {
  const claude = fakeClaude({ record_benefits: { ...BOOKLET_ANSWER, coverage: [{ category: 'preventive', percent: 100 }, { category: 'basic', percent: 80 }, { category: 'major', percent: 50 }] } });
  const g = fakeGateway();
  const a = await startApp(t, { claude, gateway: g });
  const { url, html } = JSON.parse((await a.request('POST', '/patient/101/read', { body: { kind: 'booklet', text: 'Invented.' } })).text);
  const d = a.store.getDraft(draftIdFrom(url));
  const cov = Object.fromEntries(d.differences.filter((x) => x.key.startsWith('cov:')).map((x) => [x.key, x]));
  // Office categories here: Restorative 80 (same), Endo (no row yet: added), Crowns 50 (same), Perio and Oral Surgery exist as categories.
  assert.equal(cov['cov:restorative'].same, true);
  assert.equal(cov['cov:crowns'].same, true);
  assert.deepEqual(cov['cov:endo'].change.set.percent, 80);
  assert.deepEqual(cov['cov:surgery'].change.set.cov_cat_num, 8);
  // No Prosth or Implants category in this office: listed as not compared, not dropped.
  assert.equal(cov['cov:prosth'].od, 'not compared');
  assert.equal(cov['cov:implants'].od, 'not compared');
  assert.match(html, /Coverage: Crowns \(major services\)/);
});

test('Mark benefits verified on a patient Confirm can\'t write to: says so, saves no draft (TDC-Insurance#6)', async (t) => {
  const a = await startApp(t);
  a.app.state.openDental = 'real'; // real data: 8133 only
  const r = await a.request('POST', '/patient/101/verify', { body: a.form({ note: '' }) });
  assert.equal(r.status, 200);
  assert.match(r.text, /test patient/);
  assert.equal(a.store.listDrafts().length, 0);
  assert.equal(a.gateway.o.commlogs.length, 0);
});

test('a verify draft left over from before has its own page and can be discarded', async (t) => {
  const a = await startApp(t);
  a.store.saveDraft({ id: 'stuckverify1', kind: 'verify', patNum: 101, version: 1, createdAt: new Date().toISOString(), by: { user: 'jfront', name: 'Jo Front' }, steps: {}, note: 'left over' });
  const page = await a.request('GET', '/draft/stuckverify1');
  assert.equal(page.status, 200);
  assert.match(page.text, /Mark benefits verified/);
  const c = await a.request('POST', '/draft/stuckverify1', { body: 'version=1&action=discard' });
  assert.equal(c.status, 303);
  assert.equal(a.store.getDraft('stuckverify1'), null);
});

test('tile names are "D. Applewood"; History uses aria-current, not aria-pressed', async (t) => {
  const a = await startApp(t);
  const tile = JSON.parse((await a.request('GET', '/tiles/verify')).text);
  assert.ok(tile.items.some((i) => i.text.includes('D. Applewood')), JSON.stringify(tile.items));
  const h = await a.request('GET', '/history', { roles: 'admin' });
  assert.match(h.text, /aria-current="page">Mine/);
  assert.doesNotMatch(h.text, /aria-pressed/);
});

test('Settings → Test Claude reads an invented card and says which model', async (t) => {
  const claude = fakeClaude({ record_card: { carrier: 'Example Dental PPO', member_id: 'TEST123', unclear: [], is_dental: true } });
  const a = await startApp(t, { claude });
  const r = await a.request('POST', '/settings', { roles: 'admin', body: 'action=test-claude' });
  assert.match(r.text, /Claude read the test card/);
  assert.match(r.text, /TEST123/);
  assert.doesNotMatch(JSON.stringify(claude.calls[0].messages), /Applewood/);
});

test('card Confirm posted the way a browser does (form fields first, the clicked button last)', async (t) => {
  // The live test on 2026-12-02 found the coverage choice and the buttons both named "action":
  // a browser sends the choice first, so Confirm was taken as Save. Nothing was written.
  const claude = fakeClaude({ record_card: CARD_ANSWER });
  const g = fakeGateway();
  const a = await startApp(t, { claude, gateway: g });
  const { url, html } = JSON.parse((await a.request('POST', '/patient/101/read', { body: { kind: 'card', mediaType: 'image/jpeg', base64: PHOTO } })).text);
  // Only the buttons may be called "action".
  const named = [...html.matchAll(/<(input|select|textarea|button)[^>]*name="action"[^>]*>/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(named)], ['button']);
  // Every field in page order (checked radios and selected options only), then the button.
  const fields = [];
  for (const m of html.matchAll(/<(input|select)([^>]*)>([\s\S]*?<\/select>)?/g)) {
    const attrs = m[2]; const name = (attrs.match(/name="([^"]+)"/) || [])[1];
    if (!name) continue;
    if (m[1] === 'select') { const opt = (m[3].match(/<option value="([^"]*)"[^>]*selected/) || m[3].match(/<option value="([^"]*)"/))[1]; fields.push([name, opt]); continue; }
    if (/type="(radio|checkbox)"/.test(attrs) && !/ checked/.test(attrs)) continue;
    fields.push([name, (attrs.match(/value="([^"]*)"/) || [, ''])[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')]);
  }
  fields.push(['action', 'confirm']);
  const id = draftIdFrom(url);
  const c = await a.request('POST', `/draft/${id}`, { body: new URLSearchParams(fields).toString() });
  assert.match(c.location, /\/done\//);
  assert.ok(g.o.writes.some((w) => w.tool === 'od_add_commlog'));
});

test('WRITE_PATNUMS: empty means all patients; a list limits it', () => {
  const { parseWritePatNums } = require('../lib/writer');
  assert.equal(parseWritePatNums(''), 'all');
  assert.equal(parseWritePatNums(undefined), 'all');
  assert.equal(parseWritePatNums('ALL'), 'all');
  assert.deepEqual(parseWritePatNums('8133, 42'), [8133, 42]);
  assert.throws(() => parseWritePatNums('x'));
});

test('reading uses low thinking effort; History shows the read time only (#12)', async (t) => {
  const claude = fakeClaude({ record_benefits: BOOKLET_ANSWER });
  const a = await startApp(t, { claude });
  const { url } = JSON.parse((await a.request('POST', '/patient/8133/read', { body: { kind: 'booklet', text: 'Invented.' } })).text);
  assert.deepEqual(claude.calls[0].output_config, { effort: 'low' });
  assert.equal(claude.calls.length, 1);
  const id = draftIdFrom(url);
  const d = a.store.getDraft(id);
  assert.ok(Number.isInteger(d.readSeconds) && d.readSeconds >= 1);
  await a.request('POST', `/draft/${id}`, { body: `version=${d.version}&action=discard` });
  const h = await a.request('GET', '/history');
  assert.match(h.text, /read in \d+ s/);
});

test('gateway not up yet at start: retried within seconds, not logged as paused (#21)', async (t) => {
  const g = fakeGateway();
  g.o.down = true;
  const a = await startApp(t, { gateway: g, appOpts: { retryMs: 40, retryWindowMs: 5000 } });
  assert.ok(a.app.state.paused);
  g.o.down = false;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(a.app.state.paused, '');
  assert.equal((await a.request('GET', '/patient/101')).status, 200);
  assert.ok(!a.logs.some((l) => /"paused"/.test(l)), a.logs.join('\n'));
});

test('gateway down past the window: logged once, then "resumed" when it is back (#21)', async (t) => {
  const g = fakeGateway();
  g.o.down = true;
  const a = await startApp(t, { gateway: g, appOpts: { retryMs: 20, retryWindowMs: 60 } });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(a.logs.filter((l) => /"paused"/.test(l)).length, 1);
  g.o.down = false;
  await a.app.checkStage();
  assert.equal(a.app.state.paused, '');
  assert.ok(a.logs.some((l) => /"resumed"/.test(l)));
});
