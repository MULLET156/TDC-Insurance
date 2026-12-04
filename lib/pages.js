'use strict';
// HTML for every page. Shared look only (CONTRACT §6, DESIGN.md): /shared/tdc.css,
// /shared/shell.js, data-module="insurance", .tdc-* classes. public/insurance.css
// is layout only. No inline scripts; every value is escaped.
const { CATEGORY_WORDS } = require('./breakdown');
const { plannedTotals } = require('./breakdown');
const { CARD, BOOKLET, EOB } = require('./drafting');

let TZ = process.env.TZ || 'America/Los_Angeles';
function setTimeZone(tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); TZ = tz; return true; } catch { return false; } }
const getTimeZone = () => TZ;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const money = (n) => (n === null || n === undefined || Number.isNaN(Number(n)) ? '—' : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
// "Mon, Nov 16" (DESIGN.md §7), with the year when it isn't this year.
const ymdDate = (ymd) => {
  if (!ymd) return '';
  const d = new Date(`${String(ymd).slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return '';
  const thisYear = String(new Date().getFullYear());
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', ...(String(ymd).slice(0, 4) !== thisYear ? { year: 'numeric' } : {}), timeZone: 'UTC' });
};
const longDate = (ymd) => (ymd ? new Date(`${String(ymd).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '');
const rowWhen = (iso) => (iso ? new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: TZ }) : '');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const KIND_WORDS = { [CARD]: 'Insurance card', [BOOKLET]: 'Benefit booklet', [EOB]: 'EOB', verify: 'Benefits verified' };

// The notice every patient sheet ends with (PLAN.md "Insurance module"). Exact words.
const SHEET_NOTICE = 'This sheet is for reference only. It is an estimate based on the information we have, not a guarantee of payment. Please contact your insurance company to confirm your benefits.';

function patientName(p) {
  if (!p) return '';
  const first = p.Preferred && p.Preferred !== p.FName ? `${p.FName} “${p.Preferred}”` : p.FName;
  return `${p.LName}, ${first}`;
}

function actions(who, current, { canSettings }) {
  const b = esc(who.base);
  const btn = (kind, icon, label, href) => `<a class="tdc-hbtn" data-kind="${kind}" data-icon="${icon}" href="${b}${href}"${current === href ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<nav class="tdc-actions" aria-label="Page actions">
${btn('list', 'search', 'Patients', '/')}
${btn('log', 'history', 'History', '/history')}
${canSettings ? btn('setup', 'settings', 'Settings', '/settings') : ''}
</nav>`;
}

function layout(who, { title, current = '', canSettings = false, bodyClass = '' }, inner) {
  const b = esc(who.base);
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<title>${esc(title)} · Insurance</title>
<link rel="stylesheet" href="/shared/tdc.css">
<link rel="stylesheet" href="${b}/static/insurance.css">
<script src="/shared/shell.js" defer></script>
<script src="${b}/static/insurance.js" defer></script>
</head>
<body data-module="insurance"${bodyClass ? ` class="${esc(bodyClass)}"` : ''}>
<main class="tdc-main">
${actions(who, current, { canSettings })}
${inner}
</main>
</body></html>`;
}

function pagehead({ icon, title, count = '', help = '', status = '' }) {
  return `<header class="tdc-pagehead"${status ? ` data-status="${status}"` : ''}>
  <h2><span data-icon="${icon}"></span>${esc(title)}</h2>
  ${count ? `<span class="tdc-count">${esc(count)}</span>` : ''}
  ${help ? `<p class="tdc-help">${esc(help)}</p>` : ''}
</header>`;
}

function callout(status, title, body = '') {
  const icon = status === 'ok' ? 'check' : status === 'info' ? 'pending' : 'alert';
  return `<div class="tdc-callout" data-status="${status}" role="${status === 'alert' ? 'alert' : 'status'}"><span data-icon="${icon}"></span><div><strong>${esc(title)}</strong>${body}</div></div>`;
}

function messagePage(who, opts, { title, text, status = 'alert' }) {
  return layout(who, { title, ...opts }, `${pagehead({ icon: status === 'ok' ? 'check' : 'alert', title, status })}
<div class="tdc-card"><p>${esc(text)}</p><p><a class="tdc-btn" href="${esc(who.base)}/">Back to Patients</a></p></div>`);
}

function pausedPage(who, opts, reason) {
  return layout(who, { title: 'Paused', ...opts }, `${pagehead({ icon: 'alert', title: 'Insurance is paused', status: 'alert' })}
${callout('alert', 'Not showing patient information right now', `<p>${esc(reason)} It checks again every few minutes.</p>`)}`);
}

// ---------------------------------------------------------------- home
function patientRow(who, p, extra = '') {
  return `<a class="tdc-row" data-status="accent" href="${esc(who.base)}/patient/${p.PatNum}">
  <div class="ins-grow"><strong>${esc(patientName(p))}</strong><div class="tdc-muted"><span class="tdc-chip">#${p.PatNum}</span>${extra}</div></div>
  <span class="tdc-btn">Open</span>
</a>`;
}

function homePage(who, opts, { search, results, error, verify, drafts }) {
  const b = esc(who.base);
  const res = results === null ? '' : results.length
    ? `<div class="tdc-list">${results.map((p) => patientRow(who, p)).join('')}</div>`
    : '<div class="ins-empty"><strong>No patients match.</strong> Try the last name, "Last, First", or a PatNum.</div>';
  const verifyList = verify
    ? verify.rows.length
      ? `<div class="tdc-gh" data-nofold style="--gc:var(--tdc-warn)"><span>TO VERIFY · ${esc(ymdDate(verify.date).toUpperCase())}</span><span class="tdc-gcount">${verify.rows.length}</span></div>
<div class="tdc-list">${verify.rows.map((r) => `<a class="tdc-row" data-status="warn" href="${b}/patient/${r.PatNum}"><div class="ins-grow"><strong>${esc(r.name)}</strong><div class="tdc-muted">${esc(r.time)} · ${r.last ? `last verified ${esc(ymdDate(r.last))}` : 'not verified in 30 days'}</div></div><span class="tdc-btn">Check</span></a>`).join('')}</div>`
      : `<div class="ins-empty"><strong>All caught up.</strong> Everyone on ${esc(ymdDate(verify.date))} was verified in the last 30 days.</div>`
    : '';
  const draftList = drafts.length
    ? `<div class="tdc-gh" data-nofold><span>WAITING FOR CONFIRM</span><span class="tdc-gcount">${drafts.length}</span></div>
<div class="tdc-list">${drafts.map((d) => `<a class="tdc-row" data-status="info" href="${b}/draft/${esc(d.id)}"><div class="ins-grow"><strong>${esc(d.name)}</strong><div class="tdc-muted">${esc(KIND_WORDS[d.kind] || d.kind)} · read by ${esc(d.by.name || d.by.user)} · ${esc(rowWhen(d.createdAt))}</div></div><span class="tdc-btn">Review</span></a>`).join('')}</div>`
    : '';
  return layout(who, { title: 'Patients', current: '/', ...opts }, `${pagehead({ icon: 'shield', title: 'Insurance', help: 'Find a patient to see their benefits, read a new card, explain a booklet or EOB, or print a sheet for them.' })}
<form class="tdc-find" method="get" action="${b}/" role="search" data-busy-text="Searching…">
  <input type="search" name="q" value="${esc(search)}" placeholder="Last name, “Last, First” or PatNum" aria-label="Find a patient" autofocus>
  <button class="tdc-btn tdc-btn-primary" type="submit">Find</button>
</form>
${error ? callout('alert', error) : ''}
${res}
${draftList}
${verifyList}`);
}

// ---------------------------------------------------------------- breakdown
/** The low line for benefits left (DESIGN.md §5 "Benefits left"): $500 unless the office sets INSURANCE_LOW. */
function lowLine() { const n = Number(process.env.INSURANCE_LOW); return Number.isFinite(n) && n >= 0 ? n : 500; }
const whole$ = (n) => `$${Math.round(Number(n)).toLocaleString('en-US')}`;

/**
 * Benefits left, the one design every module uses (DESIGN.md §5, .tdc-benefits in
 * tdc-shared.css): amount left in the status colour, "of $max left · carrier", a bar of
 * what's left. Amber below the low line, never red. No maximum: an alert chip, no bar.
 */
function benefitsLeft(plan, { compact = false } = {}) {
  if (plan.annualMax === null || plan.annualMax === undefined || !(plan.annualMax > 0)) return '<span class="tdc-chip" data-status="alert">No ins max on file</span>';
  const left = plan.remaining ?? Math.max(0, plan.annualMax - (plan.used || 0));
  const pct = Math.max(0, Math.min(100, (left / plan.annualMax) * 100));
  return `<div class="tdc-benefits${compact ? ' tdc-benefits-compact' : ''}" data-status="${left >= lowLine() ? 'ok' : 'warn'}">
    <div class="tdc-benefits-text"><span class="tdc-benefits-left">${whole$(left)}</span> of ${whole$(plan.annualMax)} left${plan.carrier ? ` <span class="tdc-benefits-carrier">· ${esc(plan.carrier)}</span>` : ''}</div>
    <div class="tdc-benefits-bar" style="--tdc-pct:${pct.toFixed(1)}%" role="img" aria-label="${Math.round(pct)}% of the annual maximum left"></div>
  </div>`;
}

function planCard(plan, { canConfirm, base, patNum }) {
  const rows = [];
  const kv = (k, v) => (v ? rows.push(`<tr><th scope="row">${esc(k)}</th><td>${v}</td></tr>`) : null);
  kv('Group', esc([plan.groupName, plan.groupNum && `#${plan.groupNum}`].filter(Boolean).join(' ')));
  kv('Subscriber', esc([plan.subscriberName, plan.relationship && `(${plan.relationship})`].filter(Boolean).join(' ')));
  kv('Member ID', plan.subscriberId ? `<span class="ins-mono">${esc(plan.subscriberId)}</span>` : '');
  kv('Payer ID', plan.electId ? `<span class="ins-mono">${esc(plan.electId)}</span>` : '');
  kv('Phone', esc(plan.phone));
  kv('Benefit year starts', esc(longDate(plan.benefitYearStart)));
  const deductible = plan.deductible === null || plan.deductible === undefined ? ''
    : `<span class="ins-mono">${money(plan.deductibleMet ?? 0)} of ${money(plan.deductible)}</span> met${plan.deductibleMet !== null && plan.deductibleMet >= plan.deductible ? ' <span class="tdc-badge-ok">Met</span>' : ''}`;
  kv('Deductible', deductible);
  const cov = plan.coverage.length
    ? `<h4>Coverage</h4><table class="tdc-table"><tbody>${plan.coverage.map((c) => `<tr><th scope="row">${esc(c.category ? CATEGORY_WORDS[c.category] || c.name : c.name)}</th><td class="ins-mono">${c.percent}%${c.percent === 0 ? ' <span class="tdc-muted">(not covered)</span>' : ''}</td></tr>`).join('')}</tbody></table>`
    : '';
  const lim = plan.limits.length ? `<h4>Limits</h4><ul class="ins-list">${plan.limits.map((l) => `<li><strong>${esc(l.name)}</strong>: ${esc(l.rule)}</li>`).join('')}</ul>` : '';
  const wait = plan.waiting.length ? `<h4>Waiting periods</h4><ul class="ins-list">${plan.waiting.map((w) => `<li><strong>${esc(w.name)}</strong>: ${w.months ? `${w.months} months` : 'none'}</li>`).join('')}</ul>` : '';
  const shared = plan.patientsOnPlan > 1 ? `<p class="tdc-muted">This plan is used by ${plan.patientsOnPlan} patients.</p>` : '';
  return `<section class="tdc-card ins-plan">
  <div class="ins-plan-head"><span class="tdc-chip">${esc(plan.label)}</span><h3>${esc(plan.carrier || 'Unknown carrier')}</h3></div>
  ${benefitsLeft({ ...plan, carrier: '' }) /* the carrier is the card's heading */}
  ${rows.length ? `<table class="tdc-table ins-kv"><tbody>${rows.join('')}</tbody></table>` : ''}
  ${cov}${lim}${wait}${shared}
</section>`;
}

function breakdownPage(who, opts, { patient, bd, canConfirm, canWrite, drafts, notice, error }) {
  const b = esc(who.base);
  const n = patient.PatNum;
  const plans = bd.plans.length ? bd.plans.map((p) => planCard(p, { canConfirm, base: who.base, patNum: n })).join('') : '<div class="ins-empty"><strong>No insurance on file.</strong> Read the patient\'s card to add it.</div>';
  const freq = bd.frequencies.length
    ? `<section class="tdc-card"><h3>X-rays</h3><div class="ins-table-wrap" tabindex="0" role="region" aria-label="Table (scrolls sideways)"><table class="tdc-table"><thead><tr><th>Type</th><th>Last taken</th><th>Plan limit</th><th>Next covered</th></tr></thead><tbody>${bd.frequencies.map((f) => `<tr><td>${esc(f.category)}</td><td class="ins-mono">${esc(ymdDate(f.last) || 'none on file')}</td><td>${esc(f.limit)}</td><td>${f.coveredNow ? '<span class="tdc-badge-ok">Covered now</span>' : `<span class="ins-mono">${esc(ymdDate(f.nextCovered))}</span>`}</td></tr>`).join('')}</tbody></table></div></section>`
    : '';
  const t = plannedTotals(bd.planned);
  const planned = bd.planned.length
    ? `<section class="tdc-card"><h3>Planned treatment, not yet scheduled</h3>
<div class="ins-table-wrap" tabindex="0" role="region" aria-label="Table (scrolls sideways)"><table class="tdc-table"><thead><tr><th>Treatment</th><th>Fee</th><th>Covered</th><th>Insurance (est.)</th><th>Patient (est.)</th></tr></thead><tbody>
${bd.planned.map((l) => `<tr><td><span class="tdc-chip">${esc(l.code)}</span>${l.tooth ? ` <span class="tdc-chip">#${esc(l.tooth)}${esc(l.surf ? ` ${l.surf}` : '')}</span>` : ''} ${esc(l.descript)}</td><td class="ins-mono">${money(l.fee)}</td><td class="ins-mono">${l.percent === null ? 'not known' : `${l.percent}%`}</td><td class="ins-mono">${money(l.insurance)}</td><td class="ins-mono">${money(l.patient)}</td></tr>`).join('')}
</tbody><tfoot><tr><th>Total</th><td class="ins-mono">${money(t.fee)}</td><td></td><td class="ins-mono">${money(t.insurance)}</td><td class="ins-mono">${money(t.patient)}${t.unknown ? ` <span class="tdc-muted">+ ${plural(t.unknown, 'line')} not known</span>` : ''}</td></tr></tfoot></table></div>
<p class="tdc-muted">Estimates from the primary plan as recorded in Open Dental: coverage %, deductible still to meet, and what's left of the maximum. Not a guarantee.</p></section>`
    : '';
  const waiting = drafts.length ? callout('info', `${plural(drafts.length, 'draft')} waiting for Confirm`, `<ul class="ins-list">${drafts.map((d) => `<li><a href="${b}/draft/${esc(d.id)}">${esc(KIND_WORDS[d.kind])}, read by ${esc(d.by.name || d.by.user)}</a></li>`).join('')}</ul>`) : '';
  const tools = `<div class="ins-tools">
  ${canConfirm ? `<a class="tdc-btn tdc-btn-primary" href="${b}/patient/${n}/read?kind=card" data-icon="plus">Read a card</a>
  <a class="tdc-btn" href="${b}/patient/${n}/read?kind=booklet">Explain a booklet</a>
  <a class="tdc-btn" href="${b}/patient/${n}/read?kind=eob">Explain an EOB</a>` : ''}
  <a class="tdc-btn" href="${b}/patient/${n}/print">Print for patient</a>
</div>`;
  const verifyForm = canConfirm && bd.plans.length ? `<form class="tdc-card tdc-form ins-verify" method="post" action="${b}/patient/${n}/verify">
  <label>Checked the benefits with the insurer? <input name="note" maxlength="300" placeholder="Optional: who you spoke to, reference number"></label>
  <div class="ins-tools"><button class="tdc-btn" type="submit">Mark benefits verified</button></div>
  <p class="tdc-muted">Adds a commlog "Benefits verified" to the chart${canWrite ? '' : ' once the Connector\'s insurance tools are installed'}.</p>
</form>` : '';
  return layout(who, { title: patientName(patient), ...opts }, `${pagehead({ icon: 'shield', title: patientName(patient), count: `#${n}`, help: 'Benefits as recorded in Open Dental: estimates, not a live check with the insurer.' })}
${notice ? callout('ok', notice) : ''}${error ? callout('alert', error) : ''}
${bd.notes.map((x) => callout('info', 'Partial breakdown', `<p>${esc(x)}</p>`)).join('')}
${waiting}
${tools}
<div class="ins-plans">${plans}</div>
${bd.plans.length ? '<p class="tdc-muted">Estimate from Open Dental\'s claims and the plan\'s annual maximum, not a live check with the insurer.</p>' : ''}
${freq}
${planned}
${verifyForm}
<p class="tdc-muted">As of ${esc(longDate(bd.asOf))} · source: Open Dental</p>`);
}

// ---------------------------------------------------------------- read a document
const READ_HELP = {
  [CARD]: 'Take a photo of the front of the card (and the back, if the claims address or phone is there), or upload a scan. The photo is sent to Claude to read and is never kept.',
  [BOOKLET]: 'Upload the plan\'s benefit booklet or summary (PDF or photos), or paste its text. It is sent to Claude to read and is never kept.',
  [EOB]: 'Upload the EOB (PDF or photo), or paste its text. It is sent to Claude to read and is never kept.',
};

function readPage(who, opts, { patient, kind, plans, error }) {
  const b = esc(who.base);
  const n = patient.PatNum;
  const accept = kind === CARD ? 'image/*' : 'image/*,application/pdf';
  const planPick = kind === BOOKLET && plans.length > 1
    ? `<label>Which plan is this for? <select name="planNum">${plans.map((p) => `<option value="${p.planNum}">${esc(p.label)}: ${esc(p.carrier)}</option>`).join('')}</select></label>` : '';
  return layout(who, { title: KIND_WORDS[kind], ...opts }, `${pagehead({ icon: 'plus', title: `${KIND_WORDS[kind]}: ${patientName(patient)}`, count: `#${n}`, help: READ_HELP[kind] })}
${error ? callout('alert', error) : ''}
<noscript>${callout('alert', 'This page needs JavaScript to send the photo or file.')}</noscript>
<div class="ins-read" data-read="${esc(`${who.base}/patient/${n}/read`)}" data-kind="${esc(kind)}">
  <form class="tdc-card tdc-form" id="ins-read-form">
    <input type="hidden" name="kind" value="${esc(kind)}">
    ${planPick}
    <div class="ins-file">
      <span>${kind === CARD ? 'Photo or scan of the card' : 'PDF or photo'}</span>
      <input class="ins-file-input" id="ins-file" type="file" name="file" accept="${accept}"${kind === CARD ? ' capture="environment"' : ''}>
      <label class="tdc-btn" for="ins-file">${kind === CARD ? 'Take a photo or choose a file' : 'Choose a file'}</label>
      <span class="ins-file-name tdc-muted" aria-live="polite">No file chosen</span>
    </div>
    ${kind === CARD ? '' : '<label>…or paste the text<textarea name="text" rows="8" maxlength="200000" placeholder="Paste the benefits or EOB text here"></textarea></label>'}
    <p class="tdc-muted">Never stored or logged. Only what you check and Confirm is saved, in Open Dental.</p>
    <div class="ins-tools"><button class="tdc-btn tdc-btn-primary" type="submit">Read it</button><a class="tdc-btn" href="${b}/patient/${n}">Cancel</a></div>
    <p class="ins-status" role="status" aria-live="polite"></p>
  </form>
  <figure class="tdc-card ins-preview" hidden><img alt="The card you picked (kept only on this screen)"><figcaption class="tdc-muted">Only on this screen. Not sent anywhere except to Claude, and not kept.</figcaption></figure>
  <div class="ins-checkpane"></div>
</div>`);
}

// ---------------------------------------------------------------- drafts
function diffTable(rows) {
  return `<div class="ins-table-wrap" tabindex="0" role="region" aria-label="Table (scrolls sideways)"><table class="tdc-table ins-diff"><thead><tr><th>What</th><th>In Open Dental</th><th>On the card</th></tr></thead><tbody>
${rows.map((r) => `<tr data-same="${r.same ? 1 : 0}"><th scope="row">${esc(r.what)}</th><td>${esc(r.od)}</td><td>${r.same ? esc(r.doc) : `<strong>${esc(r.doc)}</strong> <span class="tdc-badge-warn">Different</span>`}</td></tr>`).join('')}
</tbody></table></div>`;
}

function field(name, label, value, { mono = false, flag = false, max = 100 } = {}) {
  return `<label>${esc(label)}${flag ? ' <span class="tdc-badge-warn">Check this</span>' : ''}<input name="${name}" value="${esc(value)}" maxlength="${max}"${mono ? ' class="ins-mono"' : ''}></label>`;
}

const RELS = [[0, 'Self'], [1, 'Spouse'], [2, 'Child'], [8, 'Dependent'], [5, 'Significant other'], [7, 'Life partner']];

function cardForm(draft, { candidates, current }) {
  const f = draft.fields;
  const unclear = new Set(f.unclear.map((u) => u.toLowerCase().replace(/[^a-z]/g, '')));
  const flag = (k) => [...unclear].some((u) => u.includes(k) || k.includes(u));
  const planOpts = candidates === null
    ? '<p class="tdc-muted">Matching plans in Open Dental show here once the Connector\'s insurance tools are installed.</p>'
    : candidates.length
      ? candidates.map((p) => `<label class="ins-radio"><input type="radio" name="plan" value="${p.PlanNum}"${draft.plan.choice === 'existing' && Number(draft.plan.planNum) === p.PlanNum ? ' checked' : ''}> ${esc(p.CarrierName)} · ${esc(p.GroupName || '')} <span class="ins-mono">#${esc(p.GroupNum || '')}</span> <span class="tdc-muted">(${plural(Number(p.PatientsOnPlan) || 0, 'patient')})</span></label>`).join('')
      : '<p class="tdc-muted">No plan in Open Dental matches this carrier and group.</p>';
  const c = draft.coverage;
  return `<fieldset><legend>From the card</legend>
${f.isDental ? '' : callout('alert', 'This doesn\'t look like a dental card', '<p>Check it is the patient\'s dental insurance card.</p>')}
<div class="ins-grid">
${field('carrier', 'Carrier', f.carrier, { flag: flag('carrier') })}
${field('memberId', 'Member ID', f.memberId, { mono: true, flag: flag('member'), max: 40 })}
${field('groupNumber', 'Group number', f.groupNumber, { mono: true, flag: flag('group'), max: 40 })}
${field('groupName', 'Group name', f.groupName)}
${field('payerId', 'Payer ID', f.payerId, { mono: true, flag: flag('payer'), max: 20 })}
${field('phone', 'Phone', f.phone, { flag: flag('phone'), max: 30 })}
${field('subscriberName', 'Subscriber name (as printed)', f.subscriberName, { max: 80 })}
${field('claimsAddress', 'Claims address', f.claimsAddress, { max: 200 })}
</div></fieldset>
${current.match ? `<fieldset><legend>Compared with Open Dental</legend>${diffTable(current.differences)}</fieldset>` : ''}
<fieldset><legend>Which plan in Open Dental</legend>
${planOpts}
<label class="ins-radio"><input type="radio" name="plan" value="new"${draft.plan.choice === 'new' ? ' checked' : ''}> New plan (carrier and group from the card)</label>
</fieldset>
<fieldset><legend>The patient's coverage</legend>
${current.plans.length ? `<label>Do what?<select name="coverage">
<option value="add"${c.action === 'add' ? ' selected' : ''}>Add this coverage</option>
${current.plans.filter((p) => p.patPlanNum).map((p) => `<option value="update:${p.patPlanNum}"${c.action === 'update' && Number(c.patPlanNum) === p.patPlanNum ? ' selected' : ''}>Update ${esc(p.label.toLowerCase())}: ${esc(p.carrier)}</option>`).join('')}
</select></label>` : '<input type="hidden" name="coverage" value="add">'}
<div class="ins-grid">
<label>Order<select name="ordinal"><option value="1"${c.ordinal !== 2 ? ' selected' : ''}>Primary</option><option value="2"${c.ordinal === 2 ? ' selected' : ''}>Secondary</option></select></label>
<label>Patient is the subscriber's<select name="relationship">${RELS.map(([v, l]) => `<option value="${v}"${Number(c.relationship) === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
<label>Subscriber<input name="subscriber" value="${esc(c.subscriber === 'self' ? '' : c.subscriber)}" inputmode="numeric" placeholder="Empty = the patient; else their PatNum" maxlength="9"></label>
</div></fieldset>`;
}

function bookletForm(draft) {
  const d = draft.doc;
  const diffs = draft.differences || [];
  const saveable = diffs.filter((x) => x.change);
  const rows = diffs.map((x) => `<tr data-same="${x.same ? 1 : 0}">
<td>${x.change ? `<input type="checkbox" name="sel" value="${esc(x.key)}" aria-label="Save ${esc(x.what)}"${draft.selected.includes(x.key) ? ' checked' : ''}>` : ''}</td>
<th scope="row">${esc(x.what)}</th><td>${esc(x.od)}</td><td>${x.same ? esc(x.doc) : `<strong>${esc(x.doc)}</strong>`}</td>
<td>${x.same ? '<span class="tdc-badge-ok">Same</span>' : x.change ? '<span class="tdc-badge-warn">Different</span>' : `<span class="tdc-muted">${esc(x.note)}</span>`}</td></tr>`).join('');
  return `<section class="ins-summary"><h3>In plain words</h3>${d.summary.length ? `<ul class="ins-list">${d.summary.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : '<p class="tdc-muted">No summary.</p>'}</section>
<fieldset><legend>Compared with Open Dental${draft.carrier ? `: ${esc(draft.carrier)}` : ''}</legend>
${draft.patientsOnPlan > 1 && saveable.length ? callout('warn', `This plan is used by ${draft.patientsOnPlan} patients`, `<p>Changing its benefits changes them for all of them.</p><label class="ins-radio"><input type="checkbox" name="sharedOk" value="1"${draft.sharedOk ? ' checked' : ''}> Change it for all ${draft.patientsOnPlan} patients</label>`) : ''}
${diffs.length ? `<div class="ins-table-wrap" tabindex="0" role="region" aria-label="Table (scrolls sideways)"><table class="tdc-table ins-diff"><thead><tr><th><span class="ins-sr">Save</span></th><th>What</th><th>In Open Dental (before)</th><th>Document (after)</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
<p class="tdc-muted">Ticked lines are saved to the plan's benefits. Everything is noted in a commlog "Benefits verified".</p>` : '<p>The document didn\'t state anything to compare.</p>'}
</fieldset>`;
}

function eobForm(draft) {
  const e = draft.doc;
  return `<section class="ins-summary"><h3>In plain words</h3>${e.summary.length ? `<ul class="ins-list">${e.summary.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : ''}
<p><strong>Insurance paid</strong> <span class="ins-mono">${money(e.totalPaid)}</span> · <strong>Patient owes</strong> <span class="ins-mono">${money(e.totalPatientOwes)}</span></p></section>
${e.lines.length ? `<div class="ins-table-wrap" tabindex="0" role="region" aria-label="Table (scrolls sideways)"><table class="tdc-table"><thead><tr><th>Date</th><th>Code</th><th>Billed</th><th>Paid</th><th>Patient</th><th>Reasons</th></tr></thead><tbody>${e.lines.map((l) => `<tr><td class="ins-mono">${esc(l.date)}</td><td><span class="tdc-chip">${esc(l.code)}</span>${l.tooth ? ` #${esc(l.tooth)}` : ''}</td><td class="ins-mono">${money(l.billed)}</td><td class="ins-mono">${money(l.paid)}</td><td class="ins-mono">${money(l.patientOwes)}</td><td>${l.reasonCodes.map((r) => `<span class="tdc-chip">${esc(r)}</span>`).join(' ')}</td></tr>`).join('')}</tbody></table></div>` : ''}
${e.reasons.length ? `<h3>What the codes mean</h3><dl class="ins-reasons">${e.reasons.map((r) => `<dt class="ins-mono">${esc(r.code)}</dt><dd>${esc(r.plain)}</dd>`).join('')}</dl>` : ''}
<p class="tdc-muted">Confirm adds a commlog with this summary to the chart. Posting the payment stays in Open Dental.</p>`;
}

function verifyForm(draft) {
  return `<section class="ins-summary"><h3>Mark benefits verified</h3>
<p>Adds a commlog "Benefits verified" to the chart${draft.note ? ` with: <strong>${esc(draft.note)}</strong>` : ''}, and sets Open Dental's Insurance Verification date.</p></section>`;
}

function draftForm(who, draft, { candidates, current, canConfirm, canWrite, writeNote }) {
  const b = esc(who.base);
  const body = draft.kind === CARD ? cardForm(draft, { candidates, current })
    : draft.kind === BOOKLET ? bookletForm(draft)
      : draft.kind === EOB ? eobForm(draft)
        : verifyForm(draft);
  return `<form class="tdc-form ins-draft" method="post" action="${b}/draft/${esc(draft.id)}" id="draft-form">
<input type="hidden" name="version" value="${draft.version}">
${body}
${writeNote ? callout('info', 'Confirm is off for this patient', `<p>${esc(writeNote)}</p>`) : ''}
${!canWrite ? callout('info', 'Saving waits for the Connector', '<p>Open Dental can\'t take insurance changes from this module yet (docs/connector-requests.md). You can check everything; Confirm will say so and write nothing.</p>') : ''}
<div class="ins-tools ins-sticky">
  ${canConfirm ? '<button class="tdc-btn tdc-btn-primary" type="submit" name="action" value="confirm">Confirm</button>' : '<span class="tdc-muted">Front desk, admin or owner confirms.</span>'}
  <button class="tdc-btn" type="submit" name="action" value="save">Save changes</button>
  <button class="tdc-btn" type="submit" name="action" value="discard" data-confirm="Throw this away? Nothing has been written.">Discard</button>
</div>
</form>`;
}

function draftPage(who, opts, { draft, patient, flash, ...rest }) {
  return layout(who, { title: KIND_WORDS[draft.kind], ...opts }, `${pagehead({ icon: 'check', title: `${KIND_WORDS[draft.kind]}: ${patientName(patient) || `Patient #${draft.patNum}`}`, count: `#${draft.patNum}`, help: 'Check every field against the card or document, then Confirm. Nothing is written before Confirm.' })}
${flash ? callout('alert', flash) : ''}
${draft.kind === CARD ? '<p class="tdc-muted">The photo isn\'t kept. Check against the card itself.</p>' : ''}
${draftForm(who, draft, rest)}`);
}

function donePage(who, opts, { result, patient, patNum }) {
  const b = esc(who.base);
  const head = result.allOk ? 'Saved and checked' : 'Saved: check Open Dental';
  return layout(who, { title: head, ...opts }, `${pagehead({ icon: !result.allOk ? 'alert' : ['card', 'booklet', 'verify'].includes(result.kind) ? 'shield-check' : 'check', title: head, count: `#${patNum}`, status: result.allOk ? 'ok' : 'warn' })}
${result.readBackError ? callout('warn', result.readBackError) : ''}
<section class="tdc-card"><h3>${esc(patientName(patient) || `Patient #${patNum}`)}: read back from Open Dental</h3>
<table class="tdc-table"><tbody>${result.checks.map((c) => `<tr><th scope="row">${esc(c.what)}</th><td>${esc(c.value)}</td><td>${c.ok ? '<span class="tdc-badge-ok">✓ Matches</span>' : '<span class="tdc-badge-alert">Doesn\'t match</span>'}</td></tr>`).join('')}</tbody></table>
${result.commlog ? `<p class="tdc-muted">Commlog #${result.commlog} added to the chart.</p>` : ''}
</section>
<div class="ins-tools"><a class="tdc-btn tdc-btn-primary" href="${b}/patient/${patNum}">Back to the patient</a><a class="tdc-btn" href="${b}/patient/${patNum}/print">Print for patient</a></div>`);
}

// ---------------------------------------------------------------- patient sheet (print)
function freqPlain(f) {
  if (f.coveredNow) return `${f.category}: ${f.limit || 'covered'}. Covered now.`;
  if (f.nextCovered) return `${f.category}: ${f.limit}. Next one covered after ${longDate(f.nextCovered)}.`;
  return `${f.category}: ${f.limit || 'no limit on file'}.`;
}

function printPage(who, opts, { patient, bd, today }) {
  const p = bd.plans[0] || null;
  const t = plannedTotals(bd.planned);
  const covRows = p && p.coverage.length ? `<h3>What your plan pays</h3><table class="tdc-table"><tbody>${p.coverage.map((c) => `<tr><th scope="row">${esc(CATEGORY_WORDS[c.category] || c.name)}</th><td class="ins-mono">${c.percent}%</td></tr>`).join('')}</tbody></table>` : '';
  const limits = [...bd.frequencies.map(freqPlain), ...(p ? p.limits.map((l) => `${l.name}: ${l.rule}.`) : [])];
  return layout(who, { title: 'Patient sheet', bodyClass: 'ins-print-page', ...opts }, `<div class="ins-noprint ins-tools"><button class="tdc-btn tdc-btn-primary" type="button" data-print>Print</button><a class="tdc-btn" href="${esc(who.base)}/patient/${patient.PatNum}">Back</a><span class="tdc-muted">Not saved anywhere: printed from this screen only.</span></div>
<article class="ins-sheet">
  <header class="ins-sheet-head"><img class="ins-sheet-logo" src="/shared/logo-horizontal.png" alt=""><div><strong class="ins-sheet-practice" data-practice-name>Your dental office</strong><div class="tdc-muted">Your dental benefits · ${esc(longDate(today))}</div></div></header>
  <h2>${esc(patient.FName)} ${esc(patient.LName)}</h2>
  ${p ? `<p><strong>${esc(p.carrier)}</strong>${p.groupName ? `, ${esc(p.groupName)}` : ''}${bd.plans.length > 1 ? ` (and ${esc(bd.plans.slice(1).map((x) => x.carrier).join(', '))} as ${bd.plans.length > 2 ? 'other plans' : 'your second plan'})` : ''}.</p>
  <h3>This year</h3><ul class="ins-list">
    ${p.annualMax !== null ? `<li>Your plan pays up to <strong>${money(p.annualMax)}</strong> a year. About <strong>${money(p.remaining)}</strong> is left${p.benefitYearStart ? ` (your plan year started ${esc(longDate(p.benefitYearStart))})` : ''}.</li>` : ''}
    ${p.deductible !== null && p.deductible !== undefined ? `<li>Deductible: ${money(p.deductible)}${p.deductibleMet !== null ? `, ${p.deductibleMet >= p.deductible ? 'already met' : `${money(Math.max(0, p.deductible - p.deductibleMet))} still to meet`}` : ''}.</li>` : ''}
  </ul>${covRows}` : '<p>We have no dental insurance on file for you.</p>'}
  ${limits.length ? `<h3>How often it's covered</h3><ul class="ins-list">${limits.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}
  ${bd.planned.length ? `<h3>Your planned treatment</h3><div class="ins-table-wrap" tabindex="0" role="region" aria-label="Table (scrolls sideways)"><table class="tdc-table"><thead><tr><th>Treatment</th><th>Fee</th><th>Your part (estimate)</th></tr></thead><tbody>${bd.planned.map((l) => `<tr><td>${esc(l.descript || l.categoryWords)}${l.tooth ? `, tooth ${esc(l.tooth)}` : ''}</td><td class="ins-mono">${money(l.fee)}</td><td class="ins-mono">${l.patient === null ? 'ask us' : money(l.patient)}</td></tr>`).join('')}</tbody>
  <tfoot><tr><th>Total</th><td class="ins-mono">${money(t.fee)}</td><td class="ins-mono">${t.unknown === bd.planned.length ? 'ask us' : `${money(t.patient)}${t.unknown ? ' + items to confirm' : ''}`}</td></tr></tfoot></table></div>` : ''}
  <p class="ins-notice"><strong>${esc(SHEET_NOTICE)}</strong></p>
</article>`);
}

// ---------------------------------------------------------------- history, settings
function historyPage(who, opts, { entries, nameOf, all }) {
  const b = esc(who.base);
  const rows = entries.map((h) => `<div class="tdc-row" data-status="${h.result === 'written' ? (h.readBackOk === false ? 'warn' : 'ok') : 'new'}">
<div class="ins-grow"><strong>${esc(KIND_WORDS[h.kind] || h.kind)} · ${esc(nameOf(h.patNum))}</strong>
<div class="tdc-muted">${h.result === 'written' ? `Confirmed by ${esc(h.by.name || h.by.user)}` : `Discarded by ${esc(h.by.name || h.by.user)}`}${h.planNum ? ` · plan #${h.planNum}` : ''}${h.changed && h.changed.length ? ` · ${esc(h.changed.join(', '))}` : ''}${h.readSeconds ? ` · read in ${Number(h.readSeconds)} s` : ''}${h.result === 'written' && h.readBackOk === false ? ' · read-back didn\'t match' : ''}</div></div>
<span class="ins-mono">${esc(rowWhen(h.at))}</span></div>`).join('');
  return layout(who, { title: 'History', current: '/history', ...opts }, `${pagehead({ icon: 'history', title: 'History', count: plural(entries.length, 'entry', 'entries'), help: 'Who confirmed what, and when. Documents and photos are never kept.' })}
${opts.canSettings ? `<nav class="tdc-seg" aria-label="Whose"><a class="tdc-btn" href="${b}/history"${all ? '' : ' aria-current="page"'}>Mine</a><a class="tdc-btn" href="${b}/history?all=1"${all ? ' aria-current="page"' : ''}>Everyone</a></nav>` : ''}
${entries.length ? `<div class="tdc-list">${rows}</div>` : '<div class="ins-empty"><strong>Nothing yet.</strong> Confirmed cards, booklets and EOBs show here.</div>'}`);
}

function settingsPage(who, opts, { settings, defaultModel, openDental, demoOnly, writePatNums, saved, keys, canWrite, claudeTest = null }) {
  const b = esc(who.base);
  return layout(who, { title: 'Settings', current: '/settings', ...opts }, `${pagehead({ icon: 'settings', title: 'Settings' })}
${saved ? callout('ok', 'Saved.') : ''}
<form class="tdc-card tdc-form" method="post" action="${b}/settings">
  <label>Claude model <input name="model" value="${esc(settings.model)}" placeholder="${esc(defaultModel)}" maxlength="80"></label>
  <p class="tdc-muted">Leave empty for ${esc(defaultModel)}.</p>
  <button class="tdc-btn tdc-btn-primary" type="submit">Save</button>
</form>
<form class="tdc-card tdc-form" method="post" action="${b}/settings">
  <h3>Test Claude</h3>
  <p class="tdc-muted">Sends one invented card (no patient data) with the Anthropic key and model above, the same way reading a card does.</p>
  ${claudeTest ? callout(claudeTest.ok ? 'ok' : 'alert', claudeTest.ok ? 'Claude read the test card.' : 'Claude didn\'t work', `<p>${esc(claudeTest.text)}</p>`) : ''}
  <button class="tdc-btn" type="submit" name="action" value="test-claude">Test Claude</button>
</form>
<section class="tdc-card"><h3>Status</h3><table class="tdc-table"><tbody>
<tr><th scope="row">Open Dental</th><td>${openDental === 'demo' ? 'Demo database' : openDental === 'real' ? 'The practice\'s own' : 'Not connected'}${demoOnly ? ' (test setup: demo only)' : ''}</td></tr>
<tr><th scope="row">Saving to Open Dental</th><td>${canWrite ? 'Ready' : 'Waiting for the Connector\'s insurance tools'}</td></tr>
<tr><th scope="row">On real data, Confirm writes to</th><td>${writePatNums === 'all' ? 'any patient' : `PatNum ${esc(writePatNums.join(', '))} only (testing)`}</td></tr>
${keys.map((k) => `<tr><th scope="row">${esc(k.name)}</th><td>${k.set ? `<span class="tdc-badge-ok">Set ✓</span> <span class="tdc-muted">${esc(k.from)}</span>` : '<span class="tdc-badge-warn">Not set</span>'}</td></tr>`).join('')}
</tbody></table></section>`);
}

module.exports = {
  esc, money, layout, messagePage, pausedPage, homePage, breakdownPage, readPage, draftPage, draftForm, donePage, printPage, historyPage, settingsPage,
  setTimeZone, getTimeZone, patientName, SHEET_NOTICE, KIND_WORDS, ymdDate, benefitsLeft,
};
