// Checks the FHIR R4 mapping against a FHIR server you run: sends the synthetic records as a
// transaction twice, validates every resource with $validate, reads everything back as a searchset
// and imports it with fromBundle.
//
//   node tools/check-fhir-server.mjs http://localhost:8080/fhir
//   (a disposable HAPI FHIR server: docker run --rm -p 8080:8080 hapiproject/hapi:latest)
//
// It writes the six synthetic records to that server. Use a test server, never one holding patients.
import { readFileSync } from 'node:fs';
import { fhir } from '../index.mjs';

process.env.TZ = 'Africa/Harare';
const BASE = (process.argv[2] || '').replace(/\/+$/, '');
if (!/^https?:\/\//.test(BASE)) { console.error('usage: node tools/check-fhir-server.mjs <FHIR base URL>'); process.exit(2); }
const headers = { 'Content-Type': 'application/fhir+json', Accept: 'application/fhir+json' };
if (process.env.FHIR_TOKEN) headers.Authorization = 'Bearer ' + process.env.FHIR_TOKEN;
const records = JSON.parse(readFileSync(new URL('../fixtures/synthetic-records.json', import.meta.url), 'utf8')).records;
let failed = false;
const tally = (b) => { const c = {}; for (const e of (b && b.entry) || []) { const s = e.response && e.response.status; c[s] = (c[s] || 0) + 1; } return c; };

// 1. The transaction, twice: the second send updates in place and makes no second copy.
for (const n of [1, 2]) {
  const res = await fhir.pushBundle(BASE, records, { token: process.env.FHIR_TOKEN });
  console.log(`Send ${n}: HTTP ${res.status}, ${res.count} entries, answers ${JSON.stringify(tally(res.body))}`);
  if (!res.ok) failed = true;
}

// 2. Every resource through $validate (the server's own reading of the R4 specification).
const issues = new Map();
let errors = 0, warnings = 0, checked = 0;
for (const { resource: r } of fhir.transactionBundle(records).entry) {
  const res = await fetch(`${BASE}/${r.resourceType}/$validate`, { method: 'POST', headers, body: JSON.stringify(r) });
  if (res.status === 404 || res.status === 501) { console.log('$validate: not offered by this server'); break; }
  const oo = await res.json();
  checked++;
  for (const i of oo.issue || []) {
    const sev = i.severity === 'fatal' ? 'error' : i.severity;
    if (sev !== 'error' && sev !== 'warning') continue;
    if (sev === 'error') errors++; else warnings++;
    const k = `${sev} ${r.resourceType}: ${String(i.diagnostics || '').replace(/[0-9a-f-]{36}/g, '<id>').slice(0, 140)}`;
    issues.set(k, (issues.get(k) || 0) + 1);
  }
}
if (checked) {
  console.log(`$validate: ${checked} resources, ${errors} errors, ${warnings} warnings`);
  for (const [k, n] of [...issues].sort()) console.log(`  ${n} x ${k}`);
  if (errors) failed = true;
}

// 3. Read back what the server holds and import it.
const types = ['Patient', 'Practitioner', 'Organization', 'Encounter', 'Observation', 'RiskAssessment', 'ServiceRequest', 'Consent', 'Immunization', 'EpisodeOfCare'];
const entry = [];
const held = {};
for (const t of types) {
  const b = await (await fetch(`${BASE}/${t}?_count=500`, { headers })).json();
  held[t] = (b.entry || []).length;
  for (const e of b.entry || []) entry.push({ fullUrl: e.fullUrl, resource: e.resource });
}
console.log('Held on the server:', JSON.stringify(held));
const parsed = fhir.fromBundle({ resourceType: 'Bundle', type: 'searchset', entry });
console.log(`Read back: ${parsed.records.length} records, ${parsed.errors.length} errors, ${parsed.warnings.length} warnings`);
const key = (e) => e.name + '|' + e.capturedAt;
const back = new Map(parsed.records.map((d) => [key(d.enc), d.enc]));
let same = 0, compared = 0;
for (const r of records) {
  if (!(r.consent && r.consent.given)) continue;
  compared++;
  const b = back.get(key(r));
  const progs = (x) => JSON.stringify(Object.keys(x.programmes || {}).sort());
  if (b && b.riskLevel === r.riskLevel && b.patientId === r.patientId && (r.dob === undefined || b.dob === r.dob)
    && !!b.referral === !!r.referral && progs(b) === progs(r)) same++;
  else { failed = true; console.log(`  differs: ${r.id}`); }
}
console.log(`Round trip: ${same} of ${compared} consented records keep their name, Health ID, birth date, risk level, referral and programmes`);
process.exitCode = failed ? 1 : 0;
