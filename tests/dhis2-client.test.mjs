/* The DHIS2 Web API client (src/dhis2-client.mjs) against a stand-in DHIS2 (helpers/dhis2-standin.mjs).
 *
 * What has to hold for a district office to trust the link:
 *   · Credentials come from the environment only, are sent only to the configured address, over
 *     HTTPS unless the instance is on the same machine, and never appear in anything it returns.
 *   · Metadata is read page by page with fields= and filter=, so a national instance is read whole.
 *   · A push answers DHIS2's own import summary (imported, updated, ignored, conflicts), whichever
 *     way the DHIS2 version wraps it, and a dry run stores nothing.
 *   · A failure that can pass is tried again with a growing wait; one that cannot is not.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dhis2FromEnv, createDhis2Client, readSummary, payloadHash, Dhis2Error, isDefaultCombo } from '../src/dhis2-client.mjs';
import { startStandIn, DEFAULT_COC, partnerDataSet } from './helpers/dhis2-standin.mjs';
import { freePort } from './helpers/free-port.mjs';

let si;
const noSleep = [];
const sleep = async (ms) => { noSleep.push(ms); };
const client = (extra = {}) => createDhis2Client({ url: si.base, authorization: 'ApiToken ' + si.token, sleep, ...extra });

before(async () => { si = await startStandIn(); });
after(async () => { await si.close(); });

/* ── where the credentials come from, and where they may go ───────────── */

test('the link is configured from the environment only, and its status never carries a secret', () => {
  const none = dhis2FromEnv('default', {});
  assert.equal(none.client, null);
  assert.equal(none.status.configured, false);
  assert.match(none.status.problem, /No DHIS2 address/);

  const env = { PHILA_DHIS2_URL: 'https://dhis2.example.org/dhis/api/', PHILA_DHIS2_TOKEN: 'd2pat_SECRET_VALUE_123' };
  const ok = dhis2FromEnv('default', env);
  assert.equal(ok.status.configured, true);
  assert.equal(ok.status.url, 'https://dhis2.example.org/dhis', 'the context path stays; /api and the slash go');
  assert.equal(ok.status.auth, 'token');
  assert.ok(ok.client);
  assert.ok(!JSON.stringify(ok.status).includes('SECRET'), 'the status is safe to show');
  assert.ok(!JSON.stringify(ok.client).includes('SECRET'), 'the client object holds no readable secret');

  const basic = dhis2FromEnv('default', { PHILA_DHIS2_URL: 'https://d.example.org', PHILA_DHIS2_USERNAME: 'u', PHILA_DHIS2_PASSWORD: 'p' });
  assert.equal(basic.status.auth, 'basic');
  const noCreds = dhis2FromEnv('default', { PHILA_DHIS2_URL: 'https://d.example.org', PHILA_DHIS2_USERNAME: 'u' });
  assert.equal(noCreds.client, null, 'a user name without a password is not a credential');
  assert.match(noCreds.status.problem, /No DHIS2 credentials/);
});

test('a password is never sent in the clear, nor to an address that carries one', () => {
  const plain = dhis2FromEnv('default', { PHILA_DHIS2_URL: 'http://dhis2.example.org', PHILA_DHIS2_TOKEN: 't' });
  assert.equal(plain.client, null);
  assert.match(plain.status.problem, /https/);
  for (const host of ['http://localhost:8080', 'http://127.0.0.1:8080', 'http://[::1]:8080']) {
    assert.ok(dhis2FromEnv('default', { PHILA_DHIS2_URL: host, PHILA_DHIS2_TOKEN: 't' }).client, `${host} is this machine`);
  }
  assert.ok(dhis2FromEnv('default', { PHILA_DHIS2_URL: 'http://dhis2.lan', PHILA_DHIS2_TOKEN: 't', PHILA_DHIS2_ALLOW_HTTP: '1' }).client,
    'an office LAN can allow plain HTTP explicitly');
  const userinfo = dhis2FromEnv('default', { PHILA_DHIS2_URL: 'https://admin:district@dhis2.example.org', PHILA_DHIS2_TOKEN: 't' });
  assert.equal(userinfo.client, null);
  assert.ok(!JSON.stringify(userinfo.status).includes('district'), 'the refused address is not echoed with its password');
  assert.equal(dhis2FromEnv('default', { PHILA_DHIS2_URL: 'not an address', PHILA_DHIS2_TOKEN: 't' }).client, null);
});

test('a tenant with its own instance uses only its own credentials', () => {
  const env = {
    PHILA_DHIS2_URL: 'https://national.example.org', PHILA_DHIS2_TOKEN: 'national',
    'PHILA_DHIS2_URL__EAST_DISTRICT': 'https://east.example.org',
  };
  const east = dhis2FromEnv('east-district', env);
  assert.equal(east.status.scope, 'tenant');
  assert.equal(east.client, null, 'the national token is never sent to the tenant\'s address');
  assert.match(east.status.variables, /PHILA_DHIS2_TOKEN__EAST_DISTRICT/);
  const withOwn = dhis2FromEnv('east-district', { ...env, 'PHILA_DHIS2_TOKEN__EAST_DISTRICT': 'east' });
  assert.equal(withOwn.status.url, 'https://east.example.org');
  assert.equal(dhis2FromEnv('west', env).status.url, 'https://national.example.org', 'any other tenant uses the server\'s instance');
});

/* ── reading the instance ────────────────────────────────────────────── */

test('it signs in with a personal access token or basic authentication', async () => {
  si.state.requests.length = 0;
  const info = await client().info();
  assert.equal(info.version, '2.41.2');
  assert.equal(info.username, 'phila.district');
  assert.ok(si.state.requests.every((r) => r.auth === 'token'), 'Authorization: ApiToken <token>');
  const basic = createDhis2Client({ url: si.base, authorization: 'Basic ' + Buffer.from(si.username + ':' + si.password).toString('base64'), sleep });
  assert.equal((await basic.info()).systemName, 'Stand-in DHIS2');
  assert.equal(si.state.requests.at(-1).auth, 'basic');
});

test('a refused credential is a plain error that does not repeat the credential', async () => {
  const bad = createDhis2Client({ url: si.base, authorization: 'ApiToken d2pat_WRONG_TOKEN', sleep });
  await assert.rejects(bad.info(), (e) => e instanceof Dhis2Error && e.status === 401 && !e.retryable
    && /refused the credentials/.test(e.message) && !e.message.includes('WRONG'));
});

test('metadata is read page by page with fields and filters', async () => {
  si.state.requests.length = 0;
  const small = client({ pageSize: 2 });
  const meta = await small.metadata({ rootOrgUnit: 'DistRictA01' });
  assert.deepEqual(meta.organisationUnits.map((u) => u.id).sort(),
    ['DistRictA01', 'OuDelHosp01', 'OuGugClin02', 'OuKhaClin03', 'OuMfuClin01', 'OuNyaOutr07'], 'only the district\'s tree');
  const ouCalls = si.state.requests.filter((r) => r.path === '/api/organisationUnits');
  assert.equal(ouCalls.length, 3, 'six units at two a page is three pages');
  assert.deepEqual(ouCalls.map((r) => r.query.page), ['1', '2', '3']);
  assert.ok(ouCalls.every((r) => r.query.fields === 'id,name,code,level,path' && r.filters.includes('path:like:DistRictA01')));
  assert.ok(!meta.dataElements.some((e) => e.id === 'DeTracker01'), 'aggregate data elements only');
  const sexes = meta.dataElements.find((e) => e.id === 'DeBySex0001');
  assert.deepEqual(sexes.categoryOptionCombos.map((c) => c.name), ['Female', 'Male'], 'with their category option combos');
  assert.deepEqual(meta.dataSets.find((d) => d.id === 'DsMonthly01').elements.length, 6);

  const set = await client().metadata({ dataSet: 'DsMonthly01' });
  assert.ok(!set.dataElements.some((e) => e.id === 'DeOutside01'), 'a chosen data set narrows the elements');
  assert.equal(set.organisationUnits.length, 10, 'no top unit, the whole tree');
});

/* ── pushing a month ─────────────────────────────────────────────────── */

const payload = (value = '40', extra = []) => ({
  dataSet: 'DsMonthly01',
  dataValues: [
    { dataElement: 'DeContacts1', period: '202608', orgUnit: 'OuKhaClin03', value },
    { dataElement: 'DeBySex0001', categoryOptionCombo: 'CocFemale01', period: '202608', orgUnit: 'OuKhaClin03', value: '12' },
    ...extra,
  ],
});

test('a dry run answers the import summary and stores nothing; the import stores', async () => {
  si.state.stored.clear();
  const dry = await client().sendDataValues(payload(), { dryRun: true });
  assert.deepEqual([dry.status, dry.imported, dry.updated, dry.ignored, dry.conflictCount, dry.dryRun], ['SUCCESS', 2, 0, 0, 0, true]);
  assert.equal(si.state.stored.size, 0, 'a dry run stores nothing');
  assert.equal(si.state.received.at(-1).dryRun, true);
  assert.equal(si.state.requests.at(-1).query.importStrategy, 'CREATE_AND_UPDATE');
  const real = await client().sendDataValues(payload(), { dryRun: false });
  assert.deepEqual([real.status, real.imported], ['SUCCESS', 2]);
  assert.equal(si.state.stored.size, 2);
  const again = await client().sendDataValues(payload(), { dryRun: false });
  assert.deepEqual([again.imported, again.updated, again.ignored], [0, 0, 2], 'the same figures again change nothing');
  const changed = await client().sendDataValues(payload('44'), { dryRun: false });
  assert.deepEqual([changed.imported, changed.updated, changed.ignored], [0, 1, 1]);
});

test('conflicts come back named, with DHIS2\'s 409, and the rest is imported', async () => {
  si.state.stored.clear();
  const out = await client().sendDataValues(payload('40', [
    { dataElement: 'DeLockedEl1', period: '202608', orgUnit: 'OuKhaClin03', value: '3' },
    { dataElement: 'DeContacts1', period: '202608', orgUnit: 'OuMfuClin01', value: '-2' },
  ]), { dryRun: false });
  assert.equal(out.httpStatus, 409);
  assert.equal(out.status, 'WARNING');
  assert.deepEqual([out.imported, out.ignored, out.conflictCount], [2, 2, 2]);
  assert.deepEqual(out.conflicts.map((c) => c.errorCode), ['E7641', 'E7619']);
  assert.match(out.conflicts[0].value, /locked/);
  assert.deepEqual(out.conflicts[0].indexes, [2]);
});

test('the summary is read whether DHIS2 wraps it (2.38 and later) or not (earlier)', async () => {
  const wrapped = readSummary({ httpStatus: 'OK', status: 'OK', response: { responseType: 'ImportSummary', status: 'SUCCESS',
    importCount: { imported: 3, updated: 1, ignored: 0, deleted: 0 }, conflicts: [] } });
  assert.deepEqual([wrapped.status, wrapped.imported, wrapped.updated], ['SUCCESS', 3, 1]);
  const bare = readSummary({ status: 'WARNING', importCount: { imported: 1, updated: 0, ignored: 1, deleted: 0 },
    conflicts: [{ object: 'x', value: 'y' }] });
  assert.deepEqual([bare.status, bare.imported, bare.conflictCount], ['WARNING', 1, 1]);
  assert.equal(readSummary({ message: 'not a summary' }), null);
  assert.equal(readSummary(null), null);
  const legacy = await startStandIn({ legacy: true });
  try {
    const c = createDhis2Client({ url: legacy.base, authorization: 'ApiToken ' + legacy.token, sleep });
    const out = await c.sendDataValues(payload(), { dryRun: true });
    assert.deepEqual([out.status, out.imported, out.httpStatus], ['SUCCESS', 2, 200]);
  } finally { await legacy.close(); }
});

test('a payload hash is stable for the same payload and differs for another', () => {
  assert.equal(payloadHash(payload()), payloadHash(payload()));
  assert.notEqual(payloadHash(payload()), payloadHash(payload('41')));
});

/* ── failures ─────────────────────────────────────────────────────────── */

test('an unavailable DHIS2 is tried again with a growing wait, then succeeds', async () => {
  si.state.stored.clear();
  noSleep.length = 0;
  si.state.failNext = 2; si.state.failStatus = 503;
  const before = si.state.requests.length;
  const out = await client({ baseDelayMs: 100 }).sendDataValues(payload(), { dryRun: false });
  assert.equal(out.imported, 2);
  assert.equal(si.state.requests.length - before, 3, 'two refusals and the import');
  assert.deepEqual(noSleep, [0, 0], 'DHIS2 said Retry-After: 0, and the client waited what it asked');
});

test('without Retry-After the wait doubles, and a failure that persists is retryable when it gives up', async () => {
  noSleep.length = 0;
  const flaky = createDhis2Client({ url: si.base, authorization: 'ApiToken ' + si.token, sleep, retries: 3, baseDelayMs: 100,
    fetchImpl: async () => new Response('busy', { status: 502 }) });
  await assert.rejects(flaky.sendDataValues(payload(), { dryRun: true }), (e) => e instanceof Dhis2Error && e.retryable && e.status === 502);
  assert.equal(noSleep.length, 3);
  assert.ok(noSleep[0] >= 100 && noSleep[0] < 151 && noSleep[1] >= 200 && noSleep[1] < 251 && noSleep[2] >= 400 && noSleep[2] < 451, `backoff ${noSleep}`);
});

test('a refusal that will not pass is not tried again', async () => {
  si.state.failNext = 1; si.state.failStatus = 500;
  const before = si.state.requests.length;
  await assert.rejects(client().sendDataValues(payload(), { dryRun: true }), (e) => e instanceof Dhis2Error && e.status === 500);
  assert.equal(si.state.requests.length - before, 1);
});

test('a redirect is refused, so the Authorization header goes nowhere else', async () => {
  si.state.redirectAll = true;
  try {
    await assert.rejects(client().info(), (e) => e instanceof Dhis2Error && e.status === 302 && /redirect/.test(e.message));
  } finally { si.state.redirectAll = false; }
});

test('an address with nothing listening, and an instance that never answers, are retryable errors', async () => {
  const port = await freePort();
  const dead = createDhis2Client({ url: `http://127.0.0.1:${port}`, authorization: 'ApiToken d2pat_SECRET', sleep, retries: 1 });
  await assert.rejects(dead.info(), (e) => e instanceof Dhis2Error && e.retryable && /could not be reached/.test(e.message) && !e.message.includes('SECRET'));
  si.state.delayMs = 400; si.state.delayPaths = ['/api/system/info'];
  try {
    const slow = client({ timeoutMs: 100, retries: 0 });
    await assert.rejects(slow.info(), (e) => e instanceof Dhis2Error && e.retryable && /did not answer within/.test(e.message));
  } finally { si.state.delayMs = 0; si.state.delayPaths = []; }
});

test('a payload with the wrong shape is refused by the stand-in, so these tests can fail', async () => {
  // The instrument check: without it a stand-in that accepted anything would pass every test above.
  const c = client();
  await assert.rejects(c.sendDataValues({ values: [] }, { dryRun: true }), (e) => e instanceof Dhis2Error && e.status === 400);
  const out = await c.sendDataValues({ dataValues: [{ dataElement: 'DeContacts1', period: '2026-08', orgUnit: 'OuKhaClin03', value: '4' },
    { dataElement: 'DeBySex0001', period: '202608', orgUnit: 'OuKhaClin03', value: '4' },
    { dataElement: 'DeContacts1', period: '202608', orgUnit: 'OuKhaClin03', value: 4 }] }, { dryRun: true });
  assert.deepEqual(out.conflicts.map((x) => x.errorCode), ['E7611', 'E7617', 'E7619'],
    'a dashed period, a missing option combo on a disaggregated element, and a number not sent as text');
  assert.equal(DEFAULT_COC.length, 11);
});

/* ── what a real DHIS2 answered (the public demo, 1 Dec 2026) ─────────── */

const REAL = JSON.parse(readFileSync(new URL('./fixtures/dhis2-real-answers.json', import.meta.url), 'utf8')).answers;

test('the import summaries real DHIS2 2.41 and 2.43 sent are read as they were sent', () => {
  const two = readSummary(REAL.v2_41_two_conflicts.body);
  assert.deepEqual([REAL.v2_41_two_conflicts.httpStatus, two.status, two.imported, two.updated, two.ignored, two.conflictCount, two.rejected],
    [409, 'WARNING', 6, 1, 2, 2, 2]);
  assert.deepEqual(two.conflicts.map((c) => [c.errorCode, c.indexes]), [['E7612', [6]], ['E7641', [7]]]);
  assert.equal(two.conflicts[0].object, 'FxUid000001', '2.41 names the refused object');

  const one43 = readSummary(REAL.v2_43_one_value_refused.body);
  assert.deepEqual([REAL.v2_43_one_value_refused.httpStatus, one43.status, one43.updated, one43.ignored, one43.rejected], [200, 'WARNING', 1, 1, 1],
    '2.43 refuses a value of the wrong type alone, and answers 200');
  assert.equal(one43.conflicts[0].errorCode, 'E8122');

  // 2.43 refusing a whole import: every count is 0, so only rejectedIndexes says how many values went nowhere.
  for (const [name, code, values] of [['v2_43_unassigned_unit_refuses_all', 'E8022', 3], ['v2_43_element_outside_set_refuses_all', 'E8020', 10],
    ['v2_43_attribute_option_missing', 'E8023', 1]]) {
    const s = readSummary(REAL[name].body);
    assert.deepEqual([REAL[name].httpStatus, s.status, s.imported, s.updated, s.ignored, s.conflictCount, s.rejected], [409, 'ERROR', 0, 0, 0, 1, values], name);
    assert.equal(s.conflicts[0].errorCode, code, name);
    assert.equal(s.conflicts[0].indexes.length, values, `${name}: the one conflict lists every value`);
    assert.equal(s.conflicts[0].indexCount, values, `${name}: the count of indexes says it covers every value`);
    assert.equal(s.conflicts[0].object, '', `${name}: 2.43 sends no object`);
    assert.match(s.conflicts[0].value, /not usable with/, name);
  }
  const fine = readSummary(REAL.v2_43_success.body);
  assert.deepEqual([fine.status, fine.conflictCount, fine.rejected], ['SUCCESS', 0, 0]);
  // 2.41 and 2.42 take a value for a unit its data set is not assigned to.
  assert.deepEqual([readSummary(REAL.v2_41_unassigned_unit_taken.body).status, readSummary(REAL.v2_41_unassigned_unit_taken.body).imported], ['SUCCESS', 3]);
  assert.equal(readSummary({ status: 'SUCCESS', importCount: { imported: 1 } }).rejected, null, 'a version without rejectedIndexes says nothing');
  // A conflict keeps its first 50 indexes, and counts them all, so a whole refusal of a big return is still known.
  const big = readSummary({ status: 'ERROR', importCount: {}, conflicts: [{ value: 'x', errorCode: 'E8022', indexes: [...Array(120).keys()] }] });
  assert.deepEqual([big.conflicts[0].indexes.length, big.conflicts[0].indexCount], [50, 120]);
});

test('a real pager is followed to its last page', async () => {
  const pager = REAL.v2_41_pager.body.pager;
  assert.ok(Number.isFinite(pager.pageCount) && pager.pageCount > 1, 'real DHIS2 sends pageCount without being asked (2.41, 2.42, 2.43)');
  // Three pages shaped like the real one; the client reads all three and stops.
  const pages = [1, 2, 3].map((page) => ({ ...REAL.v2_41_pager.body, pager: { ...pager, page, pageCount: 3 },
    organisationUnits: REAL.v2_41_pager.body.organisationUnits.map((u) => ({ ...u, id: u.id.slice(0, 10) + page })) }));
  const seen = [];
  const c = createDhis2Client({ url: 'https://dhis2.example.org', authorization: 'ApiToken x', sleep, fetchImpl: async (u) => {
    const url = new URL(u); seen.push(url.pathname + ':' + url.searchParams.get('page'));
    const body = url.pathname.endsWith('/organisationUnits') ? pages[Number(url.searchParams.get('page')) - 1] : { pager: { page: 1, pageCount: 1 }, dataSets: [], dataElements: [] };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  } });
  const meta = await c.metadata();
  assert.equal(meta.organisationUnits.length, 6);
  assert.deepEqual(seen.filter((s) => s.startsWith('/api/organisationUnits')), ['/api/organisationUnits:1', '/api/organisationUnits:2', '/api/organisationUnits:3']);
});

test('a chosen data set comes with the units assigned to it and the options of its attribute combo', async () => {
  const partner = await startStandIn({ extend: { dataSets: [partnerDataSet] } });
  try {
    const c = createDhis2Client({ url: partner.base, authorization: 'ApiToken ' + partner.token, sleep });
    const m = await c.metadata({ rootOrgUnit: 'DistRictA01', dataSet: 'DsMonthly01' });
    const set = m.dataSets.find((d) => d.id === 'DsMonthly01');
    assert.deepEqual(set.organisationUnits.sort(), ['OuDelHosp01', 'OuGugClin02', 'OuKhaClin03', 'OuMfuClin01'],
      'assigned and under the top unit: not the outreach team, not the other district\'s clinic');
    assert.deepEqual(set.attributeOptionCombos, [], 'the default attribute combo has nothing to choose');
    assert.ok(isDefaultCombo(set.categoryCombo));
    assert.ok(m.dataSets.filter((d) => d.id !== 'DsMonthly01').every((d) => !('organisationUnits' in d) && !('attributeOptionCombos' in d)),
      'only the chosen set: unknown stays apart from none');
    const assignCall = partner.state.requests.find((r) => r.path === '/api/organisationUnits' && r.filters.includes('dataSets.id:eq:DsMonthly01'));
    assert.ok(assignCall && assignCall.filters.includes('path:like:DistRictA01') && assignCall.query.fields === 'id');

    const p = await c.metadata({ dataSet: 'DsPartner01' });
    const ps = p.dataSets.find((d) => d.id === 'DsPartner01');
    assert.deepEqual(ps.categoryCombo, { id: 'CcPartner01', name: 'Implementing partner' });
    assert.deepEqual(ps.attributeOptionCombos.map((o) => o.name), ['Partner A', 'Partner B']);
    assert.deepEqual(ps.organisationUnits.sort(), ['OuKhaClin03', 'OuMfuClin01']);
    assert.ok(partner.state.requests.some((r) => r.path === '/api/categoryOptionCombos' && r.filters.includes('categoryCombo.id:eq:CcPartner01')));

    const none = await c.metadata();
    assert.ok(none.dataSets.every((d) => !('organisationUnits' in d)), 'no data set chosen, no assignment read');
  } finally { await partner.close(); }
});

test('the strict stand-in answers a whole-import refusal the way real 2.43 did', async () => {
  const strict = await startStandIn({ strict: true, extend: { dataSets: [partnerDataSet] } });
  try {
    const c = createDhis2Client({ url: strict.base, authorization: 'ApiToken ' + strict.token, sleep });
    const real = readSummary(REAL.v2_43_unassigned_unit_refuses_all.body);
    const v = (orgUnit, value) => ({ dataElement: 'DeContacts1', period: '202608', orgUnit, value });
    const out = await c.sendDataValues({ dataSet: 'DsMonthly01', dataValues: [v('OuKhaClin03', '3'), v('OuMfuClin01', '4'), v('OuNyaOutr07', '5')] }, { dryRun: true });
    for (const k of ['status', 'imported', 'updated', 'ignored', 'conflictCount', 'rejected']) assert.equal(out[k], real[k], k);
    assert.equal(out.httpStatus, REAL.v2_43_unassigned_unit_refuses_all.httpStatus);
    assert.equal(out.conflicts[0].errorCode, 'E8022');
    assert.deepEqual(out.conflicts[0].indexes, [0, 1, 2]);
    assert.equal(out.conflicts[0].object, '');
    assert.match(out.conflicts[0].value, /not usable with org unit\(s\): `\[OuNyaOutr07\]`/);
    // The same import without the unassigned unit goes in.
    const ok = await c.sendDataValues({ dataSet: 'DsMonthly01', dataValues: [v('OuKhaClin03', '3'), v('OuMfuClin01', '4')] }, { dryRun: true });
    assert.deepEqual([ok.status, ok.imported, ok.rejected], ['SUCCESS', 2, 0]);
    // An attribute combo with no option chosen, then with one.
    const noAoc = await c.sendDataValues({ dataSet: 'DsPartner01', dataValues: [v('OuKhaClin03', '3')] }, { dryRun: true });
    assert.deepEqual([noAoc.status, noAoc.conflicts[0].errorCode, noAoc.rejected], ['ERROR', 'E8023', 1]);
    const withAoc = await c.sendDataValues({ dataSet: 'DsPartner01', dataValues: [{ ...v('OuKhaClin03', '3'), attributeOptionCombo: 'AocPartnrA1' }] }, { dryRun: true });
    assert.equal(withAoc.status, 'SUCCESS');
    // A value of the wrong type alone: 200, WARNING, the rest in.
    const one = await c.sendDataValues({ dataSet: 'DsMonthly01', dataValues: [v('OuKhaClin03', '3'), v('OuMfuClin01', '4.5')] }, { dryRun: true });
    assert.deepEqual([one.httpStatus, one.status, one.imported, one.rejected, one.conflicts[0].errorCode], [200, 'WARNING', 1, 1, 'E8122']);
  } finally { await strict.close(); }
});
