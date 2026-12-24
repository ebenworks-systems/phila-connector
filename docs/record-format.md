# The record format and the FHIR R4 mapping

The connector moves one kind of record: an encounter, a single visit or contact with one person, as an offline-first
health app stores it. Every field is optional except `id`. This page lists the fields the mapping reads and writes,
and the FHIR R4 resource and element each one becomes. `fixtures/synthetic-records.json` holds six complete examples;
every person, worker and facility in it is made up.

## The encounter

| Field | Type | Meaning | FHIR R4 |
|---|---|---|---|
| `id` | string | The record's own id, unique on the device | seeds the Encounter id and every per-visit resource id |
| `name` | string | The person's name | `Patient.name.text` |
| `sex` | `"Female"` or `"Male"` | As recorded | `Patient.gender` (`female`, `male`) |
| `dob` | `YYYY-MM-DD` | Date of birth, a calendar label | `Patient.birthDate` |
| `area` | string | Village, ward or address as typed | `Patient.address.text` |
| `phone` | string | The person's phone | `Patient.telecom` (`system: phone`) |
| `patientId` | `PHL-XXXX-XXXX-C` | Health ID, eight characters and a check character | `Patient.identifier` (`urn:phila:health-id`), and the Patient id |
| `capturedAt` | ISO 8601 date-time with zone | When the visit happened | `Encounter.period.start` and the `effectiveDateTime` of its observations |
| `updatedAt` | ISO 8601 date-time | Last edit; the newer copy of a record wins | not exported |
| `chwId`, `chwName` | string | The health worker | `Practitioner.identifier` (`urn:phila:chw`, scoped by facility), `Practitioner.name.text` |
| `facilityId` | string | The facility that holds the record | `Organization.identifier` (`urn:phila:facility`), `Encounter.serviceProvider` |
| `answers.temperature` | number, °C | Body temperature | Observation, LOINC 8310-5, UCUM `Cel` |
| `answers.systolic_bp`, `answers.diastolic_bp` | number, mmHg | Blood pressure | Observation, LOINC 85354-9 panel with components 8480-6 and 8462-4, UCUM `mm[Hg]` |
| `answers.glucose` | number, mmol/L | Capillary glucose | Observation, LOINC 14743-9, UCUM `mmol/L` |
| `riskLevel` | `RED`, `YELLOW`, `GREEN`, or `null` when nobody gave one | The triage support result | `RiskAssessment.prediction.outcome.text`, and `qualitativeRisk` (`high`, `moderate`, `low`) |
| `flags` | string[] | The reasons the rules gave | `RiskAssessment.note`, joined with `; ` |
| `recommendation` | string | The advice shown to the health worker | `ServiceRequest.note`, when there is a referral |
| `referral` | boolean | A referral was made | ServiceRequest |
| `referralUrgency` | `immediate`, `within 24h`, `routine` | How soon | `ServiceRequest.priority` (`stat`, `urgent`, `routine`) |
| `referralTo` | `{ id, name, phone, district }` | Where the person was sent | Organization (`urn:phila:referral-destination`), `ServiceRequest.performer` |
| `referralOutcome` | `{ status, at }` | What became of the referral | `ServiceRequest.status`: `sent` and `not-arrived` stay `active`; `arrived`, `admitted`, `treated` and `died` are `completed`; `declined` is `revoked`. The outcome is also written in the note |
| `consent` | `{ asked, given, at }` | The consent question at the visit | Consent (`active` or `rejected`), `Consent.dateTime` |
| `programmes` | object | Care-programme register values, below | EpisodeOfCare, Observation, Immunization |
| `demo` | boolean | A demonstration record | callers remove these before export |

A `GREEN` record whose `flags` name a danger sign that was not checked (`Danger sign not checked: ...`) is exported with the
outcome text `Danger sign check incomplete` and no `qualitativeRisk`.

A record with no `riskLevel` and no `flags` is exported without a RiskAssessment, and importing a visit whose source gives no
level sets `riskLevel` to `null`.

A RiskAssessment carries triage support for a health worker. It is never a diagnosis.

## Consent

Consent is never invented. `{ asked: false }` exports no Consent at all, because a question that was not asked is not
a refusal. `{ asked: true, given: false }` exports a `rejected` Consent and a Patient with no name, identifier, phone,
address or birth date, and that Patient is never merged with another. On import, a file that says nothing about
consent gives `{ asked: false, given: false }`.

## Care programmes

`programmes` holds one object per register the person is enrolled in, keyed by the register id: `hiv`, `tb`, `anc`,
`epi`, `htn`, `dm`, `fp`, `mh`, `nutrition` and `cervix`. Each enrolled register becomes an EpisodeOfCare with
`identifier` `urn:phila:programme` and the register id as its value, `finished` when the register holds an `outcome`.
These values also become observations:

| Register value | FHIR R4 Observation |
|---|---|
| `hiv.lastVl`, `hiv.lastVlDate` | LOINC 20447-9 (HIV 1 RNA, viral load), UCUM `{copies}/mL`, category laboratory |
| `dm.hba1c` | LOINC 4548-4 (HbA1c), UCUM `%`, category laboratory |
| `dm.lastGlucose`, `dm.lastGlucoseDate` | LOINC 14743-9, UCUM `mmol/L`, category laboratory |
| `anc.hb` | LOINC 718-7 (haemoglobin), UCUM `g/dL`, category laboratory |
| `mh.phq9`, `mh.phq2` | LOINC 44261-6 and 55758-7 (PHQ-9 and PHQ-2 total scores), category survey |
| `epi.muac` | `urn:phila:observation` `muac` (mid-upper arm circumference), UCUM `cm`, category vital-signs |

`epi.dosesToday` lists the doses given at the visit by dose code (`bcg`, `opv1`, `penta1`, `mr1`, `hpv1` and the
others in `src/fhir.js`); each becomes an Immunization with `identifier` `urn:phila:vaccine-code`.

A value with an established LOINC code carries it; a value without one carries its text and a `urn:phila:` code, so
no code is invented.

## Identity

Every resource id is a UUID computed from what the resource is, so the same record always gives the same ids and a
re-send updates in place:

| Resource | Seeded by |
|---|---|
| Patient | the Health ID, normalised; a record with no Health ID or a declined consent keeps its own |
| Practitioner | the facility id and the worker id together |
| Organization | the facility id, or the referral destination's id |
| everything else | the encounter id and the resource kind |

When a bundle holds several visits, a resource they share (one Patient for two visits) appears once: the copy from
the most recent visit wins, and a field only an older visit has is kept.

## Import

`fromBundle` reads collection, transaction, batch and searchset bundles. It resolves references by `fullUrl`, by
`Type/id` and by a server's absolute or versioned URL. A DELETE entry is counted and skipped. It answers
`{ records, skipped, errors, warnings }`; each record is a draft `{ n, line, label, enc, errors, warnings, notes }` for
`previewRecords`, which adds `matches` and an `action` (`import`, `skip`, or `merge` when chosen with `setAction`).
`build` turns the rows to write into encounters tagged `source: 'import'`, with `importedFrom` naming the file, the
row and the worker.

Duplicates are found by Health ID, national ID, old register number, a record id brought in before, name with date of
birth (strong matches, held back by default), and phone (a weak match, flagged only).

## Register providers

The importer's CSV path maps HIV/ART and antenatal register columns when the caller passes a register provider as
`opts.programmes`: an object with `get(id)` returning `{ id, label }` and `fields(id)` returning the register's fields
as `{ id, label, type, options?, min?, max?, unit? }`, `type` being `text`, `number`, `date`, `choice` or `boolean`.
`tests/fixtures/registers.json` is a complete example for `hiv` and `anc`. A provider may also give
`validHealthId(v)` and `newHealthId()`; without them the importer uses its own copy of the Health ID check.
