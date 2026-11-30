# Interoperability checks

Beyond the test suite, the connector is checked against real servers with the two scripts in `tools/`. Each run
below is reproducible with the command shown. Only the synthetic records in `fixtures/` were sent, and the DHIS2
runs were dry runs: DHIS2 checked the values and stored nothing.

## FHIR R4: HAPI FHIR

Run on 30 November 2026 against HAPI FHIR v9.0.0 (the `hapiproject/hapi` container image, a fresh server):

    docker run --rm -p 8080:8080 hapiproject/hapi:latest
    node tools/check-fhir-server.mjs http://localhost:8080/fhir

| Check | Result |
|---|---|
| The six synthetic records as one transaction | HTTP 200, 60 entries, every entry `201 Created` |
| The same transaction sent again | every entry `200 OK`; the server still holds 60 resources, 5 of them Patients |
| `$validate` on each of the 60 resources, against the base R4 specification | 0 errors |
| Everything the server holds, read back as a searchset and imported with `fromBundle` | 6 records, 0 errors, 0 warnings |
| Field by field after the round trip | 4 of 4 consented records keep name, Health ID, birth date, risk level, referral and care programmes |

The validator's warnings are all advisory: the base specification's `dom-6` best practice (a human-readable
narrative on each resource), LOINC and `urn:phila:` codes the test server holds no terminology for, and the UCUM
annotations `{copies}` and `{score}`.

## DHIS2 Web API

Run on 30 November 2026 against DHIS2's public demonstration instances, versions 2.42.7.1 and 2.41.11:

    PHILA_DHIS2_URL=https://play.im.dhis2.org/stable-2-42-7-1 PHILA_DHIS2_USERNAME=admin PHILA_DHIS2_PASSWORD=district \
      node tools/check-dhis2-instance.mjs

| Check | DHIS2 2.42.7.1 | DHIS2 2.41.11 |
|---|---|---|
| System info and the signed-in account | read | read |
| Full metadata pull, page by page | 1,332 organisation units, 32 data sets, 637 aggregate data elements in 5.4 s | 1,333 organisation units, 27 data sets, 626 aggregate data elements in 4.9 s |
| Dry run of three data values for a monthly data set | `SUCCESS`, HTTP 200, 3 would be imported, 0 conflicts | `SUCCESS`, HTTP 200, 3 would be imported, 0 conflicts |

The username and password above are the ones DHIS2 publishes for its demonstration instances. For your own instance,
use a personal access token (`PHILA_DHIS2_TOKEN`).

Between those runs, `tests/dhis2-client.test.mjs` holds the client to the Web API's documented behaviour on a
stand-in instance: paging, filters, both shapes of the import summary (wrapped in a WebMessage from 2.38, bare before
it), conflicts answered with HTTP 409, retries with growing waits on 429, 502, 503 and 504, and refusal of redirects
and of plain HTTP to another machine.
