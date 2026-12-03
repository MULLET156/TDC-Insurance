'use strict';
// Confirm: the ONLY place this module writes to Open Dental. Copied from Voice
// Charting's design:
// - only owner, admin or front may Confirm;
// - real Open Dental: any patient (WRITE_PATNUMS default "all", Ryan 2026-12-02), or
//   only the patients listed in WRITE_PATNUMS; the demo Open Dental: any invented patient;
// - it runs the shared core/ insurance tools (they check the patient, validate every
//   input, never delete, never sign, and read back what they wrote);
// - progress is saved after every step, so a retry never writes the same thing twice;
// - afterwards everything is read back again from Open Dental for the person who confirmed.
const { fromOpenDental } = require('./breakdown');
const { compareBooklet } = require('./compare');
const { CARD, BOOKLET, EOB } = require('./drafting');
const { RELATIONSHIP } = require('../vendor/opendental-core/insurance-tools');

/** Our relationship number (Open Dental's database order) → the API's word. */
function relationshipWord(n) {
  const w = RELATIONSHIP[Number(n)];
  if (!w) throw new ConfirmError('Pick how the patient is related to the subscriber.');
  return w;
}

const CONFIRM_ROLES = ['owner', 'admin', 'front'];
const VERIFY = 'verify';

class ConfirmError extends Error {}

function writeAllowed({ openDental, writePatNums }, patNum) {
  if (openDental === 'demo') return { ok: true };
  if (writePatNums === 'all') return { ok: true };
  if (Array.isArray(writePatNums) && writePatNums.includes(Number(patNum))) return { ok: true };
  const list = Array.isArray(writePatNums) ? writePatNums : [];
  return { ok: false, why: `Testing: saving goes only to the test patient${list.length > 1 ? 's' : ''} (PatNum ${list.join(', ')}). This is PatNum ${patNum}, so nothing was written.` };
}

/** WRITE_PATNUMS: "all" (the default, Ryan 2026-12-02), or patient numbers separated by commas to limit Confirm while testing. */
function parseWritePatNums(text) {
  const t = String(text ?? '').trim();
  if (!t) return 'all';
  if (t.toLowerCase() === 'all') return 'all';
  const nums = t.split(/[\s,]+/).filter(Boolean).map(Number);
  if (nums.some((n) => !Number.isInteger(n) || n <= 0)) throw new Error('WRITE_PATNUMS must be patient numbers (e.g. 8133) or "all".');
  return nums;
}

const usDate = (ymd) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || '')); return m ? `${Number(m[2])}/${Number(m[3])}/${m[1]}` : ''; };
const clip = (t, n = 2000) => String(t || '').slice(0, n);

/** The commlog text for each kind of Confirm. What staff see in Open Dental's chart. */
function commlogText(draft, who, today) {
  const by = `${usDate(today)} by ${who.name || who.user}`;
  if (draft.kind === CARD) {
    const f = draft.fields;
    return clip(`Insurance card read ${by} (TDC Insurance): ${f.carrier}${f.groupNumber ? `, group ${f.groupNumber}` : ''}. Coverage ${draft.coverage.action === 'update' ? 'updated' : 'added'} as ${draft.coverage.ordinal === 2 ? 'secondary' : 'primary'}.`);
  }
  if (draft.kind === BOOKLET) {
    const d = draft.doc;
    const lines = [`Benefits verified ${by} from the plan's booklet/summary (TDC Insurance).`];
    const changed = (draft.differences || []).filter((x) => x.change && draft.selected.includes(x.key));
    if (changed.length) lines.push(`Updated in the plan: ${changed.map((x) => `${x.what} ${x.od} -> ${x.doc}`).join('; ')}.`);
    const info = (draft.differences || []).filter((x) => !x.change && !x.same && x.doc);
    if (info.length) lines.push(`Also stated: ${info.map((x) => `${x.what}: ${x.doc}`).join('; ')}.`);
    if (d.ageLimits && d.ageLimits.length) lines.push(`Age limits: ${d.ageLimits.join('; ')}.`);
    return clip(lines.join('\n'));
  }
  if (draft.kind === EOB) {
    const e = draft.doc;
    const money = (n) => (n === null || n === undefined ? '?' : `$${n.toFixed(2)}`);
    const lines = [`EOB reviewed ${by} (TDC Insurance)${e.carrier ? `: ${e.carrier}` : ''}${e.claimNumber ? `, claim ${e.claimNumber}` : ''}. Insurance paid ${money(e.totalPaid)}; patient owes ${money(e.totalPatientOwes)}.`];
    if (e.reasons.length) lines.push(`Reasons: ${e.reasons.map((r) => `${r.code}: ${r.plain}`).join(' | ')}`);
    return clip(lines.join('\n'));
  }
  if (draft.kind === VERIFY) return clip(`Benefits verified ${by} (TDC Insurance)${draft.note ? `: ${draft.note}` : '.'}`);
  throw new ConfirmError('Unknown draft type.');
}

async function addCommlog({ od, draft, who, today, save }) {
  if (draft.steps.commlog) return draft.steps.commlog;
  // An earlier try may have saved it even though it didn't come back as done (a timeout, or
  // the core's read-back missing it: opendental-claude#71). Look before writing a second one.
  if (draft.steps.commlogNote && od.findCommlog) {
    const found = await od.findCommlog(draft.patNum, draft.steps.commlogNote);
    if (found) { draft.steps.commlog = found; await save(draft); return found; }
  }
  const note = draft.steps.commlogNote || commlogText(draft, who, today);
  draft.steps.commlogNote = note; // the same text on every retry, so it can be found
  await save(draft);
  let r;
  try {
    r = await od.write('od_add_commlog', { pat_num: draft.patNum, note });
  } catch (e) {
    if (e.code === 'not_applied') throw new ConfirmError('Open Dental took the commlog but couldn\'t confirm it. Press Confirm again: it checks the chart first and won\'t add a second one.');
    throw e;
  }
  const n = Number(r.results && r.results.CommlogNum);
  if (!n) throw new ConfirmError('Open Dental did not return the commlog number. Press Confirm again: it checks the chart first and won\'t add a second one.');
  draft.steps.commlog = n;
  await save(draft);
  return n;
}

/**
 * Sets Open Dental's own Insurance Verification date (od_ins_mark_verified), when the
 * core has that tool; the commlog is written either way. One step per coverage, saved.
 * @param {Array<{ patPlanNum: number, kind: 'enrollment'|'benefits' }>} items
 */
async function markVerified({ od, draft, save, items }) {
  if (!od.has || !od.has('od_ins_mark_verified')) return null;
  draft.steps.verified = draft.steps.verified || [];
  for (const it of items.filter((x) => Number(x.patPlanNum) > 0)) {
    const key = `${it.patPlanNum}:${it.kind}`;
    if (draft.steps.verified.includes(key)) continue;
    await od.write('od_ins_mark_verified', { pat_num: draft.patNum, pat_plan_num: Number(it.patPlanNum), kind: it.kind });
    draft.steps.verified.push(key);
    await save(draft);
  }
  return draft.steps.verified.length;
}
const verifiedCheck = (n) => (n ? [{ what: 'Verification date in Open Dental', ok: true, value: 'set' }] : []);

async function readBreakdown(od, patNum, today) {
  return fromOpenDental(await od.insuranceRows(patNum), { today });
}

async function confirmCard({ od, draft, who, today, save }) {
  const f = draft.fields;
  const c = draft.coverage;
  if (!f.carrier || !f.memberId) throw new ConfirmError('Carrier and member ID are needed. Fill them in from the card.');
  // Everything that can be checked here is checked before anything is written.
  const subscriber = c.subscriber === 'self' ? draft.patNum : Number(c.subscriber);
  if (!Number.isInteger(subscriber) || subscriber <= 0) throw new ConfirmError('Who is the subscriber? Choose "the patient" or type the subscriber\'s PatNum.');
  const rel = relationshipWord(c.relationship);
  if (c.action !== 'update') {
    if (rel === 'Self' && subscriber !== draft.patNum) throw new ConfirmError('"Self" means the patient is the subscriber. Leave Subscriber empty, or pick how the patient is related to them.');
    if (rel !== 'Self' && subscriber === draft.patNum) throw new ConfirmError('The patient is the subscriber, so the relationship is "Self". Or type the subscriber\'s PatNum.');
  }
  if (!/^[A-Za-z0-9 -]+$/.test(f.memberId)) throw new ConfirmError('The member ID may only have letters, numbers, spaces and dashes. Check it against the card.');
  // 1. The plan: an existing one, or a new one (made once).
  let planNum = draft.plan.choice === 'existing' ? Number(draft.plan.planNum) : Number(draft.steps.planNum || 0);
  if (draft.plan.choice === 'existing' && !planNum) throw new ConfirmError('Pick which plan this card belongs to, or choose "New plan".');
  if (draft.plan.choice === 'new' && !planNum) {
    const r = await od.write('od_ins_create_plan', {
      carrier_name: f.carrier, elect_id: f.payerId || undefined, phone: f.phone || undefined, address: f.claimsAddress || undefined,
      group_name: f.groupName || undefined, group_num: f.groupNumber || undefined,
    });
    planNum = Number(r.results && r.results.PlanNum);
    if (!planNum) throw new ConfirmError('Open Dental did not return the new plan. Check Open Dental before trying again.');
    draft.steps.planNum = planNum;
    await save(draft);
  }
  // 2. The patient's coverage.
  if (!draft.steps.coverage) {
    if (c.action === 'update') {
      const exp = c.expect || {};
      // Only fields that change; expect = what Open Dental showed for each (opendental-claude#56).
      const changes = {}; const expect = {};
      if (f.memberId !== exp.subscriber_id) { changes.subscriber_id = f.memberId; expect.subscriber_id = exp.subscriber_id ?? ''; }
      if (rel !== exp.relationship) { changes.relationship = rel; expect.relationship = exp.relationship ?? ''; }
      if (!Object.keys(changes).length) { draft.steps.coverage = { patPlanNum: Number(c.patPlanNum), insSubNum: null, unchanged: true }; await save(draft); }
      const r = Object.keys(changes).length ? await od.write('od_ins_update_coverage', {
        pat_num: draft.patNum, pat_plan_num: Number(c.patPlanNum), changes, expect,
      }) : { results: {} };
      draft.steps.coverage = { patPlanNum: Number(c.patPlanNum), insSubNum: Number(r.results && r.results.InsSubNum) || null };
    } else {
      const r = await od.write('od_ins_add_coverage', {
        pat_num: draft.patNum, plan_num: planNum, subscriber_pat_num: subscriber, subscriber_id: f.memberId,
        relationship: rel, ordinal: Number(c.ordinal) || 1,
      });
      const patPlanNum = Number(r.results && r.results.PatPlanNum);
      if (!patPlanNum) throw new ConfirmError('Open Dental did not return the new coverage. Check Open Dental before trying again.');
      draft.steps.coverage = { patPlanNum, insSubNum: Number(r.results.InsSubNum) || null };
    }
    await save(draft);
  }
  await addCommlog({ od, draft, who, today, save });
  const verified = await markVerified({ od, draft, save, items: [{ patPlanNum: draft.steps.coverage.patPlanNum, kind: 'enrollment' }] });
  // 3. Read back.
  let readBackError = ''; let plan = null;
  try {
    const b = await readBreakdown(od, draft.patNum, today);
    plan = b.plans.find((p) => p.patPlanNum === draft.steps.coverage.patPlanNum) || b.plans.find((p) => p.planNum === planNum) || null;
  } catch (e) { readBackError = `Everything was sent, but reading it back failed (${e.message}). Check the patient's insurance in Open Dental.`; }
  const checks = plan ? [
    { what: 'Carrier', ok: plan.carrier.toUpperCase().includes(f.carrier.toUpperCase().slice(0, 6)) || f.carrier.toUpperCase().includes(plan.carrier.toUpperCase().slice(0, 6)), value: plan.carrier },
    { what: 'Member ID', ok: plan.subscriberId === f.memberId, value: plan.subscriberId },
    { what: 'Group number', ok: !f.groupNumber || plan.groupNum === f.groupNumber, value: plan.groupNum },
    { what: 'Order', ok: plan.ordinal === (Number(c.ordinal) || 1), value: plan.label },
  ] : [];
  if (!plan && !readBackError) readBackError = 'The new coverage wasn\'t found when reading back. Check the patient\'s insurance in Open Dental.';
  checks.push(...verifiedCheck(verified));
  return { kind: CARD, planNum, created: draft.plan.choice === 'new', checks, commlog: draft.steps.commlog, readBackError, allOk: !readBackError && checks.every((x) => x.ok) };
}

async function confirmBooklet({ od, draft, who, today, save }) {
  const planNum = Number(draft.planNum);
  if (!planNum) throw new ConfirmError('Pick which of the patient\'s plans this document is for.');
  const todo = (draft.differences || []).filter((d) => d.change && draft.selected.includes(d.key));
  if ((draft.patientsOnPlan || 0) > 1 && todo.length && !draft.sharedOk) {
    throw new ConfirmError(`This plan is used by ${draft.patientsOnPlan} patients. Tick "Change it for all ${draft.patientsOnPlan} patients" to go ahead.`);
  }
  // One call for all the plan's changes (the core checks them all before saving any).
  // Retry-safe without a step per line: just before writing, Open Dental is read again;
  // a line that already matches the document was saved on an earlier try and is skipped,
  // and a line where Open Dental now holds something other than what the person saw stops
  // everything (someone changed it in between). Only what's left is sent.
  if (todo.length && !draft.steps.benefitsSaved) {
    const fresh = (await readBreakdown(od, draft.patNum, today)).plans.find((p) => p.planNum === planNum);
    if (!fresh) throw new ConfirmError('That plan is no longer on this patient. Nothing was written.');
    const now = compareBooklet(draft.doc, fresh, draft.covcats || []);
    const send = [];
    for (const d of todo) {
      const cur = now.find((x) => x.key === d.key);
      if (!cur || cur.same) continue; // already saved
      if (cur.od !== d.od) throw new ConfirmError(`Open Dental changed since this was read (${d.what}: was ${d.od}, now ${cur.od}). Nothing more was written; discard this and read the document again.`);
      send.push(cur.change);
    }
    if (send.length) await od.write('od_ins_set_benefits', { plan_num: planNum, changes: send });
    draft.steps.benefitsSaved = true;
    await save(draft);
  }
  await addCommlog({ od, draft, who, today, save });
  const verified = await markVerified({ od, draft, save, items: [{ patPlanNum: draft.patPlanNum, kind: 'benefits' }] });
  // Read back: every change made must now match the document.
  let readBackError = ''; let checks = [];
  try {
    const b = await readBreakdown(od, draft.patNum, today);
    const plan = b.plans.find((p) => p.planNum === planNum);
    if (!plan) throw new Error('the plan is no longer on this patient');
    const again = compareBooklet(draft.doc, plan, draft.covcats || []);
    checks = todo.map((d) => { const now = again.find((x) => x.key === d.key); return { what: d.what, ok: !!now && now.same, value: now ? now.od : '' }; });
  } catch (e) { readBackError = `Everything was sent, but reading it back failed (${e.message}). Check the plan's benefits in Open Dental.`; }
  checks.push(...verifiedCheck(verified));
  return { kind: BOOKLET, planNum, changed: todo.length, checks, commlog: draft.steps.commlog, readBackError, allOk: !readBackError && checks.every((x) => x.ok) };
}

async function confirmCommlogOnly({ od, draft, who, today, save }) {
  const n = await addCommlog({ od, draft, who, today, save });
  const verified = draft.kind === VERIFY ? await markVerified({ od, draft, save, items: (draft.patPlanNums || []).map((pp) => ({ patPlanNum: pp, kind: 'benefits' })) }) : null;
  return { kind: draft.kind, commlog: n, checks: [{ what: 'Commlog added', ok: true, value: `#${n}` }, ...verifiedCheck(verified)], readBackError: '', allOk: true };
}

/** Runs Confirm. `save` persists progress. Returns the read-back. */
async function confirmDraft({ od, draft, who, policy, save, today }) {
  if (!who.roles.some((r) => CONFIRM_ROLES.includes(r))) throw new ConfirmError('Only the front desk, an admin or the owner can Confirm. Doctors and hygienists can view and print.');
  const allowed = writeAllowed(policy, draft.patNum);
  if (!allowed.ok) throw new ConfirmError(allowed.why);
  if (!od.canWrite()) throw new ConfirmError('Saving to Open Dental waits for the Connector\'s insurance tools (docs/connector-requests.md). Nothing was written. Everything on this page can still be checked and printed.');
  draft.steps = draft.steps || {};
  if (draft.kind === CARD) return confirmCard({ od, draft, who, today, save });
  if (draft.kind === BOOKLET) return confirmBooklet({ od, draft, who, today, save });
  if (draft.kind === EOB || draft.kind === VERIFY) return confirmCommlogOnly({ od, draft, who, today, save });
  throw new ConfirmError('Unknown draft type.');
}

module.exports = { confirmDraft, writeAllowed, parseWritePatNums, commlogText, ConfirmError, CONFIRM_ROLES, VERIFY };
