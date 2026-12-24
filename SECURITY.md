# Security

## Reporting a vulnerability

Report it privately, by either route:

- GitHub's private vulnerability reporting: the **Report a vulnerability** button on this repository's
  [Security tab](https://github.com/ebenworks-systems/phila-connector/security/advisories/new).
- Email to security@philahealth.africa. The company's disclosure policy is at https://ebenworks.co/security.

Please do not open a public issue for anything that could expose a health record or a credential. Test with the
synthetic records in `fixtures/` or your own made-up data, never a real patient's record. You will have a first reply
within a week, and a fix for a confirmed vulnerability is released as a new patch version with a GitHub security
advisory that credits you unless you ask otherwise.

## Supported versions

| Version | Security fixes |
|---|---|
| 0.1.x | Yes |

## What the connector handles

The connector handles two kinds of sensitive data, and it is built around both.

**Health records.** The mapping turns records into FHIR resources and back, in memory. It stores nothing, logs
nothing and sends nothing unless you call `pushBundle` or a DHIS2 client method. Where records are kept, and how
they are encrypted at rest, is the job of the application that holds them.

- A declined consent exports a Patient with no name, identifier, telecom, address or birth date, and the importer
  never merges that Patient with anyone. A consent question that was never asked exports no Consent resource.
- `fromBundle` and `parseCsv` treat their input as untrusted: unknown resource types are skipped and reported,
  malformed values become errors on that row, and nothing in a bundle is evaluated as code.
- Resource ids are a hash of what each resource is (FNV-1a), so re-sending is safe. The hash names resources and
  is not a secret: anyone holding the inputs can compute the id. Access control belongs to the FHIR server.

**DHIS2 credentials.** The client is given the whole Authorization header once and keeps it in a closure.

- No returned object, status or error message contains the token or password. `dhis2FromEnv` answers a `status`
  that is safe to show on a settings screen.
- Plain HTTP is refused to any machine but this one unless `PHILA_DHIS2_ALLOW_HTTP=1` is set, and an address that
  carries a user name or password is refused.
- Redirects are refused rather than followed, so the header is never sent to a second address.
- Each call has a timeout (20 seconds by default) and at most three retries by default, made only after a failure
  that can pass by itself: a network error, a timeout, or an answer of 429, 502, 503 or 504.

Use a DHIS2 personal access token with the narrowest authority your return needs, kept in the server's
environment or secret store. The DHIS2 client runs on a server; do not ship a token to a phone or a browser.
