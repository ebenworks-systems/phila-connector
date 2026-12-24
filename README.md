# phila-connector

DHIS2 and FHIR R4 for offline-first health records: a two-way FHIR R4 mapping in JavaScript and Python that give the
same output, and a DHIS2 Web API client that reads metadata and sends data values with a dry run first. No
dependencies. MIT licence.

It is the connector inside Phila Health Ecosystem (Africa's offline-first healthcare systems: every level of care).
The same code runs on a community health worker's phone with no signal, in the sync server's `/fhir` routes, and in
the District and Hospital consoles that send each month's return to DHIS2.

[![CI](https://github.com/ebenworks-systems/phila-connector/actions/workflows/ci.yml/badge.svg)](https://github.com/ebenworks-systems/phila-connector/actions/workflows/ci.yml)

## What it does

**FHIR R4 export.** One encounter record becomes up to ten resource types: Patient, Practitioner, Organization,
Encounter, Observation (vital signs, viral load, HbA1c, haemoglobin, PHQ-2 and PHQ-9, MUAC), RiskAssessment,
ServiceRequest, Consent, Immunization and EpisodeOfCare. Vital signs and laboratory values carry LOINC codes and UCUM
units. Every resource id is computed from what the resource is, so a transaction of `PUT` entries can be sent again
and the receiving server updates in place instead of making a second copy. On a fresh HAPI FHIR v9.0.0 server, the
first send answered 60 `201 Created`, the second 60 `200 OK`, and the server still held 60 resources
([docs/interoperability.md](docs/interoperability.md)).

**FHIR R4 import.** `fromBundle` reads collection, transaction, batch and searchset bundles back into records, and
the importer checks each one and looks for the same person already held: same Health ID, national ID or old register
number, same name and date of birth, or a record brought in before. Export then import gives the same records on
every field the export carries.

**Two languages, one mapping.** `phila_connector/fhir_r4.py` is the JavaScript mapping written again in Python for
servers that run no JavaScript. It reads values the way JavaScript does, down to UTF-16 string order, and
`tests/parity.test.mjs` runs both on the synthetic records plus a seeded sweep of awkward values and damaged bundles,
failing on the first difference in any output or error message.

**DHIS2 Web API.** The client pages through organisation units, data sets and aggregate data elements with
`fields=` and `filter=`, sends `dataValueSets` as a dry run and then as the import, and reads the import summary in
both shapes DHIS2 has used (a WebMessage from 2.38, bare before it). Against DHIS2's public 2.42.7.1 instance it read
1,332 organisation units, 32 data sets and 637 data elements in 5.4 seconds, and the dry run came back `SUCCESS`.

**Consent stays as recorded.** A consent question that was not asked exports no Consent. A declined consent exports
a Patient with no name, identifier, phone, address or birth date, and that Patient is never merged with another.

**Credentials stay put.** The DHIS2 client holds the Authorization header inside a closure that no returned object
or message exposes. It refuses plain HTTP to any machine but this one unless you allow it, and refuses redirects
rather than following them with the header attached.

## Install

Node.js 20 or later:

    npm install github:ebenworks-systems/phila-connector#v0.1.0

Python 3.10 or later:

    pip install "git+https://github.com/ebenworks-systems/phila-connector@v0.1.0"

In a browser, `src/fhir.js` and `src/importer.js` are plain ES5 scripts with no build step: a script tag defines
`window.PhilaFHIR` and `window.PhilaImporter`. The DHIS2 client runs on a server, where its credentials belong.

## A worked example

Export records as a transaction, read them back, and see that a second send finds everyone already held:

```js
import { fhir, importer } from 'phila-connector';
import { readFileSync } from 'node:fs';

const records = JSON.parse(readFileSync('fixtures/synthetic-records.json', 'utf8')).records;

const bundle = fhir.transactionBundle(records);          // PUT Patient/8c78010c-..., PUT Encounter/..., ...
const parsed = fhir.fromBundle(bundle);                    // { records, skipped, errors, warnings }
const now = Date.UTC(2026, 10, 27, 10);
const preview = importer.previewRecords(parsed.records, { existing: [], now });
const built = importer.build(preview, { now, staff: { facilityId: 'SANDBOX-CLINIC-A' } });

const again = importer.previewRecords(fhir.fromBundle(bundle).records, { existing: built, now });
console.log(again.counts.ready, again.counts.skipped);    // 0 6
```

The same steps in Python:

```python
import json
from phila_connector import transaction_bundle, from_bundle, preview_records, build, to_json_value

records = json.load(open("fixtures/synthetic-records.json"))["records"]
now = 1795773600000                                        # 27 Nov 2026 10:00 UTC, in milliseconds

bundle = to_json_value(transaction_bundle(records))
parsed = from_bundle(bundle)
preview = preview_records(parsed["records"], {"existing": [], "now": now})
built = build(preview, {"now": now, "staff": {"facilityId": "SANDBOX-CLINIC-A"}})

again = preview_records(from_bundle(bundle)["records"], {"existing": built, "now": now})
print(again["counts"]["ready"], again["counts"]["skipped"])  # 0 6
```

Send a month's values to DHIS2, a dry run first:

```js
import { dhis2FromEnv } from 'phila-connector';

// PHILA_DHIS2_URL=https://dhis2.example.org and PHILA_DHIS2_TOKEN=d2pat_... in the environment
const { status, client } = dhis2FromEnv('', process.env);
if (!client) throw new Error(status.problem);              // status never holds a secret

const dataSet = 'DsMonthly01', orgUnit = 'OuKhaClin03';     // uids on your instance (these are the stand-in's)
const { dataElements } = await client.metadata({ dataSet });
const contacts = dataElements.find((d) => d.code === 'PHC_CONTACTS');
const payload = { dataSet, dataValues: [{ dataElement: contacts.id, period: '202610', orgUnit, value: '412' }] };

const dry = await client.sendDataValues(payload, { dryRun: true });   // { status, imported, updated, conflicts, ... }
if (dry.conflictCount === 0) await client.sendDataValues(payload, { dryRun: false });
```

A data element broken down by a category combination (by sex, say) takes one value per category option combination,
with `categoryOptionCombo` set; the dry run names any value that lacks it.

Three runnable versions are in `examples/`. They need nothing outside this folder; the DHIS2 one starts a stand-in
DHIS2 on your machine unless `PHILA_DHIS2_URL` is set:

    node examples/fhir-roundtrip.mjs
    python3 examples/fhir_roundtrip.py
    node examples/dhis2-push.mjs

## API

| JavaScript | Python | What it does |
|---|---|---|
| `fhir.transactionBundle(records, { context })` | `transaction_bundle(records, options)` | A `transaction` Bundle of `PUT` entries; `context` adds records that shared resources are merged from |
| `fhir.collectionBundle(records)` | `collection_bundle(records)` | A `collection` Bundle |
| `fhir.serverResources(records)` | `server_resources(records)` | The resources as a FHIR server holds them, with relative references |
| `fhir.pushBundle(baseUrl, records, { token, headers })` | | POSTs the transaction; resolves `{ ok, status, body, count }` |
| `fhir.ontoHeld(held, record, row)` | `onto_held(old, record, row)` | The held visit with what a new bundle carries put onto it; what the bundle leaves out stays |
| `fhir.consentOnto(held, sent, now)` | `consent_onto(held, sent, now_ms)` | Merges consent for one record. A refusal takes precedence; otherwise date and status decide, and the chosen consent keeps its own date |
| `fhir.otherPerson(held, row)` | `other_person(old, row)` | Checks whether the held visit and incoming row are for different people. When in doubt, keeps them apart |
| `fhir.fromBundle(bundle, { scope })` | `from_bundle(bundle, opts)` | Bundle to record drafts, with `skipped`, `errors` and `warnings` |
| `importer.previewRecords(drafts, { existing, now })` | `preview_records(drafts, opts)` | Checks each draft and finds likely duplicates; `counts` sums them up |
| `importer.setAction(preview, n, 'merge')` | | Files a row under the person it matched |
| `importer.build(preview, { now, issueIds, staff, existing })` | `build(preview, opts)` | The records to store, tagged `source: 'import'`. With `existing`, a visit held already is filled in, never replaced |
| `importer.parseCsv(text)`, `suggestMapping`, `fromTable` | | A spreadsheet or register saved as CSV, read into drafts |
| `createDhis2Client({ url, authorization })` | | A client for one DHIS2 instance |
| `dhis2FromEnv(tenant, env)` | | The same, configured from `PHILA_DHIS2_*` variables; answers `{ status, client }` |
| `client.info()`, `client.metadata({ rootOrgUnit, dataSet })`, `client.sendDataValues(payload, { dryRun, importStrategy })` | | System info, metadata, and `POST /api/dataValueSets` |

The record format, every field's FHIR element and code, and the duplicate rules are in
[docs/record-format.md](docs/record-format.md). A RiskAssessment carries triage support for a health worker, never a
diagnosis.

## Tests

    npm test                 # every JavaScript suite, then the Python suite
    npm run test:js          # node --test tests/*.test.mjs
    npm run test:python      # python3 -m unittest discover -s tests/python -v

The JavaScript suites cover the DHIS2 client against a stand-in instance that checks payloads as strictly as DHIS2
documents them, the FHIR export and import, the importer, the parity sweep with Python, the golden files and the
examples. The Python suite needs no Node: it holds `fhir_r4.py` to `fixtures/golden/`, which the JavaScript mapping
writes (`npm run golden`) and `tests/golden.test.mjs` keeps current. CI runs Node 20, 22 and 24 and Python 3.10 to
3.13. To check the mapping against your own servers, `tools/check-fhir-server.mjs` and
`tools/check-dhis2-instance.mjs` repeat the runs in [docs/interoperability.md](docs/interoperability.md).

## Design decisions

- **ES5, no build step, no dependencies.** The mapping runs in the WebView of the oldest Android phones a health
  worker carries, offline, and in Node and the browser unchanged.
- **Ported, not shared.** Servers without a JavaScript runtime get a Python twin, and the parity sweep keeps the two
  from drifting by a single character.
- **Ids from content.** A chained FNV-1a hash of what each resource is gives stable UUIDs, so retries and re-sends
  are safe. It names resources; it protects nothing, and it is not used for security.
- **Codes only where they exist.** LOINC where a code is established; text and a `urn:phila:` code where it is not.
- **Dry run first.** The DHIS2 push is designed around a dry run and an import of the same payload; `payloadHash`
  proves they match.

## Privacy and data protection

Health records are sensitive personal information, and the connector is built for the laws that protect them:
South Africa's Protection of Personal Information Act, 2013 (POPIA), Zimbabwe's Cyber and Data Protection Act, 2021
(Chapter 12:07) with Statutory Instrument 155 of 2024, Zambia's Data Protection Act, 2021 and Botswana's Data
Protection Act, 2018. The organisation that runs it (a clinic, a programme, a ministry) is the responsible party or
controller under those laws; the connector gives it these controls:

- **It collects nothing of its own.** No telemetry, no analytics, no call home. It reaches only the FHIR server or
  DHIS2 instance you name, when you call it.
- **Consent travels with the record.** A declined consent exports no identity, and a question never asked exports
  no Consent resource, so a receiving system cannot read a refusal as a yes.
- **Aggregate data to DHIS2.** The DHIS2 client sends counts per facility and month, never a person's record.
- **Credentials stay on the server** that holds them, out of every status, error and log line.

How it handles each kind of data, and how to report a vulnerability, is in [SECURITY.md](SECURITY.md).

## Contributing, security and conduct

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Licence

MIT. Copyright (c) 2026 Ebenworks Systems (Private) Limited, Bulawayo, Zimbabwe. See [LICENSE](LICENSE).
