'use strict';
// The REAL Anthropic API, one invented booklet and one invented card. Runs only when
// ANTHROPIC_API_KEY is set (CI job "claude-live", from the GitHub secret); skipped otherwise.
// So a model change can't silently break reading again (TDC-Office-Plan #252).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createClaude } = require('../lib/claude');
const { readDocument } = require('../lib/drafting');

const key = process.env.ANTHROPIC_API_KEY;
const opts = { skip: key ? false : 'ANTHROPIC_API_KEY not set', timeout: 180000 };

test('real Claude reads an invented benefits summary', opts, async () => {
  const claude = createClaude({ apiKey: key, timeoutMs: 170000 });
  const doc = await readDocument({ claude, kind: 'booklet', upload: { text: 'INVENTED PLAN SUMMARY. Example Dental PPO. Calendar-year maximum $1,500. Deductible $50 per person, waived for preventive. Preventive 100%, basic services 80%, major services 50%. Bitewings once every 12 months. Crowns: 12-month waiting period.' } });
  assert.equal(doc.annualMax, 1500);
  assert.equal(doc.deductibleIndividual, 50);
  const pct = Object.fromEntries(doc.coverage.map((c) => [c.category, c.percent]));
  assert.equal(pct.preventive, 100);
  assert.ok(pct.basic === 80 || pct.restorative === 80, JSON.stringify(doc.coverage));
  assert.ok(pct.major === 50 || pct.crowns === 50, JSON.stringify(doc.coverage));
});

test('real Claude reads an invented card', opts, async () => {
  const claude = createClaude({ apiKey: key, timeoutMs: 170000 });
  const card = await readDocument({ claude, kind: 'card', upload: { text: 'INVENTED TEST CARD. Example Dental PPO. Member ID TEST123. Group FAKE-1. Payer ID 99001.' } });
  assert.equal(card.memberId, 'TEST123');
  assert.match(card.carrier, /Example Dental/);
});
