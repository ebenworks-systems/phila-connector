// Read a DHIS2 instance's metadata, map a month's counts to its data elements, and send them:
// a dry run first, then the import with the same payload.
//
//   node examples/dhis2-push.mjs
//       runs against the stand-in DHIS2 in tests/helpers (synthetic metadata, nothing leaves the machine)
//   PHILA_DHIS2_URL=https://dhis2.example.org PHILA_DHIS2_TOKEN=d2pat_... node examples/dhis2-push.mjs
//       reads your instance and makes the dry run only; add --import to write the values
import { createDhis2Client, dhis2FromEnv, payloadHash } from '../index.mjs';
import { startStandIn } from '../tests/helpers/dhis2-standin.mjs';

const real = !!process.env.PHILA_DHIS2_URL;
let client, standIn = null;
if (real) {
  const { status, client: c } = dhis2FromEnv('', process.env);
  if (!c) { console.error(`Not configured: ${status.problem} (variables: ${status.variables})`); process.exit(2); }
  client = c;
} else {
  standIn = await startStandIn();
  client = createDhis2Client({ url: standIn.base, authorization: 'ApiToken ' + standIn.token });
}

try {
  const info = await client.info();
  console.log(`Connected to ${info.systemName} ${info.version} as ${info.username || 'an account without a profile'}.`);

  // Metadata: organisation units, data sets and the aggregate data elements of the monthly data set.
  const all = await client.metadata();
  const dataSet = all.dataSets.find((d) => d.periodType === 'Monthly');
  if (!dataSet) throw new Error('This instance has no monthly data set.');
  const { organisationUnits, dataElements } = await client.metadata({ dataSet: dataSet.id });
  const facility = organisationUnits.filter((u) => u.level === Math.max(...organisationUnits.map((x) => x.level)))[0];
  console.log(`Data set "${dataSet.name}" (${dataElements.length} data elements); facility "${facility.name}".`);

  // A month's counts, keyed by data element code (made up for the example). A data element with a
  // category combination other than "default" takes one value per category option combination.
  const counts = { PHC_CONTACTS: 412, PHC_PEOPLE: 371, PHC_REFERRALS: 23, PHC_SEX: { Female: 251, Male: 161 } };
  // Each value names its period (YYYYMM) and organisation unit; DHIS2 wants values as text.
  const period = '202610', orgUnit = facility.id;
  const dataValues = [];
  for (const el of dataElements) {
    const v = counts[el.code];
    if (v == null) continue;
    if (typeof v === 'number') dataValues.push({ dataElement: el.id, period, orgUnit, value: String(v) });
    else for (const coc of el.categoryOptionCombos) if (v[coc.name] != null) dataValues.push({ dataElement: el.id, period, orgUnit, categoryOptionCombo: coc.id, value: String(v[coc.name]) });
  }
  const payload = { dataSet: dataSet.id, dataValues };

  const dry = await client.sendDataValues(payload, { dryRun: true });
  console.log(`Dry run: ${dry.status}, ${dry.imported} would be imported, ${dry.updated} updated, ${dry.conflictCount} conflicts.`);
  const hash = payloadHash(payload);

  if (!real || process.argv.includes('--import')) {
    // Send exactly what the dry run checked.
    if (payloadHash(payload) !== hash) throw new Error('The payload changed after the dry run.');
    const done = await client.sendDataValues(payload, { dryRun: false });
    console.log(`Import:  ${done.status}, ${done.imported} imported, ${done.updated} updated, ${done.ignored} ignored.`);
  } else {
    console.log('Dry run only. Add --import to write the values.');
  }
} finally {
  if (standIn) await standIn.close();
}
