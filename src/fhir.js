/*
 * phila-connector: FHIR R4 export and import (PhilaFHIR)
 * -------------------------------------------------------
 * Turns encounter records into FHIR R4 Bundles, and FHIR R4 Bundles back into
 * encounter drafts. This is the mapping Phila Health Ecosystem's offline app
 * runs on the phone; phila_connector/fhir_r4.py is the same code in Python, and
 * tests/parity.test.mjs runs both on the same input and fails on any difference.
 * The record shape is documented in docs/record-format.md.
 *
 * EXPORT. Per encounter, when the source data is present:
 *   Patient (the Health ID as an identifier), Practitioner (the health worker),
 *   Organization (the facility, and the referral destination), Encounter,
 *   Observation (temperature, blood-pressure panel, glucose, and the care
 *   programme values: viral load, HbA1c, Hb, PHQ-2/9, MUAC), RiskAssessment (the
 *   triage support result, never a diagnosis), ServiceRequest (the referral, the
 *   destination as performer, the loop-closure outcome in its status), Consent,
 *   Immunization (one per dose given) and EpisodeOfCare (one per enrolled
 *   care programme).
 *
 * IDENTITY. Every resource carries a deterministic id (resource.id, and the
 * fullUrl `urn:uuid:<id>`) from a small non-cryptographic hash (chained FNV-1a
 * spread across the hex, RFC 4122 version and variant bits applied), so the same
 * record always gives the same ids and cross-references always resolve. The
 * seed is what the resource is:
 *   Patient       the Health ID (enc.patientId, normalised), so every visit of
 *                 one patient names one Patient. A record with no Health ID, and
 *                 a record whose consent was declined, keeps a Patient of its
 *                 own and is never merged; a declined record's Patient carries
 *                 no identity at all.
 *   Practitioner  the worker id within the facility (facilityId + chwId), the
 *                 pair the urn:phila:chw identifier names.
 *   Organization  the facility id (urn:phila:facility) and the referral
 *                 destination's id (urn:phila:referral-destination).
 *   the rest      the encounter id + resource kind.
 * When a bundle holds several records, a resource they share appears once: the
 * copy from the most recent encounter wins, and a field only an older one has is
 * kept. Two copies of one record (the same id) are one record, the newer copy.
 *
 * SENDING. transactionBundle() writes each entry as `PUT <Type>/<id>`, so sending
 * the same records again updates them in place on the receiving server instead
 * of creating a second copy. pushBundle() posts that transaction to a FHIR R4
 * base URL.
 *
 * Callers filter out demonstration rows (`demo: true`) before export: seed
 * patients never reach a real system.
 *
 * IMPORT. fromBundle() is the mirror: a collection, transaction, batch or
 * searchset Bundle becomes encounter drafts for src/importer.js to check,
 * de-duplicate, preview and build. Everything the export writes is read back,
 * so export then import gives the same records on every field the export
 * carries.
 *
 * Plain JavaScript (ES5): no modules, no imports, no build step. In a browser a
 * script tag defines window.PhilaFHIR; in Node, require() returns the same
 * object: { version, encounterToBundle, collectionBundle, transactionBundle,
 * serverResources, pushBundle, fromBundle }.
 *
 * MIT licence. Copyright (c) 2026 Ebenworks Systems (Private) Limited.
 */
(function (root) {
  'use strict';

  var VERSION = '0.2.0';

  var LOINC = 'http://loinc.org';
  var UCUM = 'http://unitsofmeasure.org';
  var OBS_CATEGORY = 'http://terminology.hl7.org/CodeSystem/observation-category';
  var ACT_CODE = 'http://terminology.hl7.org/CodeSystem/v3-ActCode';
  var RISK_PROBABILITY = 'http://terminology.hl7.org/CodeSystem/risk-probability';
  var CONSENT_SCOPE = 'http://terminology.hl7.org/CodeSystem/consentscope';

  /* The outcome of an assessment with a danger sign nobody checked: no colour and no risk code. */
  var CHECK_INCOMPLETE = 'Danger sign check incomplete';
  var NOT_CHECKED = 'Danger sign not checked: ';
  var RULES = 'Phila WHO-adapted rule engine'; // the method an assessment from Phila's own rules names
  var RISK_TO_PROBABILITY = { RED: 'high', YELLOW: 'moderate', GREEN: 'low' };
  var URGENCY_TO_PRIORITY = { immediate: 'stat', 'within 24h': 'urgent', routine: 'routine' };
  var SEX_TO_GENDER = { Female: 'female', Male: 'male' };

  /* ------------------------------------------------------------------ *
   * Small helpers — tolerate missing / loosely typed input, never throw
   * ------------------------------------------------------------------ */
  function toNum(v) {
    if (typeof v === 'number' && isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '') {
      var n = parseFloat(v);
      if (isFinite(n)) return n;
    }
    return null;
  }

  function nonEmpty(v) {
    return typeof v === 'string' && v.trim() !== '';
  }

  /* FHIR R4 date and dateTime, as the specification's own patterns write them (a
   * time needs its zone), on a real calendar day. A value that is not one is left
   * out of the resource rather than sent as something a server must refuse. */
  var FHIR_DATE = /^([0-9]([0-9]([0-9][1-9]|[1-9]0)|[1-9]00)|[1-9]000)(-(0[1-9]|1[0-2])(-(0[1-9]|[1-2][0-9]|3[0-1]))?)?$/;
  var FHIR_DATETIME = /^([0-9]([0-9]([0-9][1-9]|[1-9]0)|[1-9]00)|[1-9]000)(-(0[1-9]|1[0-2])(-(0[1-9]|[1-2][0-9]|3[0-1])(T([01][0-9]|2[0-3]):[0-5][0-9]:([0-5][0-9]|60)(\.[0-9]+)?(Z|(\+|-)((0[0-9]|1[0-3]):[0-5][0-9]|14:00)))?)?)?$/;
  function realDay(v) {
    var m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})/.exec(v);
    if (!m) return true;
    var y = +m[1], mo = +m[2], d = +m[3];
    var days = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return d <= days[mo - 1];
  }
  function dateOf(v) { return typeof v === 'string' && FHIR_DATE.test(v) && realDay(v); }
  function dateTimeOf(v) { return typeof v === 'string' && FHIR_DATETIME.test(v) && realDay(v); }

  /* A value from one of the tables here, for a string key the table itself holds,
   * so a value such as "constructor" never reaches Object.prototype. */
  function pick(map, key) {
    return typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
  }

  /* ------------------------------------------------------------------ *
   * Deterministic urn:uuid generation
   * ------------------------------------------------------------------ *
   * Four chained 32-bit FNV-1a hashes of the seed give 128 bits of hex;
   * the RFC-4122 version nibble (4) and variant bits (10xx) are then set
   * so the result is UUID-shaped. NOT cryptographic — identity only.
   */
  function fnv1a(str, basis) {
    var h = (basis === undefined ? 0x811c9dc5 : basis) >>> 0;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      // h *= 16777619 (FNV prime), via shifts to stay in 32-bit int math
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h >>> 0;
  }

  function hex8(n) {
    return ('00000000' + n.toString(16)).slice(-8);
  }

  function deterministicUuid(seed) {
    var s = String(seed);
    var h1 = fnv1a(s);
    var h2 = fnv1a(s + '#2', h1);
    var h3 = fnv1a(s + '#3', h2);
    var h4 = fnv1a(s + '#4', h3);
    var hex = hex8(h1) + hex8(h2) + hex8(h3) + hex8(h4);
    var variant = ((parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);
    hex = hex.slice(0, 12) + '4' + hex.slice(13, 16) + variant + hex.slice(17);
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) +
      '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }

  function ref(urn) {
    return { reference: urn };
  }

  function isObject(v) { return !!v && typeof v === 'object'; }

  /* A consent the patient declined: the export writes it as a rejected Consent,
   * and the record keeps no identity and is never merged with another. */
  function declined(enc) {
    var c = enc.consent;
    return isObject(c) && c.asked !== false && !c.given;
  }

  /* The Health ID's characters alone, as web/programmes.js normalises it: upper
   * case, no separators, no PHL prefix, so "PHL-7K2M-…" and "phl7k2m…" are one. */
  function healthIdKey(v) {
    var s = String(v).toUpperCase().replace(/[^0-9A-Z]/g, '');
    return s.indexOf('PHL') === 0 ? s.slice(3) : s;
  }

  /* Each resource's id, from what it is (see IDENTITY at the top). `shared` names
   * the ids that other records can carry too. */
  function identities(enc) {
    var seed = String(enc.id || '');
    function per(kind) { return deterministicUuid(seed + '/' + kind); }
    var out = { per: per, shared: {} };
    var hid = !declined(enc) && nonEmpty(enc.patientId) ? healthIdKey(enc.patientId) : '';
    out.patient = hid ? deterministicUuid('Patient|health-id|' + hid) : per('Patient');
    if (hid) out.shared.patient = true;
    if (nonEmpty(enc.chwId)) {
      out.practitioner = deterministicUuid('Practitioner|chw|' + (nonEmpty(enc.facilityId) ? enc.facilityId : '') + '|' + enc.chwId);
      out.shared.practitioner = true;
    } else {
      out.practitioner = per('Practitioner');
    }
    if (nonEmpty(enc.facilityId)) {
      out.organization = deterministicUuid('Organization|facility|' + enc.facilityId);
      out.shared.organization = true;
    } else {
      out.organization = per('Organization');
    }
    var to = enc.referralTo;
    if (isObject(to) && nonEmpty(to.id)) {
      out.destination = deterministicUuid('Organization|referral-destination|' + to.id);
      out.shared.destination = true;
    } else {
      out.destination = per('Organization-destination');
    }
    out.encounter = per('Encounter');
    return out;
  }

  /* ------------------------------------------------------------------ *
   * Resource builders — each returns a resource or null (omit)
   * ------------------------------------------------------------------ */
  function buildPatient(enc) {
    var patient = { resourceType: 'Patient' };
    // A declined consent keeps the sex only, as the importer stores such a record.
    var named = !declined(enc);
    // The Health ID is the only stable cross-visit identifier Phila has, so it is
    // the one field a receiving system needs to merge records correctly.
    if (named && nonEmpty(enc.patientId)) {
      patient.identifier = [{ system: 'urn:phila:health-id', value: enc.patientId }];
    }
    if (named && nonEmpty(enc.name) && enc.name !== '(anonymous)') {
      patient.name = [{ text: enc.name }];
    }
    if (pick(SEX_TO_GENDER, enc.sex)) {
      patient.gender = pick(SEX_TO_GENDER, enc.sex);
    }
    if (named && nonEmpty(enc.dob) && dateOf(String(enc.dob).slice(0, 10))) {
      patient.birthDate = String(enc.dob).slice(0, 10);
    }
    if (named && nonEmpty(enc.phone)) {
      patient.telecom = [{ system: 'phone', value: enc.phone }];
    }
    if (named && nonEmpty(enc.area)) {
      patient.address = [{ text: enc.area }];
    }
    return patient;
  }

  /* The referral destination as its own Organization, so ServiceRequest can name
   * where the patient was actually sent instead of only how urgently. */
  function buildDestination(enc) {
    var to = enc && enc.referralTo;
    if (!to || typeof to !== 'object' || !nonEmpty(to.name)) return null;
    var org = { resourceType: 'Organization', name: to.name };
    if (nonEmpty(to.id)) org.identifier = [{ system: 'urn:phila:referral-destination', value: to.id }];
    if (nonEmpty(to.phone)) org.telecom = [{ system: 'phone', value: to.phone }];
    if (nonEmpty(to.district)) org.address = [{ text: to.district }];
    return org;
  }

  function buildPractitioner(enc) {
    if (!nonEmpty(enc.chwId) && !nonEmpty(enc.chwName)) return null;
    var practitioner = { resourceType: 'Practitioner' };
    if (nonEmpty(enc.chwId)) {
      practitioner.identifier = [{ system: 'urn:phila:chw', value: enc.chwId }];
    }
    if (nonEmpty(enc.chwName)) {
      practitioner.name = [{ text: enc.chwName }];
    }
    return practitioner;
  }

  function buildOrganization(enc) {
    if (!nonEmpty(enc.facilityId)) return null;
    return {
      resourceType: 'Organization',
      identifier: [{ system: 'urn:phila:facility', value: enc.facilityId }],
      name: enc.facilityId
    };
  }

  function buildEncounter(enc, urns, hasPractitioner, hasOrganization, episodes) {
    var encounter = {
      resourceType: 'Encounter',
      status: 'finished',
      class: { system: ACT_CODE, code: 'AMB', display: 'ambulatory' },
      subject: ref(urns.patient)
    };
    // The programme enrolments of this visit: EpisodeOfCare names no encounter in
    // R4, so the visit names them, and an import files each under the right visit.
    if (episodes.length) {
      encounter.episodeOfCare = episodes.map(ref);
    }
    if (dateTimeOf(enc.capturedAt)) {
      encounter.period = { start: enc.capturedAt };
    }
    if (hasPractitioner) {
      encounter.participant = [{ individual: ref(urns.practitioner) }];
    }
    if (hasOrganization) {
      encounter.serviceProvider = ref(urns.organization);
    }
    return encounter;
  }

  function baseObservation(enc, urns, coding, text) {
    var obs = {
      resourceType: 'Observation',
      status: 'final',
      category: [{
        coding: [{ system: OBS_CATEGORY, code: 'vital-signs', display: 'Vital Signs' }]
      }],
      code: { coding: [coding], text: text },
      subject: ref(urns.patient),
      encounter: ref(urns.encounter)
    };
    if (dateTimeOf(enc.capturedAt)) {
      obs.effectiveDateTime = enc.capturedAt;
    }
    // The worker who took the measurement, when the record names one.
    if (urns.performer) {
      obs.performer = [ref(urns.performer)];
    }
    return obs;
  }

  function buildTemperatureObs(enc, urns) {
    var answers = enc.answers || {};
    var temp = toNum(answers.temperature);
    if (temp === null) return null;
    var obs = baseObservation(enc, urns,
      { system: LOINC, code: '8310-5', display: 'Body temperature' },
      'Body temperature');
    obs.valueQuantity = { value: temp, unit: '°C', system: UCUM, code: 'Cel' };
    return obs;
  }

  function buildBloodPressureObs(enc, urns) {
    var answers = enc.answers || {};
    var sys = toNum(answers.systolic_bp);
    var dia = toNum(answers.diastolic_bp);
    if (sys === null && dia === null) return null;
    var obs = baseObservation(enc, urns,
      { system: LOINC, code: '85354-9', display: 'Blood pressure panel with all children optional' },
      'Blood pressure panel');
    obs.component = [];
    if (sys !== null) {
      obs.component.push({
        code: { coding: [{ system: LOINC, code: '8480-6', display: 'Systolic blood pressure' }] },
        valueQuantity: { value: sys, unit: 'mmHg', system: UCUM, code: 'mm[Hg]' }
      });
    }
    if (dia !== null) {
      obs.component.push({
        code: { coding: [{ system: LOINC, code: '8462-4', display: 'Diastolic blood pressure' }] },
        valueQuantity: { value: dia, unit: 'mmHg', system: UCUM, code: 'mm[Hg]' }
      });
    }
    return obs;
  }

  function buildGlucoseObs(enc, urns) {
    var answers = enc.answers || {};
    var glucose = toNum(answers.glucose);
    if (glucose === null) return null;
    var obs = baseObservation(enc, urns,
      { system: LOINC, code: '14743-9', display: 'Glucose [Moles/volume] in Capillary blood by Glucometer' },
      'Glucose [Moles/volume] in Capillary blood by Glucometer');
    obs.valueQuantity = { value: glucose, unit: 'mmol/L', system: UCUM, code: 'mmol/L' };
    return obs;
  }

  /* What a person may read for a visit: GREEN with a danger sign nobody checked is no result yet, so it is INCOMPLETE
   * (TriageEngine.shown). Without the engine the marks the visit itself carries are read. */
  function shownOf(e) {
    var T = root.TriageEngine;
    if (T && typeof T.shown === 'function') return T.shown(e);
    var flags = Array.isArray(e.flags) ? e.flags : [], level = typeof e.riskLevel === 'string' ? e.riskLevel : '';
    var open = level === 'GREEN' && flags.some(function (f) { return typeof f === 'string' && f.indexOf(NOT_CHECKED) === 0; });
    return { level: open ? 'INCOMPLETE' : level, recommendation: typeof e.recommendation === 'string' ? e.recommendation : '', flags: flags };
  }

  function buildRiskAssessment(enc, urns) {
    var seen = shownOf(enc);
    var flags = isArray(seen.flags) ? seen.flags.filter(nonEmpty).join('; ') : '';
    // A visit nobody gave a level has no assessment to send: a final one with no outcome would say the rules had judged it.
    if (!nonEmpty(seen.level) && !flags) return null;
    var risk = {
      resourceType: 'RiskAssessment',
      status: 'final',
      subject: ref(urns.patient),
      encounter: ref(urns.encounter),
      method: { text: RULES }
    };
    if (dateTimeOf(enc.capturedAt)) {
      risk.occurrenceDateTime = enc.capturedAt;
    }
    if (nonEmpty(seen.level)) {
      // No risk code while a danger sign is unchecked: 'low' would be a result nobody has.
      var prediction = { outcome: { text: seen.level === 'INCOMPLETE' ? CHECK_INCOMPLETE : seen.level } };
      if (pick(RISK_TO_PROBABILITY, seen.level)) {
        prediction.qualitativeRisk = {
          coding: [{ system: RISK_PROBABILITY, code: pick(RISK_TO_PROBABILITY, seen.level) }]
        };
      }
      risk.prediction = [prediction];
    }
    if (flags) {
      risk.note = [{ text: flags }];
    }
    return risk;
  }

  /* Referral loop closure -> ServiceRequest.status. An open referral is `active`;
   * a closed one is `completed` or `revoked`. This is what makes a referral
   * auditable rather than a recommendation nobody followed up. */
  var OUTCOME_TO_STATUS = {
    sent: 'active', arrived: 'completed', admitted: 'completed', treated: 'completed',
    'not-arrived': 'active', declined: 'revoked', died: 'completed'
  };

  function buildServiceRequest(enc, urns, hasDestination) {
    if (!enc.referral) return null;
    var request = {
      resourceType: 'ServiceRequest',
      status: 'active',
      intent: 'order',
      code: { text: 'Referral for clinical assessment' },
      subject: ref(urns.patient),
      encounter: ref(urns.encounter)
    };
    if (pick(URGENCY_TO_PRIORITY, enc.referralUrgency)) {
      request.priority = pick(URGENCY_TO_PRIORITY, enc.referralUrgency);
    }
    if (dateTimeOf(enc.capturedAt)) {
      request.authoredOn = enc.capturedAt;
    }
    if (hasDestination) {
      request.performer = [ref(urns.destination)];
    }
    var notes = [];
    if (nonEmpty(shownOf(enc).recommendation)) notes.push(shownOf(enc).recommendation);
    var outcome = enc.referralOutcome;
    if (outcome && typeof outcome === 'object' && nonEmpty(outcome.status)) {
      if (pick(OUTCOME_TO_STATUS, outcome.status)) request.status = pick(OUTCOME_TO_STATUS, outcome.status);
      notes.push('Referral outcome: ' + outcome.status +
        (nonEmpty(outcome.at) ? ' (' + outcome.at + ')' : ''));
    }
    if (notes.length) request.note = [{ text: notes.join(' — ') }];
    return request;
  }

  /* ------------------------------------------------------------------ *
   * Care-programme resources (enc.programmes, see web/programmes.js)
   * ------------------------------------------------------------------ *
   * The programme registers hold the data a receiving system actually wants:
   * immunisation doses, viral loads, HbA1c, gestational dating. Emitting them
   * as Immunization / Observation / EpisodeOfCare means a FHIR-speaking HIS or
   * DHIS2 bridge sees real clinical resources instead of an opaque blob.
   *
   * Mappings are LOINC where a code is well established and left as `text`
   * where it is not — inventing a code would be worse than omitting one.
   * Like the rest of this module, they are pending clinical + FHIR review.
   */
  var PROGRAMME_NAMES = {
    hiv: 'HIV care & ART', tb: 'TB care & treatment', anc: 'Antenatal care',
    epi: 'Child immunisation', htn: 'Hypertension', dm: 'Diabetes',
    fp: 'Family planning', mh: 'Mental health'
  };

  /* Dose code -> display, flattened from the national ladders so the export does
   * not depend on programmes.js being loaded (fhir.js stays standalone). */
  var VACCINE_DISPLAY = {
    bcg: 'BCG', hepb0: 'Hepatitis B (birth)', opv0: 'OPV (0)', opv1: 'OPV 1', opv2: 'OPV 2', opv3: 'OPV 3',
    ipv: 'IPV (inactivated polio)', penta1: 'Pentavalent 1', penta2: 'Pentavalent 2', penta3: 'Pentavalent 3',
    hexa1: 'DTaP-IPV-Hib-HepB 1', hexa2: 'DTaP-IPV-Hib-HepB 2', hexa3: 'DTaP-IPV-Hib-HepB 3', hexa4: 'DTaP-IPV-Hib-HepB 4',
    pcv1: 'Pneumococcal 1', pcv2: 'Pneumococcal 2', pcv3: 'Pneumococcal 3',
    rota1: 'Rotavirus 1', rota2: 'Rotavirus 2', mr1: 'Measles-Rubella 1', mr2: 'Measles-Rubella 2',
    measles1: 'Measles 1', measles2: 'Measles 2', tcv: 'Typhoid conjugate', dptb: 'DPT booster', opvb: 'OPV booster',
    td5: 'Td booster', td6: 'Td', td10: 'Td booster', td12: 'Td', hpv1: 'HPV 1', hpv2: 'HPV 2'
  };

  /* Programme value -> Observation. `code` null means "emit as text only". */
  var PROGRAMME_OBS = [
    { prog: 'hiv', field: 'lastVl', dateField: 'lastVlDate', code: '20447-9',
      display: 'HIV 1 RNA [#/volume] (viral load)', unit: 'copies/mL', ucum: '{copies}/mL', category: 'laboratory' },
    { prog: 'dm', field: 'hba1c', code: '4548-4',
      display: 'Hemoglobin A1c/Hemoglobin.total in Blood', unit: '%', ucum: '%', category: 'laboratory' },
    { prog: 'dm', field: 'lastGlucose', dateField: 'lastGlucoseDate', code: '14743-9',
      display: 'Glucose [Moles/volume] in Capillary blood by Glucometer', unit: 'mmol/L', ucum: 'mmol/L', category: 'laboratory' },
    { prog: 'anc', field: 'hb', code: '718-7',
      display: 'Hemoglobin [Mass/volume] in Blood', unit: 'g/dL', ucum: 'g/dL', category: 'laboratory' },
    { prog: 'mh', field: 'phq9', code: '44261-6',
      display: 'Patient Health Questionnaire 9 item (PHQ-9) total score', unit: '{score}', ucum: '{score}', category: 'survey' },
    { prog: 'mh', field: 'phq2', code: '55758-7',
      display: 'Patient Health Questionnaire 2 item (PHQ-2) total score', unit: '{score}', ucum: '{score}', category: 'survey' },
    { prog: 'epi', field: 'muac', code: null,
      display: 'Mid-upper arm circumference', unit: 'cm', ucum: 'cm', category: 'vital-signs' }
  ];

  function progOf(enc, id) {
    var p = enc && enc.programmes;
    if (!p || typeof p !== 'object') return null;
    var s = p[id];
    return (s && typeof s === 'object') ? s : null;
  }

  function buildImmunizations(enc, urns) {
    var s = progOf(enc, 'epi');
    if (!s) return [];
    var given = Object.prototype.toString.call(s.dosesToday) === '[object Array]' ? s.dosesToday : [];
    var out = [];
    for (var i = 0; i < given.length; i++) {
      var code = given[i];
      if (!nonEmpty(code)) continue;
      var imm = {
        resourceType: 'Immunization',
        status: 'completed',
        vaccineCode: { text: pick(VACCINE_DISPLAY, code) || code },
        patient: ref(urns.patient),
        encounter: ref(urns.encounter),
        identifier: [{ system: 'urn:phila:vaccine-code', value: code }]
      };
      if (dateTimeOf(enc.capturedAt)) imm.occurrenceDateTime = enc.capturedAt;
      else imm.occurrenceString = 'date not recorded';
      out.push({ key: 'Immunization-' + code, resource: imm });
    }
    return out;
  }

  function buildProgrammeObservations(enc, urns) {
    var out = [];
    for (var i = 0; i < PROGRAMME_OBS.length; i++) {
      var m = PROGRAMME_OBS[i];
      var s = progOf(enc, m.prog);
      if (!s) continue;
      var v = toNum(s[m.field]);
      if (v === null) continue;
      var coding = m.code
        ? { system: LOINC, code: m.code, display: m.display }
        : { system: 'urn:phila:observation', code: m.field, display: m.display };
      var obs = baseObservation(enc, urns, coding, m.display);
      obs.category = [{ coding: [{ system: OBS_CATEGORY, code: m.category }] }];
      obs.valueQuantity = { value: v, unit: m.unit, system: UCUM, code: m.ucum };
      // A programme value carries its own measurement date when it has one — the
      // viral load was taken before this visit, not at it.
      var when = m.dateField ? s[m.dateField] : null;
      if (dateTimeOf(when)) obs.effectiveDateTime = when;
      out.push({ key: 'Observation-' + m.prog + '-' + m.field, resource: obs });
    }
    return out;
  }

  /* One EpisodeOfCare per enrolled programme — the "this person is in the ART
   * programme" fact, which no single Observation expresses. */
  function buildEpisodes(enc, urns) {
    var progs = enc && enc.programmes;
    if (!progs || typeof progs !== 'object') return [];
    var out = [];
    for (var id in progs) {
      if (!Object.prototype.hasOwnProperty.call(progs, id) || !nonEmpty(id)) continue;
      var s = progs[id];
      if (!s || typeof s !== 'object') continue;
      var keys = Object.keys(s);
      if (!keys.length) continue;
      var ep = {
        resourceType: 'EpisodeOfCare',
        status: 'active',
        type: [{ text: pick(PROGRAMME_NAMES, id) || id }],
        patient: ref(urns.patient),
        identifier: [{ system: 'urn:phila:programme', value: id }]
      };
      if (dateTimeOf(enc.capturedAt)) ep.period = { start: enc.capturedAt };
      if (nonEmpty(s.outcome)) ep.status = 'finished';
      out.push({ key: 'EpisodeOfCare-' + id, resource: ep });
    }
    return out;
  }

  function buildConsent(enc, urns) {
    if (!enc.consent || typeof enc.consent !== 'object') return null;
    // A skipped consent question (asked:false) is NOT a refusal — emitting a
    // 'rejected' Consent would fabricate a legal statement the patient never made.
    if (enc.consent.asked === false) return null;
    var consent = {
      resourceType: 'Consent',
      status: enc.consent.given ? 'active' : 'rejected',
      scope: { coding: [{ system: CONSENT_SCOPE, code: 'patient-privacy' }] },
      category: [{ coding: [{ system: LOINC, code: '59284-0' }] }],
      patient: ref(urns.patient),
      policy: [{ uri: 'urn:phila:popia' }],
      // The visit this answer was given at, and what refers to it: R4 Consent names
      // no encounter, and a patient with several visits must not have one visit's
      // answer read as another's.
      provision: { data: [{ meaning: 'dependents', reference: ref(urns.encounter) }] }
    };
    if (dateTimeOf(enc.consent.at)) {
      consent.dateTime = enc.consent.at;
    }
    return consent;
  }

  /* ------------------------------------------------------------------ *
   * encounterEntries(enc) -> [{ id, fullUrl, resource, shared }, ...]
   * ------------------------------------------------------------------ */
  function encounterEntries(enc) {
    if (!enc || typeof enc !== 'object') enc = {};

    var who = identities(enc);
    var urns = {
      patient: 'urn:uuid:' + who.patient,
      practitioner: 'urn:uuid:' + who.practitioner,
      organization: 'urn:uuid:' + who.organization,
      destination: 'urn:uuid:' + who.destination,
      encounter: 'urn:uuid:' + who.encounter
    };

    var practitioner = buildPractitioner(enc);
    if (practitioner) urns.performer = urns.practitioner;
    var organization = buildOrganization(enc);
    var destination = buildDestination(enc);
    // Care-programme resources, keyed so repeated exports stay deterministic.
    var programme = []
      .concat(buildImmunizations(enc, urns))
      .concat(buildProgrammeObservations(enc, urns))
      .concat(buildEpisodes(enc, urns));
    var episodes = programme.filter(function (x) { return x.resource.resourceType === 'EpisodeOfCare'; })
      .map(function (x) { return 'urn:uuid:' + who.per(x.key); });

    var entries = [];
    var added = Object.create(null);
    function add(id, resource, shared) {
      if (!resource || added[id]) return;  // a dose listed twice is one Immunization
      added[id] = true;
      var withId = { resourceType: resource.resourceType, id: id };
      for (var k in resource) if (Object.prototype.hasOwnProperty.call(resource, k) && k !== 'resourceType') withId[k] = resource[k];
      entries.push({ id: id, fullUrl: 'urn:uuid:' + id, resource: withId, shared: !!shared });
    }

    add(who.patient, buildPatient(enc), who.shared.patient);
    add(who.practitioner, practitioner, who.shared.practitioner);
    add(who.organization, organization, who.shared.organization);
    add(who.destination, destination, who.shared.destination);
    add(who.encounter, buildEncounter(enc, urns, !!practitioner, !!organization, episodes));
    add(who.per('Observation-temperature'), buildTemperatureObs(enc, urns));
    add(who.per('Observation-blood-pressure'), buildBloodPressureObs(enc, urns));
    add(who.per('Observation-glucose'), buildGlucoseObs(enc, urns));
    add(who.per('RiskAssessment'), buildRiskAssessment(enc, urns));
    add(who.per('ServiceRequest'), buildServiceRequest(enc, urns, !!destination));
    add(who.per('Consent'), buildConsent(enc, urns));
    for (var i = 0; i < programme.length; i++) {
      add(who.per(programme[i].key), programme[i].resource);
    }
    return entries;
  }

  /* An ASCII time for ordering records, or '' (non-ASCII text orders the same in
   * every language only when left out). */
  function rankText(v) {
    return typeof v === 'string' && /^[\x20-\x7e]*$/.test(v) ? v : '';
  }

  /* Whether record rank a is more recent than b: the visit's time, then the last
   * edit, then the later place in the list. */
  function newer(a, b) {
    if (a.at !== b.at) return a.at > b.at;
    if (a.up !== b.up) return a.up > b.up;
    return a.n > b.n;
  }

  /**
   * The entries for a list of records, each resource once (see IDENTITY):
   * duplicate records collapse to their newest copy, and a resource several
   * records share is the newest record's, with any field only an older one has.
   * `context` holds more records whose shared resources (the Patient above all)
   * count towards the merge without being sent themselves, so sending only what
   * changed never replaces a full Patient with a thinner one.
   */
  function bundleEntries(encounters, context) {
    var list = isArray(encounters) ? encounters : [encounters];
    var pool = list.concat(isArray(context) ? context : []);
    var byRecord = Object.create(null);
    var records = [];
    for (var n = 0; n < pool.length; n++) {
      var enc = (pool[n] && typeof pool[n] === 'object') ? pool[n] : {};
      var key = String(enc.id || '');
      var rank = { at: rankText(enc.capturedAt), up: rankText(enc.updatedAt), n: n };
      var held = byRecord[key];
      if (!held) {
        held = byRecord[key] = { enc: enc, rank: rank, sent: n < list.length };
        records.push(held);
      } else {
        if (newer(rank, held.rank)) { held.enc = enc; held.rank = rank; }
        if (n < list.length) held.sent = true;
      }
    }
    var groups = Object.create(null);
    var order = [];
    records.forEach(function (rec) {
      encounterEntries(rec.enc).forEach(function (en) {
        var g = en.resource.resourceType + '/' + en.id;
        if (!groups[g]) { groups[g] = { fullUrl: en.fullUrl, copies: [], sent: false }; order.push(g); }
        groups[g].copies.push({ rank: rec.rank, resource: en.resource });
        if (rec.sent) groups[g].sent = true;
      });
    });
    var out = [];
    order.forEach(function (g) {
      var group = groups[g];
      if (group.sent) out.push({ fullUrl: group.fullUrl, resource: mergeCopies(group.copies) });
    });
    return out;
  }

  /* The newest copy, with each top-level field only an older copy carries. */
  function mergeCopies(copies) {
    if (copies.length === 1) return copies[0].resource;
    var sorted = copies.slice().sort(function (a, b) { return newer(a.rank, b.rank) ? -1 : 1; });
    var out = {};
    sorted.forEach(function (c) {
      for (var k in c.resource) {
        if (Object.prototype.hasOwnProperty.call(c.resource, k) && !Object.prototype.hasOwnProperty.call(out, k)) out[k] = c.resource[k];
      }
    });
    return out;
  }

  /* ------------------------------------------------------------------ *
   * Public API
   * ------------------------------------------------------------------ */
  function encounterToBundle(enc) {
    var timestamp = (enc && nonEmpty(enc.capturedAt)) ? enc.capturedAt : new Date().toISOString();
    return {
      resourceType: 'Bundle',
      type: 'collection',
      timestamp: timestamp,
      entry: bundleEntries([enc])
    };
  }

  function collectionBundle(encounters) {
    return {
      resourceType: 'Bundle',
      type: 'collection',
      timestamp: new Date().toISOString(),
      entry: isArray(encounters) ? bundleEntries(encounters) : []
    };
  }

  /* ------------------------------------------------------------------ *
   * Transaction bundle + push (the "integration half" of FHIR support).
   * A transaction Bundle is POSTed to a FHIR server's base URL. Each entry is
   * `PUT <Type>/<id>` with the resource's own deterministic id, so the server
   * creates it the first time and updates it in place every time after: a retry,
   * an edit or a second send never makes a second copy. Internal
   * cross-references stay urn:uuid (resolved within the bundle).
   * options.context: more records for the shared resources (bundleEntries).
   * ------------------------------------------------------------------ */
  function isArray(v) {
    return Object.prototype.toString.call(v) === '[object Array]';
  }

  function transactionBundle(encounters, options) {
    var o = options || {};
    var entries = bundleEntries(encounters, o.context).map(function (en) {
      return {
        fullUrl: en.fullUrl,
        resource: en.resource,
        request: { method: 'PUT', url: en.resource.resourceType + '/' + en.resource.id }
      };
    });
    return { resourceType: 'Bundle', type: 'transaction', entry: entries };
  }

  /**
   * Every resource of these records as a FHIR server holds them (the sync
   * server's read and search answers): merged as the bundles merge them, each
   * reference relative (`Patient/<id>`) instead of the bundle's urn:uuid.
   */
  function serverResources(encounters) {
    var entries = isArray(encounters) ? bundleEntries(encounters) : [];
    var local = Object.create(null);
    entries.forEach(function (en) { local[en.fullUrl] = en.resource.resourceType + '/' + en.resource.id; });
    function relink(v) {
      if (isArray(v)) return v.map(relink);
      if (!v || typeof v !== 'object') return v;
      var out = {};
      for (var k in v) {
        if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
        out[k] = (k === 'reference' && typeof v[k] === 'string' && local[v[k]]) ? local[v[k]] : relink(v[k]);
      }
      return out;
    }
    return entries.map(function (en) { return relink(en.resource); });
  }

  /**
   * POST a transaction bundle of the given encounters to a FHIR R4 endpoint.
   * @param {string} endpoint  FHIR server base URL.
   * @param {Array}  encounters
   * @param {{token?:string, headers?:Object}} [options]
   * @returns {Promise<{ok:boolean, status:number, body:*, count:number}>}
   * Never throws for HTTP errors — resolves with ok:false. Rejects only when
   * fetch itself is unavailable or the network call fails.
   */
  function pushBundle(endpoint, encounters, options) {
    options = options || {};
    if (typeof fetch !== 'function') {
      return Promise.reject(new Error('fetch is not available in this environment'));
    }
    var url = String(endpoint || '').replace(/\/+$/, '');
    if (!url) return Promise.reject(new Error('A FHIR endpoint URL is required'));
    var bundle = transactionBundle(encounters, { context: options.context });
    var headers = { 'Content-Type': 'application/fhir+json', 'Accept': 'application/fhir+json' };
    if (options.token) headers['Authorization'] = 'Bearer ' + options.token;
    if (options.headers) {
      for (var k in options.headers) {
        if (Object.prototype.hasOwnProperty.call(options.headers, k)) headers[k] = options.headers[k];
      }
    }
    return fetch(url, { method: 'POST', headers: headers, body: JSON.stringify(bundle) })
      .then(function (res) {
        return res.text().then(function (text) {
          var body = null;
          try { body = text ? JSON.parse(text) : null; } catch (e) { body = text || null; }
          return { ok: res.ok, status: res.status, body: body, count: bundle.entry.length };
        });
      });
  }

  /* ================================================================== *
   * A visit whose patient declined to be named
   * ================================================================== */
  function plain(v) { return isObject(v) && !isArray(v); }
  /** `a` with `b`'s own fields over it; `b` alone when either is not a plain object. */
  function over(a, b) {
    if (!plain(a) || !plain(b)) return b;
    var out = {}, k;
    for (k in a) if (own(a, k)) out[k] = a[k];
    for (k in b) if (own(b, k)) out[k] = b[k];
    return out;
  }

  /* Completed months from a date of birth to the day of `at`; null when either is no date or the birth is the later one. */
  function monthsOld(dob, at) {
    var born = /^(\d{4})-(\d{2})-(\d{2})/.exec(nonEmpty(dob) ? dob : ''), day = /^(\d{4})-(\d{2})-(\d{2})/.exec(dayLabelOf(at) || '');
    if (!born || !day) return null;
    var months = (day[1] - born[1]) * 12 + (day[2] - born[2]) - (Number(day[3]) < Number(born[3]) ? 1 : 0);
    return months >= 0 ? months : null;
  }

  /**
   * The registers without what they hold themselves about who the person is: a date of birth and a child health card number.
   * The one rule for it: the visit screens reach it through unnamedVisit, the file import calls it itself. The
   * nutrition register keeps the age in completed months on the day of the visit, because the arm measurement (MUAC) and
   * vitamin A rules hold for 6 to 59 months only: without it a baby of four months is counted as malnourished. Anyone of 60
   * months or more is written as 60: the rules ask no more.
   */
  function unnamed(programmes, at) {
    var out = {};
    Object.keys(programmes).forEach(function (id) {
      if (!plain(programmes[id])) { out[id] = programmes[id]; return; }
      var state = over(programmes[id], {});
      var months = id === 'nutrition' ? monthsOld(state.dob, at) : null;
      delete state.dob;
      delete state.cardNo;
      if (!Object.keys(state).length) return;
      if (months !== null) state.ageMonths = Math.min(months, 60);
      out[id] = state;
    });
    return out;
  }

  /**
   * `visit` without them for a screen about to save it without a name: the patient declined, or nobody asked and no name is
   * on it. Else `visit` itself, one that still names somebody nobody asked included (a file brought it in). So
   * does every record already on a device keep what it holds: the store never calls this.
   */
  function unnamedVisit(visit) {
    var c = visit && visit.consent, p = visit && visit.programmes;
    if (!c || c.given || !plain(p) || !(c.asked || !nonEmpty(visit.name) || visit.name === '(anonymous)')) return visit;
    var held = Object.keys(p).some(function (id) { return plain(p[id]) && (own(p[id], 'dob') || own(p[id], 'cardNo')); });
    if (!held) return visit;
    var out = over(visit, {}), left = unnamed(p, visit.capturedAt);
    if (Object.keys(left).length) out.programmes = left; else delete out.programmes;
    return out;
  }

  /* ================================================================== *
   * FHIR R4 import: the mirror of the export above
   * ================================================================== *
   * fromBundle(bundle) -> { records, skipped, errors, warnings }
   *
   * `records` are drafts in the shape web/importer.js checks and writes:
   * { n, line, label, enc, errors, warnings, notes }, one per Encounter, plus
   * one per Patient that has no Encounter (a registration: the person and what
   * the file says about them). `enc` holds only what the bundle said; `sent` says
   * what `enc` cannot: whether the referral came with a priority (none is read as
   * routine) and whether the level is from Phila's own rules.
   *
   * Resources that name an encounter attach to it. Those that name only the
   * patient (the export's RiskAssessment, ServiceRequest, Consent and
   * EpisodeOfCare) attach to that patient's encounter with the same date, else
   * the latest. Phila's own export gives every encounter its own Patient, so
   * each of its records comes back whole.
   *
   * Nothing is guessed. A ServiceRequest that is not a referral, a vaccine that
   * matches no dose code, an observation code this module does not write: each
   * is left out and counted, never mapped to the nearest thing.
   */
  var BUNDLE_TYPES = { collection: true, transaction: true, batch: true, searchset: true };
  var GENDER_TO_SEX = { female: 'Female', male: 'Male' };
  var PRIORITY_TO_URGENCY = { stat: 'immediate', urgent: 'within 24h', asap: 'within 24h', routine: 'routine' };
  var PROBABILITY_TO_RISK = { high: 'RED', moderate: 'YELLOW', low: 'GREEN' };
  var RISK_LEVELS = { RED: true, YELLOW: true, GREEN: true };
  /* The programme ids a record may carry (web/programmes.js). A key from a file
   * is checked against this list before it becomes a property name. */
  var PROGRAMME_IDS = ['hiv', 'tb', 'anc', 'epi', 'htn', 'dm', 'fp', 'mh', 'nutrition', 'cervix'];
  var REFERRAL_CODES = { '3457005': true, '306206005': true, '183444007': true };

  function arrOf(v) { return isArray(v) ? v : []; }
  function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function codingsOf(cc) { return cc && typeof cc === 'object' ? arrOf(cc.coding) : []; }
  function codesOf(cc, system) {
    return codingsOf(cc).filter(function (c) { return c && c.system === system && nonEmpty(c.code); })
      .map(function (c) { return c.code; });
  }
  function textOf(cc) {
    if (!cc || typeof cc !== 'object') return '';
    if (nonEmpty(cc.text)) return cc.text.trim();
    var c = codingsOf(cc).filter(function (x) { return x && nonEmpty(x.display); })[0];
    return c ? c.display.trim() : '';
  }
  function identifierValue(list, system) {
    var hit = arrOf(list).filter(function (id) { return id && id.system === system && nonEmpty(id.value); })[0];
    return hit ? hit.value.trim() : '';
  }
  function dayLabelOf(v) {
    // The date as its writer wrote it, never re-read through UTC.
    var m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v || ''));
    return m ? m[1] : '';
  }
  function humanName(names) {
    var list = arrOf(names);
    var n = list.filter(function (x) { return x && (x.use === 'official' || x.use === 'usual'); })[0] || list[0];
    if (!n || typeof n !== 'object') return '';
    if (nonEmpty(n.text)) return n.text.trim();
    return arrOf(n.given).concat(nonEmpty(n.family) ? [n.family] : [])
      .filter(nonEmpty).join(' ').replace(/\s+/g, ' ').trim();
  }
  function isNationalId(id) {
    var typeCodes = codingsOf(id && id.type).map(function (c) { return String(c && c.code || ''); });
    if (typeCodes.some(function (c) { return c === 'NI' || /^NN[A-Z]{3}$/.test(c); })) return true;
    // OpenMRS (FHIR2 module) names an identifier type only in type.text ("National ID"), with no code.
    var NATIONAL = /national|omang|\bnid\b|\bnin\b|identity/i;
    return NATIONAL.test(String(id && id.system || '')) || NATIONAL.test(String(id && id.type && id.type.text || ''));
  }
  var VACCINE_BY_DISPLAY = (function () {
    var out = Object.create(null), seen = Object.create(null);
    for (var code in VACCINE_DISPLAY) {
      if (!own(VACCINE_DISPLAY, code)) continue;
      var d = pick(VACCINE_DISPLAY, code).toLowerCase();
      seen[d] = (seen[d] || 0) + 1;
      out[d] = code;
    }
    for (var k in seen) if (seen[k] > 1) delete out[k]; // "Td" names two doses: not a match
    return out;
  })();
  var PROGRAMME_BY_NAME = (function () {
    var out = Object.create(null);
    for (var id in PROGRAMME_NAMES) if (own(PROGRAMME_NAMES, id)) out[pick(PROGRAMME_NAMES, id).toLowerCase()] = id;
    return out;
  })();

  function programmeState(enc, id) {
    if (PROGRAMME_IDS.indexOf(id) < 0) return null;
    if (!enc.programmes) enc.programmes = {};
    if (!own(enc.programmes, id)) enc.programmes[id] = {};
    return enc.programmes[id];
  }

  function quantityValue(r) {
    var q = r && r.valueQuantity;
    if (q && typeof q.value === 'number' && isFinite(q.value)) return q;
    if (typeof (r && r.valueInteger) === 'number') return { value: r.valueInteger };
    return null;
  }

  function applyPatient(d, p) {
    var e = d.enc;
    var others = [];
    arrOf(p.identifier).forEach(function (id) {
      if (!id || !nonEmpty(id.value)) return;
      var v = id.value.trim();
      if (id.system === 'urn:phila:health-id') { if (!e.patientId) e.patientId = v; }
      else if (isNationalId(id)) { if (!e.nationalId) e.nationalId = v; }
      else others.push(id);
    });
    // The old register number is the identifier the source marks official (OpenMRS marks its
    // preferred identifier so), else the first other one.
    var source = others.filter(function (id) { return id.use === 'official'; })[0] || others[0];
    if (source && !e.sourceId) e.sourceId = source.value.trim();
    // Phila has no death field: a person brought in is followed up like any patient (care gaps,
    // reminders, calls), so a person the source records as deceased is kept out, with the reason.
    if (p.deceasedBoolean === true || nonEmpty(p.deceasedDateTime)) {
      d.errors.push('The source system records this person as deceased' +
        (nonEmpty(p.deceasedDateTime) ? ' (' + p.deceasedDateTime.trim().slice(0, 10) + ')' : '') +
        '; not brought in, so Phila does not list them for follow-up.');
    }
    var name = humanName(p.name);
    if (name) e.name = name;
    if (pick(GENDER_TO_SEX, p.gender)) e.sex = pick(GENDER_TO_SEX, p.gender);
    if (nonEmpty(p.birthDate)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(p.birthDate)) e.dob = p.birthDate;
      else d.warnings.push('Date of birth "' + p.birthDate + '" is not a full date; left blank.');
    }
    var phone = arrOf(p.telecom).filter(function (t) { return t && (t.system === 'phone' || t.system === 'sms') && nonEmpty(t.value); })[0];
    if (phone) e.phone = phone.value.trim();
    var addr = arrOf(p.address)[0];
    if (addr && typeof addr === 'object') {
      var area = nonEmpty(addr.text) ? addr.text.trim()
        : arrOf(addr.line).concat([addr.city, addr.district, addr.state]).filter(nonEmpty).join(', ');
      if (area) e.area = area;
    }
    if (!d.label) d.label = name || e.patientId || e.sourceId || '';
  }

  function applyEncounter(d, r, resolveRef) {
    var e = d.enc;
    if (r.period && nonEmpty(r.period.start)) e.capturedAt = r.period.start.trim();
    var who = arrOf(r.participant).map(function (pt) { return resolveRef(pt && pt.individual, 'Practitioner'); }).filter(Boolean)[0];
    if (who) {
      var chw = identifierValue(who.identifier, 'urn:phila:chw');
      if (chw) e.chwId = chw;
      var nm = humanName(who.name);
      if (nm) e.chwName = nm;
    }
    var org = resolveRef(r.serviceProvider, 'Organization');
    var fac = org && identifierValue(org.identifier, 'urn:phila:facility');
    if (fac) e.facilityId = fac;
  }

  function applyObservation(d, r) {
    var e = d.enc, a = e.answers;
    var loinc = codesOf(r.code, LOINC);
    var cats = [];
    arrOf(r.category).forEach(function (c) { cats = cats.concat(codesOf(c, OBS_CATEGORY)); });
    var q = quantityValue(r);
    var has = function (code) { return loinc.indexOf(code) > -1; };
    if (has('85354-9') || (has('8480-6') && !q) || (has('8462-4') && !q)) {
      var any = false;
      arrOf(r.component).forEach(function (c) {
        var cq = quantityValue(c);
        if (!cq) return;
        var cc = codesOf(c.code, LOINC);
        if (cc.indexOf('8480-6') > -1) { a.systolic_bp = cq.value; any = true; }
        if (cc.indexOf('8462-4') > -1) { a.diastolic_bp = cq.value; any = true; }
      });
      return any;
    }
    if (!q) return false;
    if (has('8310-5')) {
      var t = q.value;
      if (q.code === '[degF]' || /F$/.test(String(q.unit || ''))) t = Math.round((t - 32) * 50 / 9) / 10;
      a.temperature = t; return true;
    }
    if (has('8480-6')) { a.systolic_bp = q.value; return true; }
    if (has('8462-4')) { a.diastolic_bp = q.value; return true; }
    if (has('14743-9') && cats.indexOf('laboratory') < 0) { a.glucose = q.value; return true; }
    var philaCode = codesOf(r.code, 'urn:phila:observation');
    for (var i = 0; i < PROGRAMME_OBS.length; i++) {
      var m = PROGRAMME_OBS[i];
      if (m.code ? !has(m.code) : philaCode.indexOf(m.field) < 0) continue;
      var s = programmeState(e, m.prog);
      s[m.field] = q.value;
      // The export writes the programme's own measurement date when it has one and
      // the visit time when not, so a different time is the measurement date.
      if (m.dateField && nonEmpty(r.effectiveDateTime) && r.effectiveDateTime !== e.capturedAt) {
        var day = dayLabelOf(r.effectiveDateTime);
        if (day) s[m.dateField] = day;
      }
      return true;
    }
    return false;
  }

  function applyImmunization(d, r, onEncounter) {
    if (nonEmpty(r.status) && r.status !== 'completed') return true; // a dose not given is not a dose
    var code = identifierValue(r.identifier, 'urn:phila:vaccine-code');
    if (!code) code = VACCINE_BY_DISPLAY[textOf(r.vaccineCode).toLowerCase()] || '';
    if (!code || !/^[a-z0-9]+$/.test(code)) {
      d.warnings.push('Vaccine "' + (textOf(r.vaccineCode) || 'unnamed') + '" matches no dose on the schedule; left out.');
      return true;
    }
    var s = programmeState(d.enc, 'epi');
    var field = onEncounter ? 'dosesToday' : 'doses';
    var list = isArray(s[field]) ? s[field] : (s[field] = []);
    if (list.indexOf(code) < 0) list.push(code);
    return true;
  }

  function applyRisk(d, r) {
    var p = arrOf(r.prediction)[0];
    var text = p && p.outcome ? textOf(p.outcome).toUpperCase() : '';
    // Stored as GREEN, as every version of the record format knows it; the note's marks keep it from being shown as one.
    var level = pick(RISK_LEVELS, text) ? text : text === CHECK_INCOMPLETE.toUpperCase() ? 'GREEN' : '';
    if (!level && p) {
      var prob = codesOf(p.qualitativeRisk, RISK_PROBABILITY)[0];
      level = pick(PROBABILITY_TO_RISK, prob) || '';
    }
    if (level) {
      d.enc.riskLevel = level;
      d.sent.byRules = isObject(r.method) && r.method.text === RULES;
    }
    var note = arrOf(r.note)[0];
    if (note && nonEmpty(note.text)) d.enc.flags = note.text.split('; ').filter(nonEmpty);
    return true;
  }

  function isReferral(r) {
    if (/referr/i.test(textOf(r.code))) return true;
    var codes = codesOf(r.code, 'http://snomed.info/sct');
    for (var i = 0; i < codes.length; i++) if (pick(REFERRAL_CODES, codes[i])) return true;
    return false;
  }

  function applyReferral(d, r, resolveRef) {
    if (!isReferral(r)) return false;
    var e = d.enc;
    e.referral = true;
    d.sent.priority = !!pick(PRIORITY_TO_URGENCY, r.priority);
    e.referralUrgency = pick(PRIORITY_TO_URGENCY, r.priority) || 'routine';
    var dest = arrOf(r.performer).map(function (p) { return resolveRef(p, 'Organization'); }).filter(Boolean)[0];
    if (dest && nonEmpty(dest.name)) {
      var to = { name: dest.name.trim() };
      var did = identifierValue(dest.identifier, 'urn:phila:referral-destination');
      if (did) to.id = did;
      var tel = arrOf(dest.telecom).filter(function (t) { return t && nonEmpty(t.value); })[0];
      if (tel) to.phone = tel.value.trim();
      var ad = arrOf(dest.address)[0];
      if (ad && nonEmpty(ad.text)) to.district = ad.text.trim();
      e.referralTo = to;
    }
    var text = arrOf(r.note).map(function (n) { return n && nonEmpty(n.text) ? n.text : ''; }).filter(Boolean).join(' — ');
    var mark = 'Referral outcome: ';
    var at = text.lastIndexOf(mark);
    if (at > -1) {
      var tail = text.slice(at + mark.length);
      var om = /^(\S+)(?: \((.*)\))?$/.exec(tail);
      if (om) {
        e.referralOutcome = { status: om[1] };
        if (om[2]) e.referralOutcome.at = om[2];
      }
      text = text.slice(0, at).replace(/ — $/, '');
    }
    if (text) e.recommendation = text;
    return true;
  }

  /* The answer a Consent gives to the one question Phila asks: may this record say who the patient is?
   * Only a Consent for privacy, or one that names no scope, can say yes. A refusal, a privacy Consent that has ended
   * and one whose base policy is opt-out say no. A draft, a proposed one and one entered in error say nothing. */
  function applyConsent(d, r, now) {
    var privacy = r.scope === undefined || r.scope === null || codesOf(r.scope, CONSENT_SCOPE).indexOf('patient-privacy') > -1;
    var optOut = codesOf(r.policyRule, ACT_CODE).some(function (c) { return c === 'OPTOUT' || c === 'OPTOUTE'; });
    var yes = r.status === 'active' && privacy && !optOut;
    var no = r.status === 'rejected' || (privacy && (r.status === 'inactive' || (r.status === 'active' && optOut)));
    if (yes || no) {
      var c = { asked: true, given: yes };
      if (nonEmpty(r.dateTime)) c.at = r.dateTime;
      d.enc.consent = standing(d.enc.consent, c, now);
    } else if (r.status === 'active') {
      d.warnings.push('A Consent that is not for privacy gives no consent in Phila; left out.');
    }
    return true;
  }

  function answered(c) { return plain(c) && c.asked !== false; }

  /* When a decision counts from, to the second. Where its date is a day, a month or a year, a refusal counts from the
   * end of it and a yes from the start. A date that is missing, not a FHIR dateTime or still to come dates nothing:
   * such a refusal is never the earlier decision, and such a yes never the later. */
  function decidedAt(c, now) {
    var none = c.given ? -Infinity : Infinity;
    var m = dateTimeOf(c.at) ? /^([1-9]\d{3})(?:-(\d\d))?(?:-(\d\d))?(?:T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:Z|([+-])(\d\d):(\d\d)))?$/.exec(c.at) : null;
    if (!m) return none;
    var y = +m[1], mo = +(m[2] || 1) - 1, d = +(m[3] || 1);
    var t = Date.UTC(y, mo, d, +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
    if (m[7]) t -= (m[7] === '-' ? -1 : 1) * (+m[8] * 60 + +m[9]) * 60000;
    if (t > now + 86400000) return none;
    if (c.given || m[4]) return t;
    return (m[3] ? Date.UTC(y, mo, d + 1) : m[2] ? Date.UTC(y, mo + 1, 1) : Date.UTC(y + 1, 0, 1)) - 1000;
  }

  /* Of two answers about consent, the one that stands: the later. On the same second, and whenever either has no date, the refusal. */
  function standing(held, sent, now) {
    if (!answered(sent)) return held;
    if (!answered(held)) return sent;
    var a = decidedAt(held, now), b = decidedAt(sent, now);
    return a > b || (a === b && (!held.given || sent.given)) ? held : sent;
  }

  function applyEpisode(d, r) {
    var id = identifierValue(r.identifier, 'urn:phila:programme');
    if (!id) id = PROGRAMME_BY_NAME[textOf(arrOf(r.type)[0]).toLowerCase()] || '';
    if (PROGRAMME_IDS.indexOf(id) < 0) {
      d.warnings.push('Care programme "' + (textOf(arrOf(r.type)[0]) || id || 'unnamed') + '" is not one of Phila’s; left out.');
      return true;
    }
    d.episodes.push({ id: id, status: r.status });
    return true;
  }

  function when(r) {
    return r.effectiveDateTime || r.occurrenceDateTime || r.authoredOn || r.dateTime || (r.period && r.period.start) || '';
  }

  function fromBundle(bundle, opts) {
    var out = { records: [], skipped: {}, errors: [], warnings: [] };
    if (!bundle || typeof bundle !== 'object' || bundle.resourceType !== 'Bundle') {
      out.errors.push('This file is not a FHIR Bundle.');
      return out;
    }
    if (!pick(BUNDLE_TYPES, bundle.type)) {
      out.errors.push('A FHIR Bundle of type "' + String(bundle.type || 'unknown') + '" cannot be brought in. Send a collection or transaction bundle.');
      return out;
    }
    function skip(type) { out.skipped[type] = (out.skipped[type] || 0) + 1; }
    // opts.scope (the sync server's organisation) goes into every record id, so the
    // same source resource sent to two organisations gives two records, not a clash.
    var scope = opts && nonEmpty(opts.scope) ? opts.scope + '|' : '';
    var now = Date.now();

    var items = [];
    var byKey = Object.create(null);
    arrOf(bundle.entry).forEach(function (en, i) {
      var r = en && en.resource;
      // A FHIR resource type is a capitalised name; nothing else becomes a key here.
      if (!r || typeof r !== 'object' || typeof r.resourceType !== 'string' || !/^[A-Z][A-Za-z]*$/.test(r.resourceType)) return;
      if (en.request && en.request.method === 'DELETE') { skip(r.resourceType); return; }
      var it = { i: items.length, r: r, fullUrl: nonEmpty(en.fullUrl) ? en.fullUrl : '' };
      items.push(it);
      if (it.fullUrl) byKey[it.fullUrl] = it;
      if (nonEmpty(r.id)) byKey[r.resourceType + '/' + r.id] = it;
    });
    function lookup(reference, type) {
      var refText = reference && reference.reference;
      if (!nonEmpty(refText)) return null;
      var it = byKey[refText];
      if (!it) {
        var m = /([A-Za-z]+\/[A-Za-z0-9\-.]+)(?:\/_history\/[^\/]+)?$/.exec(refText);
        it = m ? byKey[m[1]] : null;
      }
      return it && (!type || it.r.resourceType === type) ? it : null;
    }
    function resolveRef(reference, type) { var it = lookup(reference, type); return it ? it.r : null; }

    var groups = Object.create(null); // patient item index -> { patient, encounters: [drafts], registration }
    function group(pItem) {
      return groups[pItem.i] || (groups[pItem.i] = { patient: pItem, encounters: [], registration: null });
    }
    function newDraft(seed, pItem) {
      var d = { n: out.records.length + 1, line: 0, label: '', enc: { answers: {} },
        sent: { priority: false, byRules: false }, errors: [], warnings: [], notes: [], episodes: [] };
      d.enc.id = 'fhir_' + deterministicUuid(scope + seed);
      if (pItem) {
        // Which Patient of the source this is, so the importer keeps one person's visits together without reading names.
        d.person = deterministicUuid(scope + seedOf(pItem));
        applyPatient(d, pItem.r);
      }
      out.records.push(d);
      return d;
    }
    function seedOf(it) { return it.fullUrl || (it.r.resourceType + '/' + (nonEmpty(it.r.id) ? it.r.id : '#' + it.i)); }

    var byEncounter = Object.create(null);
    var episodeVisit = Object.create(null); // EpisodeOfCare item index -> the Encounter item naming it
    items.forEach(function (it) {
      if (it.r.resourceType !== 'Encounter') return;
      if (it.r.status === 'cancelled' || it.r.status === 'entered-in-error') { skip('Encounter'); return; }
      var pItem = lookup(it.r.subject, 'Patient');
      var d = newDraft(seedOf(it), pItem);
      if (!pItem) d.errors.push('This visit names no patient in the file.');
      applyEncounter(d, it.r, resolveRef);
      d.when = d.enc.capturedAt || '';
      byEncounter[it.i] = d;
      if (pItem) group(pItem).encounters.push(d);
      // The visit names its programme enrolments (Encounter.episodeOfCare).
      arrOf(it.r.episodeOfCare).forEach(function (ref) {
        var ep = lookup(ref, 'EpisodeOfCare');
        if (ep && !episodeVisit[ep.i]) episodeVisit[ep.i] = it;
      });
    });
    // A Patient with no Encounter is a registration, made here so records keep the bundle's order.
    items.forEach(function (it) {
      if (it.r.resourceType !== 'Patient') return;
      var g = group(it);
      if (!g.encounters.length && !g.registration) g.registration = newDraft(seedOf(it), it);
    });

    function forPatient(pItem, at) {
      var g = group(pItem);
      if (!g.encounters.length) return g.registration || (g.registration = newDraft(seedOf(pItem), pItem));
      if (g.encounters.length === 1) return g.encounters[0];
      var same = g.encounters.filter(function (d) { return at && d.when === at; })[0];
      if (same) return same;
      // Plain character order: ISO times sort the same way on every device and in
      // the server's Python port, which a locale's collation does not promise.
      return g.encounters.slice().sort(function (a, b) {
        var x = String(a.when), y = String(b.when);
        return x === y ? 0 : (y < x ? -1 : 1);
      })[0];
    }

    var ATTACH = { Observation: 1, Immunization: 1, RiskAssessment: 1, ServiceRequest: 1, Consent: 1, EpisodeOfCare: 1 };
    items.forEach(function (it) {
      var type = it.r.resourceType;
      if (type === 'Encounter' || type === 'Patient' || type === 'Practitioner' || type === 'Organization') return;
      if (!pick(ATTACH, type)) { skip(type); return; }
      var r = it.r;
      var encItem = lookup(r.encounter || r.context, 'Encounter');
      // A Consent names its visit in provision.data; an EpisodeOfCare is named by its visit.
      if (!encItem && type === 'Consent') {
        encItem = arrOf(r.provision && r.provision.data).map(function (x) { return lookup(x && x.reference, 'Encounter'); })
          .filter(Boolean)[0] || null;
      }
      if (!encItem && type === 'EpisodeOfCare') encItem = episodeVisit[it.i] || null;
      var d = encItem ? byEncounter[encItem.i] : null;
      var onEncounter = !!d;
      if (!d) {
        var pItem = lookup(r.subject || r.patient, 'Patient');
        if (!pItem) { skip(type); return; }
        d = forPatient(pItem, when(r));
        onEncounter = d !== groups[pItem.i].registration;
      }
      var used = true;
      if (type === 'Observation') used = (r.status !== 'entered-in-error' && r.status !== 'cancelled') && applyObservation(d, r);
      else if (type === 'Immunization') used = applyImmunization(d, r, onEncounter);
      else if (type === 'RiskAssessment') used = applyRisk(d, r);
      else if (type === 'ServiceRequest') used = applyReferral(d, r, resolveRef);
      else if (type === 'Consent') used = applyConsent(d, r, now);
      else if (type === 'EpisodeOfCare') used = applyEpisode(d, r);
      if (!used) skip(type);
    });
    out.records.forEach(function (d, i) {
      d.n = i + 1;
      // An EpisodeOfCare is the "enrolled in this programme" fact. When nothing
      // else in the file filled the programme, a marker keeps the enrolment, so
      // the record still says which programme it belongs to.
      d.episodes.forEach(function (ep) {
        var s = programmeState(d.enc, ep.id);
        if (s && !Object.keys(s).length) s.fhirEpisode = ep.status || 'active';
        if (ep.status === 'finished') d.notes.push(pick(PROGRAMME_NAMES, ep.id) ? pick(PROGRAMME_NAMES, ep.id) + ' closed in the source system.' : 'A care programme closed in the source system.');
      });
      delete d.episodes;
      delete d.when;
      if (!d.label) d.label = 'Record ' + d.n;
    });
    var left = Object.keys(out.skipped);
    if (left.length) {
      out.warnings.push('Left out: ' + left.map(function (k) { return out.skipped[k] + ' ' + k; }).join(', ') + '.');
    }
    if (!out.records.length && !out.errors.length) out.errors.push('The bundle holds no Patient or Encounter to bring in.');
    return out;
  }

  /* ================================================================== *
   * The same visit again: a file onto the record already held
   * ================================================================== */
  /* What is left of a visit when the patient declines: what was measured and decided, and nothing the app may hold about the person. */
  var CLINICAL = ['id', 'sex', 'answers', 'riskLevel', 'flags', 'suspectedConditions', 'recommendation', 'referral', 'referralUrgency',
    'referralTo', 'referralOutcome', 'programmes', 'engineVersion', 'consent', 'capturedAt', 'updatedAt', 'chwId', 'chwName',
    'facilityId', 'setting', 'visitType', 'source', 'importedFrom', 'synced'];
  var IDENTITY = ['patientId', 'dob', 'phone', 'nationalId', 'sourceId', 'patientKey'];
  var LEVEL_WORD = { RED: 'Red', YELLOW: 'Yellow', GREEN: 'Green', INCOMPLETE: CHECK_INCOMPLETE };

  /** `a`, then what `b` has that `a` has not. */
  function union(a, b) { return a.concat(b.filter(function (x) { return a.indexOf(x) < 0; })); }

  /* Each register's own fields, one by one. A new result with no date does not take the date of the one it replaces. */
  function programmesOnto(old, fresh) {
    var out = over(plain(old) ? old : {}, {});
    Object.keys(fresh).forEach(function (id) {
      var state = fresh[id], was = own(out, id) && plain(out[id]) ? out[id] : {}, merged = over(was, state);
      PROGRAMME_OBS.forEach(function (m) {
        if (m.prog === id && own(state, m.field) && m.dateField && !own(state, m.dateField) && state[m.field] !== was[m.field]) delete merged[m.dateField];
      });
      ['doses', 'dosesToday'].forEach(function (k) { if (isArray(was[k]) && isArray(state[k])) merged[k] = union(was[k], state[k]); });
      out[id] = merged;
    });
    return out;
  }

  /* ---- One visit, one person ---- */
  /* A name's words: lower case, no accents or punctuation, as web/importer.js compares names; as written in another script. */
  function wordsOf(name) {
    var t = nonEmpty(name) ? name.toLowerCase() : '';
    var latin = (typeof t.normalize === 'function' ? t.normalize('NFD').replace(/[\u0300-\u036f]/g, '') : t)
      .replace(/['\u2019`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    var words = (latin || t).split(/\s+/).filter(Boolean);
    return latin === 'anonymous' ? [] : words;
  }
  /* An identifier's letters and digits; '' for one that names nobody, such as "N/A" or "000". */
  function numberKey(v) {
    var k = nonEmpty(v) ? v.toLowerCase().replace(/[^a-z0-9]/g, '') : '';
    return /[1-9]/.test(k) ? k : '';
  }
  /* A number too short, or of one digit all through, is one that many people are given: it shows nobody to be the same. */
  function tellsApart(k) { var d = k.replace(/[^0-9]/g, ''); return d.length > 3 && !/^(\d)\1*$/.test(d); }
  /* 1 when both say the same, -1 when they differ, 0 when either says nothing. */
  function agree(a, b) { return !a || !b ? 0 : a === b ? 1 : -1; }
  /* The source's own Patient of a held visit: from the import, as the visit may be filed under a person who was held already. */
  function sourceOf(old) {
    if (plain(old.importedFrom) && nonEmpty(old.importedFrom.person)) return old.importedFrom.person;
    return nonEmpty(old.patientKey) && /^p_[0-9a-f]{8}-/.test(old.patientKey) ? old.patientKey.slice(2) : '';
  }

  /**
   * Whether this file names another person than the visit held under the same id: a source that moved the visit, or two
   * sources that both call one "Encounter/1". `row` is the file's draft: `enc` as the file says it, `person` its Patient.
   *
   * The source's own Patient settles it when the name or the date of birth is the same too and no number disagrees, or when
   * both are the same: details get corrected. Else another Health ID or national ID is another person. A shared
   * national ID is not enough: a child is filed under the mother's. Else another date of birth, a name that shares no word,
   * or another Patient of the source is another person, unless the name is the same: relatives share a surname, and newborn
   * twins one name. A visit whose patient refused has nothing left to compare, and takes nobody's name. In doubt the two
   * stay apart.
   */
  function otherPerson(old, row) {
    var e = row.enc, silent = declined(e) && !wordsOf(e.name).length;
    function hidOf(v) { var k = nonEmpty(v) ? healthIdKey(v) : ''; return k.length === 9 ? k : ''; }
    var a = wordsOf(old.name), b = wordsOf(e.name);
    var name = agree(a.slice().sort().join(' '), b.slice().sort().join(' '));
    var dob = agree(dayLabelOf(old.dob), dayLabelOf(e.dob));
    var source = agree(sourceOf(old), nonEmpty(row.person) ? row.person : '');
    var hid = agree(hidOf(old.patientId), hidOf(e.patientId));
    var nat = agree(numberKey(old.nationalId), numberKey(e.nationalId));
    var register = agree(numberKey(old.sourceId), numberKey(e.sourceId));

    if (source > 0 && name > 0 && dob > 0) return false;
    if (hid < 0 || nat < 0) return true;
    if (hid > 0) return false;
    if (source > 0 && (silent || (register >= 0 && (name > 0 || dob > 0)))) return false;
    if (nat > 0 && tellsApart(numberKey(old.nationalId))) return name < 0 && (dob < 0 || (dob === 0 && source < 0));
    if (dob < 0 || (name < 0 && !a.some(function (w) { return b.indexOf(w) > -1; }))) return true;
    // Phila's own export of a refusal names nobody, under a Patient of its own.
    if (source >= 0 || register > 0 || silent) return false;
    if (name > 0) return newborn(dayLabelOf(old.dob) || dayLabelOf(e.dob), old.capturedAt || e.capturedAt);
    return a.length + b.length > 0;
  }
  /* Whether someone born that day was under a year old at the visit. */
  function newborn(born, at) { return !!dateOf(born) && !!dateOf(dayLabelOf(at)) && Date.parse(dayLabelOf(at)) - Date.parse(born) < 366 * 86400000; }

  /**
   * The consent a held visit is left with when a file gives `sent`. No file lifts a refusal, whatever its date: the visit has
   * nothing left to show that it is the same person's. Else the answer that stands, never with the date of another.
   */
  function consentOnto(held, sent, now) {
    if ((answered(held) && !held.given && !(answered(sent) && !sent.given)) || standing(held, sent, now) !== sent) return held;
    if (!answered(held) || !held.given !== !sent.given) return sent;
    var out = over(held, sent);
    if (!own(sent, 'at')) delete out.at;
    return out;
  }

  /**
   * The visit already held, with what this file carries put onto it, or null when it names another person (otherPerson).
   * What it leaves out stays as it was.
   *
   * `record` is the visit web/importer.js built from the file alone, where everything the file does not carry is a default;
   * `row.enc` holds only what it carries. A correction that takes something back is made in Phila, where it can be said.
   */
  function ontoHeld(old, record, row) {
    if (otherPerson(old, row)) return null;
    var said = row.enc, sent = row.sent || {}, out = over(old, {}), k;
    out.id = record.id;
    out.updatedAt = record.updatedAt;
    // A file that refuses consent has given the name up; whether the held one goes too is for the later answer to say.
    for (k in said) if (own(said, k) && own(record, k) && !(declined(record) && (k === 'name' || k === 'area'))) out[k] = record[k];
    if (own(said, 'consent')) out.consent = consentOnto(old.consent, record.consent, Date.parse(record.updatedAt));
    if (!out.capturedAt) out.capturedAt = record.capturedAt;
    if (healthIdKey(nonEmpty(old.patientId) ? old.patientId : '').length === 9) out.patientId = old.patientId; // the one held stays
    if (row.action === 'merge') ['patientId', 'patientKey'].forEach(function (f) { if (own(record, f) && !own(out, f)) out[f] = record[f]; });
    out.answers = over(old.answers, record.answers);
    if (plain(record.programmes)) out.programmes = programmesOnto(old.programmes, record.programmes);

    // The referral: a priority it did not come with is not routine, and one place's phone is never given to another.
    if (own(said, 'referral') && !sent.priority && old.referral === true && old.referralUrgency && old.referralUrgency !== 'none') {
      out.referralUrgency = old.referralUrgency;
    }
    [['referralTo', 'name'], ['referralOutcome', 'status']].forEach(function (p) {
      if (own(said, p[0]) && plain(old[p[0]]) && old[p[0]][p[1]] === record[p[0]][p[1]]) out[p[0]] = over(old[p[0]], record[p[0]]);
    });

    // The level, and the findings and the advice that were given with it.
    var before = shownOf(old), level = own(said, 'riskLevel'), flags = own(said, 'flags');
    if (level) out.engineVersion = record.engineVersion; // the sender's judgement, not the rules' that gave the held one
    if (level || flags) {
      // Phila's own rules name every sign left unchecked, so their result settles them; another system's does not.
      out.flags = union(level && sent.byRules ? [] : before.flags.filter(function (f) {
        return !(level && flags) || (typeof f === 'string' && f.indexOf(NOT_CHECKED) === 0);
      }), record.flags);
    }
    var notes = row.notes.slice(), advice = old.recommendation;
    if (before.level && shownOf(out).level !== before.level && !own(said, 'recommendation') && nonEmpty(advice)) {
      // Advice for one level never stands beside another ("home care" beside RED): it moves to the note, with the level it was for.
      out.recommendation = '';
      notes.push('Advice given with the earlier result (' + (pick(LEVEL_WORD, before.level) || before.level) + '): ' + advice);
    }

    if (declined(out)) {
      if (declined(record)) {
        var left = {};
        CLINICAL.forEach(function (f) { if (own(out, f)) left[f] = out[f]; });
        left.clinicalNote = record.clinicalNote;
        out = left;
      }
      out.name = '(anonymous)';
      out.area = '';
      IDENTITY.forEach(function (f) { delete out[f]; });
      if (plain(out.importedFrom)) { out.importedFrom = over(out.importedFrom, {}); delete out.importedFrom.person; }
      if (plain(out.programmes)) out.programmes = unnamed(out.programmes, out.capturedAt);
      if (plain(out.programmes) && !Object.keys(out.programmes).length) delete out.programmes;
    }
    var note = typeof out.clinicalNote === 'string' ? out.clinicalNote : '';
    var fresh = notes.filter(function (n) { return note.indexOf(n) < 0; });
    if (fresh.length) out.clinicalNote = (note ? [note] : []).concat(fresh).join(' ');
    return out;
  }

  root.PhilaFHIR = {
    version: VERSION,
    encounterToBundle: encounterToBundle,
    collectionBundle: collectionBundle,
    transactionBundle: transactionBundle,
    serverResources: serverResources,
    pushBundle: pushBundle,
    unnamed: unnamed,
    unnamedVisit: unnamedVisit,
    fromBundle: fromBundle,
    otherPerson: otherPerson,
    consentOnto: consentOnto,
    ontoHeld: ontoHeld
  };
})(typeof window !== 'undefined' ? window : globalThis);

/* -------------------------------------------------------------------- *
 * Node export (browser behaviour is unaffected)
 * -------------------------------------------------------------------- */
if (typeof module !== 'undefined') {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).PhilaFHIR;
}
