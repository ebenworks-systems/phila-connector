// Checks the DHIS2 client against a DHIS2 instance: system info, a full metadata pull, and a dry run
// of three data values (DHIS2 checks them and stores nothing).
//
//   PHILA_DHIS2_URL=https://dhis2.example.org PHILA_DHIS2_TOKEN=d2pat_... node tools/check-dhis2-instance.mjs
//   optional: DATA_SET=<uid> ORG_UNIT=<uid> PERIOD=202410 (defaults: the first monthly data set,
//   the first organisation unit at the deepest level, last October)
import { dhis2FromEnv } from '../index.mjs';

const { status, client } = dhis2FromEnv('', process.env);
if (!client) { console.error(`Not configured: ${status.problem} (variables: ${status.variables})`); process.exit(2); }
const t0 = Date.now();
const info = await client.info();
console.log(`Instance: ${info.systemName}, DHIS2 ${info.version}, signed in as ${info.username || '(no profile)'}`);
const all = await client.metadata();
console.log(`Metadata: ${all.organisationUnits.length} organisation units, ${all.dataSets.length} data sets, ${all.dataElements.length} aggregate data elements (${Date.now() - t0} ms)`);
const ds = all.dataSets.find((d) => d.id === process.env.DATA_SET) || all.dataSets.find((d) => d.periodType === 'Monthly');
if (!ds) { console.error('No monthly data set on this instance.'); process.exit(1); }
const { dataElements } = await client.metadata({ dataSet: ds.id });
const deepest = Math.max(...all.organisationUnits.map((u) => u.level || 0));
const ou = all.organisationUnits.find((u) => u.id === process.env.ORG_UNIT) || all.organisationUnits.find((u) => u.level === deepest);
const period = process.env.PERIOD || '202410';
const dataValues = dataElements.slice(0, 3).map((el) => ({ dataElement: el.id, period, orgUnit: ou.id,
  ...(el.categoryOptionCombos[0] ? { categoryOptionCombo: el.categoryOptionCombos[0].id } : {}), value: '1' }));
const res = await client.sendDataValues({ dataSet: ds.id, dataValues }, { dryRun: true });
console.log(`Dry run of ${dataValues.length} values for "${ds.name}" at "${ou.name}", ${period}: ${res.status} (HTTP ${res.httpStatus}), ${res.imported} would be imported, ${res.updated} updated, ${res.ignored} ignored, ${res.conflictCount} conflicts`);
for (const c of res.conflicts.slice(0, 5)) console.log(`  conflict ${c.errorCode} ${c.object}: ${c.value}`);
process.exitCode = res.status === 'SUCCESS' || res.status === 'OK' ? 0 : 1;
