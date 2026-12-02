'use strict';
// Compares what a document says with what Open Dental has, field by field.
// Done here in code, never by Claude, so the "before" values on the Confirm
// screen are exactly what Open Dental holds. Each difference that can be saved
// carries the benefit-table change it would make, with the value seen ("expect"),
// so writer.js refuses if Open Dental changed in between.
const { covcatCategory, limitWords, CATEGORY_WORDS } = require('./breakdown');

const money = (n) => (n === null || n === undefined ? 'not on file' : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`);
const pctWords = (n) => (n === null || n === undefined ? 'not on file' : `${n}%`);
const planLevel = (b) => !Number(b.PatPlanNum);

/** Booklet frequency → Open Dental benefit fields. */
function freqFields(f) {
  switch (f.per) {
    case 'calendar_year': return { Quantity: f.count, QuantityQualifier: 1, TimePeriod: 2 };
    case '12_months': return { Quantity: f.count, QuantityQualifier: 1, TimePeriod: 5 };
    case 'lifetime': return { Quantity: f.count, QuantityQualifier: 1, TimePeriod: 3 };
    case 'n_years': return f.n ? { Quantity: f.n, QuantityQualifier: 4, TimePeriod: 0 } : null;
    case 'n_months': return f.n ? { Quantity: f.n, QuantityQualifier: 5, TimePeriod: 0 } : null;
    default: return { Quantity: f.count, QuantityQualifier: 1, TimePeriod: 1 };
  }
}
/**
 * What a frequency rule means, whatever way Open Dental stores it:
 * "1 every 12 months" (QuantityQualifier 5, Quantity 12) is the same rule as
 * "1 in the last 12 months" (QuantityQualifier 1, TimePeriod 5, Quantity 1).
 */
function freqMeaning(b) {
  const q = Number(b.Quantity) || 0; const qq = Number(b.QuantityQualifier); const tp = Number(b.TimePeriod);
  if (qq === 5) return `1/${q}m`;
  if (qq === 4) return `1/${q * 12}m`;
  if (qq === 1 || qq === 3) {
    if (tp === 5) return `${q}/12m`;
    if (tp === 3) return `${q}/life`;
    if (tp === 1 || tp === 2 || tp === 0) return `${q}/year`;
  }
  return `raw:${q}:${qq}:${tp}`;
}
const sameFreq = (b, want) => freqMeaning(b) === freqMeaning(want);

/**
 * @param {object} doc     cleaned booklet (drafting.js)
 * @param {object} plan    a breakdown plan at level "full" (has .benefits)
 * @param {Array}  covcats [{ CovCatNum, Description }] from Open Dental
 * @returns {Array} differences: { key, what, od, doc, same, change|null, note }
 */
function compareBooklet(doc, plan, covcats = []) {
  const rows = (plan && plan.benefits ? plan.benefits : []).filter(planLevel);
  const out = [];
  const add = (d) => out.push({ same: false, change: null, note: '', ...d });

  // Annual maximum.
  if (doc.annualMax !== null) {
    const b = rows.find((r) => Number(r.BenefitType) === 5 && !Number(r.CodeNum) && !Number(r.CovCatNum) && Number(r.MonetaryAmt) > 0 && !Number(r.QuantityQualifier) && Number(r.CoverageLevel) !== 2);
    const od = b ? Number(b.MonetaryAmt) : null;
    const tp = doc.benefitYear === 'plan' ? 1 : doc.benefitYear === 'calendar' ? 2 : (b ? Number(b.TimePeriod) : 2);
    add({
      key: 'annualMax', what: 'Annual maximum', od: money(od), doc: money(doc.annualMax), same: od === doc.annualMax,
      change: od === doc.annualMax ? null : { benefit_num: b ? Number(b.BenefitNum) : null, set: b ? { MonetaryAmt: doc.annualMax } : { BenefitType: 5, MonetaryAmt: doc.annualMax, TimePeriod: tp, CoverageLevel: 1, CovCatNum: 0, CodeNum: 0 }, expect: b ? { MonetaryAmt: od } : null },
    });
  }
  // Deductible (individual).
  if (doc.deductibleIndividual !== null) {
    const b = rows.find((r) => Number(r.BenefitType) === 2 && !Number(r.CodeNum) && !Number(r.CovCatNum) && Number(r.CoverageLevel) !== 2);
    const od = b ? Number(b.MonetaryAmt) : null;
    add({
      key: 'deductible', what: 'Deductible (each person)', od: money(od), doc: money(doc.deductibleIndividual), same: od === doc.deductibleIndividual,
      change: od === doc.deductibleIndividual ? null : { benefit_num: b ? Number(b.BenefitNum) : null, set: b ? { MonetaryAmt: doc.deductibleIndividual } : { BenefitType: 2, MonetaryAmt: doc.deductibleIndividual, TimePeriod: doc.benefitYear === 'plan' ? 1 : 2, CoverageLevel: 1, CovCatNum: 0, CodeNum: 0 }, expect: b ? { MonetaryAmt: od } : null },
    });
  }
  if (doc.deductibleFamily !== null) {
    const b = rows.find((r) => Number(r.BenefitType) === 2 && !Number(r.CodeNum) && !Number(r.CovCatNum) && Number(r.CoverageLevel) === 2);
    const od = b ? Number(b.MonetaryAmt) : null;
    add({
      key: 'deductibleFamily', what: 'Deductible (family)', od: money(od), doc: money(doc.deductibleFamily), same: od === doc.deductibleFamily,
      change: od === doc.deductibleFamily ? null : { benefit_num: b ? Number(b.BenefitNum) : null, set: b ? { MonetaryAmt: doc.deductibleFamily } : { BenefitType: 2, MonetaryAmt: doc.deductibleFamily, TimePeriod: doc.benefitYear === 'plan' ? 1 : 2, CoverageLevel: 2, CovCatNum: 0, CodeNum: 0 }, expect: b ? { MonetaryAmt: od } : null },
    });
  }
  // Coverage % per category.
  for (const c of doc.coverage) {
    const b = rows.find((r) => Number(r.BenefitType) === 1 && Number(r.CovCatNum) && covcatCategory(r.CovCatName) === c.category);
    const od = b ? Number(b.Percent) : null;
    const cat = covcats.find((k) => covcatCategory(k.Description) === c.category);
    const what = `Coverage: ${CATEGORY_WORDS[c.category]}`;
    if (od === c.percent) { add({ key: `cov:${c.category}`, what, od: pctWords(od), doc: pctWords(c.percent), same: true }); continue; }
    if (b) add({ key: `cov:${c.category}`, what, od: pctWords(od), doc: pctWords(c.percent), change: { benefit_num: Number(b.BenefitNum), set: { Percent: c.percent }, expect: { Percent: od } } });
    else if (cat) add({ key: `cov:${c.category}`, what, od: pctWords(null), doc: pctWords(c.percent), change: { benefit_num: null, set: { BenefitType: 1, CovCatNum: Number(cat.CovCatNum), Percent: c.percent, TimePeriod: 0, CoverageLevel: 0, CodeNum: 0 }, expect: null } });
    else add({ key: `cov:${c.category}`, what, od: pctWords(null), doc: pctWords(c.percent), note: 'Open Dental has no coverage category for this, so it can\'t be saved here. Add it in Open Dental by hand.' });
  }
  // Frequency limits.
  for (const f of doc.frequencies) {
    const want = freqFields(f);
    const b = rows.find((r) => Number(r.BenefitType) === 5 && String(r.ProcCode || '').toUpperCase() === f.code);
    const what = `How often: ${f.item.replace('_', ' ')} (${f.code})`;
    const odWords = b ? limitWords(b) : 'not on file';
    const docWords = want ? limitWords(want) : f.text;
    if (!want) { add({ key: `freq:${f.code}`, what, od: odWords, doc: f.text, note: 'The document\'s rule couldn\'t be turned into Open Dental\'s limit; set it by hand.' }); continue; }
    if (b && sameFreq(b, want)) { add({ key: `freq:${f.code}`, what, od: odWords, doc: docWords, same: true }); continue; }
    add({
      key: `freq:${f.code}`, what, od: odWords, doc: docWords,
      change: b
        ? { benefit_num: Number(b.BenefitNum), set: want, expect: { Quantity: Number(b.Quantity), QuantityQualifier: Number(b.QuantityQualifier), TimePeriod: Number(b.TimePeriod) } }
        : { benefit_num: null, set: { BenefitType: 5, ProcCode: f.code, CoverageLevel: 0, CovCatNum: 0, ...want }, expect: null },
    });
  }
  // Shown only, not saved to the benefit table.
  for (const w of doc.waitingPeriods) add({ key: `wait:${w.category}`, what: `Waiting period: ${CATEGORY_WORDS[w.category]}`, od: '', doc: w.months ? `${w.months} months` : 'none', note: 'Shown only; goes in the commlog.' });
  if (doc.missingToothClause !== null) add({ key: 'missingTooth', what: 'Missing-tooth clause', od: '', doc: doc.missingToothClause ? 'Yes' : 'No', note: 'Shown only; goes in the commlog.' });
  if (doc.downgrades) add({ key: 'downgrades', what: 'Downgrades', od: '', doc: doc.downgrades, note: 'Shown only; goes in the commlog.' });
  return out;
}

const norm = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Card vs the patient's coverage in Open Dental.
 * @returns {{ match: object|null, differences: Array }}
 *   match: the patient's plan that looks like this card (same carrier), if any.
 */
function compareCard(card, plans = []) {
  const carrier = norm(card.carrier);
  const match = plans.find((p) => carrier && norm(p.carrier) && (norm(p.carrier).includes(carrier) || carrier.includes(norm(p.carrier)))
    && (!card.groupNumber || !p.groupNum || norm(p.groupNum) === norm(card.groupNumber))) || null;
  const diff = [];
  const row = (what, od, doc) => diff.push({ what, od: od || 'not on file', doc: doc || 'not on card', same: norm(od) === norm(doc) || !doc });
  if (match) {
    row('Carrier', match.carrier, card.carrier);
    row('Group number', match.groupNum, card.groupNumber);
    row('Group name', match.groupName, card.groupName);
    row('Member ID', match.subscriberId, card.memberId);
    row('Payer ID', match.electId, card.payerId);
    row('Phone', match.phone, card.phone);
  }
  return { match, differences: diff };
}

module.exports = { compareBooklet, compareCard, freqFields, freqMeaning, money, pctWords };
