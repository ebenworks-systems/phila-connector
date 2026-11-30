/*
 * Tests for src/fhir.js: the FHIR R4 export, the transaction and the server's view.
 * Run with: node --test tests/fhir-export.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const PhilaFHIR = require('../src/fhir.js');

const URN_UUID_RE =
  /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function fullEncounter(overrides = {}) {
  return {
    id: 'enc_1718000000000_abc1',
    name: 'Nomvula Dlamini',
    sex: 'Female',
    area: 'Khayelitsha, Cape Town',
    answers: { temperature: 38.6, systolic_bp: 162, diastolic_bp: 104, glucose: 12.4, age: 34 },
    riskLevel: 'RED',
    flags: ['Hypertensive crisis: BP 162/104 mmHg', 'Fever reported (temperature 38.6 °C)'],
    suspectedConditions: [{ name: 'Hypertensive emergency', likelihood: 'high', reason: 'BP 162/104' }],
    recommendation: 'RED — EMERGENCY: Refer IMMEDIATELY to the nearest clinic or hospital.',
    referral: true,
    referralUrgency: 'immediate',
    capturedAt: '2026-06-10T08:30:00.000Z',
    chwId: 'chw-007',
    chwName: 'Thandi Mokoena',
    facilityId: 'fac-khayelitsha-1',
    consent: { given: true, at: '2026-06-10T08:29:00.000Z' },
    ...overrides
  };
}

function resourcesOf(bundle, type) {
  return bundle.entry.filter((e) => e.resource.resourceType === type).map((e) => e.resource);
}

test('full encounter produces exactly the expected resource types', () => {
  const bundle = PhilaFHIR.encounterToBundle(fullEncounter());

  assert.equal(bundle.resourceType, 'Bundle');
  assert.equal(bundle.type, 'collection');
  assert.ok(bundle.timestamp);

  const types = bundle.entry.map((e) => e.resource.resourceType).sort();
  assert.deepEqual(types, [
    'Consent',
    'Encounter',
    'Observation',
    'Observation',
    'Observation',
    'Organization',
    'Patient',
    'Practitioner',
    'RiskAssessment',
    'ServiceRequest'
  ]);

  for (const e of bundle.entry) {
    assert.match(e.fullUrl, URN_UUID_RE);
  }
});

test('blood-pressure panel carries both components with correct LOINC codes and values', () => {
  const bundle = PhilaFHIR.encounterToBundle(fullEncounter());
  const observations = resourcesOf(bundle, 'Observation');
  const bp = observations.find((o) => o.code.coding[0].code === '85354-9');

  assert.ok(bp, 'blood-pressure panel observation present');
  assert.equal(bp.status, 'final');
  assert.equal(bp.component.length, 2);

  const systolic = bp.component.find((c) => c.code.coding[0].code === '8480-6');
  const diastolic = bp.component.find((c) => c.code.coding[0].code === '8462-4');
  assert.ok(systolic, 'systolic component present');
  assert.ok(diastolic, 'diastolic component present');
  assert.equal(systolic.valueQuantity.value, 162);
  assert.equal(diastolic.valueQuantity.value, 104);
  assert.equal(systolic.valueQuantity.unit, 'mmHg');
  assert.equal(systolic.valueQuantity.code, 'mm[Hg]');
  assert.equal(diastolic.valueQuantity.code, 'mm[Hg]');
});

test('BP panel is emitted with a single component when only one value is present', () => {
  const enc = fullEncounter({ answers: { systolic_bp: 150 } });
  const bundle = PhilaFHIR.encounterToBundle(enc);
  const bp = resourcesOf(bundle, 'Observation').find((o) => o.code.coding[0].code === '85354-9');

  assert.ok(bp, 'panel emitted for systolic alone');
  assert.equal(bp.component.length, 1);
  assert.equal(bp.component[0].code.coding[0].code, '8480-6');
  assert.equal(bp.component[0].valueQuantity.value, 150);
});

test('RED risk level maps to qualitativeRisk high', () => {
  const bundle = PhilaFHIR.encounterToBundle(fullEncounter());
  const [risk] = resourcesOf(bundle, 'RiskAssessment');

  assert.equal(risk.status, 'final');
  assert.equal(risk.method.text, 'Phila WHO-adapted rule engine');
  assert.equal(risk.prediction[0].outcome.text, 'RED');
  assert.equal(risk.prediction[0].qualitativeRisk.coding[0].code, 'high');
  assert.equal(
    risk.prediction[0].qualitativeRisk.coding[0].system,
    'http://terminology.hl7.org/CodeSystem/risk-probability'
  );
  assert.equal(risk.note[0].text, fullEncounter().flags.join('; '));
});

test('immediate referral urgency maps to ServiceRequest priority stat', () => {
  const bundle = PhilaFHIR.encounterToBundle(fullEncounter());
  const [request] = resourcesOf(bundle, 'ServiceRequest');

  assert.equal(request.status, 'active');
  assert.equal(request.intent, 'order');
  assert.equal(request.priority, 'stat');
  assert.equal(request.code.text, 'Referral for clinical assessment');
  assert.equal(request.note[0].text, fullEncounter().recommendation);
});

test('minimal encounter does not throw; has RiskAssessment, no Patient.name, no ServiceRequest', () => {
  const enc = { id: 'x', riskLevel: 'GREEN', capturedAt: '2026-06-10T09:00:00.000Z' };
  let bundle;
  assert.doesNotThrow(() => {
    bundle = PhilaFHIR.encounterToBundle(enc);
  });

  const risks = resourcesOf(bundle, 'RiskAssessment');
  assert.equal(risks.length, 1);
  assert.equal(risks[0].prediction[0].qualitativeRisk.coding[0].code, 'low');

  const [patient] = resourcesOf(bundle, 'Patient');
  assert.ok(patient, 'Patient resource present');
  assert.ok(!('name' in patient), 'Patient has no name field');

  assert.equal(resourcesOf(bundle, 'ServiceRequest').length, 0);
});

test('consent given:false yields Consent status rejected', () => {
  const enc = fullEncounter({ consent: { given: false, at: '2026-06-10T08:29:00.000Z' } });
  const [consent] = resourcesOf(PhilaFHIR.encounterToBundle(enc), 'Consent');

  assert.equal(consent.status, 'rejected');
  assert.equal(consent.scope.coding[0].code, 'patient-privacy');
  assert.equal(consent.category[0].coding[0].code, '59284-0');
  assert.equal(consent.policy[0].uri, 'urn:phila:popia');
});

test('fullUrls are deterministic for the same encounter, distinct for different ids', () => {
  const enc = fullEncounter();
  const urls1 = PhilaFHIR.encounterToBundle(enc).entry.map((e) => e.fullUrl);
  const urls2 = PhilaFHIR.encounterToBundle(enc).entry.map((e) => e.fullUrl);
  assert.deepEqual(urls1, urls2);

  // The worker and the facility are keyed by what they are (chw-007 at
  // fac-khayelitsha-1), so another visit names the same two; every resource of
  // the visit itself is its own.
  const other = fullEncounter({ id: 'enc_1718000000001_zzz9' });
  const shared = new Set(['Practitioner', 'Organization']);
  for (const e of PhilaFHIR.encounterToBundle(other).entry) {
    if (shared.has(e.resource.resourceType)) assert.ok(urls1.includes(e.fullUrl), `${e.resource.resourceType} is shared`);
    else assert.ok(!urls1.includes(e.fullUrl), `fullUrl ${e.fullUrl} must differ between encounter ids`);
  }
  for (const e of PhilaFHIR.encounterToBundle(enc).entry) {
    assert.equal(e.fullUrl, 'urn:uuid:' + e.resource.id, 'the fullUrl is the resource id');
  }
});

test('collectionBundle entry count equals the sum of individual bundles', () => {
  const a = fullEncounter();
  const b = { id: 'x', riskLevel: 'GREEN', capturedAt: '2026-06-10T09:00:00.000Z' };

  const countA = PhilaFHIR.encounterToBundle(a).entry.length;
  const countB = PhilaFHIR.encounterToBundle(b).entry.length;
  const combined = PhilaFHIR.collectionBundle([a, b]);

  assert.equal(combined.resourceType, 'Bundle');
  assert.equal(combined.type, 'collection');
  assert.equal(combined.entry.length, countA + countB);
});

test('anonymous patient name is omitted from the Patient resource', () => {
  const enc = fullEncounter({ name: '(anonymous)' });
  const [patient] = resourcesOf(PhilaFHIR.encounterToBundle(enc), 'Patient');

  assert.ok(patient, 'Patient resource present');
  assert.ok(!('name' in patient), 'anonymous name must not be exported');
  assert.equal(patient.gender, 'female');
});

test('skipped consent question (asked:false) emits NO Consent resource — never a fabricated refusal', () => {
  const enc = fullEncounter({ consent: { asked: false, given: false, at: '2026-06-10T09:00:00.000Z' } });
  const consents = resourcesOf(PhilaFHIR.encounterToBundle(enc), 'Consent');
  assert.equal(consents.length, 0, 'no Consent resource when the question was not asked');
  // an explicitly answered refusal still exports as rejected
  const refused = fullEncounter({ consent: { asked: true, given: false, at: '2026-06-10T09:00:00.000Z' } });
  const [c] = resourcesOf(PhilaFHIR.encounterToBundle(refused), 'Consent');
  assert.equal(c.status, 'rejected');
});

/* ==================================================================== *
 * Care-programme resources (enc.programmes -> Immunization / Observation /
 * EpisodeOfCare) + the Health ID identifier + referral destination.
 * ==================================================================== */

function bundleOf(enc) {
  return PhilaFHIR.encounterToBundle(enc);
}
function pick(bundle, type) {
  return bundle.entry.map((e) => e.resource).filter((r) => r.resourceType === type);
}

test('Patient carries the Health ID as an identifier, plus birthDate and phone', () => {
  const p = pick(bundleOf({
    id: 'e1', name: 'Thandi Moyo', sex: 'Female', area: 'Mbare',
    patientId: 'PHL-4K7M-2QX9-3', dob: '1998-04-02', phone: '+263 77 000 0000',
  }), 'Patient')[0];
  assert.deepEqual(p.identifier, [{ system: 'urn:phila:health-id', value: 'PHL-4K7M-2QX9-3' }]);
  assert.equal(p.birthDate, '1998-04-02');
  assert.deepEqual(p.telecom, [{ system: 'phone', value: '+263 77 000 0000' }]);
  // Absent fields must not appear at all rather than appear empty.
  const bare = pick(bundleOf({ id: 'e2', name: 'X' }), 'Patient')[0];
  assert.equal('identifier' in bare, false);
  assert.equal('birthDate' in bare, false);
  assert.equal('telecom' in bare, false);
});

test('each dose given at this visit becomes one Immunization', () => {
  const b = bundleOf({
    id: 'e3', capturedAt: '2026-08-05T09:00:00.000Z',
    programmes: { epi: { dob: '2026-06-01', doses: ['bcg', 'hepb0', 'opv1'], dosesToday: ['opv1', 'pcv1'] } },
  });
  const imms = pick(b, 'Immunization');
  // Only dosesToday — the cumulative register is history, not an event at this visit.
  assert.equal(imms.length, 2);
  assert.deepEqual(imms.map((i) => i.vaccineCode.text).sort(), ['OPV 1', 'Pneumococcal 1']);
  assert.equal(imms[0].status, 'completed');
  assert.equal(imms[0].occurrenceDateTime, '2026-08-05T09:00:00.000Z');
  const patientUrl = b.entry.find((e) => e.resource.resourceType === 'Patient').fullUrl;
  for (const i of imms) assert.equal(i.patient.reference, patientUrl, 'Immunization must reference the bundle Patient');
  assert.deepEqual(imms.find((i) => i.vaccineCode.text === 'OPV 1').identifier, [{ system: 'urn:phila:vaccine-code', value: 'opv1' }]);
  // No doses given -> no Immunization resources
  assert.equal(pick(bundleOf({ id: 'e4', programmes: { epi: { dob: '2026-06-01' } } }), 'Immunization').length, 0);
});

test('programme values become coded Observations with their own measurement date', () => {
  const b = bundleOf({
    id: 'e5', capturedAt: '2026-08-05T09:00:00.000Z',
    programmes: {
      hiv: { artStart: '2025-01-01', lastVl: 2400, lastVlDate: '2026-07-14' },
      dm: { hba1c: 9.1, lastGlucose: 13.2, lastGlucoseDate: '2026-08-01' },
      anc: { hb: 9.4 },
      mh: { phq9: 14, phq2: 4 },
    },
  });
  const obs = pick(b, 'Observation');
  const byCode = (c) => obs.find((o) => o.code.coding[0].code === c);
  const vl = byCode('20447-9');
  assert.ok(vl, 'expected a viral-load Observation');
  assert.deepEqual(vl.valueQuantity, { value: 2400, unit: 'copies/mL', system: 'http://unitsofmeasure.org', code: '{copies}/mL' });
  assert.equal(vl.effectiveDateTime, '2026-07-14', 'the lab date, not the visit date');
  assert.equal(vl.category[0].coding[0].code, 'laboratory');

  assert.equal(byCode('4548-4').valueQuantity.value, 9.1);           // HbA1c
  assert.equal(byCode('14743-9').effectiveDateTime, '2026-08-01');   // glucose keeps its own date
  assert.equal(byCode('718-7').valueQuantity.unit, 'g/dL');          // haemoglobin
  assert.equal(byCode('44261-6').valueQuantity.value, 14);           // PHQ-9
  assert.equal(byCode('55758-7').category[0].coding[0].code, 'survey');
  // A value with no established LOINC code is namespaced, never given a fake one.
  const muac = pick(bundleOf({ id: 'e6', programmes: { epi: { muac: 11.2 } } }), 'Observation')
    .find((o) => o.code.coding[0].code === 'muac');
  assert.equal(muac.code.coding[0].system, 'urn:phila:observation');
});

test('each enrolled programme becomes an EpisodeOfCare, closed when an outcome exists', () => {
  const b = bundleOf({
    id: 'e7', capturedAt: '2026-08-05T09:00:00.000Z',
    programmes: {
      hiv: { hivStatus: 'Positive', artStart: '2025-01-01' },
      tb: { tbStatus: 'Treatment completed', outcome: 'Cured' },
      dm: {},
    },
  });
  const eps = pick(b, 'EpisodeOfCare');
  assert.equal(eps.length, 2, 'an empty programme object is not an episode');
  const hiv = eps.find((e) => e.identifier[0].value === 'hiv');
  assert.equal(hiv.type[0].text, 'HIV care & ART');
  assert.equal(hiv.status, 'active');
  assert.deepEqual(hiv.period, { start: '2026-08-05T09:00:00.000Z' });
  assert.equal(eps.find((e) => e.identifier[0].value === 'tb').status, 'finished');
});

test('the referral destination is an Organization and the ServiceRequest performer', () => {
  const b = bundleOf({
    id: 'e8', referral: true, referralUrgency: 'immediate', capturedAt: '2026-08-05T09:00:00.000Z',
    referralTo: { id: 'fac_1', name: 'Parirenyatwa', phone: '+263 24 279 1631', district: 'Harare' },
  });
  const orgs = pick(b, 'Organization');
  assert.equal(orgs.length, 1);
  assert.equal(orgs[0].name, 'Parirenyatwa');
  assert.deepEqual(orgs[0].telecom, [{ system: 'phone', value: '+263 24 279 1631' }]);
  const sr = pick(b, 'ServiceRequest')[0];
  assert.equal(sr.priority, 'stat');
  assert.equal(sr.performer.length, 1);
  const destUrl = b.entry.find((e) => e.resource === orgs[0]).fullUrl;
  assert.equal(sr.performer[0].reference, destUrl, 'performer must resolve inside the bundle');
  // No destination -> no performer key at all
  assert.equal('performer' in pick(bundleOf({ id: 'e9', referral: true }), 'ServiceRequest')[0], false);
});

test('referral loop closure maps onto ServiceRequest.status', () => {
  const status = (o) => pick(bundleOf({ id: 'e10', referral: true, referralOutcome: { status: o, at: '2026-08-06T10:00:00.000Z' } }), 'ServiceRequest')[0];
  assert.equal(status('arrived').status, 'completed');
  assert.equal(status('admitted').status, 'completed');
  assert.equal(status('declined').status, 'revoked');
  assert.equal(status('not-arrived').status, 'active', 'a patient who never arrived is still an open referral');
  assert.match(status('arrived').note[0].text, /Referral outcome: arrived \(2026-08-06/);
  // An unknown outcome must not silently change the status.
  assert.equal(status('something-else').status, 'active');
});

test('programme resources keep deterministic, collision-free fullUrls', () => {
  const enc = {
    id: 'e11', capturedAt: '2026-08-05T09:00:00.000Z',
    programmes: { epi: { dosesToday: ['bcg', 'opv1'] }, hiv: { lastVl: 100 }, dm: { hba1c: 7 } },
  };
  const a = bundleOf(enc);
  const b = bundleOf(enc);
  assert.deepEqual(a.entry.map((e) => e.fullUrl), b.entry.map((e) => e.fullUrl), 'repeated exports must be stable');
  const urls = a.entry.map((e) => e.fullUrl);
  assert.equal(new Set(urls).size, urls.length, 'every resource needs its own fullUrl');
});

test('a malformed programmes value is ignored rather than throwing', () => {
  for (const p of [null, 'nope', 42, [], { hiv: 'nope' }, { hiv: null }]) {
    const b = bundleOf({ id: 'e12', programmes: p });
    assert.ok(Array.isArray(b.entry));
    assert.equal(pick(b, 'EpisodeOfCare').length, 0);
    assert.equal(pick(b, 'Immunization').length, 0);
  }
});

/* ==================================================================== *
 * Safe to repeat (B6, 27 Nov 2026): PUT to deterministic ids, one Patient per
 * Health ID, each shared resource once. Every person here is made up.
 * ==================================================================== */
const I2 = require('../src/importer.js');
const HID_A = 'PHL-7K2M-9QXR-5';
const visit = (id, extra = {}) => ({
  id, name: 'Rudo Synthetic', sex: 'Female', patientId: HID_A, area: 'Ward 4', riskLevel: 'GREEN',
  capturedAt: '2026-11-01T08:00:00.000Z', updatedAt: '2026-11-01T08:05:00.000Z', chwId: 'CHW-0421', chwName: 'Thandi Synthetic',
  facilityId: 'KHA-CLINIC-03', consent: { asked: true, given: true, at: '2026-11-01T08:00:00.000Z' }, ...extra,
});
const ofType = (b, t) => b.entry.filter((e) => e.resource.resourceType === t);

test('two visits of one patient give one Patient, and both visits name it', () => {
  const first = visit('v1', { phone: '+263 77 000 0001', dob: '1990-02-03' });
  const second = visit('v2', { patientId: 'phl7k2m9qxr5', name: 'Rudo C. Synthetic', capturedAt: '2026-11-20T09:00:00.000Z',
    updatedAt: '2026-11-20T09:01:00.000Z' });
  const b = PhilaFHIR.transactionBundle([first, second]);
  const patients = ofType(b, 'Patient');
  assert.equal(patients.length, 1, 'the Health ID, however it is written, is one patient');
  const p = patients[0].resource;
  assert.equal(p.name[0].text, 'Rudo C. Synthetic', 'the most recent visit wins');
  assert.equal(p.telecom[0].value, '+263 77 000 0001', 'a field only the older visit has is kept');
  assert.equal(p.birthDate, '1990-02-03');
  const encs = ofType(b, 'Encounter');
  assert.equal(encs.length, 2);
  assert.ok(encs.every((e) => e.resource.subject.reference === patients[0].fullUrl));
  assert.equal(ofType(b, 'Practitioner').length, 1, 'one worker at one facility is one Practitioner');
  assert.equal(ofType(b, 'Organization').length, 1, 'one facility is one Organization');
  const urls = b.entry.map((e) => e.fullUrl);
  assert.equal(new Set(urls).size, urls.length, 'no resource twice in one bundle');
});

test('sending the same records twice gives the same bundle, every entry a PUT to its own id', () => {
  const records = [visit('v1'), visit('v2', { capturedAt: '2026-11-20T09:00:00.000Z' }),
    { id: 'anon-1', riskLevel: 'RED', capturedAt: '2026-11-02T10:00:00.000Z' }];
  const once = PhilaFHIR.transactionBundle(records);
  const twice = PhilaFHIR.transactionBundle(JSON.parse(JSON.stringify(records)));
  assert.deepEqual(twice, once);
  for (const e of once.entry) {
    assert.equal(e.request.method, 'PUT');
    assert.equal(e.request.url, e.resource.resourceType + '/' + e.resource.id);
    assert.equal(e.fullUrl, 'urn:uuid:' + e.resource.id);
    assert.match(e.resource.id, /^[A-Za-z0-9\-.]{1,64}$/, 'a valid FHIR id');
  }
  const ids = (b) => b.entry.map((e) => e.resource.resourceType + '/' + e.resource.id).sort();
  assert.deepEqual(ids(PhilaFHIR.transactionBundle(records.slice().reverse())), ids(once), 'the same ids in any order');
});

test('anonymous and declined-consent records keep a Patient of their own and are never merged', () => {
  const declinedA = visit('d1', { consent: { asked: true, given: false } });
  const declinedB = visit('d2', { consent: { asked: true, given: false } });
  const anonA = { id: 'a1', name: '(anonymous)', sex: 'Male' };
  const anonB = { id: 'a2', name: '(anonymous)', sex: 'Male' };
  const b = PhilaFHIR.transactionBundle([declinedA, declinedB, anonA, anonB, visit('ok')]);
  const patients = ofType(b, 'Patient').map((e) => e.resource);
  assert.equal(patients.length, 5, 'four of their own plus the consented patient');
  const declinedPatients = patients.filter((p) => !p.identifier && p.gender === 'female');
  assert.equal(declinedPatients.length, 2);
  for (const p of declinedPatients) {
    assert.deepEqual(Object.keys(p).sort(), ['gender', 'id', 'resourceType'], 'a declined consent carries no identity at all');
  }
});

test('two copies of one record are one record: the newer copy, nothing from the older', () => {
  const older = visit('v1', { referral: true, referralUrgency: 'immediate', updatedAt: '2026-11-01T08:05:00.000Z' });
  const newer = visit('v1', { referral: false, updatedAt: '2026-11-01T09:00:00.000Z' });
  const b = PhilaFHIR.transactionBundle([older, newer]);
  assert.equal(ofType(b, 'Encounter').length, 1);
  assert.equal(ofType(b, 'ServiceRequest').length, 0, 'the referral the newer copy dropped stays dropped');
});

test('context records shape the shared Patient but are not sent themselves', () => {
  const first = visit('v1', { phone: '+263 77 000 0001' });
  const second = visit('v2', { capturedAt: '2026-11-20T09:00:00.000Z' });
  const b = PhilaFHIR.transactionBundle([second], { context: [first, second] });
  assert.equal(ofType(b, 'Encounter').length, 1, 'only the changed visit is sent');
  assert.equal(ofType(b, 'Patient')[0].resource.telecom[0].value, '+263 77 000 0001', 'the Patient is whole');
  const alone = PhilaFHIR.transactionBundle([second]);
  assert.equal(ofType(alone, 'Patient')[0].resource.id, ofType(b, 'Patient')[0].resource.id, 'the same Patient id either way');
});

test('the worker is keyed within the facility, the destination by its own id', () => {
  const here = visit('v1', { referral: true, referralTo: { id: 'fac_9', name: 'Made-up District Hospital' } });
  const there = visit('v2', { facilityId: 'OTHER-CLINIC', capturedAt: '2026-11-21T09:00:00.000Z', referral: true,
    referralTo: { id: 'fac_9', name: 'Made-up District Hospital', phone: '+263 9 000 000' } });
  const b = PhilaFHIR.transactionBundle([here, there]);
  assert.equal(ofType(b, 'Practitioner').length, 2, 'the same staff ID at two facilities is two workers');
  const orgs = ofType(b, 'Organization').map((e) => e.resource);
  assert.equal(orgs.filter((o) => o.identifier[0].system === 'urn:phila:facility').length, 2);
  const dest = orgs.filter((o) => o.identifier[0].system === 'urn:phila:referral-destination');
  assert.equal(dest.length, 1, 'one destination');
  assert.equal(dest[0].telecom[0].value, '+263 9 000 000', 'with its newest details');
});

test('a value that is not a FHIR date is left out, never sent for a server to refuse', () => {
  const b = PhilaFHIR.transactionBundle([visit('v1', { capturedAt: 'yesterday', dob: '1990-02-30',
    consent: { asked: true, given: true, at: '2026-11-01 08:00' } })]);
  assert.equal(ofType(b, 'Encounter')[0].resource.period, undefined);
  assert.equal(ofType(b, 'Patient')[0].resource.birthDate, undefined, '30 February is no date');
  assert.equal(ofType(b, 'Consent')[0].resource.dateTime, undefined, 'a time with no zone is not a FHIR dateTime');
});

test('the import mirror files each visit’s consent and enrolment under that visit', () => {
  const first = visit('v1', { consent: { asked: true, given: true, at: '2026-11-01T07:59:00.000Z' }, programmes: { hiv: { lastVl: 40 } } });
  const second = visit('v2', { capturedAt: '2026-11-20T09:00:00.000Z', consent: { asked: false, given: false },
    programmes: { htn: { bp: '140/90' } } });
  const parsed = PhilaFHIR.fromBundle(PhilaFHIR.collectionBundle([first, second]));
  assert.deepEqual(parsed.skipped, {});
  const [a, b] = parsed.records;
  assert.deepEqual(a.enc.consent, first.consent, 'the consent belongs to the first visit, whatever its time');
  assert.equal(b.enc.consent, undefined, 'and is not read as the second visit’s');
  assert.deepEqual(Object.keys(a.enc.programmes), ['hiv']);
  assert.deepEqual(Object.keys(b.enc.programmes), ['htn']);
  const preview = I2.previewRecords(parsed.records, { now: Date.parse('2026-11-27T08:00:00Z') });
  assert.ok(preview.rows.every((r) => !r.errors.length));
});

test('a scope makes the record ids its own; without one the ids are the ones the app has always made', () => {
  const bundle = PhilaFHIR.collectionBundle([visit('v1')]);
  const plain = PhilaFHIR.fromBundle(bundle).records[0].enc.id;
  const scoped = PhilaFHIR.fromBundle(bundle, { scope: 'org-a' }).records[0].enc.id;
  assert.notEqual(plain, scoped);
  assert.equal(PhilaFHIR.fromBundle(bundle, { scope: 'org-a' }).records[0].enc.id, scoped);
});
