/*
 * src/importer.js: a spreadsheet or register in, records out.
 * Run with: node --test tests/importer.test.mjs
 *
 * Every person in these fixtures is made up. No row comes from a real register.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { registers, healthIds, validHealthId } from './helpers/registers.mjs';

const require = createRequire(import.meta.url);
const I = require('../src/importer.js');

const NOW = '2026-11-27T10:00:00+02:00';
const OPTS = { programmes: registers, now: NOW };

/** Read a CSV all the way to a preview, the way the screen does. */
function previewOf(csv, extra = {}) {
  const table = I.parseCsv(csv);
  const mapping = I.suggestMapping(table, OPTS);
  const drafts = I.fromTable(table, mapping, { ...OPTS, ...extra });
  return { table, mapping, drafts, preview: I.previewRecords(drafts, { ...OPTS, ...extra }) };
}
const fieldOf = (mapping, header) => mapping.columns.find((c) => c.header === header)?.field;

/* ------------------------------------------------------------------ *
 * Reading the file
 * ------------------------------------------------------------------ */
test('RFC 4180: quoted commas, doubled quotes and line breaks inside a value', () => {
  const csv = 'Name,Village,Note\r\n"Moyo, Tendai","Ward 3, Nkulumane","She said ""call after 5""\r\nsecond line"\r\nRudo Ncube,Lupane,\r\n';
  const t = I.parseCsv(csv);
  assert.equal(t.delimiter, ',');
  assert.deepEqual(t.headers, ['Name', 'Village', 'Note']);
  assert.equal(t.rows.length, 2);
  assert.deepEqual(t.rows[0], ['Moyo, Tendai', 'Ward 3, Nkulumane', 'She said "call after 5"\nsecond line']);
  assert.deepEqual(t.rows[1], ['Rudo Ncube', 'Lupane', '']);
  assert.deepEqual(t.lines, [2, 4], 'the second record starts on line 4, after the two-line note');
  assert.deepEqual(t.errors, []);
});

test('a byte order mark, blank lines and a missing final newline are all handled', () => {
  const t = I.parseCsv('﻿Name,Sex\n\nAna Sithole,F\n   \nBongani Dube,M');
  assert.deepEqual(t.headers, ['Name', 'Sex'], 'the BOM must not stick to the first header');
  assert.deepEqual(t.rows, [['Ana Sithole', 'F'], ['Bongani Dube', 'M']]);
  assert.deepEqual(t.lines, [3, 5]);
});

test('European Excel: semicolons, decimal commas, and the sep= first line', () => {
  const t = I.parseCsv('Name;Hb;Weight\nAna Sithole;11,2;61,5\nRudo Ncube;9,8;70\n');
  assert.equal(t.delimiter, ';');
  assert.deepEqual(t.rows[0], ['Ana Sithole', '11,2', '61,5']);
  const s = I.parseCsv('sep=;\nName;Village\nAna Sithole;Gwanda\n');
  assert.equal(s.delimiter, ';');
  assert.deepEqual(s.headers, ['Name', 'Village']);
  assert.deepEqual(s.lines, [3], 'line numbers still count the sep= line');
  assert.equal(I.parseCsv('Name\tSex\nAna\tF\n').delimiter, '\t');
});

test('a title row above the header, trailing empty columns and repeated headers', () => {
  const csv = 'ART register — made-up clinic,,,,\nName,Date,Date,,\nAna Sithole,01/02/2026,03/04/2026,,\n';
  const t = I.parseCsv(csv);
  assert.deepEqual(t.headers, ['Name', 'Date', 'Date (2)']);
  assert.deepEqual(t.rows, [['Ana Sithole', '01/02/2026', '03/04/2026']]);
  assert.equal(t.headerLine, 2);
});

test('ragged rows: short rows are padded, extra values are reported', () => {
  const t = I.parseCsv('Name,Sex,Village\nAna Sithole,F\nRudo Ncube,F,Lupane,extra\n');
  assert.deepEqual(t.rows[0], ['Ana Sithole', 'F', '']);
  assert.deepEqual(t.rows[1], ['Rudo Ncube', 'F', 'Lupane']);
  assert.equal(t.warnings.length, 1);
  assert.match(t.warnings[0].msg, /Line 3 has more values/);
});

test('an unclosed quotation mark is an error naming its line', () => {
  const t = I.parseCsv('Name,Note\nAna Sithole,"no end\nRudo Ncube,x\n');
  assert.equal(t.errors.length, 1);
  assert.match(t.errors[0].msg, /line 2/);
  assert.match(I.parseCsv('').errors[0].msg, /no rows/);
  assert.match(I.parseCsv('Name,Sex\n').errors[0].msg, /no records/);
});

/* ------------------------------------------------------------------ *
 * Dates and values as clinics type them
 * ------------------------------------------------------------------ */
test('dates: day first by default, ISO, month names, two-digit years, Excel numbers', () => {
  const d = (v, o) => I.parseDate(v, { now: NOW, ...o });
  assert.equal(d('03/04/2026').iso, '2026-04-03', 'dd/mm/yyyy');
  assert.equal(d('3/4/2026').iso, '2026-04-03');
  assert.equal(d('03-04-2026').iso, '2026-04-03');
  assert.equal(d('03.04.2026').iso, '2026-04-03');
  assert.equal(d('2026-04-03').iso, '2026-04-03', 'yyyy-mm-dd');
  assert.equal(d('2026/4/3').iso, '2026-04-03');
  assert.equal(d('2026-04-03T08:30:00Z').iso, '2026-04-03');
  assert.equal(d('3 Apr 2026').iso, '2026-04-03', 'd MMM yyyy');
  assert.equal(d('3 April 2026').iso, '2026-04-03');
  assert.equal(d('03-Apr-2026').iso, '2026-04-03');
  assert.equal(d('3rd April 2026').iso, '2026-04-03');
  assert.equal(d('Apr 3, 2026').iso, '2026-04-03');
  assert.equal(d('3 Março 2026').iso, '2026-03-03', 'Portuguese');
  assert.equal(d('12 févr. 2026').iso, '2026-02-12', 'French');
  assert.equal(d('20260403').iso, '2026-04-03');
  const yy = d('03/04/89');
  assert.equal(yy.iso, '1989-04-03');
  assert.match(yy.note, /two-digit year read as 1989/);
  assert.equal(d('05/01/27', { future: true }).iso, '2027-01-05', 'a refill may be next year');
  assert.equal(d('05/01/27').iso, '1927-01-05', 'a birth date may not');
  const serial = d('45000');
  assert.equal(serial.iso, '2023-03-15');
  assert.match(serial.note, /spreadsheet date number/);
  assert.equal(d(''), null);
  assert.match(d('31/02/2026').error, /not a real date/);
  assert.match(d('29/02/2025').error, /not a real date/);
  assert.equal(d('29/02/2024').iso, '2024-02-29', 'a leap day is real');
  assert.match(d('next week').error, /not a date/);
});

test('date order: month first only when a value proves it, and per value when it contradicts', () => {
  assert.equal(I.detectDateOrder(['03/04/2026', '11/12/2025']), 'dmy', 'ambiguous stays day first');
  assert.equal(I.detectDateOrder(['03/24/2026', '11/12/2025']), 'mdy');
  assert.equal(I.detectDateOrder(['24/03/2026', '03/24/2026']), 'dmy', 'mixed evidence stays day first');
  assert.equal(I.parseDate('03/04/2026', { order: 'mdy' }).iso, '2026-03-04');
  const flipped = I.parseDate('03/24/2026', { order: 'dmy' });
  assert.equal(flipped.iso, '2026-03-24');
  assert.match(flipped.note, /month\/day\/year/);
});

test('ages, sex and register choices as typed', () => {
  assert.equal(I.parseAge('34'), 34);
  assert.equal(I.parseAge('34 yrs'), 34);
  assert.equal(I.parseAge('2y 6m'), 2.5);
  assert.equal(I.parseAge('18 months'), 1.5);
  assert.equal(I.parseAge('6/12'), 0.5, 'the clinic notation for months');
  assert.equal(I.parseAge('26/52'), 0.5, 'and for weeks');
  assert.equal(I.parseAge('about thirty'), null);
  assert.equal(I.readSex('F'), 'Female');
  assert.equal(I.readSex('woman'), 'Female');
  assert.equal(I.readSex('Masculino'), 'Male');
  assert.equal(I.readSex('?'), '');
  const status = registers.fields('hiv').find((f) => f.id === 'hivStatus').options;
  assert.equal(I.readChoice('pos', status, { Positive: ['pos'] }), 'Positive');
  const regimens = registers.fields('hiv').find((f) => f.id === 'regimen').options;
  assert.equal(I.readChoice('TLD', regimens), 'TLD (TDF/3TC/DTG)', 'first word of the option');
  assert.equal(I.readChoice('tdf/3tc/dtg', regimens), 'TLD (TDF/3TC/DTG)', 'the bracketed drugs');
  assert.equal(I.readChoice('TDF/3TC/EFV', regimens), '', 'an old regimen is not forced into a new one');
});

/* ------------------------------------------------------------------ *
 * Matching columns
 * ------------------------------------------------------------------ */
test('a patient list: headers map to the patient fields, each field once', () => {
  const t = I.parseCsv('First name,Surname,Gender,Date of Birth,Cell,Village,National ID,Folder number,Patient phone,Next appointment\nAna,Sithole,F,03/04/1990,0771000001,Gwanda,63-000001-A-01,F-001,,\n');
  const m = I.suggestMapping(t, OPTS);
  assert.equal(fieldOf(m, 'First name'), 'firstName');
  assert.equal(fieldOf(m, 'Surname'), 'lastName');
  assert.equal(fieldOf(m, 'Gender'), 'sex');
  assert.equal(fieldOf(m, 'Date of Birth'), 'dob');
  assert.equal(fieldOf(m, 'Cell'), 'phone');
  assert.equal(fieldOf(m, 'Patient phone'), '', 'phone is taken by the first column that names it');
  assert.equal(fieldOf(m, 'Village'), 'area');
  assert.equal(fieldOf(m, 'National ID'), 'nationalId');
  assert.equal(fieldOf(m, 'Folder number'), 'sourceId');
  assert.equal(fieldOf(m, 'Next appointment'), '', 'outside an HIV register this is not an ART refill');
  assert.deepEqual(m.registers, []);
});

test('an HIV/ART register: register words count once the header shows it is one', () => {
  const t = I.parseCsv('ART No,Client name,Sex,ART start date,Regimen,VL,VL date,TCA\nA-01,Ana Sithole,F,12/01/2024,TLD,<50,05/03/2026,02/12/2026\n');
  const m = I.suggestMapping(t, OPTS);
  assert.equal(fieldOf(m, 'ART No'), 'sourceId');
  assert.equal(fieldOf(m, 'Client name'), 'name');
  assert.equal(fieldOf(m, 'ART start date'), 'hiv.artStart');
  assert.equal(fieldOf(m, 'Regimen'), 'hiv.regimen');
  assert.equal(fieldOf(m, 'VL'), 'hiv.lastVl');
  assert.equal(fieldOf(m, 'VL date'), 'hiv.lastVlDate');
  assert.equal(fieldOf(m, 'TCA'), 'hiv.nextRefill', '"to come again" is the next refill in an ART register');
  assert.deepEqual(m.registers, ['hiv']);
  assert.equal(m.dateOrder[3], 'dmy');
});

test('an antenatal register: LMP, EDD, gravida and para', () => {
  const t = I.parseCsv('ANC No,Name,Age,LMP,EDD,G,P,Hb,HIV test,RPR\nN-1,Rudo Ncube,24,,15/03/2027,2,1,"10,8",Neg,NR\n');
  const m = I.suggestMapping(t, OPTS);
  assert.equal(fieldOf(m, 'LMP'), 'anc.lmp');
  assert.equal(fieldOf(m, 'EDD'), 'anc.edd');
  assert.equal(fieldOf(m, 'G'), 'anc.gravida');
  assert.equal(fieldOf(m, 'P'), 'anc.para');
  assert.equal(fieldOf(m, 'Hb'), 'anc.hb');
  assert.equal(fieldOf(m, 'HIV test'), 'anc.hivTest');
  assert.equal(fieldOf(m, 'RPR'), 'anc.syphilisTest');
  assert.deepEqual(m.registers, ['anc']);
});

test('a column of Health IDs is recognised by its values', () => {
  const ids = [healthIds[1], healthIds[2]];
  const t = I.parseCsv(`Name,Ref\nAna Sithole,${ids[0]}\nRudo Ncube,${ids[1]}\n`);
  assert.equal(fieldOf(I.suggestMapping(t, OPTS), 'Ref'), 'patientId');
});

test('every column of the blank template maps back to a field', () => {
  for (const reg of [undefined, 'hiv', 'anc']) {
    const t = I.parseCsv(I.templateCsv(reg) + 'x\n');
    const m = I.suggestMapping(t, OPTS);
    const blank = m.columns.filter((c) => !c.field).map((c) => c.header);
    assert.deepEqual(blank, [], `template ${reg || 'patient list'} has unmatched columns`);
  }
});

/* ------------------------------------------------------------------ *
 * Reading rows
 * ------------------------------------------------------------------ */
test('rows read into drafts: values, warnings and errors per row', () => {
  const csv = [
    'Name,Sex,DOB,Age,Phone,Health ID,Village,Consent,Date',
    'Ana Sithole,F,03/04/1990,36,0771000001,PHL-0000-0000-X,Gwanda,yes,10/11/2026',
    ',M,,,,,,,',
    'Rudo Ncube,?,31/02/1990,50,7.71E+08,,Lupane,maybe,01/01/2099',
    'Tafadzwa Moyo,M,01/01/2030,40,12345,,Esigodini,,',
  ].join('\n');
  const { drafts } = previewOf(csv);
  const [a, b, c, d] = drafts;
  assert.equal(a.enc.name, 'Ana Sithole');
  assert.equal(a.enc.sex, 'Female');
  assert.equal(a.enc.dob, '1990-04-03');
  assert.equal(a.enc.answers.age, undefined, 'a date of birth wins over a typed age');
  assert.equal(a.enc.patientId, undefined, 'PHL-0000-0000-X fails its check character');
  assert.equal(a.enc.sourceId, 'PHL-0000-0000-X');
  assert.deepEqual(a.enc.consent, { asked: true, given: true, at: a.enc.capturedAt });
  assert.equal(new Date(a.enc.capturedAt).getDate(), 10, 'the record date keeps its calendar day locally');
  assert.deepEqual(b.errors, ['No name in this row.']);
  assert.ok(c.warnings.some((w) => /Sex/.test(w)));
  assert.ok(c.warnings.some((w) => /not a real date/.test(w)));
  assert.ok(c.warnings.some((w) => /changed into a number/.test(w)));
  assert.ok(c.warnings.some((w) => /Consent .* not read/.test(w)));
  assert.ok(c.warnings.some((w) => /Record date .* future/.test(w)));
  assert.equal(c.enc.consent, undefined, 'an unreadable consent stays unknown');
  assert.equal(c.enc.answers.age, 50, 'with no usable date of birth the typed age is kept');
  assert.ok(d.warnings.some((w) => /Date of birth .* future/.test(w)));
  assert.ok(d.warnings.some((w) => /too short/.test(w)));
  assert.equal(d.enc.phone, '12345', 'a short phone is kept as written');
});

test('first name and surname make the name; a register row fills its programme', () => {
  const csv = 'First name,Surname,ART start date,Regimen,VL,VL date,TPT,CTX,TCA,Adherence\n' +
    'Ana,Sithole,12/01/2024,TDF/3TC/EFV,<50,05/03/2026,on IPT,yes,02/12/2026,good\n' +
    'Rudo,Ncube,2023-06-01,TLD,"12,000",2026-02-10,,,,\n';
  const { drafts } = previewOf(csv);
  assert.equal(drafts[0].enc.name, 'Ana Sithole');
  assert.deepEqual(drafts[0].enc.programmes.hiv, {
    artStart: '2024-01-12', lastVl: 0, lastVlDate: '2026-03-05', tpt: 'On TPT', ctx: true,
    nextRefill: '2026-12-02', adherence: 'Good',
  });
  assert.ok(drafts[0].notes.includes('Current regimen in the file: TDF/3TC/EFV'), 'an unmatched choice is kept in the note');
  assert.ok(drafts[0].notes.includes('Last viral load in the file: <50'));
  assert.equal(drafts[1].enc.programmes.hiv.lastVl, 12000, 'thousands separator');
  assert.equal(drafts[1].enc.programmes.hiv.regimen, 'TLD (TDF/3TC/DTG)');
});

test('antenatal rows: EDD sets the LMP, decimal-comma Hb, and the woman is filed as female', () => {
  const { drafts } = previewOf('Name,EDD,G,P,Hb,HIV test,RPR\nRudo Ncube,15/03/2027,2,1,"10,8",Neg,NR\n');
  const anc = drafts[0].enc.programmes.anc;
  assert.equal(anc.lmp, '2026-06-08', 'EDD minus 280 days');
  assert.equal(anc.gravida, 2);
  assert.equal(anc.para, 1);
  assert.equal(anc.hb, 10.8);
  assert.equal(anc.hivTest, 'Negative');
  assert.equal(anc.syphilisTest, 'Negative');
  assert.equal(drafts[0].enc.sex, 'Female');
  const out = previewOf('Name,LMP,Hb\nRudo Ncube,01/06/2026,45\n').drafts[0];
  assert.ok(out.warnings.some((w) => /outside 2 to 20/.test(w)), 'a value outside the register range is refused');
  assert.equal(out.enc.programmes.anc.hb, undefined);
});

/* ------------------------------------------------------------------ *
 * Likely duplicates
 * ------------------------------------------------------------------ */
const HID = healthIds[3];
const EXISTING = [
  { id: 'enc_a', name: 'Ana Sithole', dob: '1990-04-03', patientId: HID, phone: '+263 77 100 0001', capturedAt: '2026-10-01T08:00:00.000Z', riskLevel: 'GREEN' },
  { id: 'enc_b', name: 'Bongani Dube', nationalId: '63-111111-B-22', patientKey: 'bongani dube|gwanda', capturedAt: '2026-10-02T08:00:00.000Z', riskLevel: 'GREEN' },
];

test('duplicates against this device: identifiers and name with birth date are strong, a phone is weak', () => {
  const csv = [
    'Name,DOB,Phone,Health ID,National ID',
    `Ana Sithole,03/04/1990,,,`,                 // same name + dob
    `A. Sithole,,,${HID},`,                       // same Health ID
    'Bongani Dube,,,,63 111111 B 22',             // same national ID, typed with spaces
    'Sipho Sithole,,0771000001,,',                // shares Ana's phone only
    'Nothando Khumalo,01/01/2001,,,',              // nobody
  ].join('\n');
  const { preview } = previewOf(csv, { existing: EXISTING });
  const [byName, byId, byNat, byPhone, fresh] = preview.rows;
  assert.deepEqual(byName.matches[0].reasons, ['same name and date of birth']);
  assert.equal(byName.matches[0].who.patientId, HID);
  assert.equal(byName.action, 'skip', 'a strong match is skipped until someone decides');
  assert.deepEqual(byId.matches[0].reasons, ['same Health ID']);
  assert.deepEqual(byNat.matches[0].reasons, ['same national ID']);
  assert.equal(byPhone.matches[0].strong, false);
  assert.equal(byPhone.action, 'import', 'a household shares a phone: import, but say so');
  assert.deepEqual(fresh.matches, []);
  assert.equal(fresh.action, 'import');
  assert.deepEqual(preview.counts, { total: 5, ready: 2, problems: 0, duplicates: 4, warned: 0, skipped: 3, merged: 0 });
});

test('duplicates inside the same file, and name order does not hide them', () => {
  const { preview } = previewOf('Name,DOB\nAna Sithole,03/04/1990\n"Sithole, Ana",3 Apr 1990\n');
  assert.deepEqual(preview.rows[0].matches, []);
  assert.equal(preview.rows[1].matches[0].inFile, true);
  assert.equal(preview.rows[1].matches[0].who.row, 1);
  assert.equal(preview.rows[1].action, 'skip');
});

test('merge files the record under the matched patient; skip writes nothing', () => {
  const { preview } = previewOf('Name,DOB,ART start date\nAna Sithole,03/04/1990,12/01/2024\nBongani Dube,,\n', { existing: EXISTING });
  I.setAction(preview, 1, 'merge');
  assert.equal(preview.counts.merged, 1);
  const built = I.build(preview, OPTS);
  assert.equal(built.length, 2);
  assert.equal(built[0].patientId, HID, 'the register row joins the existing patient');
  const ana = [...EXISTING, ...built].filter((e) => e.patientId === HID);
  assert.equal(ana.length, 2, 'the existing visit and the imported row name one patient');
  assert.deepEqual(Object.keys(built[0].programmes), ['hiv']);
  I.setAction(preview, 1, 'skip');
  assert.equal(I.build(preview, OPTS).length, 1);
  I.setAction(preview, 2, 'merge');
  assert.equal(preview.rows[1].action, 'import', 'a row with no match cannot be merged');
});

/* ------------------------------------------------------------------ *
 * Writing
 * ------------------------------------------------------------------ */
test('built records: consent unknown unless the file says, a Health ID each, tagged as imported', () => {
  const { preview } = previewOf('Name,Village,Date,Consent\nAna Sithole,Gwanda,10/11/2026,\nRudo Ncube,Lupane,,no\n');
  const built = I.build(preview, { ...OPTS, fileName: 'register.csv', staff: { facilityId: 'KHA-CLINIC-03', setting: 'clinic', chwName: 'S. Ndlovu' } });
  const [ana, rudo] = built;
  assert.deepEqual(ana.consent, { asked: false, given: false }, 'consent is never invented');
  assert.ok(validHealthId(ana.patientId), 'a new patient gets a valid Health ID');
  assert.equal(ana.patientKey, 'p_' + ana.id.toLowerCase(), 'a person the file does not identify gets a key of their own, never one made from the name');
  assert.equal(ana.source, 'import');
  assert.equal(ana.visitType, 'import');
  assert.equal(ana.engineVersion, null);
  assert.equal(ana.synced, false, 'queued for sync like any other record');
  assert.equal(ana.facilityId, 'KHA-CLINIC-03');
  assert.equal(ana.setting, 'clinic');
  assert.equal(ana.importedFrom.by, 'S. Ndlovu');
  assert.equal(ana.importedFrom.row, 2);
  assert.equal(ana.chwId, undefined, 'the importer is not recorded as the clinician who saw the patient');
  assert.match(ana.capturedAt, /^2026-11-10T/, 'the record date, at local noon');
  assert.equal(rudo.name, '(anonymous)', 'a declined consent keeps no identity');
  assert.equal(rudo.area, '');
  assert.equal(rudo.patientId, undefined);
  assert.equal(rudo.patientKey, undefined);
  assert.equal(rudo.consent.given, false);
  assert.equal(rudo.consent.asked, true);
  const noIds = I.build(preview, { ...OPTS, issueIds: false });
  assert.equal(noIds[0].patientId, undefined);
});

function fakeStore() {
  const saved = [];
  let flushedCalls = 0;
  return {
    saved,
    get flushedCalls() { return flushedCalls; },
    save(list) { saved.push(...list); },
    flushed() { flushedCalls++; return Promise.resolve(); },
  };
}

test('commit writes once through the store and waits for the write', async () => {
  const { preview } = previewOf('Name\nAna Sithole\nRudo Ncube\n');
  const built = I.build(preview, OPTS);
  const store = fakeStore();
  assert.equal(await I.commit(store, built), 2);
  assert.equal(store.saved.length, 2);
  assert.equal(store.flushedCalls, 1);
  assert.equal(await I.commit(store, []), 0);
});

/* ------------------------------------------------------------------ *
 * Files given back, and the Health ID copy
 * ------------------------------------------------------------------ */
test('the rows left out come back as CSV with the reason, formulas defused', () => {
  const { table, preview } = previewOf('Name,Note\n,=HYPERLINK("x")\n"Moyo, Tendai",fine\n');
  const out = I.leftOutCsv(preview, table);
  const lines = out.trim().split('\r\n');
  assert.equal(lines[0], 'Name,Note,Why it was left out');
  assert.equal(lines.length, 2, 'the good row is not in the list');
  assert.match(lines[1], /'=HYPERLINK/);
  assert.match(lines[1], /No name in this row/);
});

test('the built-in Health ID check agrees with the register code and with its definition', () => {
  // No register provider passed in, so the importer's own copy of the check is the one used.
  for (const id of healthIds) {
    assert.ok(validHealthId(id), id + ' passes the check written out from its definition');
    const t = I.parseCsv(`Name,Health ID\nAna Sithole,${id}\n`);
    const drafts = I.fromTable(t, I.suggestMapping(t, {}), { now: NOW });
    assert.equal(drafts[0].enc.patientId, id);
    // One character changed is a different, invalid ID: the importer does not take it as a Health ID.
    const last = id.slice(-1);
    const wrong = id.slice(0, -1) + (last === '0' ? '1' : '0');
    if (!validHealthId(wrong)) {
      const t2 = I.parseCsv(`Name,Health ID\nAna Sithole,${wrong}\n`);
      const d2 = I.fromTable(t2, I.suggestMapping(t2, {}), { now: NOW });
      assert.notEqual(d2[0].enc.patientId, wrong, wrong + ' is refused as a Health ID');
    }
  }
  const built = I.build(I.previewRecords(I.fromTable(I.parseCsv('Name\nAna\n'), { columns: [{ index: 0, header: 'Name', field: 'name' }] }, {}), {}), {});
  assert.ok(validHealthId(built[0].patientId), 'a locally issued Health ID passes the register check');
});

test('stray keys in a file cannot reach an object prototype', () => {
  const t = I.parseCsv('__proto__,constructor,Name\nx,y,Ana Sithole\n');
  const m = I.suggestMapping(t, OPTS);
  assert.equal(fieldOf(m, '__proto__'), '');
  const built = I.build(I.previewRecords(I.fromTable(t, m, OPTS), OPTS), OPTS);
  assert.equal(({}).x, undefined);
  assert.equal(built[0].name, 'Ana Sithole');
});

/* The immunisation, nutrition and cervical registers keep a date of birth of their own, and immunisation a card number. */
const CARE = {
  epi: [{ id: 'cardNo', label: 'Child health card number', type: 'text' }],
  nutrition: [{ id: 'muac', label: 'MUAC (cm)', type: 'number' }],
};
const CARE_OPTS = {
  now: NOW,
  programmes: { get: (id) => (CARE[id] ? { id, label: id } : null), fields: (id) => structuredClone(CARE[id] || []) },
};

test('a declined consent keeps no date of birth and no card number in the care registers', () => {
  const csv = 'Name,Date of birth,Consent,Child health card number,Arm circumference\n'
    + 'Ana Sithole,2025-09-10,no,CH-0001,12.1\n'
    + 'Rudo Ncube,2018-01-05,no,CH-0002,14.0\n'
    + 'Bongani Dube,2025-09-10,yes,CH-0003,12.1\n'
    + 'Tendai Moyo,2025-09-10,,CH-0004,12.1\n';
  const t = I.parseCsv(csv);
  const m = I.suggestMapping(t, CARE_OPTS);
  const [young, older, yes, notAsked] = I.build(I.previewRecords(I.fromTable(t, m, CARE_OPTS), CARE_OPTS), CARE_OPTS);
  // The card number and the date of birth go. Nutrition keeps the age at the visit in whole months, and 60 for anyone older.
  assert.deepEqual(young.programmes, { nutrition: { muac: 12.1, ageMonths: 14 } });
  assert.deepEqual(older.programmes, { nutrition: { muac: 14, ageMonths: 60 } });
  // Consent given, or nobody asked: imported as before.
  for (const [e, cardNo] of [[yes, 'CH-0003'], [notAsked, 'CH-0004']]) {
    assert.deepEqual(e.programmes, { epi: { cardNo, dob: '2025-09-10' }, nutrition: { muac: 12.1, dob: '2025-09-10' } });
  }
});
