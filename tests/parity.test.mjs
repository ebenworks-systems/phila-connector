// One FHIR mapping: src/fhir.js and the import checks of src/importer.js in JavaScript, and
// phila_connector/fhir_r4.py, the same code in Python.
// This suite runs both on the same records and bundles (the synthetic fixtures, then a seeded
// sweep of awkward values and damaged bundles) and fails on any difference in the output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The importer's day labels are the clinic's local day: both sides run in one zone.
process.env.TZ = 'Africa/Harare';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const F = require(join(ROOT, 'src', 'fhir.js'));
const I = require(join(ROOT, 'src', 'importer.js'));
const FIXTURE = JSON.parse(readFileSync(join(ROOT, 'fixtures', 'synthetic-records.json'), 'utf8')).records;
const NOW = Date.UTC(2026, 10, 27, 10, 0, 0);
const STAFF = { facilityId: 'SANDBOX-CLINIC-A' };

function python() {
  if (process.env.PYTHON) return process.env.PYTHON;
  const venv = join(ROOT, '.venv', 'bin', 'python');
  return existsSync(venv) ? venv : 'python3';
}

function runPython(jobs) {
  const res = spawnSync(python(), [join(ROOT, 'phila_connector', 'fhir_r4.py')], {
    input: typeof jobs === 'string' ? jobs : JSON.stringify(jobs), encoding: 'utf8', maxBuffer: 1 << 30,
    env: { ...process.env, TZ: process.env.TZ },
  });
  assert.equal(res.status, 0, `fhir_r4.py failed:\n${res.stderr}`);
  return JSON.parse(res.stdout);
}

function runJs(original) {
  // The job as Python receives it: JSON has no undefined, Infinity or -0.
  const job = JSON.parse(JSON.stringify(original));
  const a = job.args;
  switch (job.op) {
    case 'entries': return a.length > 1 ? bundleEntriesOf(a[0], a[1]) : bundleEntriesOf(a[0]);
    case 'transaction': return F.transactionBundle(a[0], a[1]);
    case 'collection': { const b = F.collectionBundle(a[0]); delete b.timestamp; return b; }
    case 'server': return F.serverResources(a[0]);
    case 'import': {
      const parsed = F.fromBundle(a[0], a[1]);
      if (!job.checks) return parsed;
      const preview = I.previewRecords(parsed.records, { existing: job.existing, now: job.now });
      // `again`: the file's own visits are held already, and this is what was chosen for them.
      if (job.again) for (const row of preview.rows) if (!row.errors.length) row.action = job.again;
      const built = I.build(preview, { now: job.now, issueIds: false, staff: job.staff || {}, ...(job.again ? { existing: job.existing } : {}) });
      return { parsed: { skipped: parsed.skipped, errors: parsed.errors, warnings: parsed.warnings }, preview, built };
    }
    case 'person': return F.otherPerson(a[0], a[1]);
    case 'consent': return [F.consentOnto(a[0], a[1], a[2])];
    default: throw new Error('unknown job ' + job.op);
  }
}

// bundleEntries is private; a collection bundle's entries are exactly its output.
function bundleEntriesOf(records, context) {
  if (context === undefined) return F.collectionBundle(Array.isArray(records) ? records : [records]).entry;
  return F.transactionBundle(records, { context }).entry.map(({ fullUrl, resource }) => ({ fullUrl, resource }));
}

function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

function firstDifference(a, b, path = '$') {
  if (canon(a) === canon(b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    for (const k of keys) {
      const d = firstDifference(a[k], b[k], `${path}.${k}`);
      if (d) return d;
    }
  }
  return `${path}: JS ${JSON.stringify(a)?.slice(0, 300)} | Python ${JSON.stringify(b)?.slice(0, 300)}`;
}

// `jobs` may be JSON text, so that Python reads keys in an order Node would never write.
function compare(jobs, label) {
  const py = runPython(jobs);
  if (typeof jobs === 'string') jobs = JSON.parse(jobs);
  assert.equal(py.length, jobs.length);
  let same = 0;
  jobs.forEach((job, i) => {
    const js = JSON.parse(JSON.stringify(runJs(job)));
    const diff = firstDifference(js, py[i]);
    assert.equal(diff, null, `${label}, job ${i} (${job.op}${job.note ? ', ' + job.note : ''}): ${diff}`);
    same++;
  });
  return same;
}

// ---------------------------------------------------------------------------------------
// A seeded sweep: awkward values in every field the mapping reads
// ---------------------------------------------------------------------------------------
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ODD = [null, true, false, 0, -0, 1, 38.6, 0.1 + 0.2, 1e21, 1e-7, 123456789012345680000, [], ['x'], [1, null], {}, { a: 1 },
  '', ' ', ' ', '﻿', ' ', 'constructor', '__proto__', 'toString', '0', '12', 'x'.repeat(70), '😀', 'a😀b',
  'Ṫendai Ñoño', 'İstanbul', 'ΣΑΣ', 'straße', '\ud83d'];
const DATES = ['2026-11-01T08:30:00.000Z', '2026-11-01T08:30:00+02:00', '2026-11-01', '2026-11', '2026', '2026-02-29',
  '2024-02-29T10:00:00Z', '2026-02-30', '2026-13-01T00:00:00Z', '2026-11-01T24:00:00Z', '2026-11-01T08:30', 'Nov 1 2026',
  '01/02/2026', ' 2026-11-01 ', '2027-06-01T00:00:00Z', '2026-11-28T09:00:00Z', '1000-01-01', '0999-12-31',
  '2026-11-01T08:30:00.123456789Z', '2026-11-01T08:30:00+14:00', '2026-11-01T08:30:00+15:00', 'T', '2026-11-01T08:30:60Z'];
const HIDS = ['PHL-7K2M-9QXR-5', 'phl7k2m9qxr5', 'PHL-3HNP-W8ZK-X', '3HNPW8ZKX', 'PHL-7K2M-9QXR-6', 'PHL', '---', 'PHL-ÄBCD-1234-5'];
const NAMES = ['Nomvula Synthetic', 'nomvula  synthetic', 'Synthetic Nomvula', '(anonymous)', 'Tendai Synthetic', 'Chipo Synthétic', '  '];

function pickFrom(r, list) { return list[Math.floor(r() * list.length)]; }
function maybe(r, p, f) { return r() < p ? f() : undefined; }
function odd(r) { return pickFrom(r, ODD); }
function str(r, list) { return r() < 0.85 ? pickFrom(r, list) : odd(r); }

function randomProgrammes(r) {
  if (r() < 0.1) return odd(r);
  const out = {};
  const keys = ['hiv', 'tb', 'anc', 'epi', 'htn', 'dm', 'fp', 'mh', 'nutrition', 'cervix', '1', '0', 'zz', '', 'constructor'];
  for (const k of keys) {
    if (r() > 0.25) continue;
    if (r() < 0.1) { out[k] = odd(r); continue; }
    const s = {};
    if (r() < 0.6) s.dosesToday = r() < 0.9 ? [pickFrom(r, ['penta2', 'opv2', 'bcg', 'td6', 'zz9', '']), pickFrom(r, ['penta2', 'pcv2', 'Td', 'hpv1']), odd(r)] : odd(r);
    for (const f of ['lastVl', 'hba1c', 'lastGlucose', 'hb', 'phq9', 'phq2', 'muac']) if (r() < 0.3) s[f] = r() < 0.7 ? Math.round(r() * 2000) / 10 : str(r, ['40', ' 7.9 ', '1e400', 'Infinity', '-0', '12abc']);
    for (const f of ['lastVlDate', 'lastGlucoseDate']) if (r() < 0.4) s[f] = str(r, DATES);
    if (r() < 0.3) s.outcome = str(r, ['Transferred out', '', 'Died']);
    if (r() < 0.2) s.tbStatus = 'On treatment';
    out[k] = s;
  }
  return out;
}

function randomRecord(r, n) {
  const e = {};
  e.id = r() < 0.9 ? `syn-${n % 40}` : odd(r);
  const set = (k, f, p = 0.8) => { const v = maybe(r, p, f); if (v !== undefined) e[k] = v; };
  set('name', () => str(r, NAMES));
  set('sex', () => str(r, ['Female', 'Male', 'Other', 'female']));
  set('dob', () => str(r, ['1991-03-14', '2025-05-10', '1991-03-14T00:00:00Z', '1991-02-30', '2030-01-01', '1991']));
  set('phone', () => str(r, ['+263 77 000 0101', '0770000101', '12']));
  set('area', () => str(r, ['Ward 4, Made-up District', '']));
  set('patientId', () => str(r, HIDS), 0.7);
  set('chwId', () => str(r, ['CHW-0421', 'CHW-0422', '']));
  set('chwName', () => str(r, ['Thandi Synthetic', 'Farai Synthetic']));
  set('facilityId', () => str(r, ['SANDBOX-CLINIC-A', 'SANDBOX-CLINIC-B']));
  set('capturedAt', () => str(r, DATES));
  set('updatedAt', () => str(r, DATES), 0.6);
  set('riskLevel', () => str(r, ['RED', 'YELLOW', 'GREEN', 'red']));
  set('flags', () => (r() < 0.8 ? [str(r, ['Fever', 'High BP', '']), str(r, ['Cough'])] : odd(r)), 0.5);
  set('recommendation', () => str(r, ['Refer now.', '']), 0.5);
  set('referral', () => (r() < 0.8 ? r() < 0.5 : odd(r)), 0.6);
  set('referralUrgency', () => str(r, ['immediate', 'within 24h', 'routine', 'none']), 0.5);
  set('referralTo', () => (r() < 0.8 ? { id: str(r, ['SANDBOX-HOSPITAL', '']), name: str(r, ['Made-up Hospital', '']), phone: str(r, ['+263 9 000 0000']), district: str(r, ['Made-up District']) } : odd(r)), 0.4);
  set('referralOutcome', () => (r() < 0.8 ? { status: str(r, ['arrived', 'declined', 'sent', 'lost']), at: str(r, ['2026-11-02', '']) } : odd(r)), 0.3);
  set('consent', () => (r() < 0.85 ? { asked: r() < 0.8 ? r() < 0.8 : odd(r), given: r() < 0.8 ? r() < 0.7 : odd(r), at: str(r, DATES) } : odd(r)), 0.8);
  set('answers', () => (r() < 0.9 ? Object.fromEntries(['temperature', 'systolic_bp', 'diastolic_bp', 'glucose']
    .filter(() => r() < 0.5).map((k) => [k, r() < 0.7 ? Math.round(r() * 2000) / 10 : str(r, ['38.6', ' 39 ', '1e400', 'abc', '.5', '-0', '+7', '0x10'])])) : odd(r)), 0.9);
  set('programmes', () => randomProgrammes(r), 0.5);
  return r() < 0.03 ? odd(r) : e;
}

function randomRecords(r, count) {
  return Array.from({ length: count }, (_, i) => randomRecord(r, Math.floor(r() * 1000) + i));
}

// A bundle that went through other hands: dropped, reordered, retyped and damaged entries.
function damage(r, bundle) {
  const b = JSON.parse(JSON.stringify(bundle));
  let entries = b.entry || [];
  entries = entries.filter(() => r() > 0.08);
  if (r() < 0.3) entries.sort(() => r() - 0.5);
  for (const en of entries) {
    const res = en.resource;
    if (r() < 0.15) delete en.fullUrl;
    if (r() < 0.05) en.request = { method: 'DELETE', url: 'x' };
    if (res.resourceType === 'Encounter' && r() < 0.08) res.status = pickFrom(r, ['cancelled', 'entered-in-error', 'in-progress']);
    if (res.resourceType === 'Observation' && res.code?.coding?.[0]?.code === '8310-5' && r() < 0.4) {
      // 34.25 and 43.25 °F land on an exact half (12.5 and 62.5 tenths): Math.round goes up there.
      const f = pickFrom(r, [101.3, 98.6, 34.25, 43.25, Math.round(r() * 12000) / 100]);
      res.valueQuantity = r() < 0.5 ? { value: f, unit: '°F' } : { value: f, code: '[degF]' };
    }
    if (res.resourceType === 'Observation' && r() < 0.1) { delete res.valueQuantity; res.valueInteger = pickFrom(r, [7, 0, 1e400]); }
    if (res.resourceType === 'Immunization' && r() < 0.3) { delete res.identifier; res.vaccineCode = { coding: [{ display: pickFrom(r, ['Td', 'BCG', 'Pentavalent 2', 'Unknown jab']) }] }; }
    if (res.resourceType === 'Immunization' && r() < 0.1) res.status = 'not-done';
    if (res.resourceType === 'EpisodeOfCare' && r() < 0.3) { delete res.identifier; res.type = [{ text: pickFrom(r, ['Diabetes', 'HIV care & ART', 'Leprosy']) }]; }
    if (res.resourceType === 'EpisodeOfCare' && r() < 0.2) res.status = 'finished';
    if (res.resourceType === 'Patient' && r() < 0.3) {
      res.name = [{ use: 'official', given: ['Nomvula', ' '], family: 'Synthetic' }];
      res.identifier = (res.identifier || []).concat([{ system: 'urn:example:omang', value: ' 12345 ' }, { type: { coding: [{ code: 'NI' }] }, value: 'NI-9' }, { system: 'urn:x', value: 'R-77' }]);
      if (r() < 0.5) res.birthDate = pickFrom(r, ['1990', '1990-01', '1991-02-30']);
      res.telecom = [{ system: 'sms', value: ' 0770000101 ' }];
      res.address = [{ line: ['Stand 12'], city: 'Made-up Town', district: 7 }];
    }
    if (res.resourceType === 'ServiceRequest' && r() < 0.2) res.code = pickFrom(r, [{ text: 'Lab order' }, { coding: [{ system: 'http://snomed.info/sct', code: '3457005' }] }]);
    if (res.resourceType === 'ServiceRequest' && r() < 0.2) res.note = [{ text: 'Go now — Referral outcome: arrived (2026-11-02)' }, { text: 'second' }];
    for (const k of ['subject', 'patient', 'encounter']) {
      if (res[k]?.reference && r() < 0.15) res[k].reference = res[k].reference.replace(/^urn:uuid:(.*)$/, (m, id) => (r() < 0.5 ? `Patient/${id}/_history/2` : `https://x.example/fhir/Encounter/${id}`));
    }
    if (r() < 0.03) res.resourceType = pickFrom(r, ['constructor', 'patient', '123', 'Condition', 'toString', 'Basic']);
    if (r() < 0.04) walkDamage(r, res);
  }
  if (r() < 0.1) entries.push({ resource: { resourceType: 'Condition', id: 'c1' } }, { resource: null }, 7, { fullUrl: 'urn:x' });
  b.entry = entries;
  if (r() < 0.04) b.type = pickFrom(r, ['document', ['transaction'], 'constructor', 'searchset', 'batch']);
  return b;
}

function walkDamage(r, v) {
  if (!v || typeof v !== 'object') return;
  for (const k of Object.keys(v)) {
    if (k === 'resourceType') continue;
    if (v[k] && typeof v[k] === 'object') walkDamage(r, v[k]);
    else if (r() < 0.3) v[k] = odd(r);
  }
}

// ---------------------------------------------------------------------------------------

test('the fixture records give the same bundles, server view and import in both', () => {
  const jobs = [
    { op: 'entries', args: [FIXTURE] },
    { op: 'transaction', args: [FIXTURE] },
    { op: 'transaction', args: [FIXTURE.slice(1, 2), { context: FIXTURE }], note: 'one record sent, the rest as context' },
    { op: 'collection', args: [FIXTURE] },
    { op: 'server', args: [FIXTURE] },
    { op: 'import', args: [F.transactionBundle(FIXTURE), { scope: 'tenant-a|clinic|SANDBOX-CLINIC-A' }] },
    { op: 'import', args: [F.transactionBundle(FIXTURE)], checks: true, existing: [], now: NOW, staff: STAFF, note: 'into an empty server' },
    { op: 'import', args: [F.transactionBundle(FIXTURE)], checks: true, existing: FIXTURE, now: NOW, staff: STAFF, note: 'beside the same people' },
  ];
  assert.equal(compare(jobs, 'fixtures'), jobs.length);
});

test('a re-imported bundle matches its earlier import on the record id alone', () => {
  // The server's re-send rule rests on this: the second import finds every record already held.
  const bundle = F.transactionBundle(FIXTURE);
  const scope = { scope: 'tenant-a|clinic|SANDBOX-CLINIC-A' };
  // A FHIR server files a visit that matches a person under that person.
  const preview = I.previewRecords(F.fromBundle(bundle, scope).records, { now: NOW });
  for (const row of preview.rows) if (row.action === 'skip' && !row.errors.length) I.setAction(preview, row.n, 'merge');
  const first = I.build(preview, { now: NOW, issueIds: false, staff: STAFF });
  assert.equal(first.length, FIXTURE.length, 'every visit is written');
  const job = { op: 'import', args: [bundle, scope], checks: true, existing: first, now: NOW, staff: STAFF };
  compare([job], 're-import');
  const again = runJs(job);
  for (const row of again.preview.rows) assert.ok(row.matches.some((m) => m.reasons.includes('already brought in')), `row ${row.n} is found by its id`);
});

test('a visit held already takes an update the same way in both, and loses nothing the update leaves out', () => {
  // One rule in both languages: src/fhir.js ontoHeld and phila_connector/fhir_r4.py onto_held.
  const r = rng(24991);
  const jobs = [];
  let held = 0, kept = 0;
  for (let i = 0; i < 240; i++) {
    const records = randomRecords(r, 1 + Math.floor(r() * 4)).filter((e) => e && typeof e === 'object' && !Array.isArray(e));
    // Half are the case that matters most: a visit referred with advice, and a dated result in a register.
    for (const e of records) if (r() < 0.5) Object.assign(e, { riskLevel: pickFrom(r, ['RED', 'YELLOW']), referral: true, referralUrgency: 'immediate', recommendation: 'Refer now.', programmes: { hiv: { lastVl: 1200, lastVlDate: '2026-10-03' } } });
    const whole = F.transactionBundle(records);
    const first = runJs({ op: 'import', args: [whole], checks: true, existing: [], now: NOW - 86400000, staff: STAFF, again: 'import' }).built;
    // What a health worker added since, in some of them.
    for (const e of first) {
      if (r() < 0.5) Object.assign(e, { treatment: 'Paracetamol', clinicalNote: 'Seen again.', synced: true });
      if (r() < 0.3) e.answers = { ...e.answers, pregnant: true, chest_indrawing: false, unable_drink_feed: false };
      if (r() < 0.2) e.flags = [...e.flags, 'Danger sign not checked: Unconscious or convulsing'];
      if (r() < 0.2) e.riskLevel = pickFrom(r, ['RED', 'YELLOW', 'GREEN', null]);
    }
    // The same visits again: some resources gone, some changed, some without their priority, method or level.
    const next = damage(r, whole);
    next.entry = next.entry.filter((en) => !en?.resource || ['Patient', 'Encounter'].includes(en.resource.resourceType) || r() < 0.6);
    for (const en of next.entry) {
      const res = en?.resource;
      if (res?.resourceType === 'ServiceRequest' && r() < 0.6) { if (r() < 0.5) delete res.priority; else res.priority = pickFrom(r, ['routine', 'urgent', 'stat', 'soon']); }
      if (res?.resourceType === 'Observation' && r() < 0.4) { delete res.effectiveDateTime; if (r() < 0.5 && res.valueQuantity) res.valueQuantity.value = 40; }
      if (res?.resourceType === 'ServiceRequest' && r() < 0.3) delete res.note;
      if (res?.resourceType === 'RiskAssessment' && r() < 0.5) delete res.method;
      if (res?.resourceType === 'RiskAssessment' && r() < 0.4) res.prediction = [{ outcome: { text: pickFrom(r, ['RED', 'YELLOW', 'GREEN', 'Danger sign check incomplete']) } }];
      if (res?.resourceType === 'RiskAssessment' && r() < 0.2) delete res.prediction;
      if (res?.resourceType === 'Consent' && r() < 0.3) res.status = pickFrom(r, ['active', 'rejected', 'draft']);
    }
    const job = { op: 'import', args: [next], checks: true, existing: first, now: NOW, staff: { facilityId: 'SANDBOX-CLINIC-B' }, again: r() < 0.5 ? 'import' : 'merge' };
    jobs.push(job);
    const byId = new Map(JSON.parse(JSON.stringify(first)).map((e) => [e.id, e]));
    const rows = new Map(runJs(job).preview.rows.map((row) => [row.enc.id, row]));
    for (const e of runJs(job).built) {
      const was = byId.get(e.id);
      if (!was) continue;
      held++;
      const said = rows.get(e.id).enc;
      if (was.riskLevel && !said.riskLevel) { kept++; assert.equal(e.riskLevel, was.riskLevel, `bundle ${i}: the level stays`); }
      if (was.referral && !('referral' in said)) assert.deepEqual([e.referral, e.referralUrgency], [true, was.referralUrgency], `bundle ${i}: the referral stays`);
      if (was.consent.asked && !was.consent.given && !said.consent) assert.equal(e.name, '(anonymous)', `bundle ${i}: a declined consent stays`);
    }
  }
  assert.ok(held >= 200 && kept >= 40, `the sweep reached held visits (${held}) and levels left out (${kept})`);
  assert.equal(compare(jobs, 'the same visit again'), jobs.length);
});

test('which consent stands, and whether a visit is another person’s, are answered the same way in both', () => {
  const r = rng(25151);
  const at = () => (r() < 0.8 ? pickFrom(r, DATES) : odd(r));
  const answer = () => (r() < 0.1 ? odd(r) : { asked: r() < 0.7 ? true : odd(r), given: r() < 0.9 ? r() < 0.5 : odd(r), ...(r() < 0.85 ? { at: at() } : {}), ...(r() < 0.2 ? { share: true } : {}) });
  const PEOPLE = ['p_61cb9109-b607-43f0-9be7-41f4df6d5945', 'p_c560fa1a-f1be-4ae2-b213-a37de8810635', 'p_imp_1', 'nomvula|ward 4'];
  const who = () => {
    const e = {};
    const set = (k, list, p) => { if (r() < p) e[k] = r() < 0.9 ? pickFrom(r, list) : odd(r); };
    set('name', [...NAMES, 'Tendai Moyo', '홍 길동', '김 철수', "O'Neil Moyo", '(Anonymous)'], 0.8);
    set('dob', ['1991-03-14', '1991-03-14T00:00:00Z', '1985-02-03', '1991', '2026-01-10', '2026-02-31', '2027-01-01'], 0.5);
    set('capturedAt', ['2026-02-01T09:00:00Z', '2027-01-11', '2027-01-10T23:59:59+02:00', '2026-02-31'], 0.7);
    if (r() < 0.15) e.consent = { asked: r() < 0.8 ? true : odd(r), given: r() < 0.2 };
    set('patientId', HIDS, 0.3);
    set('nationalId', ['63-1234567 A 21', '631234567a21', 'N/A', '0000', '99999999', '12', '٣٤٥٦'], 0.4);
    set('sourceId', ['R-77', 'r77', 'none'], 0.3);
    return e;
  };
  const jobs = [];
  for (let i = 0; i < 6000; i++) {
    jobs.push({ op: 'consent', args: [answer(), answer(), NOW] });
    const old = who();
    if (r() < 0.7) old.patientKey = r() < 0.9 ? pickFrom(r, PEOPLE) : odd(r);
    if (r() < 0.4) old.importedFrom = r() < 0.9 ? { kind: 'fhir', person: r() < 0.9 ? pickFrom(r, PEOPLE).slice(2) : odd(r) } : odd(r);
    jobs.push({ op: 'person', args: [old, { enc: who(), ...(r() < 0.8 ? { person: pickFrom(r, PEOPLE).slice(2) } : {}) }] });
  }
  const count = (op, value) => jobs.filter((j) => j.op === op && value(runJs(j), JSON.parse(JSON.stringify(j)).args)).length;
  assert.ok(count('person', (x) => x) > 500 && count('person', (x) => !x) > 500, 'both answers about the person are reached');
  const same = (x, y) => canon(x) === canon(y);
  assert.ok(count('consent', ([x], [held, sent]) => same(x, held) && !same(x, sent)) > 300 && count('consent', ([x], [held, sent]) => same(x, sent) && !same(x, held)) > 300, 'either consent can stand');
  assert.equal(compare(jobs, 'consent and person'), jobs.length);

  // A new visit beside people already held, some under a shared national ID: the same matches, and the same person filed under.
  const news = [];
  let shared = 0;
  const visit = (e, i, p) => ({ resourceType: 'Bundle', type: 'collection', entry: [
    { resourceType: 'Patient', id: p, ...(typeof e.name === 'string' ? { name: [{ text: e.name }] } : {}), ...(typeof e.dob === 'string' ? { birthDate: e.dob } : {}), ...(typeof e.nationalId === 'string' ? { identifier: [{ type: { coding: [{ code: 'NI' }] }, value: e.nationalId }] } : {}) },
    { resourceType: 'Encounter', id: 'v' + i, status: 'finished', subject: { reference: 'urn:uuid:' + p }, period: { start: '2026-02-01T09:00:00Z' } }].map((x) => ({ fullUrl: 'urn:uuid:' + x.id, resource: x })) });
  const known = () => ({ ...who(), ...(r() < 0.6 ? { nationalId: pickFrom(r, ['63-1234567 A 21', '631234567a21']) } : {}) });
  for (let i = 0; i < 600; i++) {
    const existing = runJs({ op: 'import', args: [visit(known(), 1, 'p1')], checks: true, existing: [], now: NOW - 86400000, staff: STAFF, again: 'import' }).built;
    const next = visit(known(), 2, r() < 0.3 ? 'p1' : 'p2');
    if (r() < 0.4) next.entry.push(...visit(known(), 3, 'p3').entry);
    const job = { op: 'import', args: [next], checks: true, existing, now: NOW, staff: STAFF, again: 'merge' };
    news.push(job);
    for (const row of runJs(job).preview.rows) if (row.matches.some((m) => m.reasons.join() === 'same national ID' && !m.strong)) shared++;
  }
  assert.ok(shared > 50, `the sweep reached a national ID that two people share (${shared})`);
  assert.equal(compare(news, 'new visits beside people held'), news.length);

  // And whole bundles: two Consents of any status, scope and date, and a Patient that is sometimes someone else.
  const bundles = [];
  let others = 0, stays = 0, lost = 0;
  for (let i = 0; i < 640; i++) {
    const records = randomRecords(r, 1 + Math.floor(r() * 3)).filter((e) => e && typeof e === 'object' && !Array.isArray(e));
    const whole = F.transactionBundle(records);
    const first = runJs({ op: 'import', args: [whole], checks: true, existing: [], now: NOW - 86400000, staff: STAFF, again: 'import' }).built;
    let next = JSON.parse(JSON.stringify(whole));
    // The source filed the visits under Patients of other ids.
    if (r() < 0.4) next = JSON.parse(next.entry.filter((en) => en.resource.resourceType === 'Patient').reduce((text, en) => text.replaceAll(en.fullUrl, en.fullUrl.replace(/.$/, (c) => (c === '0' ? '1' : '0'))), JSON.stringify(next)));
    for (const e of first) if (r() < 0.4) e.programmes = { ...e.programmes, epi: { dob: '1991-03-14', cardNo: 'EPI-1', doses: ['bcg'] }, cervix: { dob: '1991-03-14' }, odd: odd(r) };
    for (const en of [...next.entry]) {
      const res = en.resource;
      if (res.resourceType === 'Patient' && r() < 0.3) res.name = [{ text: str(r, NAMES) }];
      if (res.resourceType === 'Patient' && r() < 0.3) res.birthDate = pickFrom(r, ['1991-03-14', '1985-02-03']);
      if (res.resourceType === 'Patient' && r() < 0.2) res.identifier = [{ type: { coding: [{ code: 'NI' }] }, value: pickFrom(r, ['N/A', '63-1234567 A 21', '9']) }];
      if (res.resourceType !== 'Consent') continue;
      const turn = (c) => {
        c.status = pickFrom(r, ['active', 'active', 'rejected', 'inactive', 'draft', 'entered-in-error', odd(r)]);
        c.dateTime = at();
        if (r() < 0.3) c.scope = pickFrom(r, [undefined, null, 'research', { text: 'x' }, { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/consentscope', code: 'research' }] }, odd(r)]);
        if (r() < 0.2) c.policyRule = r() < 0.7 ? { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: pickFrom(r, ['OPTOUT', 'OPTIN', 'OPTOUTE']) }] } : odd(r);
      };
      const second = JSON.parse(JSON.stringify(en));
      second.fullUrl += '-2';
      if (r() < 0.5) { turn(second.resource); next.entry.push(second); }
      turn(res);
    }
    if (r() < 0.2) next.entry.push(...JSON.parse(JSON.stringify(next.entry.filter((en) => en.resource.resourceType === 'Encounter'))));
    const job = { op: 'import', args: [next], checks: true, existing: first, now: NOW, staff: STAFF, again: r() < 0.5 ? 'import' : 'merge' };
    bundles.push(job);
    for (const row of runJs(job).preview.rows) {
      if (row.errors.some((x) => /another person/.test(x))) others++;
      if (row.warnings.some((x) => /stays/.test(x))) stays++;
      if (row.errors.some((x) => /NOT recorded/.test(x))) lost++;
    }
  }
  assert.ok(others > 30 && stays > 30 && lost > 5, `the sweep reached other people (${others}), consents that do not count (${stays}) and refusals not recorded (${lost})`);
  assert.equal(compare(bundles, 'consent and person, whole bundles'), bundles.length);
});

test('a seeded sweep of awkward records exports the same in both', () => {
  const r = rng(20261127);
  const jobs = [];
  for (let i = 0; i < 160; i++) {
    const records = randomRecords(r, 1 + Math.floor(r() * 7));
    jobs.push({ op: 'entries', args: [records] });
    jobs.push({ op: 'transaction', args: [records.slice(0, 1), { context: records }] });
    jobs.push({ op: 'server', args: [records] });
    if (i % 20 === 0) jobs.push({ op: 'entries', args: [odd(r)] }, { op: 'transaction', args: [records, odd(r)] });
  }
  assert.ok(compare(jobs, 'export sweep') >= 480);
});

test('a seeded sweep of damaged bundles imports, checks and builds the same in both', () => {
  const r = rng(27112026);
  const jobs = [];
  for (let i = 0; i < 160; i++) {
    const records = randomRecords(r, 1 + Math.floor(r() * 6)).filter((e) => e && typeof e === 'object' && !Array.isArray(e));
    const bundle = damage(r, F.transactionBundle(records));
    const existing = r() < 0.5 ? randomRecords(r, Math.floor(r() * 5)) : records.slice(0, 2);
    jobs.push({ op: 'import', args: [bundle, r() < 0.5 ? { scope: 'tenant|clinic|' + i } : undefined] });
    jobs.push({ op: 'import', args: [bundle], checks: true, existing, now: NOW, staff: r() < 0.5 ? STAFF : { chwId: 'CHW-0421', chwName: 'Thandi Synthetic' } });
  }
  jobs.push({ op: 'import', args: [{ resourceType: 'Bundle', type: 'transaction', entry: 'x' }] });
  jobs.push({ op: 'import', args: [{ resourceType: 'Patient' }] });
  jobs.push({ op: 'import', args: [null] });
  assert.ok(compare(jobs, 'import sweep') >= 320);
});

test('the importer reads record times the same way in both', () => {
  const values = [...DATES, '2026-11-01T08:30:00.5Z', '2026-11-01T08:30:00-03:30', '9999-12-31T23:59:59.999Z', 7, null];
  const py = runPython([{ op: 'instant', args: [values] }])[0];
  // The JS reader is private; checkDraft shows what it read: a warning, or the time kept.
  values.forEach((v, i) => {
    const d = { n: 1, enc: { capturedAt: v }, errors: [], warnings: [], notes: [] };
    I.previewRecords([d], { now: NOW });
    const jsRead = d.enc.capturedAt !== undefined || d.warnings.some((w) => /future/.test(w));
    const pyRead = py[i] !== null;
    if (v) assert.equal(pyRead, jsRead, `${JSON.stringify(v)}: JS read ${jsRead}, Python read ${pyRead}`);
    if (pyRead && py[i] > NOW + 86400000) assert.ok(d.warnings.some((w) => /future/.test(w)), `${JSON.stringify(v)} is in the future`);
  });
  assert.equal(py[DATES.indexOf('2026-11-01T08:30:00+02:00')], Date.UTC(2026, 10, 1, 6, 30), 'a zone moves the instant');
  assert.equal(py[DATES.indexOf('2026-02-30')], null, 'a day the calendar lacks is not read');
  assert.equal(py[DATES.indexOf('01/02/2026')], null, 'an American-order date is not guessed');
});

test('key order and UTF-16 order are read as JavaScript reads them', () => {
  // JSON text, not objects: an array-index key ("0", "1") comes first in JavaScript whatever the
  // text's order, and strings compare by UTF-16 unit ("￿" sorts after "😀", unlike Python's
  // code points). Both decide which programme comes first and which visit a patient's resource joins.
  const P = 'urn:uuid:p-1';
  const visit = (n, start) => `{"fullUrl":"urn:uuid:e-${n}","resource":{"resourceType":"Encounter","status":"finished","subject":{"reference":"${P}"},"period":{"start":${JSON.stringify(start)}}}}`;
  const bundle = `{"resourceType":"Bundle","type":"collection","entry":[` +
    `{"fullUrl":"${P}","resource":{"resourceType":"Patient","identifier":[{"system":"urn:phila:health-id","value":"PHL-7K2M-9QXR-5"}],"name":[{"text":"Nomvula Synthetic"}]}},` +
    `${visit(1, 'a')},${visit(2, '😀')},${visit(3, '￿')},${visit(4, 'b')},` +
    `{"resource":{"resourceType":"RiskAssessment","subject":{"reference":"${P}"},"prediction":[{"outcome":{"text":"RED"}}]}},` +
    `{"resource":{"resourceType":"Consent","status":"rejected","patient":{"reference":"${P}"}}}]}`;
  const existing = `[{"id":"x1","patientId":"PHL-7K2M-9QXR-5","name":"Older Name","dob":"1991-03-14","capturedAt":"😀"},` +
    `{"id":"x2","patientId":"PHL-7K2M-9QXR-5","name":"Newer Name","dob":"1991-03-14","capturedAt":"￿"},` +
    `{"id":"x3","name":"Sipho Synthetic","dob":"1980-01-01","phone":"0770000101","capturedAt":"2026-11-01"}]`;
  const record = `{"id":"k1","patientId":"PHL-7K2M-9QXR-5","capturedAt":"2026-11-01T08:30:00Z","programmes":` +
    `{"hiv":{"lastVl":40},"1":{"x":1},"dm":{"hba1c":7},"0":{"y":2},"4294967295":{"z":3},"01":{"w":4}}}`;
  const jobs = `[{"op":"entries","args":[[${record}]]},{"op":"server","args":[[${record}]]},` +
    `{"op":"import","args":[${bundle}]},` +
    `{"op":"import","args":[${bundle}],"checks":true,"existing":${existing},"now":${NOW},"staff":{"facilityId":"SANDBOX-CLINIC-A"}}]`;
  assert.equal(compare(jobs, 'key and UTF-16 order'), 4);
  const parsed = F.fromBundle(JSON.parse(bundle));
  assert.equal(parsed.records[2].enc.riskLevel, 'RED', 'the patient-level resource joins the visit dated "\\uffff"');
  const episodes = F.serverResources([JSON.parse(record)]).filter((r) => r.resourceType === 'EpisodeOfCare').map((r) => r.identifier[0].value);
  assert.deepEqual(episodes, ['0', '1', 'hiv', 'dm', '4294967295', '01'], 'array-index keys first');
});
