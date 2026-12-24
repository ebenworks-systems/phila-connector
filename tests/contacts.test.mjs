// The addresses this repository prints are Phila's own, on philahealth.africa.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
// .claude/ holds working rules for the maintainers, not text for users.
const skip = (file) => file.startsWith('.claude/') || file === 'tests/contacts.test.mjs';

test('no file prints an address on an older domain', () => {
  const found = [];
  for (const file of execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n')) {
    if (!file || skip(file)) continue;
    const text = readFileSync(`${root}/${file}`, 'utf8');
    for (const match of text.matchAll(/[A-Za-z0-9._+-]+@[A-Za-z0-9.-]*ebenworks\.co\b/g)) found.push(`${file}: ${match[0]}`);
  }
  assert.deepEqual(found, []);
});

test('security reports and conduct reports have an address', () => {
  assert.match(readFileSync(`${root}/SECURITY.md`, 'utf8'), /security@philahealth\.africa/);
  assert.match(readFileSync(`${root}/CODE_OF_CONDUCT.md`, 'utf8'), /hello@philahealth\.africa/);
});
