'use strict';
// CI only: every Confirm through the REAL core insurance tools against the shared demo
// Open Dental, which takes writes like Open Dental's API. Invented demo patients only.
// Claude is a stand-in (no key needed); everything after reading is the real path.
//   node ci/demo-writes.js http://127.0.0.1:8787 <insurance test key>
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../lib/app');
const { createOd } = require('../lib/od');
const { createClaude } = require('../lib/claude');
const { createStore } = require('../lib/store');
const { tdcSignature } = require('../lib/tdc-verify');

const GW = process.argv[2] || 'http://127.0.0.1:8787';
const KEY = process.argv[3] || process.env.GATEWAY_KEY;
const SECRET = 'cd'.repeat(32);

let answer = {};
const claudeFetch = async (url, init) => {
  const tool = JSON.parse(init.body).tools[0].name;
  return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 't', name: tool, input: answer[tool] }] }), { status: 200, headers: { 'content-type': 'application/json' } });
};

(async () => {
  if (!KEY) throw new Error('Give the demo insurance key.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ins-demo-writes-'));
  // Count requests. Between steps, pause when close to the gateway's 120 a minute,
  // the way real use spreads out (never inside a request: its own timeout would run).
  let calls = 0; const recent = [];
  const counting = (u, i) => { recent.push(Date.now()); calls++; return fetch(u, i); };
  async function pace() {
    const now = Date.now();
    while (recent.length && now - recent[0] > 60000) recent.shift();
    if (recent.length > 60) { await new Promise((r) => setTimeout(r, 61000 - (now - recent[0]))); recent.length = 0; }
  }
  const od = createOd({ url: GW, key: KEY, fetch: counting });
  if (!od.canWrite()) throw new Error('The vendored core has no insurance write tools.');
  const app = createApp({ secret: SECRET, demoOnly: true, od, claude: createClaude({ apiKey: 'stand-in', fetch: claudeFetch }), store: createStore({ dir }), log: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  await app.start();
  if (app.state.openDental !== 'demo') throw new Error(`Not the demo: ${app.state.paused}`);
  const port = app.server.address().port;
  async function req(method, p, body) {
    await pace();
    const t = String(Date.now()); const roles = 'front'; const base = '/m/insurance';
    const h = { 'x-tdc-user': 'ci', 'x-tdc-name': 'CI', 'x-tdc-roles': roles, 'x-tdc-base': base, 'x-tdc-time': t, 'x-tdc-sig': tdcSignature(SECRET, t, method, p, 'ci', roles, base) };
    if (body !== undefined) h['content-type'] = typeof body === 'string' ? 'application/x-www-form-urlencoded' : 'application/json';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), redirect: 'manual' });
    return { status: r.status, text: await r.text(), location: r.headers.get('location') || '' };
  }
  let bad = 0;
  const check = (name, ok, extra = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` ${extra}`}`); if (!ok) bad++; };
  const draftId = (r) => {
    try { return JSON.parse(r.text).url.split('/').pop(); } catch { throw new Error(`Reading failed: HTTP ${r.status} ${r.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300)}`); }
  };
  async function confirm(id, form) {
    const before = calls;
    const d = JSON.parse(fs.readFileSync(path.join(dir, 'drafts.json'), 'utf8'))[id];
    await pace();
    const c = await req('POST', `/draft/${id}`, `version=${d.version}${form ? `&${form}` : ''}&action=confirm`);
    if (!c.location.includes('/done/')) {
      const page = await req('GET', `/draft/${id}`);
      const msg = (page.text.match(/<strong>([^<]{10,300})<\/strong>/) || [])[1] || page.text.slice(0, 200);
      return { ok: false, msg };
    }
    console.log(`     (${calls - before} gateway requests for this Confirm)`);
    const done = await req('GET', c.location.replace('/m/insurance', ''));
    const ok = /Saved and checked/.test(done.text);
    const plain = done.text.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');
    return { ok, msg: ok ? '' : (plain.match(/(Saved: check Open Dental|Everything was sent)[\s\S]{0,600}/) || [plain.slice(0, 600)])[0] };
  }

  // Find invented demo patients: one with coverage, one without.
  const rows = async (name, params) => (await od.report(name, params)).rows;
  const pats = (await od.searchPatients('a')).slice(0, 25);
  let withPlan = null; let without = null;
  for (const p of pats) {
    const cov = await rows('insurance_coverage', { patient: String(p.PatNum) });
    if (cov.length && !withPlan) withPlan = { p, cov };
    if (!cov.length && !without) without = p;
    if (withPlan && without) break;
  }
  check('found demo patients with and without coverage', !!(withPlan && without));
  const primary = withPlan.cov.find((c) => Number(c.Ordinal) === 1) || withPlan.cov[0];

  // 1. Card for a covered patient: same plan, new member ID → update coverage.
  answer = { record_card: { carrier: primary.CarrierName, group_number: primary.GroupNum, member_id: `CI${Date.now() % 1e6}`, unclear: [], is_dental: true } };
  let r = await req('POST', `/patient/${withPlan.p.PatNum}/read`, { kind: 'card', mediaType: 'image/png', base64: Buffer.from('invented').toString('base64') });
  check('card read (covered patient)', r.status === 200, `HTTP ${r.status} ${r.text.slice(0, 200)}`);
  let res = await confirm(draftId(r), `plan=${primary.PlanNum}&coverage=update%3A${primary.PatPlanNum}&ordinal=${primary.Ordinal}&relationship=${primary.Relationship}${Number(primary.Subscriber) !== withPlan.p.PatNum ? `&subscriber=${primary.Subscriber}` : ''}&memberId=${answer.record_card.member_id}&carrier=${encodeURIComponent(primary.CarrierName)}&groupNumber=${encodeURIComponent(primary.GroupNum)}`);
  check('card Confirm → update coverage, commlog, verified, read back', res.ok, res.msg);

  // 2. Card for a patient with no insurance: new plan + coverage.
  const tag = `CI ${Date.now() % 1e6}`;
  answer = { record_card: { carrier: `ZZ CI Dental ${tag}`, group_number: tag.replace(' ', '-'), group_name: 'CI Group', member_id: 'CIMEMBER1', phone: '(541) 555-0100', unclear: [], is_dental: true } };
  r = await req('POST', `/patient/${without.PatNum}/read`, { kind: 'card', mediaType: 'image/png', base64: Buffer.from('invented').toString('base64') });
  res = await confirm(draftId(r), 'plan=new&coverage=add&ordinal=1&relationship=0');
  check('card Confirm → new plan + add coverage, read back', res.ok, res.msg);

  // 3. Booklet on that new plan: adds a maximum, deductible, coverage % and a frequency.
  answer = { record_benefits: { carrier: answer.record_card.carrier, benefit_year: 'calendar', annual_max: 1750, deductible_individual: 75,
    coverage: [{ category: 'preventive', percent: 100 }, { category: 'crowns', percent: 50 }],
    frequencies: [{ item: 'bitewings', count: 1, per: '12_months', text: 'once in 12 months' }, { item: 'pano', count: 1, per: 'n_years', n: 5, text: 'every 5 years' }],
    waiting_periods: [], plain_summary: ['Invented plan for CI.'] } };
  r = await req('POST', `/patient/${without.PatNum}/read`, { kind: 'booklet', text: 'Invented plan summary for CI.' });
  check('booklet read', r.status === 200, r.text.slice(0, 200));
  const bid = draftId(r);
  const bd = JSON.parse(fs.readFileSync(path.join(dir, 'drafts.json'), 'utf8'))[bid];
  const sel = bd.differences.filter((x) => x.change).map((x) => `sel=${encodeURIComponent(x.key)}`).join('&');
  check('booklet found changes to save', bd.differences.filter((x) => x.change).length >= 4, JSON.stringify(bd.differences.map((x) => x.key)));
  res = await confirm(bid, `${sel}&sharedOk=1`);
  check('booklet Confirm → benefits added, read back match', res.ok, res.msg);

  // 4. Same booklet again: now nothing differs.
  r = await req('POST', `/patient/${without.PatNum}/read`, { kind: 'booklet', text: 'Invented plan summary for CI.' });
  const again = JSON.parse(fs.readFileSync(path.join(dir, 'drafts.json'), 'utf8'))[draftId(r)];
  const left = again.differences.filter((x) => x.change).map((x) => x.key);
  check('the same booklet again shows no differences', left.length === 0, left.join(', '));

  // 5. EOB → commlog. 6. Mark benefits verified.
  answer = { record_eob: { lines: [{ code: 'D1110', paid: 80, patient_owes: 20, reason_codes: [] }], reasons: [], plain_summary: ['Invented EOB.'] } };
  r = await req('POST', `/patient/${withPlan.p.PatNum}/read`, { kind: 'eob', text: 'Invented EOB.' });
  check('EOB read', r.status === 200, r.text.slice(0, 300));
  res = await confirm(draftId(r));
  check('EOB Confirm → commlog', res.ok, res.msg);
  const v = await req('POST', `/patient/${withPlan.p.PatNum}/verify`, 'note=CI');
  const vd = await req('GET', v.location.replace('/m/insurance', ''));
  check('Mark benefits verified → commlog and Open Dental\'s verification date', /Saved and checked/.test(vd.text) && /Verification date in Open Dental/.test(vd.text), vd.text.slice(0, 200));

  // The tile now counts that patient as verified (if they're on the next clinic day's schedule).
  const tile = await req('GET', '/tiles/verify');
  check('tile answers', tile.status === 200);

  console.log(`     (${calls} gateway requests in all)`);
  app.stop(); app.server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
