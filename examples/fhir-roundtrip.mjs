// Export the synthetic records as a FHIR R4 transaction, read the bundle back, check it for
// duplicates against what is already held, and build the records to store.
//
//   node examples/fhir-roundtrip.mjs
//   node examples/fhir-roundtrip.mjs --send https://fhir.example.org/fhir   (posts the transaction)
import { readFileSync } from 'node:fs';
import { fhir, importer } from '../index.mjs';

const records = JSON.parse(readFileSync(new URL('../fixtures/synthetic-records.json', import.meta.url), 'utf8')).records;

// 1. Export: one transaction, every entry a PUT to the resource's own deterministic id.
const bundle = fhir.transactionBundle(records);
const types = {};
for (const e of bundle.entry) types[e.resource.resourceType] = (types[e.resource.resourceType] || 0) + 1;
console.log(`Exported ${records.length} records as ${bundle.entry.length} resources:`);
for (const [type, n] of Object.entries(types)) console.log(`  ${type.padEnd(16)} ${n}`);
console.log(`  first entry: ${bundle.entry[0].request.method} ${bundle.entry[0].request.url}`);

// 2. Import: the bundle back into drafts, then the checks a store runs before it writes.
const parsed = fhir.fromBundle(bundle);
console.log(`\nRead back ${parsed.records.length} records (${parsed.errors.length} errors, ${parsed.warnings.length} warnings).`);

const now = Date.UTC(2026, 10, 27, 10, 0, 0);
const fresh = importer.previewRecords(parsed.records, { existing: [], now, kind: 'fhir' });
const c = fresh.counts;
console.log(`Into an empty store: ${c.ready} ready to write, ${c.duplicates} likely duplicates, ${c.problems} with problems.`);
// A second visit of a person already in the file is held back as a likely duplicate; a store files it
// under that person instead of making a new one:
for (const row of fresh.rows) if (row.action === 'skip' && !row.errors.length) importer.setAction(fresh, row.n, 'merge');
console.log(`After filing repeat visits under their person: ${fresh.counts.ready} ready, ${fresh.counts.merged} merged.`);

const built = importer.build(fresh, { now, issueIds: false, staff: { facilityId: 'SANDBOX-CLINIC-A' } });
console.log(`Built ${built.length} records, each tagged source "${built[0].source}".`);

// 3. The same bundle again: every person is found already held, so nothing is written twice.
const again = importer.previewRecords(fhir.fromBundle(bundle).records, { existing: built, now, kind: 'fhir' });
console.log(`Sent again: ${again.counts.ready} ready to write, ${again.counts.skipped} found already held.`);

// 4. A declined consent leaves the device without a name or an identifier.
const declined = records.find((r) => r.consent && r.consent.asked && !r.consent.given);
const patient = fhir.transactionBundle([declined]).entry.find((e) => e.resource.resourceType === 'Patient').resource;
console.log(`\nDeclined consent: Patient ${patient.id} carries ${['name', 'identifier', 'telecom', 'birthDate'].filter((k) => k in patient).length} identifying fields.`);

// Optional: post the transaction to a FHIR R4 server you control.
const at = process.argv.indexOf('--send');
if (at > -1) {
  const res = await fhir.pushBundle(process.argv[at + 1], records, { token: process.env.FHIR_TOKEN });
  console.log(`\nPOST ${process.argv[at + 1]}: HTTP ${res.status}, ${res.count} entries, ok=${res.ok}`);
  process.exitCode = res.ok ? 0 : 1;
}
