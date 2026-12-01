/* A stand-in DHIS2 instance for the client tests and the examples: a small node:http server that answers the
 * Web API calls src/dhis2-client.mjs makes, the way the DHIS2 developer guide documents them
 * (https://docs.dhis2.org/en/develop/using-the-api/dhis-core-version-master/data.html and
 * .../metadata.html): paged metadata lists with fields= and filter=, and POST /api/dataValueSets with
 * dryRun and importStrategy answering an ImportSummary (wrapped in a WebMessage as DHIS2 2.38 and
 * later do, or bare as earlier versions did), conflicts with HTTP 409.
 *
 * It checks the payload's shape strictly, so a client that sends the wrong thing fails here rather
 * than at a ministry. Everything in it is invented.
 *
 * Checked against real DHIS2 on 1 Dec 2026 (the public demo, 2.41.11, 2.42.7.1 and 2.43.2.1, dry runs
 * only; tests/fixtures/dhis2-real-answers.json holds the shapes with invented identifiers):
 *   · By default it answers as 2.41 and 2.42 do: each value is judged alone, a refused one is a
 *     conflict naming its index, the rest go in (WARNING, HTTP 409), and `rejectedIndexes` lists the
 *     refused ones. A value for a unit the data set is not assigned to is taken, as both versions take
 *     it (where the data set's forms never show it). Unlike this stand-in, a superuser account on the
 *     demo was also let through with a category option combo of another combo or none on a broken-down
 *     element; the stand-in keeps refusing those (E7617), so a client cannot come to depend on them.
 *   · `strict: true` answers as 2.43 does: before any value it checks the whole import against the
 *     data set, and one value for an unassigned unit (E8022), an element outside the set (E8020), an
 *     attribute option the set's combo does not hold (E8023) or a category option combo the element's
 *     combo does not hold (E8024) refuses every value: HTTP 409, status ERROR, one conflict listing
 *     every index, no `object`, and 0 imported, updated and ignored. A value of the wrong type is still
 *     refused alone (E8122), with HTTP 200 and status WARNING. */
import http from 'node:http';

const UID = /^[A-Za-z][A-Za-z0-9]{10}$/;
export const DEFAULT_COC = 'HllvX50cXC0';

const BASE_ORG_UNITS = [
  { id: 'NatRoot0001', name: 'Nation', code: 'NAT', level: 1, path: '/NatRoot0001' },
  { id: 'ProvRoot001', name: 'Coast Province', code: 'PROV-C', level: 2, path: '/NatRoot0001/ProvRoot001' },
  { id: 'DistRictA01', name: 'East District', code: 'DIST-E', level: 3, path: '/NatRoot0001/ProvRoot001/DistRictA01' },
  { id: 'DistRictB01', name: 'West District', code: 'DIST-W', level: 3, path: '/NatRoot0001/ProvRoot001/DistRictB01' },
  { id: 'OuKhaClin03', name: 'Khayelitsha Clinic 3', code: 'KHA-03', level: 4, path: '/NatRoot0001/ProvRoot001/DistRictA01/OuKhaClin03' },
  { id: 'OuMfuClin01', name: 'Mfuleni Clinic 1', code: 'MFU-01', level: 4, path: '/NatRoot0001/ProvRoot001/DistRictA01/OuMfuClin01' },
  { id: 'OuGugClin02', name: 'Gugulethu Clinic 2', code: 'GUG-02', level: 4, path: '/NatRoot0001/ProvRoot001/DistRictA01/OuGugClin02' },
  { id: 'OuDelHosp01', name: 'Delft District Hospital', code: 'DEL-01', level: 4, path: '/NatRoot0001/ProvRoot001/DistRictA01/OuDelHosp01' },
  { id: 'OuNyaOutr07', name: 'Nyanga outreach team', code: 'NYA-07', level: 4, path: '/NatRoot0001/ProvRoot001/DistRictA01/OuNyaOutr07' },
  { id: 'OuOtherFac1', name: 'West Clinic', code: 'WST-01', level: 4, path: '/NatRoot0001/ProvRoot001/DistRictB01/OuOtherFac1' },
];
export const defaultCombo = { id: 'bjDvmb4bfuf', name: 'default', categoryOptionCombos: [{ id: DEFAULT_COC, name: 'default' }] };
export const sexCombo = { id: 'CcSexComb01', name: 'Sex', categoryOptionCombos: [{ id: 'CocFemale01', name: 'Female' }, { id: 'CocMale0001', name: 'Male' }] };
const BASE_DATA_ELEMENTS = [
  { id: 'DeContacts1', name: 'PHC total contacts', code: 'PHC_CONTACTS', valueType: 'INTEGER_ZERO_OR_POSITIVE', domainType: 'AGGREGATE', categoryCombo: defaultCombo },
  { id: 'DeIndivSee1', name: 'PHC individuals seen', code: 'PHC_PEOPLE', valueType: 'INTEGER_ZERO_OR_POSITIVE', domainType: 'AGGREGATE', categoryCombo: defaultCombo },
  { id: 'DeRefMade01', name: 'Referrals made', code: 'PHC_REFERRALS', valueType: 'INTEGER_ZERO_OR_POSITIVE', domainType: 'AGGREGATE', categoryCombo: defaultCombo },
  { id: 'DeBySex0001', name: 'Clinic contacts by sex', code: 'PHC_SEX', valueType: 'INTEGER_ZERO_OR_POSITIVE', domainType: 'AGGREGATE', categoryCombo: sexCombo },
  { id: 'DeLockedEl1', name: 'Emergency triage (locked period)', code: 'PHC_RED', valueType: 'INTEGER_ZERO_OR_POSITIVE', domainType: 'AGGREGATE', categoryCombo: defaultCombo },
  { id: 'DePercent01', name: 'Follow-up attendance (%)', code: 'PHC_FU_PCT', valueType: 'PERCENTAGE', domainType: 'AGGREGATE', categoryCombo: defaultCombo },
  { id: 'DeTracker01', name: 'Tracker-only element', code: 'TRK', valueType: 'TEXT', domainType: 'TRACKER', categoryCombo: defaultCombo },
  { id: 'DeOutside01', name: 'Element in no Phila data set', code: 'OUT', valueType: 'NUMBER', domainType: 'AGGREGATE', categoryCombo: defaultCombo },
];
// `organisationUnits` is the data set's assignment; a set without one is assigned to every unit. The
// Nyanga outreach team reports on no form, as a real outreach team often does not.
const BASE_DATA_SETS = [
  { id: 'DsMonthly01', name: 'Monthly PHC return', code: 'PHC_M', periodType: 'Monthly', categoryCombo: { id: 'bjDvmb4bfuf', name: 'default' },
    organisationUnits: ['OuKhaClin03', 'OuMfuClin01', 'OuGugClin02', 'OuDelHosp01', 'OuOtherFac1'],
    dataSetElements: ['DeContacts1', 'DeIndivSee1', 'DeRefMade01', 'DeBySex0001', 'DeLockedEl1', 'DePercent01'].map((id) => ({ dataElement: { id } })) },
  { id: 'DsOther0001', name: 'Quarterly other return', code: 'OTH_Q', periodType: 'Quarterly', categoryCombo: { id: 'bjDvmb4bfuf', name: 'default' },
    dataSetElements: [{ dataElement: { id: 'DeOutside01' } }] },
];
/* A data set with an attribute combo, for `extend.dataSets`: values go under one partner. */
export const partnerCombo = { id: 'CcPartner01', name: 'Implementing partner',
  categoryOptionCombos: [{ id: 'AocPartnrA1', name: 'Partner A' }, { id: 'AocPartnrB1', name: 'Partner B' }] };
export const partnerDataSet = { id: 'DsPartner01', name: 'Partner monthly return', code: 'PRT_M', periodType: 'Monthly', categoryCombo: partnerCombo,
  organisationUnits: ['OuKhaClin03', 'OuMfuClin01'], dataSetElements: [{ dataElement: { id: 'DeContacts1' } }, { dataElement: { id: 'DeRefMade01' } }] };

/** Apply DHIS2's `filter=property:operator:value` for the few the client uses; anything else is
 *  refused, so a typo in the client shows here. */
function applyFilter(items, filter, inSet, assigned) {
  const [prop, op, ...rest] = filter.split(':');
  const value = rest.join(':');
  if (prop === 'path' && op === 'like') return items.filter((x) => x.path.includes(value));
  if (prop === 'domainType' && op === 'eq') return items.filter((x) => x.domainType === value);
  if (prop === 'dataSetElements.dataSet.id' && op === 'eq') return items.filter((x) => inSet(value, x.id));
  if (prop === 'dataSets.id' && op === 'eq') return items.filter((x) => assigned(value, x.id));
  if (prop === 'categoryCombo.id' && op === 'eq') return items.filter((x) => x.comboId === value);
  return null;
}

/* `extend` adds metadata to this instance only: { orgUnits, dataElements, dataSets }, in the shapes above
 * (the hospital's tests add a hospital return's data set). Without it the instance is what it always was. */
export async function startStandIn({ token = 'd2pat_standin_secret_0000000000', username = 'phila.district', password = 'District1!', legacy = false, strict = false, extend = {} } = {}) {
  const orgUnits = [...BASE_ORG_UNITS, ...(extend.orgUnits || [])];
  const dataElements = [...BASE_DATA_ELEMENTS, ...(extend.dataElements || [])];
  const dataSets = [...BASE_DATA_SETS, ...(extend.dataSets || [])];
  const inSet = (setId, elId) => dataSets.find((d) => d.id === setId)?.dataSetElements.some((x) => x.dataElement.id === elId);
  const assigned = (setId, ouId) => { const d = dataSets.find((x) => x.id === setId); return !!d && (!d.organisationUnits || d.organisationUnits.includes(ouId)); };
  // Every combo's option combos, as /api/categoryOptionCombos lists them.
  const optionCombos = new Map();
  for (const c of [defaultCombo, ...dataElements.map((e) => e.categoryCombo), ...dataSets.map((d) => d.categoryCombo).filter(Boolean)]) {
    for (const o of c.categoryOptionCombos || []) optionCombos.set(o.id, { id: o.id, name: o.name, comboId: c.id });
  }
  const state = {
    requests: [], received: [], stored: new Map(),
    failNext: 0, failStatus: 503, failAll: false, redirectAll: false, delayMs: 0, delayPaths: [],
    lockedElements: new Set(['DeLockedEl1']),
    legacy, strict,
  };
  const json = (res, status, body, headers = {}) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers });
    res.end(text);
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://standin');
    const h = req.headers.authorization || '';
    const auth = h === 'ApiToken ' + token ? 'token'
      : h === 'Basic ' + Buffer.from(username + ':' + password).toString('base64') ? 'basic' : null;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams),
      filters: url.searchParams.getAll('filter'), auth, contentType: req.headers['content-type'] || '' });
    if (state.delayMs && (!state.delayPaths.length || state.delayPaths.includes(url.pathname))) {
      await new Promise((r) => setTimeout(r, state.delayMs));
    }
    if (state.redirectAll) { res.writeHead(302, { Location: '/dhis-web-commons/security/login.action' }); return res.end(); }
    if (!auth) return json(res, 401, { httpStatus: 'Unauthorized', httpStatusCode: 401, status: 'ERROR', message: 'Unauthorized' });

    if (req.method === 'GET' && url.pathname === '/api/system/info') {
      return json(res, 200, { version: state.strict ? '2.43.2' : '2.41.2', revision: 'a1b2c3d', systemName: 'Stand-in DHIS2', serverDate: '2026-11-27T10:00:00.000' });
    }
    if (req.method === 'GET' && url.pathname === '/api/me') {
      return json(res, 200, { username, name: 'Phila link account' });
    }
    const lists = { '/api/organisationUnits': ['organisationUnits', orgUnits], '/api/dataSets': ['dataSets', dataSets], '/api/dataElements': ['dataElements', dataElements],
      '/api/categoryOptionCombos': ['categoryOptionCombos', [...optionCombos.values()]] };
    if (req.method === 'GET' && lists[url.pathname]) {
      const [key, all] = lists[url.pathname];
      if (!url.searchParams.get('fields')) return json(res, 400, { status: 'ERROR', message: 'fields is required by this stand-in' });
      let items = all.slice();
      for (const f of url.searchParams.getAll('filter')) {
        const next = applyFilter(items, f, inSet, assigned);
        if (!next) return json(res, 400, { status: 'ERROR', message: 'Unknown filter: ' + f });
        items = next;
      }
      items.sort((a, b) => a.name.localeCompare(b.name));
      const pageSize = Math.max(1, Number(url.searchParams.get('pageSize')) || 50);
      const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
      const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
      return json(res, 200, { pager: { page, pageCount, total: items.length, pageSize },
        [key]: items.slice((page - 1) * pageSize, page * pageSize) });
    }
    if (req.method === 'POST' && url.pathname === '/api/dataValueSets') {
      if (state.failAll || state.failNext > 0) {
        if (state.failNext > 0) state.failNext -= 1;
        return json(res, state.failStatus, { status: 'ERROR', message: 'Service unavailable' }, { 'Retry-After': '0' });
      }
      if (!/^application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { status: 'ERROR', message: 'JSON only in this stand-in' });
      let body;
      try { body = JSON.parse(raw); } catch { return json(res, 400, { status: 'ERROR', message: 'Body is not JSON' }); }
      const dryRun = url.searchParams.get('dryRun') === 'true';
      const strategy = url.searchParams.get('importStrategy') || 'CREATE_AND_UPDATE';
      state.received.push({ dryRun, strategy, body });
      // The shape: an object with a dataValues array and only the documented top-level fields.
      const allowedTop = new Set(['dataSet', 'dataValues', 'period', 'orgUnit', 'completeDate', 'attributeOptionCombo']);
      if (!body || typeof body !== 'object' || !Array.isArray(body.dataValues) || Object.keys(body).some((k) => !allowedTop.has(k))) {
        return json(res, 400, { status: 'ERROR', message: 'Not a dataValueSet' });
      }
      if (body.dataSet != null && !dataSets.some((d) => d.id === body.dataSet)) {
        return json(res, 409, { httpStatus: 'Conflict', httpStatusCode: 409, status: 'ERROR', message: 'Data set not found',
          response: { responseType: 'ImportSummary', status: 'ERROR', importCount: { imported: 0, updated: 0, ignored: body.dataValues.length, deleted: 0 },
            conflicts: [{ object: body.dataSet, value: 'Data set not found or not accessible', errorCode: 'E7600' }] } });
      }
      if (state.strict) {
        // 2.43: the whole import against its data set first; one value that breaks a rule refuses every value.
        const all = body.dataValues.map((_, i) => i);
        const refuse = (errorCode, value, args) => json(res, 409, { httpStatus: 'Conflict', httpStatusCode: 409, status: 'ERROR',
          message: 'An error occurred, please check import summary.',
          response: { status: 'ERROR', importOptions: { dryRun, importStrategy: strategy }, importCount: { imported: 0, updated: 0, ignored: 0, deleted: 0 },
            conflicts: [{ objects: { args }, value, errorCode, indexes: all }], rejectedIndexes: all, dataSetComplete: 'false', responseType: 'ImportSummary' } });
        const vals = body.dataValues.filter((v) => v && typeof v === 'object');
        const uniq = (xs) => [...new Set(xs)];
        let ds = body.dataSet != null ? dataSets.find((d) => d.id === body.dataSet) : null;
        if (!ds && vals.length) {
          const found = dataSets.filter((d) => vals.every((v) => inSet(d.id, v.dataElement)));
          const touched = uniq(vals.flatMap((v) => dataSets.filter((d) => inSet(d.id, v.dataElement)).map((d) => d.id)));
          if (found.length === 1) ds = found[0];
          else if (touched.length) return refuse('E8002', `Data set detection failed, found multiple sets: \`[${touched.join(', ')}]\``, `[${touched.join(', ')}]`);
        }
        if (ds) {
          const list = (ids) => `[${ids.join(', ')}]`;
          const outside = uniq(vals.map((v) => v.dataElement).filter((id) => !inSet(ds.id, id)));
          if (outside.length) return refuse('E8020', `Data set ${ds.id} not usable with data element(s): \`${list(outside)}\``, `${ds.id}-${list(outside)}`);
          const units = uniq(vals.map((v) => v.orgUnit).filter((id) => !assigned(ds.id, id)));
          if (units.length) return refuse('E8022', `Data set ${ds.id} not usable with org unit(s): \`${list(units)}\``, `${ds.id}-${list(units)}`);
          const options = ds.categoryCombo && ds.categoryCombo.id !== defaultCombo.id ? ds.categoryCombo.categoryOptionCombos.map((c) => c.id) : [DEFAULT_COC];
          const aocs = uniq(vals.map((v) => v.attributeOptionCombo || body.attributeOptionCombo || DEFAULT_COC).filter((id) => !options.includes(id)));
          if (aocs.length) return refuse('E8023', `Data set ${ds.id} not usable with attribute option combo(s): \`${list(aocs)}\``, `${ds.id}-${list(aocs)}`);
          for (const v of vals) {
            const el = dataElements.find((e) => e.id === v.dataElement);
            if (el && v.categoryOptionCombo && !el.categoryCombo.categoryOptionCombos.some((c) => c.id === v.categoryOptionCombo)) {
              return refuse('E8024', `Data set ${ds.id} + data element ${el.id} not usable with category option combo(s): \`[${v.categoryOptionCombo}]\``, `${ds.id}-${el.id}-[${v.categoryOptionCombo}]`);
            }
          }
        }
      }
      const count = { imported: 0, updated: 0, ignored: 0, deleted: 0 };
      const conflicts = [];
      const rejectedIndexes = [];
      const conflict = (i, object, value, errorCode) => {
        count.ignored += 1;
        rejectedIndexes.push(i);
        // 2.43 names no `object`; its `objects.args` and its message carry what was refused.
        conflicts.push(state.strict ? { objects: { args: `${i}-${object}` }, value: `Value #${i} ${value}`, errorCode: errorCode === 'E7619' ? 'E8122' : errorCode, indexes: [i] }
          : { object, objects: { dataElement: object }, value, errorCode, indexes: [i] });
      };
      const pending = [];
      body.dataValues.forEach((v, i) => {
        const allowed = new Set(['dataElement', 'period', 'orgUnit', 'categoryOptionCombo', 'attributeOptionCombo', 'value', 'comment']);
        if (!v || typeof v !== 'object' || Object.keys(v).some((k) => !allowed.has(k))) return conflict(i, String(i), 'Not a data value', 'E7600');
        if (!UID.test(v.dataElement || '')) return conflict(i, String(v.dataElement), 'Data element not a UID', 'E7610');
        const el = dataElements.find((e) => e.id === v.dataElement && e.domainType === 'AGGREGATE');
        if (!el) return conflict(i, v.dataElement, 'Data element not found or not accessible', 'E7610');
        if (!/^\d{6}$/.test(v.period || '')) return conflict(i, String(v.period), 'Period not valid', 'E7611');
        if (!orgUnits.some((o) => o.id === v.orgUnit)) return conflict(i, String(v.orgUnit), 'Organisation unit not found or not accessible', 'E7612');
        if (typeof v.value !== 'string' || !Number.isFinite(Number(v.value))) return conflict(i, v.dataElement, 'Value is not a number given as text', 'E7619');
        const coc = v.categoryOptionCombo || null;
        if (coc && !el.categoryCombo.categoryOptionCombos.some((c) => c.id === coc)) return conflict(i, coc, 'Category option combo not part of the data element\'s combo', 'E7617');
        if (!coc && el.categoryCombo.id !== defaultCombo.id) return conflict(i, v.dataElement, 'Category option combo is required for a disaggregated data element', 'E7617');
        if (state.lockedElements.has(el.id)) return conflict(i, el.id, `Period: \`${v.period}\` is locked for data set: \`DsMonthly01\``, 'E7641');
        if (el.valueType === 'INTEGER_ZERO_OR_POSITIVE' && !(Number.isInteger(Number(v.value)) && Number(v.value) >= 0)) return conflict(i, el.id, 'Value must be a zero or positive integer', 'E7619');
        const key = [v.dataElement, v.period, v.orgUnit, coc || DEFAULT_COC, v.attributeOptionCombo || DEFAULT_COC].join('|');
        const had = state.stored.get(key);
        if (had === undefined) count.imported += 1;
        else if (had === v.value) count.ignored += 1;
        else count.updated += 1;
        pending.push([key, v.value]);
      });
      if (!dryRun) for (const [k, val] of pending) state.stored.set(k, val);
      const status = conflicts.length ? (pending.length ? 'WARNING' : 'ERROR') : 'SUCCESS';
      const summary = { responseType: 'ImportSummary', status, importOptions: { dryRun, importStrategy: strategy },
        description: conflicts.length ? 'Import process completed with conflicts' : 'Import process completed successfully',
        importCount: count, conflicts, dataSetComplete: 'false' };
      if (state.legacy) return json(res, 200, summary);
      summary.rejectedIndexes = rejectedIndexes;
      // 2.43 answers a value refused alone with 200 and WARNING; 2.41 and 2.42 with 409.
      const code = conflicts.length && !(state.strict && pending.length) ? 409 : 200;
      return json(res, code, { httpStatus: code === 200 ? 'OK' : 'Conflict', httpStatusCode: code,
        status: conflicts.length ? (pending.length ? 'WARNING' : 'ERROR') : 'OK',
        message: conflicts.length ? 'One more conflicts encountered, please check import summary.' : 'Import was successful.',
        response: summary });
    }
    return json(res, 404, { httpStatus: 'Not Found', httpStatusCode: 404, status: 'ERROR', message: 'Not found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { base: `http://127.0.0.1:${port}`, port, state, token, username, password,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}
