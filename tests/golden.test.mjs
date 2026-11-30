// fixtures/golden/ is what the JavaScript mapping gives for the synthetic records; the Python tests hold
// phila_connector/fhir_r4.py to it. This fails when a golden file no longer matches the code, so the
// Python side is never checked against a stale answer. Fix: npm run golden, then commit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

process.env.TZ = 'Africa/Harare';
const { goldens, serialise, ROOT } = await import('../scripts/make-golden.mjs');

test('the golden files are what the JavaScript mapping gives today', () => {
  for (const [name, value] of Object.entries(goldens())) {
    const held = readFileSync(join(ROOT, 'fixtures', 'golden', name), 'utf8');
    assert.equal(held, serialise(value), `fixtures/golden/${name} is out of date: run npm run golden`);
  }
});
