// Writes fixtures/golden/: what the JavaScript mapping gives for the synthetic records, so the Python
// tests can hold phila_connector/fhir_r4.py to it without Node. tests/golden.test.mjs fails when a
// file here is out of date; run `npm run golden` after a change to the mapping and commit the result.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const F = require(join(ROOT, 'src', 'fhir.js'));
const I = require(join(ROOT, 'src', 'importer.js'));

/** The fixed inputs: the records, a clock and the worker who brings the records in. */
export const NOW = Date.UTC(2026, 10, 27, 10, 0, 0);
export const STAFF = { facilityId: 'SANDBOX-CLINIC-A' };

export function goldens() {
  const records = JSON.parse(readFileSync(join(ROOT, 'fixtures', 'synthetic-records.json'), 'utf8')).records;
  const transaction = F.transactionBundle(records);
  const parsed = F.fromBundle(transaction);
  // previewRecords adds its findings to the drafts it is given: keep the import as fromBundle gave it.
  const asParsed = JSON.parse(JSON.stringify(parsed));
  const preview = I.previewRecords(parsed.records, { existing: [], now: NOW });
  const built = I.build(preview, { now: NOW, issueIds: false, staff: STAFF });
  return {
    'transaction.json': transaction,
    'server-resources.json': F.serverResources(records),
    'import.json': { now: NOW, staff: STAFF, parsed: asParsed, preview, built },
  };
}

export const serialise = (v) => JSON.stringify(v, null, 1) + '\n';

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The importer reads day labels in the clinic's zone; the golden files are made in one.
  if (process.env.TZ !== 'Africa/Harare') {
    console.error('Run with TZ=Africa/Harare (npm run golden sets it).');
    process.exit(2);
  }
  const dir = join(ROOT, 'fixtures', 'golden');
  mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(goldens())) writeFileSync(join(dir, name), serialise(value));
  console.log('Wrote fixtures/golden/: ' + Object.keys(goldens()).join(', '));
}
