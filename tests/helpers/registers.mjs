// A register provider for the importer tests (opts.programmes): get(id) and fields(id) over the
// HIV/ART and antenatal registers in tests/fixtures/registers.json. It gives no Health ID functions,
// so the importer uses its own copy of the Health ID check, the way it does for any caller without one.
import { readFileSync } from 'node:fs';

const data = JSON.parse(readFileSync(new URL('../fixtures/registers.json', import.meta.url), 'utf8')).registers;

export const registers = {
  get(id) { return data[id] ? { id, label: data[id].label } : null; },
  fields(id) { return data[id] ? JSON.parse(JSON.stringify(data[id].fields)) : []; },
};

/** Health IDs issued by the register's own code (tests/fixtures/health-ids.json). */
export const healthIds = JSON.parse(readFileSync(new URL('../fixtures/health-ids.json', import.meta.url), 'utf8')).ids;

/** The Health ID check written out again from its definition, to hold the importer's copy to it:
 *  eight characters of a 32-letter alphabet, then a check character, the sum of each letter's index
 *  times (2i + 1), modulo 32. Printed as PHL-XXXX-XXXX-C. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export function checkCharacter(eight) {
  let sum = 0;
  for (let i = 0; i < eight.length; i++) sum += ALPHABET.indexOf(eight[i]) * (2 * i + 1);
  return ALPHABET[sum % 32];
}
export function validHealthId(v) {
  const s = String(v).toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^PHL/, '');
  return s.length === 9 && [...s].every((c) => ALPHABET.includes(c)) && checkCharacter(s.slice(0, 8)) === s[8];
}
