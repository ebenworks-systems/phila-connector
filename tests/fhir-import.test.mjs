/*
 * src/fhir.js fromBundle(), the FHIR R4 import and the mirror of the export, and
 * the checks, duplicate search and preview of src/importer.js.
 * Run with: node --test tests/fhir-import.test.mjs
 *
 * Every person in these fixtures is made up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { registers, healthIds } from './helpers/registers.mjs';

const require = createRequire(import.meta.url);
const F = require('../src/fhir.js');
const I = require('../src/importer.js');

const OPTS = { programmes: registers, now: '2026-11-27T10:00:00+02:00' };
const HID = healthIds[0];

/** Import a bundle all the way to built records, the way the screen does. */
function importBundle(bundle, extra = {}) {
  const parsed = F.fromBundle(bundle);
  const preview = I.previewRecords(parsed.records, { ...OPTS, kind: 'fhir', fileName: 'bundle.json', ...extra });
  return { parsed, preview, built: I.build(preview, { ...OPTS, issueIds: false, ...extra }) };
}

/* Phila records that exercise every field the export writes. */
const RECORDS = [
  {
    id: 'enc_1', name: 'Nomvula Dlamini', sex: 'Female', area: 'Khayelitsha, Cape Town', dob: '1991-03-14',
    phone: '+27 82 000 0001', patientId: HID,
    answers: { temperature: 38.6, systolic_bp: 162, diastolic_bp: 104, glucose: 12.4 },
    riskLevel: 'RED', flags: ['Hypertensive crisis: BP 162/104 mmHg', 'Fever reported (temperature 38.6 °C)'],
    suspectedConditions: [], recommendation: 'RED — EMERGENCY: Refer IMMEDIATELY to the nearest clinic or hospital.',
    referral: true, referralUrgency: 'immediate',
    referralTo: { id: 'fac_9', name: 'Made-up District Hospital', phone: '+27 21 000 0000', district: 'Made-up District' },
    referralOutcome: { status: 'arrived', at: '2026-06-11' },
    capturedAt: '2026-06-10T08:30:00.000Z', chwId: 'chw-007', chwName: 'Thandi Mokoena', facilityId: 'fac-made-up-1',
    consent: { asked: true, given: true, at: '2026-06-10T08:29:00.000Z' },
    programmes: {
      hiv: { hivStatus: 'Positive', artStart: '2024-01-12', lastVl: 40, lastVlDate: '2026-05-01' },
      anc: { lmp: '2026-03-01', hb: 10.8 },
      dm: { hba1c: 7.9, lastGlucose: 9.1, lastGlucoseDate: '2026-06-01' },
      epi: { dosesToday: ['bcg', 'opv0'], muac: 13.2 },
      mh: { phq9: 11, phq2: 3 },
    },
  },
  {
    id: 'enc_2', name: '(anonymous)', sex: 'Male', area: '', answers: { temperature: 37.1 },
    riskLevel: 'GREEN', flags: [], suspectedConditions: [], recommendation: '', referral: false, referralUrgency: 'none',
    capturedAt: '2026-07-01T09:00:00.000Z', consent: { asked: true, given: false, at: '2026-07-01T09:00:00.000Z' },
  },
  {
    id: 'enc_3', name: 'Sipho Ndlovu', sex: 'Male', area: 'Made-up Village', answers: {},
    riskLevel: 'YELLOW', flags: [], suspectedConditions: [], recommendation: 'Review in clinic within 24 hours.',
    referral: true, referralUrgency: 'within 24h', capturedAt: '2026-07-02T09:00:00.000Z',
    consent: { asked: false, given: false }, visitType: 'consult', engineVersion: null,
    programmes: { tb: { tbStatus: 'On treatment' } },
  },
];

/* Compare two bundles by content: each reference becomes the type of what it points
 * at (and an Organization's name), so generated urn:uuid values, the resource ids
 * derived from them and entry order drop out. Encounter by encounter. */
function canonical(bundle) {
  const byUrl = new Map(bundle.entry.map((e) => [e.fullUrl, e.resource]));
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      if (typeof v.reference === 'string' && Object.keys(v).length === 1) {
        const r = byUrl.get(v.reference);
        assert.ok(r, `dangling reference ${v.reference}`);
        return { ref: r.resourceType + (r.resourceType === 'Organization' ? ':' + r.name : '') };
      }
      return Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'id').map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  return bundle.entry.map((e) => JSON.stringify(walk(e.resource))).sort();
}

test('round trip: export, import, export again gives the same resources', () => {
  const first = F.collectionBundle(RECORDS);
  const { parsed, built } = importBundle(first);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.skipped, {}, 'everything the export writes is read back');
  assert.equal(built.length, RECORDS.length);
  RECORDS.forEach((orig, i) => {
    assert.deepEqual(canonical(F.encounterToBundle(built[i])), canonical(F.encounterToBundle(orig)), `record ${orig.id}`);
  });
});

test('round trip: the imported records equal the originals on every exported field', () => {
  const { built } = importBundle(F.collectionBundle(RECORDS));
  const [a, anon, c] = built;
  const o = RECORDS[0];
  for (const k of ['name', 'sex', 'area', 'dob', 'phone', 'patientId', 'riskLevel', 'flags', 'recommendation',
    'referral', 'referralUrgency', 'referralTo', 'referralOutcome', 'capturedAt', 'chwId', 'chwName', 'facilityId', 'consent']) {
    assert.deepEqual(a[k], o[k], k);
  }
  assert.deepEqual(a.answers, o.answers);
  assert.equal(a.programmes.hiv.lastVl, 40);
  assert.equal(a.programmes.hiv.lastVlDate, '2026-05-01');
  assert.equal(a.programmes.dm.hba1c, 7.9);
  assert.equal(a.programmes.dm.lastGlucose, 9.1);
  assert.equal(a.programmes.dm.lastGlucoseDate, '2026-06-01');
  assert.equal(a.programmes.anc.hb, 10.8);
  assert.deepEqual(a.programmes.epi.dosesToday, ['bcg', 'opv0']);
  assert.equal(a.programmes.epi.muac, 13.2);
  assert.deepEqual([a.programmes.mh.phq9, a.programmes.mh.phq2], [11, 3]);
  assert.equal(anon.name, '(anonymous)');
  assert.deepEqual(anon.consent, RECORDS[1].consent);
  assert.deepEqual(c.consent, { asked: false, given: false }, 'no Consent resource: consent stays unknown');
  assert.deepEqual(c.programmes.tb, { fhirEpisode: 'active' }, 'an episode with no values keeps the enrolment');
  assert.ok(built.every((e) => e.source === 'import' && e.synced === false && e.id.startsWith('fhir_')));
});

test('importing the same bundle twice gives the same ids and finds the first copy', () => {
  const bundle = F.collectionBundle(RECORDS);
  const first = importBundle(bundle).built;
  const again = importBundle(bundle, { existing: first });
  assert.deepEqual(again.parsed.records.map((d) => d.enc.id), first.map((e) => e.id), 'ids come from the bundle, not the clock');
  assert.ok(again.preview.rows.every((r) => r.matches.length && r.matches[0].reasons.includes('already brought in')));
  assert.equal(again.preview.counts.ready, 0);
});

test('a transaction bundle from another system: relative references, two visits, loose resources', () => {
  const bundle = {
    resourceType: 'Bundle', type: 'transaction',
    entry: [
      { fullUrl: 'http://made-up.example/fhir/Patient/p1', request: { method: 'PUT', url: 'Patient/p1' }, resource: {
        resourceType: 'Patient', id: 'p1',
        identifier: [{ type: { coding: [{ code: 'NI' }] }, value: '63-000001-A-01' }, { system: 'http://made-up.example/mrn', value: 'MRN-77' }],
        name: [{ use: 'official', given: ['Rudo', 'Chipo'], family: 'Ncube' }], gender: 'female', birthDate: '1988-09-02',
        telecom: [{ system: 'email', value: 'x@made-up.example' }, { system: 'phone', value: '0771000002' }],
        address: [{ line: ['12 Made-up Road'], city: 'Gwanda' }] } },
      { resource: { resourceType: 'Encounter', id: 'e1', status: 'finished', subject: { reference: 'Patient/p1' }, period: { start: '2026-03-01T09:00:00+02:00' } } },
      { resource: { resourceType: 'Encounter', id: 'e2', status: 'finished', subject: { reference: 'http://made-up.example/fhir/Patient/p1' }, period: { start: '2026-04-01T09:00:00+02:00' } } },
      { resource: { resourceType: 'Encounter', id: 'e3', status: 'cancelled', subject: { reference: 'Patient/p1' } } },
      { resource: { resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '8310-5' }] },
        subject: { reference: 'Patient/p1' }, encounter: { reference: 'Encounter/e1' }, valueQuantity: { value: 100.4, unit: '°F', code: '[degF]' } } },
      { resource: { resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
        encounter: { reference: 'Encounter/e2' }, valueQuantity: { value: 128 } } },
      { resource: { resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '2093-3' }] },
        encounter: { reference: 'Encounter/e2' }, valueQuantity: { value: 5.1 } } },
      { resource: { resourceType: 'Consent', status: 'active', patient: { reference: 'Patient/p1' }, dateTime: '2026-04-01T09:00:00+02:00' } },
      { resource: { resourceType: 'ServiceRequest', status: 'active', intent: 'order', code: { text: 'Full blood count' }, subject: { reference: 'Patient/p1' } } },
      { resource: { resourceType: 'ServiceRequest', status: 'active', intent: 'order', priority: 'urgent',
        code: { coding: [{ system: 'http://snomed.info/sct', code: '3457005', display: 'Patient referral' }] }, subject: { reference: 'Patient/p1' },
        encounter: { reference: 'Encounter/e1' } } },
      { resource: { resourceType: 'Immunization', status: 'completed', vaccineCode: { text: 'BCG' }, patient: { reference: 'Patient/p1' }, encounter: { reference: 'Encounter/e1' } } },
      { resource: { resourceType: 'Immunization', status: 'completed', vaccineCode: { text: 'Made-up vaccine' }, patient: { reference: 'Patient/p1' }, encounter: { reference: 'Encounter/e1' } } },
      { resource: { resourceType: 'Immunization', status: 'not-done', vaccineCode: { text: 'OPV (0)' }, patient: { reference: 'Patient/p1' }, encounter: { reference: 'Encounter/e1' } } },
      { resource: { resourceType: 'EpisodeOfCare', status: 'active', type: [{ text: 'HIV care & ART' }], patient: { reference: 'Patient/p1' } } },
      { resource: { resourceType: 'EpisodeOfCare', status: 'active', identifier: [{ system: 'urn:phila:programme', value: '__proto__' }], patient: { reference: 'Patient/p1' } } },
      { resource: { resourceType: 'Condition', subject: { reference: 'Patient/p1' } } },
      { resource: { resourceType: 'Patient', id: 'p2', name: [{ text: 'Tafadzwa Moyo' }], gender: 'male', birthDate: '1979' } },
      { resource: { resourceType: 'Encounter', id: 'e4', status: 'finished', subject: { reference: 'Patient/missing' } } },
      { request: { method: 'DELETE', url: 'Patient/p9' }, resource: { resourceType: 'Patient', id: 'p9' } },
    ],
  };
  const parsed = F.fromBundle(bundle);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.records.length, 4, 'two visits, a registration for p2, and the visit with no patient');
  const [v1, v2, orphan, reg] = parsed.records;
  assert.equal(v1.enc.name, 'Rudo Chipo Ncube');
  assert.equal(v1.enc.sex, 'Female');
  assert.equal(v1.enc.nationalId, '63-000001-A-01');
  assert.equal(v1.enc.sourceId, 'MRN-77');
  assert.equal(v1.enc.phone, '0771000002', 'the phone, not the email');
  assert.equal(v1.enc.area, '12 Made-up Road, Gwanda');
  assert.equal(v1.enc.answers.temperature, 38, 'Fahrenheit converted');
  assert.equal(v1.enc.referral, true);
  assert.equal(v1.enc.referralUrgency, 'within 24h');
  assert.deepEqual(v1.enc.programmes.epi, { dosesToday: ['bcg'] }, 'a dose not given is not recorded');
  assert.ok(v1.warnings.some((w) => /Made-up vaccine/.test(w)));
  assert.equal(v2.enc.answers.systolic_bp, 128);
  assert.deepEqual(v2.enc.consent, { asked: true, given: true, at: '2026-04-01T09:00:00+02:00' }, 'the consent attaches to the visit on its date');
  assert.equal(v1.enc.consent, undefined);
  assert.deepEqual(v2.enc.programmes.hiv, { fhirEpisode: 'active' }, 'a loose episode joins the latest visit');
  assert.ok(v2.warnings.some((w) => /is not one of Phila/.test(w)), 'a programme id from a file is checked before use');
  assert.equal(({}).fhirEpisode, undefined);
  assert.deepEqual(orphan.errors, ['This visit names no patient in the file.']);
  assert.equal(reg.enc.name, 'Tafadzwa Moyo');
  assert.equal(reg.enc.dob, undefined);
  assert.ok(reg.warnings.some((w) => /not a full date/.test(w)));
  assert.deepEqual(parsed.skipped, { Encounter: 1, Observation: 1, ServiceRequest: 1, Condition: 1, Patient: 1 });
  assert.match(parsed.warnings[0], /^Left out: /);
});

test('the preview checks FHIR drafts like spreadsheet rows', () => {
  const existing = [{ id: 'enc_x', name: 'Rudo Ncube', dob: '1988-09-02', patientId: HID, capturedAt: '2026-01-01T08:00:00.000Z' }];
  const bundle = {
    resourceType: 'Bundle', type: 'collection', entry: [
      { fullUrl: 'urn:uuid:p', resource: { resourceType: 'Patient', name: [{ text: 'Rudo Ncube' }], birthDate: '1988-09-02',
        identifier: [{ system: 'urn:phila:health-id', value: 'PHL-0000-0000-X' }] } },
      { fullUrl: 'urn:uuid:q', resource: { resourceType: 'Patient', name: [{ text: 'Chiedza Mhlanga' }] } },
      { fullUrl: 'urn:uuid:r', resource: { resourceType: 'Patient', name: [{ text: 'Declined Person' }], telecom: [{ system: 'phone', value: '0771000003' }] } },
      { resource: { resourceType: 'Consent', status: 'rejected', patient: { reference: 'urn:uuid:r' } } },
    ],
  };
  const { preview, built } = importBundle(bundle, { existing });
  const [rudo, chiedza, declined] = preview.rows;
  assert.ok(rudo.warnings.some((w) => /check character/.test(w)));
  assert.equal(rudo.enc.sourceId, 'PHL-0000-0000-X', 'an invalid Health ID is kept as an old number');
  assert.deepEqual(rudo.matches[0].reasons, ['same name and date of birth']);
  assert.equal(rudo.action, 'skip');
  assert.equal(chiedza.action, 'import');
  assert.equal(built.length, 2);
  const anon = built.find((e) => e.consent.asked);
  assert.equal(anon.name, '(anonymous)', 'a declined consent in the file is stored without identity');
  assert.equal(anon.phone, undefined);
  assert.equal(declined.matches.length, 0);
});

test('files that are not a usable bundle say why', () => {
  assert.match(F.fromBundle(null).errors[0], /not a FHIR Bundle/);
  assert.match(F.fromBundle({ resourceType: 'Patient' }).errors[0], /not a FHIR Bundle/);
  assert.match(F.fromBundle({ resourceType: 'Bundle', type: 'document', entry: [] }).errors[0], /type "document"/);
  assert.match(F.fromBundle({ resourceType: 'Bundle', type: 'collection', entry: [] }).errors[0], /no Patient or Encounter/);
  const t = F.fromBundle({ resourceType: 'Bundle', type: 'searchset', entry: [{ resource: { resourceType: 'Patient', id: 'a', name: [{ text: 'Ana Sithole' }] } }] });
  assert.equal(t.records.length, 1, 'a search result bundle is accepted');
});

test('the export itself is unchanged by the import code', () => {
  const b = F.encounterToBundle(RECORDS[0]);
  assert.equal(b.type, 'collection');
  assert.equal(b.entry.filter((e) => e.resource.resourceType === 'Patient').length, 1);
  assert.equal(typeof F.fromBundle, 'function');
  assert.deepEqual(Object.keys(F).sort(), ['collectionBundle', 'consentOnto', 'encounterToBundle', 'fromBundle', 'ontoHeld', 'otherPerson', 'pushBundle', 'serverResources', 'transactionBundle', 'unnamed', 'unnamedVisit', 'version']);
});

test('a visit whose source gives no triage level is built with none, and leaves without a RiskAssessment', () => {
  const bundle = { resourceType: 'Bundle', type: 'collection', entry: [
    { fullUrl: 'urn:uuid:p', resource: { resourceType: 'Patient', id: 'p', name: [{ text: 'Rudo Synthetic' }], birthDate: '1990-05-01' } },
    { fullUrl: 'urn:uuid:v', resource: { resourceType: 'Encounter', id: 'v', status: 'finished', class: { code: 'AMB' }, subject: { reference: 'urn:uuid:p' }, period: { start: '2026-11-20T09:00:00Z' } } }] };
  const [none] = importBundle(bundle).built;
  assert.equal(none.riskLevel, null);
  const types = F.encounterToBundle(none).entry.map((e) => e.resource.resourceType);
  assert.ok(types.includes('Encounter') && !types.includes('RiskAssessment'), types.join());
  bundle.entry.push({ resource: { resourceType: 'RiskAssessment', id: 'r', status: 'final', subject: { reference: 'urn:uuid:p' }, encounter: { reference: 'urn:uuid:v' }, prediction: [{ outcome: { text: 'GREEN' } }] } });
  assert.equal(importBundle(bundle).built[0].riskLevel, 'GREEN');
});
