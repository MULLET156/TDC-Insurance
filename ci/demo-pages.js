'use strict';
// CI only: signed requests to a running Insurance module on the demo Open Dental.
//   node ci/demo-pages.js http://127.0.0.1:3108 .env
// Checks every page answers with demo data (never "Paused"). Invented patients only.
const http = require('node:http');
const fs = require('node:fs');
const { tdcSignature } = require('../lib/tdc-verify');

const base = new URL(process.argv[2] || 'http://127.0.0.1:3108');
const secret = fs.readFileSync(process.argv[3] || '.env', 'utf8').match(/^MODULE_SECRET=(.*)$/m)[1].trim();

function get(p, roles = 'front') {
  return new Promise((resolve, reject) => {
    const t = String(Date.now());
    http.get({ host: base.hostname, port: base.port, path: p, headers: {
      'x-tdc-user': 'ci', 'x-tdc-name': 'CI', 'x-tdc-roles': roles, 'x-tdc-base': '/m/insurance', 'x-tdc-time': t,
      'x-tdc-sig': tdcSignature(secret, t, 'GET', p, 'ci', roles, '/m/insurance'),
    } }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); }).on('error', reject);
  });
}

(async () => {
  let bad = 0;
  const check = (name, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) bad++; };
  const home = await get('/');
  check('/ answers', home.status === 200 && !/is paused/.test(home.body));
  const search = await get('/?q=a');
  const pats = [...new Set([...search.body.matchAll(/\/patient\/(\d+)/g)].map((m) => m[1]))];
  check('search finds demo patients', pats.length > 0);
  let withPlan = 0;
  for (const n of pats.slice(0, 12)) {
    const r = await get(`/patient/${n}`);
    if (r.status !== 200) { check(`/patient/${n}`, false); continue; }
    if (/class="tdc-benefits"/.test(r.body)) withPlan++;
  }
  check('some demo patients show a plan with a maximum', withPlan > 0);
  if (pats[0]) {
    const pr = await get(`/patient/${pats[0]}/print`, 'doctor');
    check('print sheet with the notice', pr.status === 200 && pr.body.includes('not a guarantee of payment'));
    const rd = await get(`/patient/${pats[0]}/read?kind=card`);
    check('read a card page', rd.status === 200);
    const hy = await get(`/patient/${pats[0]}/read?kind=card`, 'hygienist');
    check('hygienist can\'t read cards', hy.status === 403);
  }
  const tile = await get('/tiles/verify');
  let t = {};
  try { t = JSON.parse(tile.body); } catch { /* */ }
  check('tile answers', tile.status === 200 && t.title === 'Insurance to verify' && ['ok', 'warn'].includes(t.status));
  check('history', (await get('/history')).status === 200);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e.message); process.exit(1); });
