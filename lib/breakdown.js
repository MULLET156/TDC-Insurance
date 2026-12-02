'use strict';
// The benefit breakdown: one plain model for a patient's insurance, whatever
// filled it. Today the only source is Open Dental (fromOpenDental). Phase 2 adds
// a live check with the insurer: a second function that returns the same shape
// with source "insurer", merged with merge() so each figure says where it came from.
//
// Every number here is an ESTIMATE based on what's recorded. Pages say so.

// Open Dental's benefit enums.
const BENEFIT_TYPE = { 0: 'ActiveCoverage', 1: 'CoInsurance', 2: 'Deductible', 3: 'CoPayment', 4: 'Exclusions', 5: 'Limitations', 6: 'WaitingPeriod' };
const TIME_PERIOD = { 0: '', 1: 'benefit year', 2: 'calendar year', 3: 'lifetime', 4: 'years', 5: 'in the last 12 months' };
const QUALIFIER = { 0: '', 1: 'services', 2: 'age', 3: 'visits', 4: 'years', 5: 'months' };
const RELATIONSHIP = { 0: 'Self', 1: 'Spouse', 2: 'Child', 3: 'Employee', 4: 'Handicap dependent', 5: 'Significant other', 6: 'Injured plaintiff', 7: 'Life partner', 8: 'Dependent' };
const ORDINAL = { 1: 'Primary', 2: 'Secondary', 3: 'Third', 4: 'Fourth' };

const num = (v) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const round2 = (n) => Math.round(n * 100) / 100;

/**
 * The broad category of a CDT code, in the words a patient knows. Used to pick
 * a coverage % when Open Dental has one per category, and for the patient sheet.
 */
function cdtCategory(code) {
  const c = String(code || '').toUpperCase();
  const m = /^D(\d{4})/.exec(c);
  if (!m) return 'other';
  const n = Number(m[1]);
  if (n >= 200 && n < 400) return 'xray';
  if (n < 1000) return 'diagnostic';
  if (n < 2000) return 'preventive';
  if (n >= 2700 && n < 2800) return 'crowns';
  if (n >= 2950 && n < 2960) return 'crowns'; // core buildups and posts
  if (n < 3000) return 'restorative';
  if (n < 4000) return 'endo';
  if (n < 5000) return 'perio';
  if (n < 6000) return 'prosth';
  if (n < 7000) return 'implants';
  if (n < 8000) return 'surgery';
  if (n < 9000) return 'ortho';
  return 'adjunct';
}

const CATEGORY_WORDS = {
  diagnostic: 'Exams', xray: 'X-rays', preventive: 'Cleanings and prevention', restorative: 'Fillings',
  crowns: 'Crowns', endo: 'Root canals', perio: 'Gum treatment', prosth: 'Dentures and partials',
  implants: 'Implants and bridges', surgery: 'Extractions and surgery', ortho: 'Orthodontics', adjunct: 'Other services', other: 'Other services',
  basic: 'Basic services', major: 'Major services',
};

// Open Dental coverage-category names (covcat.Description) → our categories.
// Practices rename them, so match on words.
const COVCAT_MATCH = [
  [/x-?ray|radiograph/i, 'xray'], [/diag/i, 'diagnostic'], [/prevent|prophy|clean/i, 'preventive'],
  [/\bbasic\b/i, 'basic'], [/\bmajor\b/i, 'major'],
  [/crown|cast/i, 'crowns'], [/endo|root/i, 'endo'], [/perio/i, 'perio'], [/implant/i, 'implants'],
  [/prosth|denture/i, 'prosth'], [/surg|oral\s*surg|extract/i, 'surgery'], [/ortho/i, 'ortho'],
  [/restor|filling/i, 'restorative'], [/adjunct|general/i, 'adjunct'],
];
function covcatCategory(name) {
  for (const [re, cat] of COVCAT_MATCH) if (re.test(String(name || ''))) return cat;
  return null;
}

/** A frequency or other limitation, in plain words. */
function limitWords(b) {
  const q = num(b.Quantity) || 0;
  const qq = Number(b.QuantityQualifier);
  const tp = Number(b.TimePeriod);
  if (qq === 1 || qq === 3) {
    const what = qq === 3 ? 'visit' : '';
    const per = tp === 5 ? 'in any 12 months' : tp === 3 ? 'per lifetime' : TIME_PERIOD[tp] ? `per ${TIME_PERIOD[tp]}` : 'per year';
    return `${q}${what ? ` ${what}${q === 1 ? '' : 's'}` : ''} ${per}`;
  }
  if (qq === 4) return q === 1 ? '1 every year' : `1 every ${q} years`;
  if (qq === 5) return `1 every ${q} months`;
  if (qq === 2) return `up to age ${q}`;
  return '';
}

/** Short name for what a benefit row is about. */
function benefitSubject(b) {
  if (b.ProcCode) return String(b.ProcCode);
  if (b.CodeGroupName) return String(b.CodeGroupName);
  if (b.CovCatName) return String(b.CovCatName);
  return 'General';
}

/**
 * Builds the breakdown from od.insuranceRows(). `level` is "full" (the Connector's
 * insurance reports) or "basic" (only insurance_remaining and xray_history).
 */
function fromOpenDental(raw, { today } = {}) {
  const out = { source: 'opendental', level: raw.level, asOf: today || null, plans: [], frequencies: [], planned: [], notes: [] };

  for (const x of raw.xrays || []) {
    out.frequencies.push({
      category: x.Category, last: x.LastDate || null, limit: x.Limit || '', nextCovered: x.NextCovered || null,
      coveredNow: x.CoveredNow === true || x.CoveredNow === 'true' || x.CoveredNow === 1,
    });
    if (!out.asOf && x.AsOf) out.asOf = x.AsOf;
  }

  if (raw.level === 'full') {
    const rows = [...(raw.coverage || [])].sort((a, b) => Number(a.Ordinal) - Number(b.Ordinal));
    for (const c of rows) {
      const planNum = Number(c.PlanNum);
      const benefits = (raw.benefits || []).filter((b) => Number(b.PlanNum) === planNum || (Number(b.PatPlanNum) && Number(b.PatPlanNum) === Number(c.PatPlanNum)));
      const annualMax = num(c.AnnualMax);
      const used = num(c.Used) ?? 0;
      const plan = {
        source: 'opendental',
        ordinal: Number(c.Ordinal) || 1,
        label: ORDINAL[Number(c.Ordinal)] || `Plan ${c.Ordinal}`,
        planNum, patPlanNum: Number(c.PatPlanNum) || null, insSubNum: Number(c.InsSubNum) || null,
        carrier: c.CarrierName || '', carrierNum: Number(c.CarrierNum) || null, electId: c.ElectID || '', phone: c.Phone || '',
        claimsAddress: [c.Address, [c.City, c.State].filter(Boolean).join(', '), c.Zip].filter(Boolean).join(' '),
        groupName: c.GroupName || '', groupNum: c.GroupNum || '',
        subscriberId: c.SubscriberID || '', subscriberName: c.SubscriberName || '', subscriber: Number(c.Subscriber) || null,
        relationship: RELATIONSHIP[Number(c.Relationship)] || '', relationshipCode: c.Relationship === undefined || c.Relationship === null ? null : Number(c.Relationship),
        dateEffective: c.DateEffective || null, dateTerm: c.DateTerm && !String(c.DateTerm).startsWith('0001') ? c.DateTerm : null,
        monthRenew: num(c.MonthRenew), benefitYearStart: c.BenefitYearStart || null,
        patientsOnPlan: num(c.PatientsOnPlan),
        annualMax, used, remaining: num(c.Remaining) ?? (annualMax === null ? null : Math.max(0, round2(annualMax - used))),
        deductible: num(c.DeductibleInd), deductibleMet: num(c.DeductibleMet),
        coverage: [], limits: [], waiting: [], exclusions: [], other: [],
        benefits: benefits.map((b) => ({ ...b })), // kept in memory for the explainer's comparison
      };
      if (plan.deductible === null) {
        const d = benefits.find((b) => Number(b.BenefitType) === 2 && !Number(b.CodeNum) && !Number(b.CovCatNum) && Number(b.CoverageLevel) !== 2);
        if (d) plan.deductible = num(d.MonetaryAmt);
      }
      for (const b of benefits) {
        const type = BENEFIT_TYPE[Number(b.BenefitType)];
        if (type === 'CoInsurance' && num(b.Percent) !== null && num(b.Percent) >= 0) {
          plan.coverage.push({ category: covcatCategory(b.CovCatName) || cdtCategory(b.ProcCode), name: benefitSubject(b), percent: num(b.Percent) });
        } else if (type === 'Limitations' && [1, 2, 3, 4, 5].includes(Number(b.QuantityQualifier))) {
          plan.limits.push({ name: benefitSubject(b), rule: limitWords(b) });
        } else if (type === 'WaitingPeriod') {
          plan.waiting.push({ name: benefitSubject(b), months: num(b.Quantity) });
        } else if (type === 'Exclusions') {
          plan.exclusions.push({ name: benefitSubject(b) });
        }
      }
      plan.coverage.sort((a, b) => b.percent - a.percent || a.name.localeCompare(b.name));
      if (!out.asOf && c.AsOf) out.asOf = c.AsOf;
      out.plans.push(plan);
    }
  } else {
    for (const r of raw.remaining || []) {
      const annualMax = num(r.AnnualMax);
      out.plans.push({
        source: 'opendental', ordinal: 1, label: 'Primary', planNum: null,
        carrier: r.Carrier || '', groupName: r.GroupName || '', groupNum: '', subscriberId: '', relationship: '',
        benefitYearStart: r.BenefitYearStart || null, annualMax, used: num(r.Used) ?? 0, remaining: num(r.Remaining),
        deductible: null, deductibleMet: null, patientsOnPlan: null,
        coverage: [], limits: [], waiting: [], exclusions: [], other: [], benefits: [],
      });
      if (!out.asOf && r.AsOf) out.asOf = r.AsOf;
    }
    out.notes.push('Showing the primary plan\'s maximum, what\'s used and x-ray limits. Coverage percentages, deductibles and a second plan show once the gateway\'s insurance reports are installed.');
  }

  out.planned = estimate(raw.planned || [], out.plans[0] || null);
  return out;
}

/**
 * Estimated patient portion for planned treatment, by CDT code, against the
 * primary plan: insurance pays its coverage % of the fee, minus any deductible
 * still to meet, and never more than what's left of the annual maximum.
 * No coverage % on file → no estimate for that line (shown as "not known").
 */
function estimate(planned, plan) {
  const lines = []; let left = plan && plan.remaining !== null && plan.remaining !== undefined ? plan.remaining : null;
  let dedLeft = plan && plan.deductible !== null && plan.deductible !== undefined ? Math.max(0, plan.deductible - (plan.deductibleMet || 0)) : 0;
  for (const p of planned) {
    if (Number(p.AptNum) > 0) continue; // already scheduled; still planned-only lines matter here
    const fee = num(p.Fee) ?? 0;
    const cat = cdtCategory(p.ProcCode);
    const cov = plan ? pickCoverage(plan, cat, p.ProcCode) : null;
    let ins = null; let patient = null;
    if (cov !== null) {
      let base = fee;
      if (dedLeft > 0 && !['preventive', 'diagnostic', 'xray'].includes(cat)) { const d = Math.min(dedLeft, base); base -= d; dedLeft -= d; }
      ins = round2(base * cov / 100);
      if (left !== null) { ins = Math.min(ins, Math.max(0, left)); left = round2(left - ins); }
      patient = round2(fee - ins);
    }
    lines.push({ procNum: Number(p.ProcNum) || null, code: p.ProcCode || '', descript: p.Descript || '', tooth: p.ToothNum || '', surf: p.Surf || '', fee, category: cat, categoryWords: CATEGORY_WORDS[cat], percent: cov, insurance: ins, patient });
  }
  return lines;
}

function pickCoverage(plan, cat, code) {
  const exact = plan.coverage.find((c) => c.name.toUpperCase() === String(code).toUpperCase());
  if (exact) return exact.percent;
  const byCat = plan.coverage.find((c) => c.category === cat);
  if (byCat) return byCat.percent;
  // No guessing from another category: unknown is safer than wrong.
  return null;
}

/** Totals for the planned lines that have an estimate. */
function plannedTotals(lines) {
  const known = lines.filter((l) => l.patient !== null);
  return {
    fee: round2(lines.reduce((s, l) => s + l.fee, 0)),
    insurance: round2(known.reduce((s, l) => s + l.insurance, 0)),
    patient: round2(known.reduce((s, l) => s + l.patient, 0)),
    unknown: lines.length - known.length,
  };
}

/**
 * Phase 2: combine the Open Dental breakdown with one from the insurer (same shape,
 * source "insurer"). The insurer wins for each figure it has; each plan keeps a
 * `from` map saying which source each figure came from. Not used until phase 2.
 */
function merge(base, live) {
  if (!live) return base;
  const out = { ...base, plans: base.plans.map((p) => ({ ...p, from: {} })), notes: [...base.notes] };
  for (const lp of live.plans || []) {
    const p = out.plans.find((x) => x.ordinal === lp.ordinal);
    if (!p) continue;
    for (const k of ['annualMax', 'used', 'remaining', 'deductible', 'deductibleMet']) {
      if (lp[k] !== null && lp[k] !== undefined) { p[k] = lp[k]; p.from[k] = 'insurer'; }
    }
    if (lp.coverage && lp.coverage.length) { p.coverage = lp.coverage; p.from.coverage = 'insurer'; }
  }
  return out;
}

module.exports = { fromOpenDental, estimate, plannedTotals, merge, cdtCategory, covcatCategory, limitWords, CATEGORY_WORDS, RELATIONSHIP, ORDINAL, BENEFIT_TYPE, TIME_PERIOD, QUALIFIER };
