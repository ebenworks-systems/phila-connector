/*
 * phila-connector: bring records in (PhilaImporter)
 * --------------------------------------------------
 * Brings patients in from a spreadsheet, a paper register typed into Excel or
 * a FHIR Bundle, without retyping them. The work is in three pure stages, so a
 * screen or a server can show everything before anything is written:
 *
 *   1. read    parseCsv(text) turns a spreadsheet saved as CSV into a table:
 *              RFC 4180 quoting, commas and line breaks inside quotes, a byte
 *              order mark, the semicolons European Excel writes, Excel's
 *              "sep=;" first line and title rows above the header.
 *              src/fhir.js fromBundle() does the same job for a FHIR Bundle.
 *   2. check   suggestMapping() matches each column to a field; fromTable()
 *              reads every row into a draft record; and previewRecords()
 *              checks the drafts from either source and looks for the same
 *              person already held or earlier in the same file (same Health
 *              ID, national ID or old register number, same name and date of
 *              birth, same phone).
 *   3. write   build() turns the accepted rows into encounters, and commit()
 *              saves them through any store with save(list) and, optionally,
 *              flushed().
 *
 * WHAT AN IMPORTED RECORD IS. Each person brought in becomes one encounter
 * tagged `source: 'import'`. It records what the old register held; it is not a
 * contact, so a monthly report can leave it out, and its visit type says where
 * it came from.
 *
 * CONSENT IS NEVER INVENTED. A record keeps consent unknown
 * ({asked:false, given:false}, the state the FHIR export treats as "not
 * asked", never as a refusal) unless the file itself says yes or no. A file that
 * says no is stored the way a declined consent is stored at the point of care:
 * without name, address, phone, date of birth or any identifier.
 *
 * DATES are read the way clinics type them: day first unless the whole
 * column proves otherwise, 2026-04-03, 3 Apr 2026, 03-Apr-26, Apr 3, 2026,
 * month names in English, Portuguese and French, the "6/12" age notation and the
 * date numbers Excel writes when a date cell loses its format. Every date is a
 * calendar label; none is read through UTC.
 *
 * REGISTERS. Columns of an HIV/ART or antenatal register map to register
 * fields when the caller passes a register provider as opts.programmes (an
 * object with get(id) and fields(id); see docs/record-format.md). Without one,
 * the patient fields are read and a built-in copy of the Health ID check is
 * used.
 *
 * Plain JavaScript (ES5): no modules, no build step. In a browser a script tag
 * defines window.PhilaImporter; in Node, require() returns the same object.
 *
 * MIT licence. Copyright (c) 2026 Ebenworks Systems (Private) Limited.
 */
(function (root) {
  'use strict';

  var VERSION = '1.0.0';
  var DAY = 86400000;

  /* ------------------------------------------------------------------ *
   * Small helpers
   * ------------------------------------------------------------------ */
  function isArr(v) { return Object.prototype.toString.call(v) === '[object Array]'; }
  function arr(v) { return isArr(v) ? v : []; }
  function str(v) { return (typeof v === 'string' && v.trim()) ? v.trim() : ''; }
  function has(o, k) { return !!o && Object.prototype.hasOwnProperty.call(o, k); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function isObj(v) { return !!v && typeof v === 'object' && !isArr(v); }

  /* The clinic's calendar day, not the UTC one (the dates rule in CLAUDE.md).
   * Every market Phila ships to is ahead of UTC, so a UTC label is yesterday
   * for the first hours after local midnight. */
  function today(when) {
    var d = when === undefined ? new Date() : new Date(when);
    if (isNaN(d.getTime())) return '';
    var m = d.getMonth() + 1, day = d.getDate();
    return d.getFullYear() + '-' + (m < 10 ? '0' + m : m) + '-' + (day < 10 ? '0' + day : day);
  }

  function nowOf(opts) {
    var n = opts && opts.now;
    var d = (n === undefined || n === null) ? new Date() : new Date(n);
    return isNaN(d.getTime()) ? new Date() : d;
  }

  /** Lower case, accents off, punctuation to single spaces. "Mother’s name" -> "mothers name". */
  function norm(s) {
    var t = String(s == null ? '' : s).toLowerCase();
    if (typeof t.normalize === 'function') t = t.normalize('NFD').replace(/[̀-ͯ]/g, '');
    return t.replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

  /* ------------------------------------------------------------------ *
   * Health ID (the check-character identifier of web/programmes.js)
   * ------------------------------------------------------------------ *
   * PhilaProgrammes owns the format. This copy only serves a caller that did
   * not pass it in; tests/importer.test.mjs holds the two in agreement. */
  var ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  function checkChar(payload) {
    var sum = 0;
    for (var i = 0; i < payload.length; i++) {
      var idx = ALPHABET.indexOf(payload.charAt(i));
      if (idx < 0) return null;
      sum += idx * (2 * i + 1);
    }
    return ALPHABET.charAt(sum % 32);
  }
  function hidNorm(v) {
    var s = String(v || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
    if (s.indexOf('PHL') === 0) s = s.slice(3);
    return s;
  }
  var LOCAL_HID = {
    normaliseHealthId: hidNorm,
    validHealthId: function (v) {
      var s = hidNorm(v);
      if (s.length !== 9) return false;
      var c = checkChar(s.slice(0, 8));
      return c !== null && c === s.charAt(8);
    },
    formatHealthId: function (v) {
      var s = hidNorm(v);
      return s.length === 9 ? 'PHL-' + s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8) : String(v || '');
    },
    newHealthId: function () {
      var out = '', buf = null, i;
      try {
        if (root.crypto && typeof root.crypto.getRandomValues === 'function') {
          buf = new Uint8Array(8); root.crypto.getRandomValues(buf);
        }
      } catch (e) { buf = null; }
      for (i = 0; i < 8; i++) out += ALPHABET.charAt((buf ? buf[i] : Math.floor(Math.random() * 256)) % 32);
      return 'PHL-' + out.slice(0, 4) + '-' + out.slice(4, 8) + '-' + checkChar(out);
    }
  };
  function hidApi(opts) {
    var p = opts && opts.programmes;
    return (p && typeof p.validHealthId === 'function' && typeof p.newHealthId === 'function') ? p : LOCAL_HID;
  }

  /* ================================================================== *
   * 1. Reading a CSV file
   * ================================================================== */
  var DELIMS = [',', ';', '\t', '|'];

  function stripBom(text) {
    var s = String(text == null ? '' : text);
    return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
  }

  /* Split text into records, honouring quotes. `limit` stops early (delimiter
   * detection reads the first rows only). Lenient where Excel and hand-edited
   * files are: a quote inside an unquoted value is a literal, and spaces before
   * an opening quote are dropped. */
  function scan(text, delim, limit) {
    var rows = [], lines = [], row = [], field = '';
    var i = 0, n = text.length, inQ = false, line = 1, startLine = 1, quotedAt = 0;
    while (i < n) {
      var c = text.charAt(i);
      if (inQ) {
        if (c === '"') {
          if (text.charAt(i + 1) === '"') { field += '"'; i += 2; continue; }
          inQ = false; i++; continue;
        }
        if (c === '\r') {
          line++;
          if (text.charAt(i + 1) === '\n') { field += '\n'; i += 2; continue; }
          field += '\n'; i++; continue;
        }
        if (c === '\n') line++;
        field += c; i++; continue;
      }
      if (c === '"' && field.trim() === '') { field = ''; inQ = true; quotedAt = line; i++; continue; }
      if (c === delim) { row.push(field); field = ''; i++; continue; }
      if (c === '\r' || c === '\n') {
        row.push(field); field = '';
        rows.push(row); lines.push(startLine);
        row = [];
        if (c === '\r' && text.charAt(i + 1) === '\n') i++;
        i++; line++; startLine = line;
        if (limit && rows.length >= limit) return { rows: rows, lines: lines, open: 0 };
        continue;
      }
      field += c; i++;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); lines.push(startLine); }
    return { rows: rows, lines: lines, open: inQ ? quotedAt : 0 };
  }

  function nonBlank(v) { return String(v == null ? '' : v).trim() !== ''; }
  function filled(row) { var k = 0; for (var i = 0; i < row.length; i++) if (nonBlank(row[i])) k++; return k; }

  /** The delimiter that splits the first rows most consistently into the most columns. */
  function detectDelimiter(text) {
    var s = stripBom(text);
    var best = ',', bestScore = -1;
    DELIMS.forEach(function (d) {
      var rows = scan(s, d, 25).rows.filter(function (r) { return filled(r) > 0; });
      if (!rows.length) return;
      var counts = {};
      rows.forEach(function (r) { counts[r.length] = (counts[r.length] || 0) + 1; });
      var mode = 0, modeN = 0;
      for (var k in counts) {
        if (!has(counts, k)) continue;
        if (counts[k] > modeN || (counts[k] === modeN && +k > mode)) { mode = +k; modeN = counts[k]; }
      }
      if (mode < 2) return;
      var score = modeN * 1000 + mode;
      if (score > bestScore) { best = d; bestScore = score; }
    });
    return best;
  }

  /**
   * Read a CSV file into { delimiter, headers, rows, lines, headerLine, errors, warnings }.
   * `rows` are arrays of trimmed strings, one per header column; `lines` gives the
   * file line each row starts on, so a problem can be found in the original file.
   */
  function parseCsv(text, opts) {
    var o = opts || {};
    var s = stripBom(text);
    var out = { delimiter: ',', headers: [], rows: [], lines: [], headerLine: 0, errors: [], warnings: [] };
    var offset = 0;
    var sep = /^sep=(.)[ \t]*(\r\n|\n|\r|$)/i.exec(s);
    var delim = o.delimiter || '';
    if (sep) { delim = delim || sep[1]; s = s.slice(sep[0].length); offset = 1; }
    if (!delim) delim = detectDelimiter(s);
    out.delimiter = delim;

    var scanned = scan(s, delim, 0);
    if (scanned.open) {
      out.errors.push({ line: scanned.open + offset, msg: 'A quotation mark opened on line ' + (scanned.open + offset) +
        ' is never closed, so everything after it was read as one value. Check that line in the file.' });
    }
    var rows = [], lines = [];
    scanned.rows.forEach(function (r, i) {
      if (filled(r) > 0) { rows.push(r); lines.push(scanned.lines[i] + offset); }
    });
    if (!rows.length) { out.errors.push({ line: 0, msg: 'The file has no rows to read.' }); return out; }

    // A title row ("ART register, Mpilo clinic, 2026") above the header holds one value.
    var h = 0;
    while (h < 5 && h < rows.length - 1 && filled(rows[h]) <= 1 && filled(rows[h + 1]) > 1) h++;
    var header = rows[h];
    // Excel writes trailing empty columns; drop the ones with no header and no value.
    var width = 0;
    for (var c = 0; c < header.length; c++) if (nonBlank(header[c])) width = c + 1;
    for (var j = h + 1; j < rows.length; j++) {
      for (var cc = width; cc < Math.min(rows[j].length, header.length); cc++) if (nonBlank(rows[j][cc])) width = cc + 1;
    }
    var seen = Object.create(null);
    for (var k = 0; k < width; k++) {
      var name = String(header[k] == null ? '' : header[k]).replace(/\s+/g, ' ').trim() || ('Column ' + (k + 1));
      var key = name.toLowerCase();
      if (seen[key]) { seen[key]++; name = name + ' (' + seen[key] + ')'; } else seen[key] = 1;
      out.headers.push(name);
    }
    out.headerLine = lines[h];
    for (var r = h + 1; r < rows.length; r++) {
      var raw = rows[r];
      var extra = false;
      for (var x = width; x < raw.length; x++) if (nonBlank(raw[x])) extra = true;
      if (extra) {
        out.warnings.push({ line: lines[r], msg: 'Line ' + lines[r] + ' has more values than the header has columns; the extra values were left out.' });
      }
      var cells = [];
      for (var y = 0; y < width; y++) cells.push(y < raw.length ? String(raw[y]).trim() : '');
      out.rows.push(cells);
      out.lines.push(lines[r]);
    }
    if (!out.rows.length) out.errors.push({ line: out.headerLine, msg: 'The file has a header row and no records under it.' });
    return out;
  }

  /* ================================================================== *
   * Dates, ages and the other values clinics type
   * ================================================================== */
  var MONTHS = {
    jan: 1, january: 1, janeiro: 1, janv: 1, janvier: 1,
    feb: 2, february: 2, fev: 2, fevereiro: 2, fevr: 2, fevrier: 2,
    mar: 3, march: 3, marco: 3, mars: 3,
    apr: 4, april: 4, abr: 4, abril: 4, avr: 4, avril: 4,
    may: 5, mai: 5, maio: 5,
    jun: 6, june: 6, junho: 6, juin: 6,
    jul: 7, july: 7, julho: 7, juil: 7, juillet: 7,
    aug: 8, august: 8, ago: 8, agosto: 8, aout: 8,
    sep: 9, sept: 9, september: 9, set: 9, setembro: 9, septembre: 9,
    oct: 10, october: 10, out: 10, outubro: 10, octobre: 10,
    nov: 11, november: 11, novembro: 11, novembre: 11,
    dec: 12, december: 12, dez: 12, dezembro: 12, decembre: 12
  };

  function realDate(y, m, d) {
    if (!(y >= 1000 && y <= 9999) || m < 1 || m > 12 || d < 1) return false;
    var leap = (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0));
    return d <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  }
  function dateLabel(y, m, d) { return y + '-' + pad2(m) + '-' + pad2(d); }

  /* A record time as epoch milliseconds, or NaN. It reads the ISO 8601 form every
   * Phila record and FHIR file writes: a date alone, or a date and time, with no
   * zone read as UTC, on a day the calendar has. Any other text is not read, where
   * Date.parse would guess ("01/02/2026" in American order, 30 February rolled
   * into March). server/fhir_r4.py reads times the same way. */
  var ISO_TIME = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})?)?)?)?$/;
  function instantOf(v) {
    var m = typeof v === 'string' ? ISO_TIME.exec(v) : null;
    if (!m) return NaN;
    var y = +m[1], mo = m[2] ? +m[2] : 1, d = m[3] ? +m[3] : 1;
    var h = m[4] ? +m[4] : 0, mi = m[5] ? +m[5] : 0, s = m[6] ? +m[6] : 0;
    var ms = m[7] ? +(m[7] + '00').slice(0, 3) : 0;
    if (!realDate(y, mo, d) || h > 23 || mi > 59 || s > 59) return NaN;
    var shift = 0;
    if (m[8] && m[8] !== 'Z') {
      var oh = +m[8].slice(1, 3), om = +m[8].slice(4, 6);
      if (oh > 14 || om > 59) return NaN;
      shift = (m[8].charAt(0) === '-' ? -1 : 1) * (oh * 60 + om) * 60000;
    }
    return Date.UTC(y, mo - 1, d, h, mi, s, ms) - shift;
  }

  /* A two-digit year: the latest year that is not in the future (ten years ahead
   * for a date that may be, such as the next refill). */
  function fullYear(yy, now, future) {
    var cur = now.getFullYear();
    var y = Math.floor(cur / 100) * 100 + yy;
    if (y > cur + (future ? 10 : 0)) y -= 100;
    return y;
  }

  var NUMERIC_DATE = /^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4}|\d{2})(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?m\.?)?)?$/i;

  /**
   * Read one typed date. Returns null for a blank, { iso, note } for a date
   * (iso is the YYYY-MM-DD label; note says how an ambiguous value was read) or
   * { error } for a value that is not a real date.
   * opts: order 'dmy' (default) | 'mdy', future (a two-digit year may be ahead), now.
   */
  function parseDate(value, opts) {
    var o = opts || {};
    var s = String(value == null ? '' : value).trim();
    if (!s) return null;
    var now = nowOf(o);
    var order = o.order === 'mdy' ? 'mdy' : 'dmy';
    var m, y = 0, mo = 0, d = 0, note = '';
    if ((m = /^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})(?:[T\s].*)?$/.exec(s))) {
      y = +m[1]; mo = +m[2]; d = +m[3];
    } else if ((m = NUMERIC_DATE.exec(s))) {
      var a = +m[1], b = +m[2];
      if (order === 'dmy') {
        if (b > 12 && a <= 12) { mo = a; d = b; note = 'read as month/day/year'; } else { d = a; mo = b; }
      } else if (a > 12 && b <= 12) { d = a; mo = b; note = 'read as day/month/year'; } else { mo = a; d = b; }
      if (m[3].length === 2) { y = fullYear(+m[3], now, !!o.future); note = note || ('two-digit year read as ' + y); }
      else y = +m[3];
    } else if ((m = /^(\d{1,2})(?:st|nd|rd|th)?[\s\-\/.,]+([^\d\s\-\/.,]+)\.?[\s\-\/.,]+(\d{4}|\d{2})$/i.exec(s))) {
      d = +m[1]; mo = MONTHS[norm(m[2])] || 0;
      if (m[3].length === 2) { y = fullYear(+m[3], now, !!o.future); note = 'two-digit year read as ' + y; } else y = +m[3];
    } else if ((m = /^([^\d\s\-\/.,]+)\.?[\s\-\/.,]+(\d{1,2})(?:st|nd|rd|th)?,?[\s\-\/.,]+(\d{4})$/i.exec(s))) {
      mo = MONTHS[norm(m[1])] || 0; d = +m[2]; y = +m[3];
    } else if ((m = /^((?:19|20)\d{2})(\d{2})(\d{2})$/.exec(s))) {
      y = +m[1]; mo = +m[2]; d = +m[3];
    } else if (/^\d{5}$/.test(s) && +s >= 20000 && +s <= 60000) {
      // Excel's day count from 1899-12-30, read as a noon-UTC label carrier so no
      // timezone moves it: the date a spreadsheet shows when a cell loses its format.
      var c = new Date(Date.UTC(1899, 11, 30, 12) + (+s) * DAY);
      y = c.getUTCFullYear(); mo = c.getUTCMonth() + 1; d = c.getUTCDate();
      note = 'read as a spreadsheet date number';
    } else {
      return { error: 'is not a date Phila can read' };
    }
    if (!mo || !realDate(y, mo, d)) return { error: 'is not a real date' };
    return { iso: dateLabel(y, mo, d), note: note };
  }

  /** Day first unless a value in the column can only be month first. */
  function detectDateOrder(values) {
    var dmy = 0, mdy = 0;
    arr(values).forEach(function (v) {
      var m = NUMERIC_DATE.exec(String(v == null ? '' : v).trim());
      if (!m) return;
      if (+m[1] > 12) dmy++;
      if (+m[2] > 12) mdy++;
    });
    return (mdy > 0 && dmy === 0) ? 'mdy' : 'dmy';
  }

  /** An instant at local noon on a calendar label: its local day is the label in every zone. */
  function labelToInstant(label) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(label || '');
    if (!m) return '';
    return new Date(+m[1], +m[2] - 1, +m[3], 12, 0, 0).toISOString();
  }

  /** Age in years from "34", "34 yrs", "2y 3m", "18 months", "6/12" (months), "3/52" (weeks). */
  function parseAge(value) {
    var raw = String(value == null ? '' : value).trim();
    if (!raw) return null;
    var m = /^(\d{1,3})\s*\/\s*(12|52|7)$/.exec(raw);
    if (m) {
      var n0 = +m[1];
      return Math.round((m[2] === '12' ? n0 / 12 : m[2] === '52' ? n0 / 52 : n0 / 365) * 100) / 100;
    }
    var s = raw.toLowerCase().replace(',', '.');
    if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
    var re = /(\d+(?:\.\d+)?)\s*(years|year|yrs|yr|y|months|month|mths|mth|mo|m|weeks|week|wks|wk|w|days|day|d)(?![a-z])/g;
    var years = 0, any = false;
    while ((m = re.exec(s))) {
      any = true;
      var n = parseFloat(m[1]), u = m[2].charAt(0);
      years += u === 'y' ? n : u === 'm' ? n / 12 : u === 'w' ? n / 52 : n / 365;
    }
    if (!any) return null;
    var left = s.replace(re, '').replace(/\b(and|old)\b/g, '').replace(/[\s.]+/g, '');
    return left ? null : Math.round(years * 100) / 100;
  }

  var FEMALE = ['f', 'female', 'fem', 'woman', 'women', 'girl', 'w', 'feminino', 'feminin', 'feminine', 'femme', 'mulher'];
  var MALE = ['m', 'male', 'man', 'men', 'boy', 'masculino', 'masculin', 'homme', 'homem'];
  function readSex(value) {
    var n = norm(value);
    if (FEMALE.indexOf(n) > -1) return 'Female';
    if (MALE.indexOf(n) > -1) return 'Male';
    return '';
  }

  var YES = ['yes', 'y', 'true', '1', 'x', 'given', 'done', 'sim', 'oui', 'ja', 'consented', 'agreed'];
  var NO = ['no', 'n', 'false', '0', 'nao', 'non', 'declined', 'refused', 'not given'];
  function readBool(value) {
    var t = String(value == null ? '' : value).trim();
    if (t === '✓' || t === '✔') return true;
    var n = norm(t);
    if (YES.indexOf(n) > -1) return true;
    if (NO.indexOf(n) > -1) return false;
    return null;
  }

  /* ================================================================== *
   * 2a. The fields a column can fill
   * ================================================================== *
   * `syn` are header names matched exactly (after norm); a syn with a leading
   * "~" may also stand as one word of a longer header ("Patient phone" is a
   * phone). Multi-word synonyms may sit inside a longer header ("Date of ART
   * initiation" holds "art initiation"). `soft` synonyms count only once the
   * header row has shown which register the file is. */
  var PATIENT_FIELDS = [
    { id: 'name', label: 'Full name', type: 'text',
      syn: ['name', 'names', 'full name', 'full names', 'patient name', 'patients name', 'client name', 'clients name',
        'name of patient', 'name of client', 'name and surname', 'name surname', 'patient', 'client', 'mothers name',
        'name of mother', 'child name', 'childs name', 'beneficiary name', 'nome', 'nom', 'nom complet', 'nome completo'] },
    { id: 'firstName', label: 'First name', type: 'text',
      syn: ['first name', 'firstname', 'first names', 'given name', 'given names', 'forename', 'forenames', 'first', 'prenom', 'primeiro nome'] },
    { id: 'lastName', label: 'Surname', type: 'text',
      syn: ['~surname', 'last name', 'lastname', 'family name', 'second name', 'apelido', 'nom de famille'] },
    { id: 'sex', label: 'Sex', type: 'sex', syn: ['~sex', '~gender', 'm f', 'sex m f', 'sexo', 'sexe', 'genero'] },
    { id: 'dob', label: 'Date of birth', type: 'date',
      syn: ['~dob', 'date of birth', 'birth date', 'birthdate', 'd o b', 'born', 'date born', 'data de nascimento', 'date de naissance'] },
    { id: 'age', label: 'Age', type: 'age', syn: ['age', 'age years', 'age yrs', 'age in years', 'age y', 'idade'] },
    { id: 'phone', label: 'Phone number', type: 'phone',
      syn: ['~phone', '~cell', '~cellphone', '~mobile', 'tel', '~telephone', 'contact', 'contact number', 'contact no',
        'phone no', 'cell no', '~whatsapp', 'telefone', 'telemovel', 'celular'] },
    { id: 'patientId', label: 'Phila Health ID', type: 'healthid', syn: ['health id', 'phila health id', 'phila id', 'phl id'] },
    { id: 'nationalId', label: 'National ID', type: 'text',
      syn: ['national id', 'national id number', 'id number', 'id no', 'nid', '~omang', 'identity number', 'national registration number', 'bi', 'nuit'] },
    { id: 'sourceId', label: 'Number in your old register', type: 'text',
      syn: ['patient id', 'patient number', 'patient no', 'folder number', 'folder no', 'file number', 'file no', 'record number',
        'unique id', 'art number', 'art no', 'opd number', 'opd no', 'client number', 'client id', 'client no', 'registration number',
        'reg no', 'mrn', 'hospital number', 'ccc number', 'ccc no', 'pre art number', 'anc number', 'anc no', 'serial number', 'oi art number'] },
    { id: 'area', label: 'Village or address', type: 'text',
      syn: ['~village', '~address', 'area', 'location', 'residence', 'physical address', 'home address', 'suburb', 'town',
        'community', 'place', 'home', 'aldeia', 'bairro', 'endereco', 'adresse', 'village ward'] },
    { id: 'recordDate', label: 'Date of this record', type: 'date',
      syn: ['date', 'visit date', 'date of visit', 'last visit', 'last visit date', 'date registered', 'registration date',
        'date of registration', 'enrolment date', 'enrollment date', 'date enrolled', 'date of enrolment', 'date of enrollment',
        'record date', 'date seen', 'data'] },
    { id: 'consent', label: 'Consent recorded', type: 'consent', syn: ['~consent', 'consent given', 'consented', 'popia consent'] },
    { id: 'note', label: 'Note', type: 'text', syn: ['note', 'notes', 'comment', 'comments', 'remarks', 'remark', 'observacoes'] }
  ];

  /* The ten registers, keyed by PhilaProgrammes field id.
   * The field's own definition (type, options, range) comes from PhilaProgrammes,
   * so the importer can never disagree with the register screen. */
  var REGISTER_HINTS = {
    hiv: {
      signals: ['art number', 'art no', 'ccc number', 'pre art number', 'oi art number'],
      fields: {
        hivStatus: { syn: ['hiv status', 'status hiv', 'hiv result'] },
        artStart: { syn: ['art start', 'art start date', 'date started art', 'art initiation date', 'date of art initiation',
          'art initiation', 'date art started', 'art date', 'start date art', 'date art initiated', 'art initiated'] },
        regimen: { syn: ['~regimen', 'current regimen', 'art regimen', 'arv regimen', 'arvs'] },
        lastVlDate: { syn: ['vl date', 'viral load date', 'date of last vl', 'last vl date', 'date vl', 'date of viral load',
          'date of last viral load', 'vl sample date'] },
        lastVl: { syn: ['vl', 'viral load', 'last vl', 'last viral load', 'vl result', 'viral load result', 'vl copies', 'vl copies ml', 'last vl result'] },
        tpt: { syn: ['~tpt', 'ipt', 'tb preventive therapy', 'tb prevention', 'inh'] },
        ctx: { syn: ['~ctx', 'cotrimoxazole', 'co trimoxazole', 'cpt'] },
        adherence: { syn: ['~adherence'] },
        nextRefill: { syn: ['next refill', 'refill date', 'next drug pick up', 'next pick up', 'next pickup', 'next drug pickup'],
          soft: ['next appointment', 'next visit', 'tca', 'return date', 'appointment date', 'next appointment date', 'date of next visit'] }
      }
    },
    anc: {
      signals: ['anc number', 'anc no'],
      fields: {
        lmp: { syn: ['~lmp', 'last menstrual period', 'date of lmp', 'lnmp'] },
        edd: { syn: ['~edd', 'expected date of delivery', 'expected delivery date', 'due date'], pseudo: true },
        contactNo: { syn: ['anc visits', 'anc contacts', 'anc visit number', 'anc contact', 'number of anc visits', 'anc contact number'],
          soft: ['contact number', 'visit number', 'contacts', 'number of visits', 'visits'] },
        gravida: { syn: ['~gravida', 'gravidity'], soft: ['g'] },
        para: { syn: ['~parity', 'para'], soft: ['p'] },
        hivTest: { syn: ['hiv test in pregnancy', 'anc hiv test', 'pmtct hiv test'], soft: ['hiv test', 'hiv test result', 'hiv'] },
        syphilisTest: { syn: ['~syphilis', 'syphilis test', 'rpr', 'vdrl', 'syphilis result', 'rpr result'] },
        hb: { syn: ['haemoglobin', 'hemoglobin'], soft: ['hb', 'hb g dl'] },
        iptp: { syn: ['~iptp', 'iptp sp', 'sp doses', 'ipt sp'] },
        td: { syn: ['td doses', 'tt doses', 'tetanus toxoid', 'td doses in pregnancy'], soft: ['td', 'tt', 'tetanus'] },
        ifa: { syn: ['ifa', 'iron folic acid', 'iron and folic acid', 'fefol', 'iron folate'] },
        birthPlan: { syn: ['birth plan', 'place of delivery', 'delivery plan', 'planned place of delivery'] },
        outcome: { syn: ['pregnancy outcome', 'delivery outcome'], soft: ['outcome'] }
      }
    },
    /* The eight registers added on 4 December 2026 (CMS-2, HPMS-3). A word two registers share
     * ("regimen", "weight", "date diagnosed", "treatment") is a soft synonym, so it counts only in a
     * file whose other columns have shown which register it is. A register's own date of birth is
     * not a column: the patient's date of birth fills it (fromTable). */
    tb: {
      signals: ['tb number', 'tb no', 'tb reg no', 'tb register number', 'unit tb number', 'district tb number', 'tb treatment number', 'tb registration number'],
      fields: {
        tbStatus: { syn: ['tb status', 'status tb'], soft: ['status'] },
        treatStart: { syn: ['treatment start', 'treatment start date', 'date treatment started', 'date started treatment', 'tb treatment start',
          'date of treatment start', 'start of treatment', 'date started on treatment', 'tb treatment start date'], soft: ['start date', 'date started'] },
        regimen: { syn: ['tb regimen', 'anti tb regimen', 'tb treatment regimen'], soft: ['regimen', 'treatment regimen'] },
        sputumBaseline: { syn: ['sputum baseline', 'baseline sputum', 'sputum month 0', 'sputum 0', 'smear baseline', 'sputum smear baseline',
          'initial sputum', 'sputum at diagnosis', 'baseline smear'] },
        sputumM2: { syn: ['sputum month 2', 'sputum m2', 'month 2 sputum', 'sputum 2 months', 'smear month 2', 'sputum at 2 months', '2 month sputum'] },
        sputumM5: { syn: ['sputum month 5', 'sputum m5', 'month 5 sputum', 'sputum 5 months', 'smear month 5', 'sputum at 5 months', '5 month sputum'] },
        dotSupporter: { syn: ['treatment supporter', 'dot supporter', 'dots supporter', 'treatment supporter name', 'name of treatment supporter',
          'dot supporter name', '~supporter'] },
        outcome: { syn: ['treatment outcome', 'tb outcome', 'tb treatment outcome', 'outcome of treatment'], soft: ['outcome'] }
      }
    },
    epi: {
      signals: ['child health card no', 'child health card number', 'road to health card', 'rthc number', 'immunisation number',
        'immunization number', 'epi number', 'epi no', 'vaccination card number'],
      fields: {
        cardNo: { syn: ['child health card no', 'child health card number', 'card no', 'card number', 'road to health card', 'rthc no',
          'rthc number', 'child card number', 'vaccination card number', 'immunisation card number', 'immunization card number'] },
        doses: { syn: ['doses given', 'vaccines given', 'immunisations given', 'immunizations given', 'antigens given', 'vaccinations given',
          'vaccines received', 'doses received'], soft: ['doses', 'vaccines', 'antigens', 'vaccinations'] },
        muac: { soft: ['muac', 'muac cm'] },
        weight: { soft: ['weight', 'weight kg', 'wt', '~weight'] }
      }
    },
    htn: {
      signals: ['htn number', 'hypertension number', 'htn no', 'hypertension register number'],
      fields: {
        dxDate: { syn: ['date diagnosed hypertension', 'htn diagnosis date', 'hypertension diagnosis date', 'date of htn diagnosis',
          'date hypertension diagnosed'], soft: ['date diagnosed', 'diagnosis date', 'date of diagnosis'] },
        meds: { syn: ['antihypertensive', 'antihypertensives', 'bp medication', 'htn medication', 'hypertension medication',
          'antihypertensive medication'], soft: ['medication', 'current medication', 'meds', 'drugs', 'treatment'] },
        lastBpDate: { syn: ['bp date', 'date of bp', 'last bp date', 'blood pressure date', 'date bp taken', 'date of last bp'] },
        lastSys: { syn: ['systolic', 'sbp', 'systolic bp', 'systolic blood pressure', 'bp systolic', 'sys', 'last systolic'] },
        lastDia: { syn: ['diastolic', 'dbp', 'diastolic bp', 'diastolic blood pressure', 'bp diastolic', 'dia', 'last diastolic'] },
        adherence: { soft: ['adherence', '~adherence'] }
      }
    },
    dm: {
      signals: ['diabetes number', 'dm number', 'diabetic number', 'diabetes register number'],
      fields: {
        dxDate: { syn: ['date diagnosed diabetes', 'dm diagnosis date', 'diabetes diagnosis date', 'date of diabetes diagnosis',
          'date diabetes diagnosed'], soft: ['date diagnosed', 'diagnosis date', 'date of diagnosis'] },
        dmType: { syn: ['diabetes type', 'type of diabetes', 'dm type', 'diabetic type'], soft: ['type'] },
        meds: { syn: ['diabetes medication', 'dm medication', 'antidiabetic', 'antidiabetics', 'oral hypoglycaemic', 'insulin regimen'],
          soft: ['medication', 'current medication', 'meds', 'drugs', 'treatment'] },
        lastGlucoseDate: { syn: ['glucose date', 'date of glucose', 'blood sugar date', 'rbs date', 'fbs date', 'last glucose date', 'date of last glucose'] },
        lastGlucose: { syn: ['glucose', 'blood glucose', 'blood sugar', 'rbs', 'fbs', 'random blood sugar', 'fasting blood sugar', 'last glucose',
          'glucose mmol l', 'rbg', 'fbg', 'last blood sugar'] },
        hba1c: { syn: ['hba1c', '~hba1c', 'a1c', 'glycated haemoglobin', 'glycated hemoglobin'] },
        footCheck: { syn: ['foot check', 'foot exam', 'foot examination', 'last foot check', 'date of foot exam', 'foot check date'] },
        eyeCheck: { syn: ['eye check', 'eye exam', 'eye examination', 'retinal exam', 'fundoscopy', 'last eye check', 'eye check date',
          'retinopathy screening'] }
      }
    },
    fp: {
      signals: ['fp number', 'family planning number', 'fp no', 'fp client number', 'family planning client number'],
      fields: {
        method: { syn: ['fp method', 'family planning method', 'contraceptive method', 'method of contraception', 'contraceptive', 'contraception',
          'current method', 'method used', 'current fp method'], soft: ['method'] },
        startDate: { syn: ['date started method', 'method start date', 'date of last injection', 'last injection date', 'date of last dose',
          'depo date', 'date inserted', 'insertion date', 'date method started'], soft: ['start date', 'date started', 'last dose'] },
        expiry: { syn: ['implant expiry', 'iud expiry', 'removal date', 'date due for removal', 'implant removal date', 'implant expiry date'],
          soft: ['expiry', 'expiry date', 'due for removal'] },
        counselled: { syn: ['counselled', 'counseled', 'counselling given', 'counseling given', 'counselled on options', 'fp counselling'],
          soft: ['counselling', 'counseling'] }
      }
    },
    mh: {
      signals: ['mental health number', 'mh number', 'mhgap number', 'mental health register number'],
      fields: {
        phq2: { syn: ['phq2', 'phq 2', 'phq 2 score', 'phq2 score'] },
        phq9: { syn: ['phq9', 'phq 9', 'phq 9 score', 'phq9 score'] },
        condition: { syn: ['mental health condition', 'mh condition', 'mh diagnosis', 'mental health diagnosis', 'priority condition'],
          soft: ['condition', 'diagnosis'] },
        treatment: { syn: ['mh treatment', 'mental health treatment', 'treatment support', 'treatment and support'],
          soft: ['treatment', 'support', 'management'] },
        lastReview: { syn: ['last review', 'review date', 'date of last review', 'last review date', 'date reviewed'] },
        riskOfHarm: { syn: ['risk of self harm', 'self harm risk', 'suicide risk', 'suicidal', 'risk of harm', 'self harm', 'suicidal thoughts'] }
      }
    },
    nutrition: {
      signals: ['otp number', 'sfp number', 'nutrition number', 'cmam number', 'otp no', 'sfp no'],
      fields: {
        lastMeasureDate: { syn: ['date measured', 'measurement date', 'date of measurement', 'last measured', 'last measured date', 'date weighed'] },
        muac: { syn: ['muac', '~muac', 'muac cm', 'mid upper arm circumference', 'arm circumference'] },
        oedema: { syn: ['oedema', 'edema', 'bilateral oedema', 'bilateral edema', 'bilateral pitting oedema', 'pitting oedema', 'swelling of both feet'] },
        weight: { soft: ['weight', 'weight kg', 'wt', '~weight'] },
        feedingProgramme: { syn: ['feeding programme', 'feeding program', 'nutrition programme', 'nutrition program', 'cmam programme',
          'admission type', 'programme enrolled'], soft: ['programme', 'program'] },
        vitaminADate: { syn: ['vitamin a date', 'vit a date', 'date of vitamin a', 'last vitamin a', 'vitamin a given date', 'vita date',
          'date vitamin a given'] }
      }
    },
    cervix: {
      signals: ['cervical cancer screening number', 'ccs number', 'via number', 'cervical screening number'],
      fields: {
        hivPositive: { syn: ['living with hiv', 'hiv positive', 'plhiv'], soft: ['hiv status', 'hiv', 'hiv result'] },
        screenDate: { syn: ['screening date', 'date screened', 'date of screening', 'last screened', 'last screening date', 'via date', 'pap date',
          'hpv test date'] },
        screenTest: { syn: ['screening test', 'screening method', 'type of screening test', 'screening type', 'method of screening'],
          soft: ['test', 'method', 'test type', 'type of test'] },
        screenResult: { syn: ['screening result', 'via result', 'hpv result', 'pap result', 'cytology result', 'result of screening'],
          soft: ['result'] },
        treatment: { syn: ['cervical treatment', 'precancer treatment', 'treatment given', 'treatment provided', 'precancer treatment given'],
          soft: ['treatment', 'treatment type'] },
        treatDate: { syn: ['treatment date', 'date treated', 'date of treatment', 'treated date'] }
      }
    }
  };
  var REGISTER_IDS = ['hiv', 'anc', 'tb', 'epi', 'htn', 'dm', 'fp', 'mh', 'nutrition', 'cervix'];
  /* The registers whose own date of birth the patient's fills, and the ones kept for women. */
  var REGISTER_DOB = { epi: true, nutrition: true, cervix: true };
  var REGISTER_FEMALE = { anc: true, cervix: true };
  /* Register dates that are in the future by their nature (a refill due, an implant's expiry); every other register date is refused when it is. */
  var FUTURE_DATES = { 'hiv.nextRefill': true, 'fp.expiry': true };
  var EDD_DEF = { id: 'edd', label: 'Expected delivery date (sets the LMP)', type: 'date' };

  /* Typed words for a register's choices, beyond the option text itself. */
  var POS = ['pos', 'positive', 'p', 'reactive', 'r', 'yes', 'plus', 'positivo', 'positif'];
  var NEG = ['neg', 'negative', 'n', 'non reactive', 'nonreactive', 'nr', 'no', 'negativo', 'negatif'];
  var NOT_DONE = ['not done', 'nd', 'not tested', 'nt'];
  var CHOICE_WORDS = {
    'hiv.hivStatus': { Positive: POS, Negative: NEG, 'Not tested': ['not tested', 'nt', 'never tested'] },
    'anc.hivTest': { Positive: POS, Negative: NEG, 'Not done': NOT_DONE },
    'anc.syphilisTest': { Positive: POS, Negative: NEG, 'Not done': NOT_DONE },
    'hiv.tpt': { 'On TPT': ['on', 'on tpt', 'on ipt', 'started', 'current', 'yes', 'y'], Completed: ['completed', 'complete', 'done', 'c'],
      'Not started': ['not started', 'no', 'none', 'n'], 'Not eligible': ['not eligible', 'ne', 'n a', 'na'] },
    'hiv.adherence': { Good: ['good', 'g', '95', '95%', 'excellent'], 'Missed some doses': ['fair', 'f', 'missed', 'missed doses', 'some missed'],
      'Poor / interrupted': ['poor', 'interrupted', 'defaulted', 'defaulter', 'iit'] },
    'hiv.regimen': { 'TLD (TDF/3TC/DTG)': ['tld', 'tdf 3tc dtg', 'tdf3tcdtg'], 'TAF/FTC/DTG': ['taf ftc dtg', 'taf'],
      'ABC/3TC/DTG': ['abc 3tc dtg'], 'AZT/3TC/DTG': ['azt 3tc dtg'], 'Second-line / other': ['second line', '2nd line', 'other'] },
    'anc.outcome': { 'Live birth': ['live birth', 'lb', 'alive', 'delivered', 'live'], Stillbirth: ['stillbirth', 'still birth', 'sb', 'fsb', 'msb'],
      Miscarriage: ['miscarriage', 'abortion', 'ab', 'pregnancy loss'], 'Referred for delivery': ['referred', 'referred for delivery', 'transferred out'] },
    'tb.tbStatus': { 'Presumptive (screened positive)': ['presumptive', 'presumed', 'suspect', 'suspected', 'screened positive', 'presumptive tb'],
      'On treatment': ['on treatment', 'on tx', 'on rx', 'current', 'active', 'started', 'on tb treatment'],
      'Treatment completed': ['completed', 'treatment completed', 'complete', 'done'], 'Not on treatment': ['not on treatment', 'no', 'none', 'not started'] },
    'tb.regimen': { '2HRZE/4HR (6 months)': ['2hrze 4hr', '2rhze 4rh', 'hrze', 'rhze', '6 months', '6 month', 'standard', 'category 1', 'cat 1', 'cat i'],
      '2HPMZ/2HPM (4 months)': ['2hpmz 2hpm', 'hpmz', '4 months', '4 month'],
      'Paediatric 2HRZ(E)/4HR': ['paediatric', 'pediatric', 'paeds', 'peds', 'child', '2hrz 4hr', '2rhz 4rh', '2hrze 4hr paediatric'],
      'MDR / RR-TB regimen': ['mdr', 'rr tb', 'rr', 'dr tb', 'drtb', 'xdr', 'bpalm', 'bpal', 'mdr tb', 'mdr rr tb'], Other: ['other'] },
    'tb.sputumBaseline': { Positive: POS.concat(['scanty', 'afb positive', 'mtb detected', 'smear positive']),
      Negative: NEG.concat(['afb negative', 'mtb not detected', 'smear negative']), 'Not done': NOT_DONE },
    'tb.sputumM2': { Positive: POS.concat(['scanty', 'afb positive', 'smear positive']), Negative: NEG.concat(['afb negative', 'smear negative']), 'Not done': NOT_DONE },
    'tb.sputumM5': { Positive: POS.concat(['scanty', 'afb positive', 'smear positive']), Negative: NEG.concat(['afb negative', 'smear negative']), 'Not done': NOT_DONE },
    'tb.outcome': { Cured: ['cured', 'c'], 'Treatment completed': ['completed', 'treatment completed', 'tc', 'complete'],
      'Lost to follow-up': ['lost to follow up', 'ltfu', 'ltf', 'defaulted', 'defaulter', 'default', 'lost'],
      'Treatment failed': ['failed', 'treatment failed', 'failure', 'tf'], Died: ['died', 'dead', 'death', 'd'],
      'Transferred out': ['transferred out', 'to', 'transfer out', 'transferred', 'tout'] },
    'htn.adherence': { Good: ['good', 'g', '95', '95%', 'excellent'], 'Missed some doses': ['fair', 'f', 'missed', 'missed doses', 'some missed'],
      'Poor / interrupted': ['poor', 'interrupted', 'defaulted', 'defaulter', 'stopped'] },
    'dm.dmType': { 'Type 1': ['type 1', 't1', 't1dm', '1', 'iddm', 'type i'], 'Type 2': ['type 2', 't2', 't2dm', '2', 'niddm', 'type ii'],
      Gestational: ['gestational', 'gdm', 'g'] },
    'fp.method': { None: ['none', 'no method', 'nil', 'n'],
      'Oral pill': ['pill', 'pills', 'oral', 'ocp', 'coc', 'pop', 'oral contraceptive', 'oral contraceptives', 'microgynon', 'combined pill', 'mini pill'],
      'Injectable (DMPA)': ['injectable', 'injection', 'dmpa', 'depo', 'depo provera', 'sayana', 'sayana press', 'dmpa sc', 'dmpa im', 'inj', 'noristerat'],
      Implant: ['implant', 'jadelle', 'implanon', 'nexplanon', 'norplant'], IUD: ['iud', 'iucd', 'copper t', 'coil', 'loop', 'lng ius'],
      'Condoms only': ['condom', 'condoms', 'male condom', 'female condom', 'condoms only'],
      Sterilisation: ['sterilisation', 'sterilization', 'btl', 'tubal ligation', 'vasectomy', 'tl'], Other: ['other', 'lam', 'natural', 'calendar'] },
    'mh.condition': { Depression: ['depression', 'dep', 'mdd', 'depressive'], Anxiety: ['anxiety', 'gad', 'anxious'],
      Epilepsy: ['epilepsy', 'seizures', 'seizure disorder', 'fits', 'convulsions'], Psychosis: ['psychosis', 'schizophrenia', 'psychotic'],
      'Substance use': ['substance use', 'alcohol', 'alcohol use', 'drugs', 'substance abuse', 'drug use', 'sud'], Other: ['other'] },
    'nutrition.feedingProgramme': { None: ['none', 'no', 'nil', 'n'],
      'Supplementary feeding': ['supplementary feeding', 'sfp', 'tsfp', 'supplementary', 'mam'],
      'Outpatient therapeutic care': ['outpatient therapeutic care', 'otp', 'outpatient', 'rutf', 'sam outpatient'],
      'Inpatient care': ['inpatient', 'inpatient care', 'stabilisation centre', 'stabilization center', 'itp', 'sc'] },
    'cervix.hivPositive': { 'Not known': ['not known', 'unknown', 'nk', 'u', 'not tested', 'unk'], No: NEG, Yes: POS.concat(['plhiv', 'hiv positive']) },
    'cervix.screenTest': { 'HPV DNA test': ['hpv', 'hpv dna', 'hpv test', 'carehpv', 'xpert hpv', 'hpv dna test'],
      'VIA (visual inspection with acetic acid)': ['via', 'visual inspection', 'viac', 'vili', 'via vili'],
      'Cytology (Pap smear)': ['pap', 'pap smear', 'cytology', 'lbc', 'smear'] },
    'cervix.screenResult': { Negative: NEG.concat(['via negative', 'normal', 'hpv negative', 'nad']), Positive: POS.concat(['via positive', 'abnormal', 'hpv positive']),
      'Suspected cancer': ['suspected cancer', 'suspect cancer', 'suspicious', 'suspected', 'sc', 'suspicious for cancer'],
      'Not adequate': ['not adequate', 'inadequate', 'unsatisfactory', 'invalid', 'error'] },
    'cervix.treatment': { 'None yet': ['none', 'none yet', 'no', 'not treated', 'nil', 'n'],
      'Ablation (cryotherapy or thermal)': ['ablation', 'cryotherapy', 'cryo', 'thermal ablation', 'thermal coagulation', 'thermocoagulation', 'ta'],
      LEEP: ['leep', 'lletz', 'excision'], 'Referred for treatment': ['referred', 'referral', 'referred for treatment', 'ref'] }
  };

  function readChoice(value, options, words) {
    var n = norm(value);
    if (!n) {
      var t = String(value == null ? '' : value).trim();
      if (words && (t === '+' )) n = 'plus';
      else if (words && (t === '-' || t === '−')) n = 'n';
      else return '';
    }
    var i, hits = [];
    for (i = 0; i < options.length; i++) if (norm(options[i]) === n) return options[i];
    if (words) {
      for (var opt in words) {
        if (!has(words, opt)) continue;
        if (words[opt].indexOf(n) > -1 && options.indexOf(opt) > -1) return opt;
      }
    }
    for (i = 0; i < options.length; i++) {
      var o = norm(options[i]);
      var inner = /\(([^)]*)\)/.exec(options[i]);
      if (o.split(' ')[0] === n || (n.length >= 3 && o.indexOf(n) === 0) || (inner && norm(inner[1]) === n)) hits.push(options[i]);
    }
    return hits.length === 1 ? hits[0] : '';
  }

  /** Every field a column can fill, for the matching screen: patient fields, then each register's. */
  function targets(opts) {
    var p = opts && opts.programmes;
    var out = PATIENT_FIELDS.map(function (f) {
      return { id: f.id, label: f.label, group: 'patient', groupLabel: 'Patient', type: f.type };
    });
    if (!p || typeof p.fields !== 'function') return out;
    REGISTER_IDS.forEach(function (pid) {
      var def = typeof p.get === 'function' ? p.get(pid) : null;
      if (!def) return;
      var hints = REGISTER_HINTS[pid].fields;
      p.fields(pid).forEach(function (f) {
        if (!hints[f.id]) return;
        out.push({ id: pid + '.' + f.id, label: f.label, group: pid, groupLabel: def.label, type: f.type,
          options: f.options ? f.options.slice() : undefined, min: f.min, max: f.max, unit: f.unit });
        if (pid === 'anc' && f.id === 'lmp') {
          out.push({ id: 'anc.edd', label: EDD_DEF.label, group: 'anc', groupLabel: def.label, type: 'date' });
        }
      });
      // An immunisation register keeps a column for each dose: one target per dose of the schedule.
      if (pid === 'epi') {
        doseList(p, opts && opts.country).forEach(function (d) {
          out.push({ id: 'epi.dose.' + d.code, label: d.label + ' (dose given)', group: 'epi', groupLabel: def.label, type: 'dose', dose: d.code });
        });
      }
    });
    return out;
  }

  /* The immunisation schedule's doses, for the columns of an immunisation register and the
   * list column ("BCG, OPV 0, Penta 1"). Each dose's header words come from its name in the
   * schedule and from its code, with the other names clinics write (pentavalent, pneumococcal,
   * measles). Kept in DOSE_SYN by code, so the header scoring can read them. */
  var DOSE_ALIAS = {
    opv: ['opv', 'polio', 'bopv'], ipv: ['ipv'], penta: ['penta', 'pentavalent', 'dpt hepb hib', 'dtp hepb hib', 'dpt'],
    hexa: ['hexa', 'hexavalent', 'dtap ipv hib hepb'], pcv: ['pcv', 'pneumococcal', 'pneumo'], rota: ['rota', 'rotavirus'],
    mr: ['mr', 'measles rubella', 'measles', 'mcv'], measles: ['measles', 'measles rubella', 'mr', 'mcv'], hpv: ['hpv'],
    hepb: ['hepb', 'hep b', 'hepatitis b'], bcg: ['bcg']
  };
  var DOSE_SYN = {};
  function doseWords(code, label) {
    var out = [], m = /^([a-z]+)(\d*)$/.exec(code), n = m ? m[2] : '';
    function add(w) { w = norm(w); if (w && out.indexOf(w) < 0 && out.indexOf('~' + w) < 0) out.push(w.indexOf(' ') < 0 ? '~' + w : w); }
    add(label);
    add(code);
    if (m && n) add(m[1] + ' ' + n);
    if (m && DOSE_ALIAS[m[1]]) DOSE_ALIAS[m[1]].forEach(function (a) { if (n) { add(a + ' ' + n); add(a + n); } else add(a); });
    // A booster's code ends in b (dptb, opvb): "DPT booster", "OPV booster".
    var b = /^([a-z]+?)b$/.exec(code);
    if (b && !n) add(b[1] + ' booster');
    return out;
  }
  function doseList(p, country) {
    var sched = p && typeof p.epiSchedule === 'function' ? p.epiSchedule(country) : null;
    var out = [], seen = {};
    arr(sched && sched.visits).forEach(function (v) {
      arr(v && v.doses).forEach(function (d) {
        var code = d && str(d[0]);
        if (!code || seen[code]) return;
        seen[code] = true;
        DOSE_SYN[code] = doseWords(code, d[1] || code);
        out.push({ code: code, label: str(d[1]) || code });
      });
    });
    return out;
  }
  /** The dose codes a cell lists ("BCG, OPV 0; Penta 1"), and the words that matched none. */
  function readDoseList(raw, codes) {
    var found = [], unknown = [];
    String(raw).split(/[,;\/|+\n]+/).forEach(function (tok) {
      var n = norm(tok);
      if (!n) return;
      var hit = '';
      for (var i = 0; i < codes.length && !hit; i++) {
        var words = DOSE_SYN[codes[i]] || [];
        for (var k = 0; k < words.length; k++) {
          var w = words[k].charAt(0) === '~' ? words[k].slice(1) : words[k];
          if (w === n || w === n.replace(/ /g, '')) { hit = codes[i]; break; }
        }
      }
      if (hit) { if (found.indexOf(hit) < 0) found.push(hit); } else unknown.push(tok.trim());
    });
    return { codes: found, unknown: unknown };
  }

  function synOf(id) {
    for (var i = 0; i < PATIENT_FIELDS.length; i++) if (PATIENT_FIELDS[i].id === id) return { syn: PATIENT_FIELDS[i].syn, soft: [] };
    var dot = id.indexOf('.');
    if (dot < 0) return null;
    if (id.indexOf('epi.dose.') === 0) return DOSE_SYN[id.slice(9)] ? { syn: DOSE_SYN[id.slice(9)], soft: [], pid: 'epi' } : null;
    var reg = REGISTER_HINTS[id.slice(0, dot)];
    var h = reg && reg.fields[id.slice(dot + 1)];
    return h ? { syn: h.syn || [], soft: h.soft || [], pid: id.slice(0, dot) } : null;
  }

  function scoreHeader(h, id, ctx, label) {
    var s = synOf(id);
    if (!s || !h) return 0;
    // A header that is the field's own label (the blank template's) is an exact match.
    if (label && h === norm(label)) return 10;
    var best = 0, words = h.split(' ');
    function consider(list, exactScore) {
      list.forEach(function (raw) {
        var anchor = raw.charAt(0) === '~';
        var syn = anchor ? raw.slice(1) : raw;
        if (h === syn) { best = Math.max(best, exactScore); return; }
        var multi = syn.indexOf(' ') > -1;
        var cover = syn.length / h.length;
        if (multi && (' ' + h + ' ').indexOf(' ' + syn + ' ') > -1) best = Math.max(best, 5 + cover);
        else if (anchor && words.indexOf(syn) > -1) best = Math.max(best, 4 + cover);
      });
    }
    consider(s.syn, 10);
    if (s.pid && ctx[s.pid]) consider(s.soft, 8);
    return best;
  }

  /** Which registers the header row points at: their number column, or a column that names one of
   *  their fields and no other register's. A word two registers share ("Adherence", "Regimen",
   *  "Weight") points at neither; the file's other columns decide. */
  function registerContext(normHeaders, tlist) {
    var ctx = {}, all = {};
    REGISTER_IDS.forEach(function (pid) { all[pid] = true; });
    var regTargets = arr(tlist).filter(function (t) { return t.group !== 'patient'; });
    normHeaders.forEach(function (h) {
      REGISTER_IDS.forEach(function (pid) { if (REGISTER_HINTS[pid].signals.indexOf(h) > -1) ctx[pid] = true; });
      var strong = {}, any = {}, nAny = 0;
      regTargets.forEach(function (t) {
        if (scoreHeader(h, t.id, {}, t.label) >= 5) strong[t.group] = true;
        if (scoreHeader(h, t.id, all, t.label) >= 5 && !any[t.group]) { any[t.group] = true; nAny++; }
      });
      if (nAny === 1) for (var pid in strong) if (has(strong, pid)) ctx[pid] = true;
    });
    return ctx;
  }

  function columnValues(table, ci) {
    var out = [];
    arr(table && table.rows).forEach(function (r) { if (nonBlank(r[ci])) out.push(String(r[ci]).trim()); });
    return out;
  }

  /**
   * Suggest which Phila field each column fills.
   * Returns { columns: [{ index, header, field, samples }], dateOrder: { [index]: 'dmy'|'mdy' }, registers: [...] }.
   * `field` is '' for a column to leave out. Each field is given to one column at most.
   */
  function suggestMapping(table, opts) {
    var headers = arr(table && table.headers);
    var normed = headers.map(norm);
    var tlist = targets(opts);
    var ctx = registerContext(normed, tlist);
    var pointed = Object.keys(ctx).length > 0;
    var cand = [];
    normed.forEach(function (h, ci) {
      tlist.forEach(function (t) {
        var sc = scoreHeader(h, t.id, ctx, t.label);
        // Once the file has shown which registers it holds, another register's field ranks below theirs:
        // "Adherence" in a hypertension register is the hypertension register's.
        if (sc > 0 && pointed && t.group !== 'patient' && !ctx[t.group]) sc = Math.max(0.5, sc - 3);
        if (sc > 0) cand.push({ ci: ci, id: t.id, sc: sc });
      });
    });
    cand.sort(function (a, b) { return (b.sc - a.sc) || (a.ci - b.ci); });
    var byCol = {}, used = {};
    cand.forEach(function (c) {
      if (has(byCol, c.ci) || used[c.id]) return;
      byCol[c.ci] = c.id; used[c.id] = true;
    });
    var hid = hidApi(opts);
    var columns = headers.map(function (h, ci) {
      var values = columnValues(table, ci);
      var field = byCol[ci] || '';
      // A column of Phila Health IDs is one, whatever its header says.
      if (values.length && (field === '' || field === 'sourceId') && !used.patientId) {
        var ok = values.filter(function (v) { return hid.validHealthId(v); }).length;
        if (ok / values.length >= 0.8) { used.patientId = true; field = 'patientId'; }
      }
      return { index: ci, header: h, field: field, samples: values.slice(0, 3) };
    });
    return { columns: columns, dateOrder: dateOrders(table, columns, opts), registers: registersOf(columns) };
  }

  function fieldType(id, opts) {
    var t = targets(opts);
    for (var i = 0; i < t.length; i++) if (t[i].id === id) return t[i].type;
    return '';
  }

  /** The date order of every date column, from its own values. */
  function dateOrders(table, columns, opts) {
    var out = {};
    arr(columns).forEach(function (c) {
      if (c.field && fieldType(c.field, opts) === 'date') out[c.index] = detectDateOrder(columnValues(table, c.index));
    });
    return out;
  }

  function registersOf(columns) {
    var seen = {};
    arr(columns).forEach(function (c) {
      var dot = c.field ? c.field.indexOf('.') : -1;
      if (dot > 0) seen[c.field.slice(0, dot)] = true;
    });
    return REGISTER_IDS.filter(function (pid) { return seen[pid]; });
  }

  /* ================================================================== *
   * 2b. Reading each row into a draft record
   * ================================================================== */
  function quote(v) { return '“' + String(v).replace(/\s+/g, ' ').slice(0, 60) + '”'; }

  function readNumber(raw, def) {
    var s = String(raw).trim().replace(/\s+/g, '');
    if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
    else if (def && def.max > 1000 && /^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    else if (/^-?\d+,\d+$/.test(s)) s = s.replace(',', '.');
    var m = /^(-?\d+(?:\.\d+)?)(?:[a-z%\/\[\]{}]*)$/i.exec(s);
    return m ? parseFloat(m[1]) : null;
  }

  var UNDETECTED = /^(<\s*\d+|less than \d+|below \d+|ldl|tnd|target not detected|not detected|undetectable|undetected|lower than detectable)/;

  /**
   * Read every row of a parsed table into drafts:
   * [{ n, line, label, raw, enc, errors, warnings, notes }]. `enc` holds only
   * what the file said; build() adds the rest. Nothing is written.
   * opts: programmes, now, dateOrder (from suggestMapping, changeable on screen).
   */
  function fromTable(table, mapping, opts) {
    var o = opts || {};
    var now = nowOf(o);
    var todayLabel = today(now);
    var hid = hidApi(o);
    var tindex = {};
    targets(o).forEach(function (t) { tindex[t.id] = t; });
    var cols = arr(mapping && mapping.columns).filter(function (c) { return c.field && tindex[c.field]; });
    var doseCodes = Object.keys(tindex).filter(function (id) { return tindex[id].type === 'dose'; }).map(function (id) { return tindex[id].dose; });
    var orders = (o.dateOrder || (mapping && mapping.dateOrder)) || {};
    var drafts = [];

    arr(table && table.rows).forEach(function (row, ri) {
      var line = arr(table.lines)[ri] || (ri + 2);
      var d = { n: ri + 1, line: line, label: '', raw: row.slice(), enc: { answers: {} }, errors: [], warnings: [], notes: [] };
      var v = {};
      cols.forEach(function (c) {
        var raw = String(row[c.index] == null ? '' : row[c.index]).trim();
        if (raw) v[c.field] = { raw: raw, ci: c.index, header: c.header };
      });
      var enc = d.enc;
      function warn(msg) { d.warnings.push(msg); }
      function date(field, future, what) {
        var cell = v[field];
        if (!cell) return '';
        var r = parseDate(cell.raw, { order: orders[cell.ci], future: future, now: now });
        if (!r) return '';
        if (r.error) { warn(what + ' ' + quote(cell.raw) + ' ' + r.error + '; left blank.'); return ''; }
        if (!future && r.iso > todayLabel) { warn(what + ' ' + quote(cell.raw) + ' is in the future; left blank.'); return ''; }
        if (r.note) warn(what + ' ' + quote(cell.raw) + ' ' + r.note + ' (' + r.iso + ').');
        return r.iso;
      }

      // ---- identity ----
      var name = v.name ? v.name.raw : [v.firstName && v.firstName.raw, v.lastName && v.lastName.raw].filter(Boolean).join(' ');
      name = name.replace(/\s+/g, ' ').trim();
      if (name) enc.name = name;
      else d.errors.push('No name in this row.');
      d.label = name || ('Row ' + d.n);

      if (v.sex) {
        var sx = readSex(v.sex.raw);
        if (sx) enc.sex = sx; else warn('Sex ' + quote(v.sex.raw) + ' was not read; left blank.');
      }
      var dob = date('dob', false, 'Date of birth');
      if (dob && dob < '1900-01-01') { warn('Date of birth ' + quote(v.dob.raw) + ' is before 1900; left blank.'); dob = ''; }
      if (dob) enc.dob = dob;
      var recordDate = date('recordDate', false, 'Record date');
      if (recordDate) enc.capturedAt = labelToInstant(recordDate);
      if (v.age) {
        var age = parseAge(v.age.raw);
        if (age === null || age < 0 || age > 120) warn('Age ' + quote(v.age.raw) + ' was not read; left blank.');
        else if (dob) {
          var at = recordDate || todayLabel;
          var years = (Date.parse(at + 'T12:00:00Z') - Date.parse(dob + 'T12:00:00Z')) / (365.25 * DAY);
          if (Math.abs(years - age) > 1.5) warn('Age ' + quote(v.age.raw) + ' and date of birth disagree; the date of birth is kept.');
        } else enc.answers.age = age;
      }
      if (v.phone) {
        var ph = v.phone.raw;
        if (/^\d(\.\d+)?e\+?\d+$/i.test(ph)) warn('Phone ' + quote(ph) + ' was changed into a number by the spreadsheet; left blank. Format the column as text and save again.');
        else {
          enc.phone = ph;
          if (ph.replace(/\D/g, '').length < 7) warn('Phone ' + quote(ph) + ' looks too short; kept as written.');
        }
      }
      if (v.patientId) {
        if (hid.validHealthId(v.patientId.raw)) enc.patientId = hid.formatHealthId(v.patientId.raw);
        else {
          warn('Health ID ' + quote(v.patientId.raw) + ' fails its check character' + (v.sourceId ? '; left out.' : '; kept as the number in your old register.'));
          if (!v.sourceId) enc.sourceId = v.patientId.raw;
        }
      }
      if (v.nationalId) enc.nationalId = v.nationalId.raw;
      if (v.sourceId) enc.sourceId = v.sourceId.raw;
      if (v.area) enc.area = v.area.raw.replace(/\s+/g, ' ');
      if (v.consent) {
        var c = readBool(v.consent.raw);
        if (c === null) warn('Consent ' + quote(v.consent.raw) + ' was not read; consent stays unknown.');
        else {
          enc.consent = { asked: true, given: c };
          if (recordDate) enc.consent.at = enc.capturedAt;
        }
      }
      if (v.note) d.notes.push(v.note.raw);

      // ---- register fields ----
      var progs = {};
      cols.forEach(function (col) {
        var id = col.field, dot = id.indexOf('.');
        if (dot < 0 || !v[id]) return;
        var pid = id.slice(0, dot), fid = id.slice(dot + 1), t = tindex[id], raw = v[id].raw;
        var state = progs[pid] || (progs[pid] = {});
        var label = t.label;
        if (fid === 'edd') {
          var edd = date(id, true, label);
          if (edd) state.__edd = edd;
          return;
        }
        if (t.type === 'dose') {
          // A column for one dose: a date, a tick or a yes says it was given; a no or a dash that it was not.
          var given = readBool(raw);
          if (given === null && /^[-–—]$/.test(raw)) given = false;
          if (given === null && raw === '√') given = true;
          if (given === null) {
            var when = parseDate(raw, { order: orders[v[id].ci], now: now });
            if (when && !when.error && when.iso <= todayLabel) given = true;
          }
          if (given === true) (state.__doses || (state.__doses = [])).push(t.dose);
          else if (given === null) { warn(label + ' ' + quote(raw) + ' was not read as given or not given; kept in the note.'); d.notes.push(label + ' in the file: ' + raw); }
          return;
        }
        if (t.type === 'doses') {
          var listed = readDoseList(raw, doseCodes);
          listed.codes.forEach(function (code) { (state.__doses || (state.__doses = [])).push(code); });
          if (listed.unknown.length) {
            warn(label + ': ' + listed.unknown.map(quote).join(', ') + ' ' + (listed.unknown.length === 1 ? 'is' : 'are') + ' not a dose of this schedule; kept in the note.');
            d.notes.push(label + ' in the file: ' + raw);
          }
          return;
        }
        if (t.type === 'date') {
          var val = date(id, !!FUTURE_DATES[id], label);
          if (val) state[fid] = val;
        } else if (t.type === 'number') {
          var low = fid === 'lastVl' && UNDETECTED.test(raw.toLowerCase().replace(/\s+/g, ' ').trim());
          var num = low ? 0 : readNumber(raw, t);
          if (low) { warn(label + ' ' + quote(raw) + ' read as below detection (0).'); d.notes.push(label + ' in the file: ' + raw); }
          if (num === null) { warn(label + ' ' + quote(raw) + ' is not a number; left blank.'); d.notes.push(label + ' in the file: ' + raw); }
          else if ((t.min !== undefined && num < t.min) || (t.max !== undefined && num > t.max)) {
            warn(label + ' ' + quote(raw) + ' is outside ' + t.min + ' to ' + t.max + '; left blank.');
            d.notes.push(label + ' in the file: ' + raw);
          } else state[fid] = num;
        } else if (t.type === 'choice') {
          var ch = readChoice(raw, t.options || [], CHOICE_WORDS[id]);
          if (ch) state[fid] = ch;
          else { warn(label + ' ' + quote(raw) + ' is not one of the register’s choices; kept in the note.'); d.notes.push(label + ' in the file: ' + raw); }
        } else if (t.type === 'boolean') {
          var b = readBool(raw);
          if (b === null) { warn(label + ' ' + quote(raw) + ' was not read as yes or no; kept in the note.'); d.notes.push(label + ' in the file: ' + raw); }
          else state[fid] = b;
        } else {
          state[fid] = raw;
        }
      });
      if (progs.anc && progs.anc.__edd) {
        var lmpFromEdd = dateLabelFrom(Date.parse(progs.anc.__edd + 'T12:00:00Z') - 280 * DAY);
        if (!progs.anc.lmp) progs.anc.lmp = lmpFromEdd;
        else if (Math.abs(Date.parse(progs.anc.lmp + 'T12:00:00Z') - Date.parse(lmpFromEdd + 'T12:00:00Z')) > 14 * DAY) {
          warn('LMP and expected delivery date are more than two weeks apart; the LMP is kept.');
        }
        delete progs.anc.__edd;
      }
      if (progs.epi && progs.epi.__doses) {
        // The doses given, once each, in the schedule's order.
        var gotDose = {};
        progs.epi.__doses.forEach(function (c) { gotDose[c] = true; });
        var doses = doseCodes.filter(function (c) { return gotDose[c]; });
        if (doses.length) progs.epi.doses = doses;
        delete progs.epi.__doses;
      }
      var any = false;
      for (var pid in progs) {
        if (!has(progs, pid)) continue;
        if (Object.keys(progs[pid]).length) {
          any = true;
          // The immunisation, nutrition and cervical registers keep the person's date of birth in their own entry.
          if (REGISTER_DOB[pid] && enc.dob && !progs[pid].dob) progs[pid].dob = enc.dob;
        } else delete progs[pid];
      }
      if (any) enc.programmes = progs;
      // A woman on the antenatal or cervical screening register: filed as female when the file gives no
      // sex, so the register's sex-specific schedules apply to her.
      for (var fem in REGISTER_FEMALE) if (has(REGISTER_FEMALE, fem) && progs[fem] && !enc.sex) enc.sex = 'Female';
      drafts.push(d);
    });
    return drafts;
  }

  /* A noon-UTC label carrier back to its label (see the dates rule: whole-day
   * arithmetic on a carrier cannot cross a day boundary in any zone). */
  function dateLabelFrom(ms) {
    var c = new Date(ms);
    return dateLabel(c.getUTCFullYear(), c.getUTCMonth() + 1, c.getUTCDate());
  }

  /* ================================================================== *
   * 2c. The preview: checks and likely duplicates, for drafts from any source
   * ================================================================== */
  function nameKey(s) {
    var n = norm(s);
    return n ? n.split(' ').filter(Boolean).sort().join(' ') : '';
  }
  function phoneKey(s) {
    var d = String(s || '').replace(/\D/g, '');
    return d.length >= 7 ? d.slice(-9) : '';
  }
  function idKey(s) { return norm(s).replace(/ /g, ''); }
  function anonymous(name) { return !str(name) || name === '(anonymous)'; }

  function newIndex() {
    return { hid: Object.create(null), nat: Object.create(null), src: Object.create(null),
      nameDob: Object.create(null), phone: Object.create(null), enc: Object.create(null) };
  }
  function push(map, key, who) {
    if (!key) return;
    var list = map[key] || (map[key] = []);
    for (var i = 0; i < list.length; i++) if (list[i].key === who.key) return;
    list.push(who);
  }
  function indexPerson(idx, p, hid) {
    var pid = hid.normaliseHealthId(p.patientId);
    if (pid.length === 9) push(idx.hid, pid, p);
    push(idx.nat, idKey(p.nationalId), p);
    push(idx.src, idKey(p.sourceId), p);
    if (!anonymous(p.name) && p.dob) push(idx.nameDob, nameKey(p.name) + '|' + p.dob, p);
    push(idx.phone, phoneKey(p.phone), p);
    arr(p.ids).forEach(function (id) { idx.enc[id] = p; });
  }

  /* People from the encounters on this device, grouped the way the roster groups
   * them (Health ID, else the name-and-area key, else the encounter), with the
   * latest non-empty value of each identity field. */
  function existingIndex(encounters, hid) {
    var list = arr(encounters).filter(isObj).slice().sort(function (a, b) {
      // Plain character order (ISO times), the same on every device and in the
      // server's Python port (server/fhir_r4.py), which a locale's collation is not.
      var x = String(a.capturedAt || ''), y = String(b.capturedAt || '');
      return x === y ? 0 : (x < y ? -1 : 1);
    });
    var people = Object.create(null), order = [];
    list.forEach(function (e) {
      var pid = hid.normaliseHealthId(e.patientId);
      var key = pid.length === 9 ? 'id:' + pid : str(e.patientKey) ? 'key:' + String(e.patientKey).toLowerCase() : 'enc:' + e.id;
      var p = people[key];
      if (!p) { p = people[key] = { key: key, name: '', patientId: '', patientKey: '', dob: '', phone: '', nationalId: '', sourceId: '', ids: [] }; order.push(key); }
      if (!anonymous(e.name)) p.name = e.name;
      if (str(e.patientId) && pid.length === 9) p.patientId = hid.formatHealthId(e.patientId);
      if (str(e.patientKey)) p.patientKey = e.patientKey;
      ['dob', 'phone', 'nationalId', 'sourceId'].forEach(function (k) { if (str(e[k])) p[k] = e[k]; });
      if (e.id != null) p.ids.push(String(e.id));
    });
    var idx = newIndex();
    order.forEach(function (k) { indexPerson(idx, people[k], hid); });
    return idx;
  }

  function sharesNameToken(a, b) {
    var x = nameKey(a).split(' '), y = nameKey(b).split(' ');
    for (var i = 0; i < x.length; i++) if (x[i] && y.indexOf(x[i]) > -1) return true;
    return false;
  }

  /* Likely matches for one draft: [{ reasons, strong, who }]. Strong means the
   * same identifier, or the same name and date of birth; a shared phone alone is
   * weak (one phone often serves a household). */
  function findMatches(enc, idx, hid, inFile, identityOff, person) {
    var found = {}, order = [];
    function hit(who, reason, strong) {
      if (!who) return;
      var m = found[who.key];
      if (!m) { m = found[who.key] = { reasons: [], strong: false, inFile: !!inFile, who: { key: who.key, name: who.name || '', patientId: who.patientId || '', patientKey: who.patientKey || '', row: who.row || 0 } }; order.push(who.key); }
      if (m.reasons.indexOf(reason) < 0) m.reasons.push(reason);
      if (strong) m.strong = true;
    }
    // A child is often registered under the mother's national ID: the number settles it unless the rest names someone else.
    function byNumber(w) {
      return !root.PhilaFHIR || !root.PhilaFHIR.otherPerson(
        { name: w.name, dob: w.dob, nationalId: w.nationalId, patientKey: w.person ? 'p_' + w.person : w.patientKey, capturedAt: enc.capturedAt },
        { enc: { name: enc.name, dob: enc.dob, nationalId: enc.nationalId }, person: person });
    }
    function each(list, reason, strong) { arr(list).forEach(function (w) { hit(w, reason, typeof strong === 'function' ? strong(w) : strong); }); }
    // The same record id (a FHIR bundle brought in twice) needs no personal data to match.
    if (enc.id != null && idx.enc[enc.id]) hit(idx.enc[enc.id], 'already brought in', true);
    if (identityOff) return order.map(function (k) { return found[k]; });
    var pid = hid.normaliseHealthId(enc.patientId);
    if (pid.length === 9) each(idx.hid[pid], 'same Health ID', true);
    each(idx.nat[idKey(enc.nationalId)], 'same national ID', byNumber);
    each(idx.src[idKey(enc.sourceId)], 'same number in the old register', function (w) { return sharesNameToken(w.name, enc.name); });
    if (!anonymous(enc.name) && enc.dob) each(idx.nameDob[nameKey(enc.name) + '|' + enc.dob], 'same name and date of birth', true);
    each(idx.phone[phoneKey(enc.phone)], 'same phone number', false);
    return order.map(function (k) { return found[k]; });
  }

  var DECLINED = 'The file records that consent was declined: kept without name, address, phone, date of birth or identifiers.';
  var ANOTHER_PERSON = 'This visit is already held under another person. It was left as it is: a file cannot move a visit from one person to another.';
  var NOT_RECORDED = 'What was sent includes the patient’s refusal of consent. The refusal was NOT recorded, and the visit held was left as it is. ' +
    'To record the refusal, send the same visit again with an empty patient: no name, date of birth, number or anything else about the person.';
  var REFUSAL_STAYS = 'The refusal of consent stays: nothing sent for a visit already held can remove it. No name, address, phone, date of birth or number was taken from what was sent. ' +
    'Consent given later is recorded on the patient’s next visit.';

  function refuses(c) { return isObj(c) && c.asked !== false && !c.given; }

  /* The checks every draft passes, whichever file it came from. */
  function checkDraft(d, now, hid) {
    var e = d.enc;
    var todayLabel = today(now);
    if (e.consent && e.consent.asked && !e.consent.given) {
      d.warnings.push(DECLINED);
    }
    if (str(e.patientId)) {
      if (hid.validHealthId(e.patientId)) e.patientId = hid.formatHealthId(e.patientId);
      else {
        d.warnings.push('Health ID ' + quote(e.patientId) + ' fails its check character; ' +
          (e.sourceId ? 'left out.' : 'kept as the number in your old register.'));
        if (!e.sourceId) e.sourceId = e.patientId;
        delete e.patientId;
      }
    }
    if (e.capturedAt) {
      var t = instantOf(e.capturedAt);
      if (isNaN(t)) { d.warnings.push('The record date was not read; today is used.'); delete e.capturedAt; }
      else if (t > now.getTime() + DAY) { d.warnings.push('The record date is in the future; today is used.'); delete e.capturedAt; }
    }
    if (e.dob && (!/^\d{4}-\d{2}-\d{2}$/.test(e.dob) || e.dob > todayLabel)) {
      d.warnings.push('Date of birth ' + quote(e.dob) + ' was not read; left blank.');
      delete e.dob;
    }
  }

  /* A visit whose id is known already, on this device or earlier in the file: it must be the same person's,
   * and what this file does to the consent held is said before anyone chooses. Only PhilaFHIR gives a draft an id. */
  function checkAgainstHeld(d, seen, now) {
    var F = root.PhilaFHIR, e = d.enc, held = seen[seen.length - 1].consent;
    if (seen.some(function (x) { return F.otherPerson(x, d); })) d.errors.push(ANOTHER_PERSON);
    var changes = '';
    if (refuses(held)) {
      if (!refuses(e.consent) && (e.consent || !anonymous(e.name) || e.patientId || e.nationalId || e.sourceId || e.dob || e.phone || e.area)) changes = REFUSAL_STAYS;
    } else if (refuses(e.consent)) {
      if (d.errors.length) d.errors.push(NOT_RECORDED);
      else if (F.consentOnto(held, e.consent, now.getTime()).given) changes = 'The visit held has a yes to consent dated after the refusal in the file, so the yes stays.';
    }
    if (d.errors.length || changes) d.warnings = d.warnings.filter(function (w) { return w !== DECLINED; });
    if (changes && !d.errors.length) d.warnings.push(changes);
  }

  /**
   * Check drafts and look for the same person on this device or earlier in the
   * file. Returns { kind, fileName, rows, counts, registers }; each row gains
   * `matches` and an `action`: 'import', 'skip' (a problem or a likely duplicate)
   * or, chosen on screen, 'merge' (file the record under the matched patient).
   * opts: existing (encounters on this device), programmes, now, kind, fileName.
   */
  function previewRecords(drafts, opts) {
    var o = opts || {};
    var now = nowOf(o);
    var hid = hidApi(o);
    var idx = existingIndex(o.existing, hid);
    var fileIdx = newIndex();
    var visits = Object.create(null); // by record id: the visit held, then this file's own
    arr(o.existing).forEach(function (x) { if (isObj(x) && x.id != null) visits[x.id] = [x]; });
    var rows = arr(drafts).map(function (d) {
      if (!isArr(d.errors)) d.errors = [];
      if (!isArr(d.warnings)) d.warnings = [];
      if (!isArr(d.notes)) d.notes = [];
      if (!isObj(d.enc)) d.enc = {};
      checkDraft(d, now, hid);
      var e = d.enc;
      if (e.id != null) {
        var before = visits[e.id];
        if (before) checkAgainstHeld(d, before, now);
        if (!d.errors.length) {
          var asHeld = clone(e);
          if (d.person) asHeld.patientKey = 'p_' + d.person;
          if (before) {
            var was = before[before.length - 1].consent;
            asHeld.consent = e.consent ? root.PhilaFHIR.consentOnto(was, e.consent, now.getTime()) : was;
          }
          visits[e.id] = (before || []).concat([asHeld]);
        }
      }
      var declined = e.consent && e.consent.asked && !e.consent.given;
      // A declined consent keeps no identity, so it is matched on its record id only.
      // A visit of another person is a problem, and is not offered as the same one.
      d.matches = d.errors.indexOf(ANOTHER_PERSON) > -1 ? [] : findMatches(e, idx, hid, false, declined, d.person).concat(declined ? [] : findMatches(e, fileIdx, hid, true, false, d.person));
      d.action = d.errors.length ? 'skip' : (d.matches.some(function (m) { return m.strong; }) ? 'skip' : 'import');
      if (!declined && !d.errors.length) {
        indexPerson(fileIdx, { key: 'row:' + d.n, row: d.n, name: e.name, patientId: e.patientId, dob: e.dob, phone: e.phone,
          nationalId: e.nationalId, sourceId: e.sourceId, person: d.person, ids: [] }, hid);
      }
      return d;
    });
    var registers = {};
    rows.forEach(function (r) { if (r.enc.programmes) for (var k in r.enc.programmes) if (has(r.enc.programmes, k)) registers[k] = true; });
    return { kind: o.kind || 'csv', fileName: o.fileName || '', rows: rows, counts: countRows(rows), registers: Object.keys(registers) };
  }

  /** Totals for the screen: total, ready (will be written), problems, duplicates, warned, skipped. */
  function countRows(rows) {
    var c = { total: 0, ready: 0, problems: 0, duplicates: 0, warned: 0, skipped: 0, merged: 0 };
    arr(rows).forEach(function (r) {
      c.total++;
      if (r.errors.length) c.problems++;
      if (r.matches && r.matches.length) c.duplicates++;
      if (r.warnings.length) c.warned++;
      if (!r.errors.length && (r.action === 'import' || r.action === 'merge')) { c.ready++; if (r.action === 'merge') c.merged++; }
      else c.skipped++;
    });
    return c;
  }

  /** Set one row's action and recount. A row with a problem cannot be written. */
  function setAction(preview, n, action) {
    arr(preview && preview.rows).forEach(function (r) {
      if (r.n !== n || r.errors.length) return;
      if (action === 'merge' && !(r.matches && r.matches.length)) return;
      r.action = action;
    });
    preview.counts = countRows(preview.rows);
    return preview;
  }

  /* ================================================================== *
   * 3. Writing
   * ================================================================== */
  var seq = 0;
  function newId(now, n) {
    seq = (seq + 1) % 1679616;
    return 'imp_' + now.getTime().toString(36) + '_' + n.toString(36) + '_' + seq.toString(36) + Math.random().toString(36).slice(2, 6);
  }

  /**
   * Turn the rows to write into encounters ready for PhilaStore.save.
   * opts: programmes, now, issueIds (default true: a new patient with no Health
   * ID gets one), staff { facilityId, setting, chwId, chwName } (who brought the
   * records in, and where they are held), existing (encounters on this device).
   *
   * A visit from a FHIR file keeps its record id, so saving it again saves onto the
   * one held. With `existing`, such a row is the held visit with what the file
   * carries put onto it (PhilaFHIR.ontoHeld): what the file leaves out, a level or a
   * referral above all, is never cleared. A screen must pass it.
   */
  function build(preview, opts) {
    var o = opts || {};
    var now = nowOf(o);
    var stamp = now.toISOString();
    var hid = hidApi(o);
    var staff = o.staff || {};
    var kind = (preview && preview.kind) || 'csv';
    var file = (preview && preview.fileName) || '';
    var assigned = {};
    var out = [];
    var held = {};
    arr(o.existing).forEach(function (x) { if (isObj(x) && x.id != null) held['id:' + x.id] = x; });
    arr(preview && preview.rows).forEach(function (r) {
      if (r.errors.length || (r.action !== 'import' && r.action !== 'merge')) return;
      var e = clone(r.enc) || {};
      if (e.id == null) e.id = newId(now, r.n);
      if (!isObj(e.answers)) e.answers = {};
      // A source that gives no level gives none: nobody triaged this visit here, so it is stored without one and never as Green.
      if (!e.riskLevel) e.riskLevel = null;
      if (!isArr(e.flags)) e.flags = [];
      if (!isArr(e.suspectedConditions)) e.suspectedConditions = [];
      if (typeof e.recommendation !== 'string') e.recommendation = '';
      if (typeof e.referral !== 'boolean') e.referral = false;
      if (!e.referralUrgency) e.referralUrgency = e.referral ? 'routine' : 'none';
      if (e.engineVersion === undefined) e.engineVersion = null;
      var c = e.consent;
      e.consent = (c && c.asked) ? { asked: true, given: !!c.given } : { asked: false, given: false };
      if (c && c.asked && c.at) e.consent.at = c.at;
      var declined = e.consent.asked && !e.consent.given;
      if (declined) {
        // Phila's rule for a declined consent: the record is kept without identity.
        e.name = '(anonymous)'; e.area = '';
        delete e.patientId; delete e.dob; delete e.phone; delete e.nationalId; delete e.sourceId; delete e.patientKey;
        // The registers keep a date of birth and a card number of their own: one rule, fhir.js.
        if (isObj(e.programmes)) e.programmes = (root.PhilaFHIR || require('./fhir.js')).unnamed(e.programmes, e.capturedAt || stamp);
      } else {
        if (r.action === 'merge' && r.matches && r.matches.length) {
          var m = r.matches.filter(function (x) { return x.strong; })[0] || r.matches[0];
          var who = m.inFile ? assigned[m.who.row] : m.who;
          if (who && who.patientId) e.patientId = who.patientId;
          else if (who && who.patientKey) e.patientKey = who.patientKey;
        }
        if (!e.patientId && o.issueIds !== false && !anonymous(e.name)) e.patientId = hid.newHealthId();
        // Never from the name: r.person is the source's own patient (a FHIR Patient), else the record stands alone.
        if (!e.patientKey && !anonymous(e.name)) e.patientKey = 'p_' + String(r.person || e.id).toLowerCase();
      }
      if (!e.capturedAt) e.capturedAt = stamp;
      e.updatedAt = stamp;
      if (!e.facilityId && staff.facilityId) e.facilityId = staff.facilityId;
      if (!e.setting && staff.setting) e.setting = staff.setting;
      if (!e.visitType) e.visitType = 'import';
      e.source = 'import';
      e.importedFrom = { kind: kind, at: stamp, row: r.line || r.n };
      if (r.person && !declined) e.importedFrom.person = r.person; // the source's own Patient, for the next file (PhilaFHIR.otherPerson)
      if (file) e.importedFrom.file = file;
      if (staff.chwId || staff.chwName) e.importedFrom.by = staff.chwName || staff.chwId;
      var where = file ? 'Brought in from ' + file + (kind === 'csv' ? ', line ' + (r.line || r.n) : '') + '.' : 'Brought in from earlier records.';
      e.clinicalNote = [e.clinicalNote, where].concat(arr(r.notes)).filter(Boolean).map(function (s) {
        return /[.!?]$/.test(s) ? s : s + '.';
      }).join(' ');
      e.synced = false;
      if (isObj(e.programmes)) {
        for (var k in e.programmes) if (has(e.programmes, k) && !(isObj(e.programmes[k]) && Object.keys(e.programmes[k]).length)) delete e.programmes[k];
        if (!Object.keys(e.programmes).length) delete e.programmes;
      }
      if (!Object.keys(e.answers).length) e.answers = {};
      if (o.existing) {
        // Only PhilaFHIR gives a row an id that can be held already, so it is always loaded here.
        if (held['id:' + e.id]) {
          e = root.PhilaFHIR.ontoHeld(held['id:' + e.id], e, r);
          if (!e) { r.errors.push(ANOTHER_PERSON); if (declined) r.errors.push(NOT_RECORDED); return; } // the visit held changed since the check screen
          e.synced = false;
        }
        held['id:' + e.id] = e; // the same visit twice in one file is one visit
      }
      out.push(e);
      assigned[r.n] = { patientId: e.patientId || '', patientKey: e.patientKey || '' };
    });
    return out;
  }

  /**
   * Save built encounters through the store (PhilaStore). Resolves with the count
   * once the background write has finished. Throws, like every store write, when
   * the device is locked.
   */
  function commit(store, encounters) {
    var list = arr(encounters);
    if (!list.length) return Promise.resolve(0);
    store.save(list);
    var flushed = typeof store.flushed === 'function' ? store.flushed() : null;
    return Promise.resolve(flushed).then(function () { return list.length; });
  }

  /* ================================================================== *
   * Files to give back: the rows left out, and a blank sheet to fill
   * ================================================================== */
  function csvCell(v) {
    var s = String(v == null ? '' : v);
    // A cell that a spreadsheet would run as a formula is written as text.
    if (/^[=@\t\r]/.test(s) || /^[+\-][^\d\s]/.test(s)) s = "'" + s;
    return /[",\n\r;]|^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  /** The rows that were not written, as CSV with the reason in a last column. */
  function leftOutCsv(preview, table) {
    var rows = arr(preview && preview.rows).filter(function (r) { return r.errors.length || r.action === 'skip'; });
    var head = (table && table.headers && preview.kind === 'csv') ? table.headers.slice() : ['Record'];
    head.push('Why it was left out');
    var lines = [head.map(csvCell).join(',')];
    rows.forEach(function (r) {
      var why = r.errors.length ? r.errors.join(' ') : (r.matches && r.matches.length
        ? 'Likely the same person as ' + (r.matches[0].who.name || 'a record') + ' (' + r.matches[0].reasons.join(', ') + ').'
        : 'Left out on the check screen.');
      var cells = (preview.kind === 'csv' && r.raw) ? r.raw.slice() : [r.label];
      cells.push(why);
      lines.push(cells.map(csvCell).join(','));
    });
    return lines.join('\r\n') + '\r\n';
  }

  /* Each register's own columns on its blank sheet: names the matcher reads straight back to the
   * register's fields (tests/importer-registers.test.mjs holds every sheet to that). */
  var TEMPLATE_COLUMNS = {
    hiv: ['HIV status', 'ART start date', 'Current regimen', 'Last viral load', 'Viral load date', 'TPT', 'Next refill'],
    anc: ['LMP', 'ANC contacts completed', 'Gravida', 'Para', 'HIV test in pregnancy', 'Syphilis test', 'Haemoglobin'],
    tb: ['TB status', 'Treatment start date', 'TB regimen', 'Sputum baseline', 'Sputum month 2', 'Sputum month 5', 'Treatment supporter', 'Treatment outcome'],
    epi: ['Child health card number', 'Doses given', 'Weight'],
    htn: ['Date diagnosed', 'Current medication', 'Last BP date', 'Systolic', 'Diastolic', 'Adherence'],
    dm: ['Date diagnosed', 'Diabetes type', 'Current medication', 'Last glucose date', 'Last glucose', 'HbA1c', 'Last foot check', 'Last eye check'],
    fp: ['FP method', 'Date started method', 'Implant expiry', 'Counselled'],
    mh: ['PHQ-2 score', 'PHQ-9 score', 'Mental health condition', 'Treatment and support', 'Last review', 'Risk of self-harm'],
    nutrition: ['Date measured', 'MUAC', 'Bilateral oedema', 'Weight', 'Feeding programme', 'Vitamin A date'],
    cervix: ['Living with HIV', 'Screening date', 'Screening test', 'Screening result', 'Treatment given', 'Treatment date']
  };

  /** A blank sheet with the columns Phila reads, for a register that starts from scratch. */
  function templateCsv(register) {
    var cols = ['Full name', 'Sex', 'Date of birth', 'Age', 'Phone number', 'Village or address', 'National ID',
      'Number in your old register', 'Date of this record', 'Consent recorded', 'Note'];
    if (has(TEMPLATE_COLUMNS, register)) cols = cols.concat(TEMPLATE_COLUMNS[register]);
    return cols.map(csvCell).join(',') + '\r\n';
  }

  /* ================================================================== *
   * Public API
   * ================================================================== */
  var api = {
    version: VERSION,
    // read
    parseCsv: parseCsv,
    detectDelimiter: detectDelimiter,
    // values
    parseDate: parseDate,
    detectDateOrder: detectDateOrder,
    parseAge: parseAge,
    readSex: readSex,
    readChoice: readChoice,
    // match and check
    targets: targets,
    suggestMapping: suggestMapping,
    dateOrders: dateOrders,
    fromTable: fromTable,
    previewRecords: previewRecords,
    setAction: setAction,
    countRows: countRows,
    // write
    build: build,
    commit: commit,
    // files back
    leftOutCsv: leftOutCsv,
    templateCsv: templateCsv,
    registers: function () { return REGISTER_IDS.slice(); }
  };
  root.PhilaImporter = api;
})(typeof window !== 'undefined' ? window : globalThis);

/* -------------------------------------------------------------------- *
 * Node export (browser behaviour is unaffected)
 * -------------------------------------------------------------------- */
if (typeof module !== 'undefined') {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).PhilaImporter;
}
