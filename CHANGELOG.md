# Changelog

All notable changes to this project are listed here. The project follows [semantic versioning](https://semver.org/).

## [Unreleased]

### Changed

- Import keeps visits together by the source's own Patient, never by name and village. The FHIR reader now says which
  Patient of the source each record came from, and a person the file does not identify gets a `patientKey` of their
  own, so two people with the same name stay two people.
- A GREEN visit with a danger sign nobody checked leaves as an outcome of `Danger sign check incomplete` with no
  `qualitativeRisk`, so no receiving system reads it as low risk. The unchecked signs are named in the note, and reading
  the bundle back keeps them.
- A record whose source gives no triage level is built with `riskLevel: null`. It leaves without a RiskAssessment, so a
  receiving system never reads a level that nobody gave.
- A visit brought in again is filled in, never replaced. Pass the records you hold to `build` as `existing`, and a visit
  held under the same record id takes what the new file carries and keeps everything it leaves out: its level, referral,
  advice, answers, register fields and a declined consent. `ontoHeld` (`onto_held` in Python) is the same rule for one
  record, for a server that reads the held record under its own write lock.
- A FHIR bundle or CSV file never lifts a held refusal, whatever the date. If neither consent is a refusal, date and
  status decide; the chosen consent keeps its own date. An incoming refusal is taken. If it cannot be recorded on the
  named visit, the row gets an error saying it was not recorded. For one record, use `consentOnto(held, sent, now)`
  (`consent_onto(held, sent, now_ms)` in Python).
- Reusing a held visit's record id for another person gives the row an error and leaves the visit alone.
  `otherPerson(held, row)` (`other_person(old, row)` in Python) compares the source's Patient, Health ID, national ID,
  register number, name and date of birth, keeping people apart when in doubt. A shared national ID links a new visit
  only if name or birth date also agrees: children are often filed under their mother's.
- A record created by an import keeps the id of the source's Patient in `importedFrom.person` so a later file can be
  matched to it. When a visit's patient has refused consent, the library removes the birth date and card number from that
  visit's programme registers.

## [0.1.0] - 2026-11-30

The first public release of the connector that Phila Health Ecosystem runs on its phones, its sync server and its
District and Hospital consoles.

### Added

- **FHIR R4 export** (`src/fhir.js`): records to Patient, Practitioner, Organization, Encounter, Observation,
  RiskAssessment, ServiceRequest, Consent, Immunization and EpisodeOfCare, as a `transaction` Bundle of `PUT`
  entries with ids computed from content, a `collection` Bundle, or the resources as a server holds them.
  `pushBundle` posts the transaction to a FHIR server.
- **FHIR R4 import** (`src/fhir.js`, `src/importer.js`): collection, transaction, batch and searchset bundles back
  into records, with checks on each record and duplicate detection by Health ID, national ID, old register number,
  name and date of birth, or an earlier import. Spreadsheets and paper registers saved as CSV come in through the
  same preview.
- **Python mapping** (`phila_connector/fhir_r4.py`): the export and import in Python 3.10 or later with no
  dependencies, held to the JavaScript output by a parity sweep and by golden files.
- **DHIS2 Web API client** (`src/dhis2-client.mjs`): paged metadata (organisation units, data sets, aggregate data
  elements), `dataValueSets` as a dry run and as an import, both shapes of the import summary, retries with
  backoff, and credentials that never leave the client.
- Worked examples in JavaScript and Python, checks for your own FHIR server and DHIS2 instance in `tools/`, and
  the results of those checks against HAPI FHIR v9.0.0 and DHIS2 2.42.7.1 and 2.41.11 in `docs/interoperability.md`.

[Unreleased]: https://github.com/ebenworks-systems/phila-connector/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/ebenworks-systems/phila-connector/releases/tag/v0.1.0
