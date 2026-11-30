// The examples in examples/ run as the README shows them, and the JavaScript and Python round trips
// print the same results.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const python = () => process.env.PYTHON || (existsSync(join(ROOT, '.venv', 'bin', 'python')) ? join(ROOT, '.venv', 'bin', 'python') : 'python3');

function run(cmd, args) {
  const env = { ...process.env, TZ: 'Africa/Harare' };
  delete env.PHILA_DHIS2_URL; // the DHIS2 example runs against the stand-in here
  const res = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', env, timeout: 60000 });
  assert.equal(res.status, 0, `${cmd} ${args.join(' ')} failed:\n${res.stderr}`);
  return res.stdout;
}

test('the FHIR round trip gives the same results in JavaScript and Python', () => {
  const js = run(process.execPath, ['examples/fhir-roundtrip.mjs']);
  const py = run(python(), ['examples/fhir_roundtrip.py']);
  assert.match(js, /Exported 6 records as \d+ resources/);
  assert.match(js, /Sent again: 0 ready to write, 6 found already held\./);
  assert.match(js, /Declined consent: Patient [0-9a-f-]+ carries 0 identifying fields\./);
  // Every line the Python example prints, the JavaScript one prints too, word for word.
  const jsLines = new Set(js.split('\n'));
  for (const line of py.split('\n').filter(Boolean)) assert.ok(jsLines.has(line), `Python printed "${line}", JavaScript did not`);
});

test('the DHIS2 example reads metadata, makes a dry run and imports against the stand-in', () => {
  const out = run(process.execPath, ['examples/dhis2-push.mjs']);
  assert.match(out, /Connected to Stand-in DHIS2 2\.41\.2/);
  assert.match(out, /Dry run: SUCCESS, 5 would be imported, 0 updated, 0 conflicts\./);
  assert.match(out, /Import: {2}SUCCESS, 5 imported, 0 updated, 0 ignored\./);
});
