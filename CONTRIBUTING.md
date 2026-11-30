# Contributing

Pull requests, bug reports and questions are welcome. Taking part means following the
[code of conduct](CODE_OF_CONDUCT.md). A security problem goes to the address in [SECURITY.md](SECURITY.md), not
to a public issue.

## Getting started

You need Node.js 20 or later and Python 3.10 or later. There is nothing to install: the connector has no
dependencies and no build step.

```bash
git clone https://github.com/ebenworks-systems/phila-connector.git
cd phila-connector
npm test              # every JavaScript suite, then the Python suite; a few seconds
npm run examples      # the three worked examples
```

## The rules that keep it working

1. **Change the JavaScript and the Python together.** `src/fhir.js` and `src/importer.js` are the mapping;
   `phila_connector/fhir_r4.py` is the same mapping in Python. A change to one is a change to the other in the same
   pull request. `tests/parity.test.mjs` runs both on the synthetic records and on a seeded sweep and fails on the
   first difference, including the wording of an error.
2. **Regenerate the golden files after a mapping change.** `npm run golden` rewrites `fixtures/golden/` from the
   JavaScript mapping (it sets `TZ=Africa/Harare`, because import day labels follow the clinic's calendar).
   Commit them with the change; `tests/golden.test.mjs` fails while they are stale, and the Python suite in CI reads
   them with no Node present.
3. **ES5 in the mapping, no dependencies anywhere.** `src/fhir.js` and `src/importer.js` run unchanged in the WebView
   of old Android phones and in a browser script tag, so they stay ES5 with the UMD wrapper they have. The DHIS2
   client is a Node module and may use modern JavaScript, with Node's standard library only.
4. **Synthetic data only.** Every person, health worker, facility and identifier in a test, fixture, example or
   issue is invented. Never paste a real patient record, a real register extract or a bundle from a production
   server, even with the names removed: a date of birth and a village are enough to identify someone. To report a
   mapping bug, reproduce it with a made-up record.
5. **No credentials in tests.** The DHIS2 tests run against the stand-in in `tests/helpers/dhis2-standin.mjs`, with
   invented tokens. A test that needs a real server is a tool in `tools/`, not a test.
6. **Cite the code.** A new LOINC code, FHIR element or DHIS2 call names its source (the LOINC entry, the FHIR R4
   page or the DHIS2 developer guide) in the commit message. A RiskAssessment is triage support for a health
   worker, never a diagnosis, and its wording stays that way.
7. **Test what you change.** Add a test for anything you fix or add, and check that it fails without your change.
   If a user can see the change, update `README.md`, `docs/record-format.md` and `CHANGELOG.md` in the same pull
   request.

## Pull requests

- Keep each pull request to one change, and say in its description what you ran.
- Sign off each commit (`git commit -s`) to certify the [Developer Certificate of Origin](https://developercertificate.org):
  you wrote the change, or have the right to submit it under the MIT licence.
- CI runs the JavaScript suites on Node 20, 22 and 24 and the Python suite on Python 3.10 to 3.13. All of them
  pass before a merge.

## Where changes go

The maintainers at Ebenworks Systems (Private) Limited review pull requests and carry each merged change into
Phila Health Ecosystem, where a check holds the product's copy of this code to the published one byte for byte.
A change merged here reaches health workers in the product's next release.
