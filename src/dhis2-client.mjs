/*
 * phila-connector: the DHIS2 Web API client
 * ==========================================
 * Pulls a DHIS2 instance's organisation units, data sets and aggregate data
 * elements, and pushes a period's data values to it: a dry run first, then the
 * import. This is the client Phila Health Ecosystem's District and Hospital
 * consoles use for their monthly returns.
 * Zero dependencies: Node's own fetch, AbortSignal and crypto (Node 20 or later).
 *
 * The DHIS2 Web API, as documented in the DHIS2 developer guide:
 *   Data values and dataValueSets (import parameters dryRun and importStrategy,
 *   the ImportSummary with importCount and conflicts):
 *     https://docs.dhis2.org/en/develop/using-the-api/dhis-core-version-master/data.html#webapi_data_values
 *   Metadata lists, paging (page, pageSize, pager.pageCount) and the fields and
 *   filter parameters:
 *     https://docs.dhis2.org/en/develop/using-the-api/dhis-core-version-master/metadata.html
 *   Basic authentication and personal access tokens (Authorization: ApiToken ...):
 *     https://docs.dhis2.org/en/develop/using-the-api/dhis-core-version-master/introduction.html#webapi_pat_authentication
 *
 * TWO WAYS IN. createDhis2Client({ url, authorization }) takes the address and
 * the whole Authorization header from the caller. dhis2FromEnv(tenant, env)
 * reads them from the environment instead and returns { status, client }, where
 * status is safe to show to a user (it never holds a secret).
 *
 * CREDENTIALS. Held inside the client's closure: no object this module returns
 * carries them, no message it builds quotes them, and nothing here logs. With
 * dhis2FromEnv the address comes from the environment too, so nobody can point
 * the server's password at another host from a request. HTTPS is required
 * except on the machine itself (localhost), and a redirect is refused rather
 * than followed, so the Authorization header never travels to an address
 * nobody configured.
 *
 *   PHILA_DHIS2_URL        the instance, e.g. https://dhis2.example.org (a context
 *                          path such as /dhis is kept; /api is added here)
 *   PHILA_DHIS2_TOKEN      a personal access token (preferred), or
 *   PHILA_DHIS2_USERNAME + PHILA_DHIS2_PASSWORD for basic authentication
 *   PHILA_DHIS2_ALLOW_HTTP=1  allows plain HTTP to a host on the local network
 *   PHILA_DHIS2_TIMEOUT_SECONDS (1 to 300, default 20) and
 *   PHILA_DHIS2_RETRIES (0 to 10, default 3)
 *   A tenant can have its own instance: the same names with __<TENANT> after
 *   them (the tenant in capitals, other characters as _). When a tenant's URL is
 *   set, its credentials are read only from its own names, never mixed with the
 *   default ones.
 *
 * MIT licence. Copyright (c) 2026 Ebenworks Systems (Private) Limited.
 */
import { createHash } from 'node:crypto';

const DEFAULTS = { retries: 3, baseDelayMs: 500, timeoutMs: 20000, maxBytes: 64 * 1024 * 1024, pageSize: 250, maxPages: 400 };
/* Reading past values: units per call (each is an orgUnit= in the address) and the most values one read keeps. */
const UNIT_BATCH = 50;
const MAX_VALUES_READ = 500000;

export class Dhis2Error extends Error {
  /** Thrown whenever DHIS2 did not process the request (so a push can be queued and tried again).
   *  `retryable`: the failure can pass by itself (network, timeout, 429, a 5xx gateway answer). */
  constructor(message, { status = 0, retryable = false } = {}) {
    super(message);
    this.name = 'Dhis2Error';
    this.status = status;
    this.retryable = retryable;
  }
}

/** DHIS2's own "default" category combo, created with the same identifier on every instance. A data set
 *  whose attribute combo is this one needs no attribute option on its values. */
export const DEFAULT_CATEGORY_COMBO = 'bjDvmb4bfuf';
export const isDefaultCombo = (combo) => !combo || combo.id === DEFAULT_CATEGORY_COMBO || combo.name === 'default';

const isLoopback = (host) => host === 'localhost' || host === '[::1]' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);

/** Where this tenant's DHIS2 is and how the server signs in to it, from the environment.
 *  Returns `{ status, client }`: `status` is safe to show (no secret in it); `client` is null
 *  when the link is not configured or the address is refused. */
export function dhis2FromEnv(tenant, env = process.env, options = {}) {
  const suffix = tenant ? '__' + String(tenant).toUpperCase().replace(/[^A-Z0-9]/g, '_') : '';
  const own = suffix && String(env['PHILA_DHIS2_URL' + suffix] ?? '').trim() !== '';
  const get = (name) => String(env[name + (own ? suffix : '')] ?? '').trim();
  const raw = get('PHILA_DHIS2_URL');
  const token = get('PHILA_DHIS2_TOKEN');
  const user = get('PHILA_DHIS2_USERNAME');
  const pass = get('PHILA_DHIS2_PASSWORD');
  const auth = token ? 'token' : (user && pass ? 'basic' : null);
  const status = { configured: false, url: '', auth, scope: own ? 'tenant' : 'server', problem: null,
    variables: own ? `PHILA_DHIS2_URL${suffix}, PHILA_DHIS2_TOKEN${suffix}` : 'PHILA_DHIS2_URL, PHILA_DHIS2_TOKEN' };
  if (!raw) { status.problem = 'No DHIS2 address is set on the server.'; return { status, client: null }; }
  let url;
  try { url = new URL(raw); } catch { status.problem = 'The DHIS2 address set on the server is not a web address.'; return { status, client: null }; }
  if (url.username || url.password) {
    status.problem = 'The DHIS2 address must not carry a user name or password. Set them as their own variables.';
    return { status, client: null };
  }
  const allowHttp = String(env.PHILA_DHIS2_ALLOW_HTTP ?? '').trim() === '1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (isLoopback(url.hostname) || allowHttp))) {
    status.problem = 'The DHIS2 address must start with https:// so the password is not sent in the clear.';
    return { status, client: null };
  }
  url.search = ''; url.hash = '';
  const base = url.toString().replace(/\/+$/, '').replace(/\/api$/, '');
  status.url = base;
  if (!auth) { status.problem = 'No DHIS2 credentials are set on the server.'; return { status, client: null }; }
  status.configured = true;
  const header = token ? 'ApiToken ' + token : 'Basic ' + Buffer.from(user + ':' + pass, 'utf8').toString('base64');
  // How patient the server is with a slow instance: PHILA_DHIS2_TIMEOUT_SECONDS a call (default 20)
  // and PHILA_DHIS2_RETRIES more tries after a failure that can pass (default 3).
  const whole = (name, lo, hi) => {
    const v = String(env[name] ?? '').trim();
    const n = Number(v);
    return v !== '' && Number.isInteger(n) && n >= lo && n <= hi ? n : null;
  };
  const tuned = {};
  const secs = whole('PHILA_DHIS2_TIMEOUT_SECONDS', 1, 300);
  if (secs != null) tuned.timeoutMs = secs * 1000;
  const tries = whole('PHILA_DHIS2_RETRIES', 0, 10);
  if (tries != null) tuned.retries = tries;
  return { status, client: createDhis2Client({ url: base, authorization: header, ...tuned, ...options }) };
}

/** Read a response body, but no more than `max` bytes of it. */
async function readText(response, max) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { try { await reader.cancel(); } catch { /* gone */ } throw new Dhis2Error('DHIS2 sent more data than this console accepts in one answer.'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/** The ImportSummary of a dataValueSets answer, however the version wraps it: since DHIS2 2.38 a
 *  WebMessage `{httpStatus, status, response: {responseType: 'ImportSummary', ...}}`, before it the
 *  summary itself. Null when the body is not a summary.
 *
 *  `rejected` is how many values DHIS2 refused (its `rejectedIndexes`, null when the version does not
 *  send them). The counts alone cannot say it: when 2.43 refuses a whole import (status ERROR, one
 *  conflict listing every value) it reports 0 imported, 0 updated and 0 ignored. A 2.43 conflict also
 *  carries no `object`; its `value` names what was refused. A conflict keeps its first 50 indexes and,
 *  in `indexCount`, how many it listed, so a reader can tell a conflict that covers every value. */
export function readSummary(body) {
  if (!body || typeof body !== 'object') return null;
  const s = body.response && typeof body.response === 'object' && (body.response.importCount || body.response.responseType === 'ImportSummary')
    ? body.response : (body.importCount ? body : null);
  if (!s) return null;
  const c = s.importCount || {};
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const conflicts = (Array.isArray(s.conflicts) ? s.conflicts : []).slice(0, 200).map((x) => ({
    object: x && x.object != null ? String(x.object).slice(0, 200) : '',
    value: x && x.value != null ? String(x.value).slice(0, 400) : '',
    errorCode: x && x.errorCode ? String(x.errorCode).slice(0, 20) : '',
    indexes: Array.isArray(x && x.indexes) ? x.indexes.filter(Number.isInteger).slice(0, 50) : [],
    indexCount: Array.isArray(x && x.indexes) ? x.indexes.filter(Number.isInteger).length : 0,
  }));
  return {
    status: String(s.status || body.status || '').toUpperCase() || 'UNKNOWN',
    description: s.description ? String(s.description).slice(0, 400) : '',
    imported: n(c.imported), updated: n(c.updated), ignored: n(c.ignored), deleted: n(c.deleted),
    conflicts,
    conflictCount: Array.isArray(s.conflicts) ? s.conflicts.length : 0,
    rejected: Array.isArray(s.rejectedIndexes) ? s.rejectedIndexes.length : null,
  };
}

/** A short, stable fingerprint of a payload, so the import can be checked to be the dry run's. */
export function payloadHash(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

const sleepFor = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A client for one DHIS2 instance. `authorization` is the whole header value; it stays in this
 * closure. `fetchImpl` and `sleep` are for tests.
 */
export function createDhis2Client({ url, authorization, fetchImpl = globalThis.fetch, sleep = sleepFor, ...rest }) {
  const o = { ...DEFAULTS, ...rest };
  const base = String(url).replace(/\/+$/, '');

  function address(path, query) {
    const u = new URL(base + '/api' + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v == null || v === '') continue;
      for (const one of Array.isArray(v) ? v : [v]) u.searchParams.append(k, String(one));
    }
    return u;
  }

  /** One call, with retries and backoff for the failures that can pass (network, timeout, 429,
   *  502, 503, 504). Answers `{ status, body }`; `accept` lists the statuses that carry an answer. */
  async function call(method, path, { query, body, accept = [200] } = {}) {
    const target = address(path, query);
    let last = null;
    for (let attempt = 0; attempt <= o.retries; attempt++) {
      if (attempt) {
        const wait = last && last.retryAfterMs != null ? last.retryAfterMs
          : o.baseDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * (o.baseDelayMs / 2 + 1));
        await sleep(Math.min(wait, 30000));
      }
      let res;
      try {
        res = await fetchImpl(target, {
          method,
          headers: { Accept: 'application/json', Authorization: authorization,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          redirect: 'manual',
          signal: AbortSignal.timeout(o.timeoutMs),
        });
      } catch (e) {
        const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
        last = new Dhis2Error(timedOut ? `DHIS2 did not answer within ${Math.round(o.timeoutMs / 1000)} seconds.`
          : 'DHIS2 could not be reached. Check the address and the server\'s network.', { retryable: true });
        continue;
      }
      const status = res.status;
      if (status >= 300 && status < 400) {
        try { await res.body?.cancel(); } catch { /* nothing to read */ }
        // DHIS2 sends an unauthenticated API call to its login page.
        throw new Dhis2Error('DHIS2 answered with a redirect, which usually means the credentials were not accepted or the address is not the instance\'s own. Set PHILA_DHIS2_URL to the address the instance answers on.', { status });
      }
      if (status === 429 || status === 502 || status === 503 || status === 504) {
        // A missing header is no instruction: Number(null) is 0, which would read as "now".
        const header = String(res.headers.get('retry-after') ?? '').trim();
        const ra = header === '' ? NaN : Number(header);
        try { await res.body?.cancel(); } catch { /* nothing to read */ }
        last = new Dhis2Error(status === 429 ? 'DHIS2 asked this console to slow down (429).' : `DHIS2 is unavailable for now (${status}).`, { status, retryable: true });
        last.retryAfterMs = Number.isFinite(ra) && ra >= 0 ? ra * 1000 : null;
        continue;
      }
      const text = await readText(res, o.maxBytes);
      let parsed = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
      if (accept.includes(status)) {
        if (parsed == null) throw new Dhis2Error('DHIS2 answered with something that is not JSON. Check that the address is the instance itself.', { status });
        return { status, body: parsed };
      }
      if (status === 401) throw new Dhis2Error('DHIS2 refused the credentials set on the server (401).', { status });
      if (status === 403) throw new Dhis2Error('The DHIS2 account set on the server is not allowed to do this (403). It needs the authority to read metadata and to import data values.', { status });
      if (status === 404) throw new Dhis2Error('DHIS2 has no such address (404). Check that PHILA_DHIS2_URL is the instance\'s own address.', { status });
      throw new Dhis2Error(`DHIS2 answered ${status}.`, { status, retryable: status >= 500 });
    }
    throw last;
  }

  /** Every item of a metadata list, page by page. */
  async function list(resource, { fields, filters = [], order = 'name:asc' } = {}) {
    const out = [];
    for (let page = 1; page <= o.maxPages; page++) {
      const { body } = await call('GET', '/' + resource, {
        query: { fields, filter: filters, order, paging: 'true', page, pageSize: o.pageSize },
      });
      const items = Array.isArray(body[resource]) ? body[resource] : [];
      out.push(...items);
      const pager = body.pager || null;
      const pageCount = pager && Number(pager.pageCount);
      if (!pager || !Number.isFinite(pageCount) || page >= pageCount || !items.length) return out;
    }
    throw new Dhis2Error(`DHIS2 has more than ${o.maxPages * o.pageSize} ${resource}. Narrow the pull with a top organisation unit.`);
  }

  const str = (v, n = 230) => (v == null ? '' : String(v).slice(0, n));

  return {
    /** Who and what the server is talking to. */
    async info() {
      const sys = (await call('GET', '/system/info')).body;
      let me = {};
      try { me = (await call('GET', '/me', { query: { fields: 'username,name' } })).body || {}; } catch (e) {
        if (!(e instanceof Dhis2Error) || e.status !== 404) throw e;
      }
      return { version: str(sys.version, 40), revision: str(sys.revision, 40), systemName: str(sys.systemName, 120),
        serverDate: str(sys.serverDate, 40), username: str(me.username, 120), name: str(me.name, 120) };
    },

    /** Organisation units (under `rootOrgUnit` when given), data sets with their attribute category
     *  combo, and aggregate data elements (only the data set's when one is chosen) with their category
     *  option combos.
     *
     *  For the chosen data set it also reads the two things DHIS2 2.43 checks for a whole import before
     *  it takes any value (tried against the public demo on 1 Dec 2026): which of the pulled units are
     *  assigned to the data set (`organisationUnits`, identifiers; a value for any other unit makes 2.43
     *  refuse every value with E8022, while 2.41 and 2.42 store it where the data set's forms never
     *  show it), and the options of the data set's attribute combo (`attributeOptionCombos`; with a
     *  combo that is not "default", 2.43 refuses values sent without one, E8023). Both lists are left
     *  out when no data set is chosen, so "unknown" stays distinct from "none". */
    async metadata({ rootOrgUnit = '', dataSet = '' } = {}) {
      const organisationUnits = (await list('organisationUnits', {
        fields: 'id,name,code,level,path',
        filters: rootOrgUnit ? ['path:like:' + rootOrgUnit] : [],
      })).map((u) => ({ id: str(u.id, 11), name: str(u.name), code: str(u.code, 60), level: Number(u.level) || null, path: str(u.path, 400) }));
      const dataSets = (await list('dataSets', {
        fields: 'id,name,code,periodType,categoryCombo[id,name],dataSetElements[dataElement[id]]',
      })).map((d) => ({ id: str(d.id, 11), name: str(d.name), code: str(d.code, 60), periodType: str(d.periodType, 30),
        categoryCombo: d.categoryCombo && d.categoryCombo.id ? { id: str(d.categoryCombo.id, 11), name: str(d.categoryCombo.name) } : null,
        elements: (Array.isArray(d.dataSetElements) ? d.dataSetElements : []).map((x) => x && x.dataElement && str(x.dataElement.id, 11)).filter(Boolean) }));
      // The combo's categories and each option combo's options too: an ADX file names a breakdown by its
      // categories and options (the developer guide, "ADX Data values"), where a dataValueSet names the option combo.
      const ids = (xs, n = 40) => (Array.isArray(xs) ? xs : []).filter((x) => x && x.id).slice(0, n).map((x) => str(x.id, 11));
      const dataElements = (await list('dataElements', {
        fields: 'id,name,code,valueType,categoryCombo[id,name,categories[id,categoryOptions[id]],categoryOptionCombos[id,name,categoryOptions[id]]]',
        filters: ['domainType:eq:AGGREGATE', ...(dataSet ? ['dataSetElements.dataSet.id:eq:' + dataSet] : [])],
      })).map((e) => ({ id: str(e.id, 11), name: str(e.name), code: str(e.code, 60), valueType: str(e.valueType, 40),
        categoryCombo: e.categoryCombo ? { id: str(e.categoryCombo.id, 11), name: str(e.categoryCombo.name),
          ...(Array.isArray(e.categoryCombo.categories) ? { categories: e.categoryCombo.categories.filter((c) => c && c.id).slice(0, 12)
            .map((c) => ({ id: str(c.id, 11), options: ids(c.categoryOptions, 400) })) } : {}) } : null,
        categoryOptionCombos: (e.categoryCombo && Array.isArray(e.categoryCombo.categoryOptionCombos) ? e.categoryCombo.categoryOptionCombos : [])
          .map((c) => ({ id: str(c.id, 11), name: str(c.name), ...(Array.isArray(c.categoryOptions) ? { options: ids(c.categoryOptions) } : {}) })) }));
      const chosen = dataSet ? dataSets.find((d) => d.id === dataSet) : null;
      if (chosen) {
        const pulled = new Set(organisationUnits.map((u) => u.id));
        chosen.organisationUnits = (await list('organisationUnits', {
          fields: 'id',
          filters: [...(rootOrgUnit ? ['path:like:' + rootOrgUnit] : []), 'dataSets.id:eq:' + dataSet],
        })).map((u) => str(u && u.id, 11)).filter((id) => pulled.has(id));
        const combo = chosen.categoryCombo;
        chosen.attributeOptionCombos = combo && !isDefaultCombo(combo) ? (await list('categoryOptionCombos', {
          fields: 'id,name',
          filters: ['categoryCombo.id:eq:' + combo.id],
        })).map((c) => ({ id: str(c.id, 11), name: str(c.name) })) : [];
      }
      return { organisationUnits, dataSets, dataElements };
    },

    /** GET /api/dataValueSets: the values DHIS2 already holds, so a district can take in its earlier months
     *  (DHRS-2, 4 Dec 2026). The parameters are the developer guide's ("Reading data values"): `dataSet`,
     *  `period` (ISO, repeated; it takes precedence over a start and end date), `orgUnit` (repeated),
     *  `children` and `attributeOptionCombo`. DHIS2 needs a data set, a period and a unit, so a call
     *  without them is refused here rather than sent. Units are asked for in groups of `UNIT_BATCH`, so the
     *  address stays short however many facilities a district maps. Answers `{ dataValues, calls }`, each
     *  value cut to the fields a return needs; a value DHIS2 marks `deleted` is left out. */
    async readDataValues({ dataSet = '', periods = [], orgUnits = [], children = false, attributeOptionCombo = '' } = {}) {
      const uid = /^[A-Za-z][A-Za-z0-9]{10}$/;
      if (!uid.test(String(dataSet))) throw new Dhis2Error('Choose the DHIS2 data set to read from first.');
      const pe = [...new Set((Array.isArray(periods) ? periods : [periods]).map(String))].filter((p) => /^[0-9A-Za-z]{4,12}$/.test(p));
      if (!pe.length) throw new Dhis2Error('Name at least one period to read.');
      if (pe.length > 60) throw new Dhis2Error('Read at most 60 periods at a time.');
      const units = [...new Set((Array.isArray(orgUnits) ? orgUnits : [orgUnits]).map(String))].filter((u) => uid.test(u));
      if (!units.length) throw new Dhis2Error('Map at least one facility to a DHIS2 organisation unit first.');
      const aoc = uid.test(String(attributeOptionCombo)) ? attributeOptionCombo : '';
      const dataValues = [];
      let calls = 0;
      for (let i = 0; i < units.length; i += UNIT_BATCH) {
        const { body } = await call('GET', '/dataValueSets', {
          query: { dataSet, period: pe, orgUnit: units.slice(i, i + UNIT_BATCH), children: children ? 'true' : '', attributeOptionCombo: aoc },
        });
        calls += 1;
        for (const v of Array.isArray(body && body.dataValues) ? body.dataValues : []) {
          if (!v || typeof v !== 'object' || v.deleted === true) continue;
          dataValues.push({ dataElement: str(v.dataElement, 11), period: str(v.period, 12), orgUnit: str(v.orgUnit, 11),
            categoryOptionCombo: str(v.categoryOptionCombo, 11), attributeOptionCombo: str(v.attributeOptionCombo, 11),
            value: str(v.value, 60), lastUpdated: str(v.lastUpdated, 40) });
        }
        if (dataValues.length > MAX_VALUES_READ) throw new Dhis2Error(`DHIS2 holds more than ${MAX_VALUES_READ} values for this request. Read fewer months at a time.`);
      }
      return { dataValues, calls };
    },

    /** POST /api/dataValueSets. DHIS2 answers 200 or, with conflicts, 409; both carry the summary. */
    async sendDataValues(payload, { dryRun = true, importStrategy = 'CREATE_AND_UPDATE' } = {}) {
      const { status, body } = await call('POST', '/dataValueSets', {
        query: { dryRun: dryRun ? 'true' : 'false', importStrategy },
        body: payload, accept: [200, 201, 409],
      });
      const summary = readSummary(body);
      if (!summary) throw new Dhis2Error(`DHIS2 answered ${status} without an import summary.`, { status });
      return { ...summary, httpStatus: status, dryRun: !!dryRun };
    },
  };
}
