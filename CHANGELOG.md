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
