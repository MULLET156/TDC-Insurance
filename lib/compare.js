'use strict';
// Compares what a document says with what Open Dental has, field by field.
// Done here in code, never by Claude, so the "before" values on the Confirm
// screen are exactly what Open Dental holds. Each difference that can be saved
// carries the benefit-table change it would make, with the value seen ("expect"),
// so writer.js refuses if Open Dental changed in between.
const { covcatCategory, limitWords, CATEGORY_WORDS } = require('./breakdown');
// The core's own word lists (Open Dental's API words, in the database's number order),
// so the reports' numbers translate exactly as the write tools expect.
const { TIME_PERIOD, QUANTITY_QUALIFIER } = require('../vendor/opendental-core/insurance-tools');

/** Report number → the API's word (e.g. TimePeriod 2 → "CalendarYear"). */
const word = (list, n) => { const w = list[Number(n)]; if (!w) throw new Error(`Unknown code ${n}`); return w; };
const yearWord = (benefitYear, b) => (benefitYear === 'plan' ? 'ServiceYear' : benefitYear === 'calendar' ? 'CalendarYear' : (b ? word(TIME_PERIOD, b.TimePeriod) : 'CalendarYear'));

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
/** Our frequency fields (numbers) → the write tool's set (words). */
const freqSet = (w) => ({ quantity: w.Quantity, quantity_qualifier: word(QUANTITY_QUALIFIER, w.QuantityQualifier), time_period: word(TIME_PERIOD, w.TimePeriod) });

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
    const tp = yearWord(doc.benefitYear, b);
    add({
      key: 'annualMax', what: 'Annual maximum', od: money(od), doc: money(doc.annualMax), same: od === doc.annualMax,
      change: od === doc.annualMax ? null : b
        ? { benefit_num: Number(b.BenefitNum), set: { monetary_amt: doc.annualMax }, expect: { monetary_amt: od } }
        : { set: { benefit_type: 'Limitations', monetary_amt: doc.annualMax, time_period: tp, coverage_level: 'Individual', cov_cat_num: 0 } },
    });
  }
  // Deductible (individual).
  if (doc.deductibleIndividual !== null) {
    const b = rows.find((r) => Number(r.BenefitType) === 2 && !Number(r.CodeNum) && !Number(r.CovCatNum) && Number(r.CoverageLevel) !== 2);
    const od = b ? Number(b.MonetaryAmt) : null;
    add({
      key: 'deductible', what: 'Deductible (each person)', od: money(od), doc: money(doc.deductibleIndividual), same: od === doc.deductibleIndividual,
      change: od === doc.deductibleIndividual ? null : b
        ? { benefit_num: Number(b.BenefitNum), set: { monetary_amt: doc.deductibleIndividual }, expect: { monetary_amt: od } }
        : { set: { benefit_type: 'Deductible', monetary_amt: doc.deductibleIndividual, time_period: yearWord(doc.benefitYear, null), coverage_level: 'Individual', cov_cat_num: 0 } },
    });
  }
  if (doc.deductibleFamily !== null) {
    const b = rows.find((r) => Number(r.BenefitType) === 2 && !Number(r.CodeNum) && !Number(r.CovCatNum) && Number(r.CoverageLevel) === 2);
    const od = b ? Number(b.MonetaryAmt) : null;
    add({
      key: 'deductibleFamily', what: 'Deductible (family)', od: money(od), doc: money(doc.deductibleFamily), same: od === doc.deductibleFamily,
      change: od === doc.deductibleFamily ? null : b
        ? { benefit_num: Number(b.BenefitNum), set: { monetary_amt: doc.deductibleFamily }, expect: { monetary_amt: od } }
        : { set: { benefit_type: 'Deductible', monetary_amt: doc.deductibleFamily, time_period: yearWord(doc.benefitYear, null), coverage_level: 'Family', cov_cat_num: 0 } },
    });
  }
  // Coverage % per category. "Basic" and "major" (what booklets often say) apply to the
  // office's own Basic/Major category when Open Dental has one, else to each category they
  // cover. Nothing is dropped silently: what can't be compared is listed as not compared.
  const GROUPS = { basic: ['restorative', 'endo', 'perio', 'surgery'], major: ['crowns', 'prosth', 'implants'] };
  const named = new Set(doc.coverage.map((c) => c.category));
  const hasCat = (cat) => rows.some((r) => Number(r.BenefitType) === 1 && Number(r.CovCatNum) && covcatCategory(r.CovCatName) === cat) || covcats.some((k) => covcatCategory(k.Description) === cat);
  const wanted = [];
  for (const c of doc.coverage) {
    if (GROUPS[c.category] && !hasCat(c.category)) {
      // the booklet's own figure for a named service wins over its group figure
      for (const sub of GROUPS[c.category]) if (!named.has(sub)) wanted.push({ category: sub, percent: c.percent, via: c.category });
    } else wanted.push(c);
  }
  for (const c of wanted) {
    const b = rows.find((r) => Number(r.BenefitType) === 1 && Number(r.CovCatNum) && covcatCategory(r.CovCatName) === c.category);
    const od = b ? Number(b.Percent) : null;
    const cat = covcats.find((k) => covcatCategory(k.Description) === c.category);
    const what = `Coverage: ${CATEGORY_WORDS[c.category]}${c.via ? ` (${CATEGORY_WORDS[c.via].toLowerCase()})` : ''}`;
    if (od === c.percent) { add({ key: `cov:${c.category}`, what, od: pctWords(od), doc: pctWords(c.percent), same: true }); continue; }
    if (b) add({ key: `cov:${c.category}`, what, od: pctWords(od), doc: pctWords(c.percent), change: { benefit_num: Number(b.BenefitNum), set: { percent: c.percent }, expect: { percent: od } } });
    else if (cat) add({ key: `cov:${c.category}`, what, od: pctWords(null), doc: pctWords(c.percent), change: { set: { benefit_type: 'CoInsurance', cov_cat_num: Number(cat.CovCatNum), percent: c.percent, time_period: 'None', coverage_level: 'None' } } });
    else add({ key: `cov:${c.category}`, what, od: 'not compared', doc: pctWords(c.percent), note: 'Not compared: Open Dental has no coverage category for this. Add it in Open Dental by hand.' });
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
        ? { benefit_num: Number(b.BenefitNum), set: freqSet(want), expect: { quantity: Number(b.Quantity), quantity_qualifier: word(QUANTITY_QUALIFIER, b.QuantityQualifier), time_period: word(TIME_PERIOD, b.TimePeriod) } }
        : { set: { benefit_type: 'Limitations', proc_code: f.code, coverage_level: 'None', ...freqSet(want) } },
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

module.exports = { compareBooklet, compareCard, freqFields, freqMeaning, money, pctWords, word };
