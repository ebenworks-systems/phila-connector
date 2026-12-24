"""phila-connector: the FHIR R4 mapping in Python.

ONE MAPPING. src/fhir.js and src/importer.js are the mapping; this module is the same
functions in Python, for servers that run no JavaScript: the export (each resource's id
from what it is, one copy of a resource several records share, a transaction of PUT
entries, a server's view with relative references), the import (from_bundle), and the
checks and duplicate rules of every import (preview_records and build). It reads values
the way JavaScript does (truthiness, String(), parseFloat, UTF-16 lengths and order, the
order of object keys, what \\s and $ match), so tests/parity.test.mjs can run both on the
same records and bundles and fail on any difference: change them together.

The public functions take and return plain JSON-shaped values (dict, list, str, float,
bool, None). Call to_json_value() on a result before json.dumps() to drop the
JavaScript-only "undefined" marker some internal values carry.

Zero dependencies, Python 3.10 or later. `python3 -m phila_connector.fhir_r4` reads a
JSON list of jobs on standard input and prints the answers; the parity test uses it.

MIT licence. Copyright (c) 2026 Ebenworks Systems (Private) Limited.
"""
import calendar
import json
import math
import random
import re
import sys
import time
import unicodedata
from datetime import datetime, timezone

VERSION = "0.2.0"  # web/fhir.js VERSION

# --------------------------------------------------------------------------------------
# JavaScript's reading of JSON values
# --------------------------------------------------------------------------------------


class _Undefined:
    """JavaScript's undefined: a property the value does not have."""
    __slots__ = ()

    def __bool__(self):
        return False

    def __repr__(self):
        return "undefined"


UNDEF = _Undefined()
_INDEX = re.compile(r"0|[1-9][0-9]*")
_WS_CHARS = "\t\n\x0b\x0c\r \xa0                　﻿"
_WS = "[" + re.escape(_WS_CHARS) + "]"
_NOT_WS = "[^" + re.escape(_WS_CHARS) + "]"
_ANY = "[^\n\r  ]"  # JavaScript's "."


def is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _as_float(v):
    try:
        return float(v)
    except OverflowError:
        return math.inf if v > 0 else -math.inf


def truthy(v):
    if v is UNDEF or v is None or v is False:
        return False
    if v is True:
        return True
    if is_num(v):
        return v == v and v != 0
    if isinstance(v, str):
        return v != ""
    return True  # objects and arrays


def typeof(v):
    if v is UNDEF:
        return "undefined"
    if v is None or isinstance(v, (dict, list)):
        return "object"
    if isinstance(v, bool):
        return "boolean"
    if is_num(v):
        return "number"
    if isinstance(v, str):
        return "string"
    return "object"


def is_object(v):
    """!!v && typeof v === 'object': an object or an array."""
    return isinstance(v, (dict, list))


def is_array(v):
    return isinstance(v, list)


def get(o, k):
    """o[k] as JavaScript reads a property of a JSON value (never Object.prototype)."""
    if isinstance(o, dict):
        return o.get(k if isinstance(k, str) else js_str(k), UNDEF)
    if isinstance(o, (list, str)):
        key = k if isinstance(k, str) else js_str(k)
        if key == "length":
            return len(o) if isinstance(o, list) else len(_units(o))
        if _INDEX.fullmatch(key):
            i = int(key)
            if isinstance(o, list):
                return o[i] if i < len(o) else UNDEF
            u = _units(o)
            return _from_units(u[i:i + 1]) if i < len(u) else UNDEF
    return UNDEF


def js_or(*values):
    """a || b || ...: the first truthy value, else the last."""
    for v in values[:-1]:
        if truthy(v):
            return v
    return values[-1]


def _units(s):
    b = s.encode("utf-16-le", "surrogatepass")
    return [b[i] | (b[i + 1] << 8) for i in range(0, len(b), 2)]


def _from_units(units):
    return b"".join(bytes((u & 0xFF, u >> 8)) for u in units).decode("utf-16-le", "surrogatepass")


def u16len(s):
    return len(s.encode("utf-16-le", "surrogatepass")) // 2


def u16slice(s, start, end=None):
    u = _units(s)
    n = len(u)
    a = max(n + start, 0) if start < 0 else min(start, n)
    b = n if end is None else (max(n + end, 0) if end < 0 else min(end, n))
    return _from_units(u[a:b]) if b > a else ""


def u16key(s):
    """A sort key that orders strings by UTF-16 code units, as JavaScript compares them."""
    return s.encode("utf-16-be", "surrogatepass")


def js_trim(s):
    return s.strip(_WS_CHARS)


def num_str(x):
    """Number.prototype.toString() for a JSON number."""
    if isinstance(x, int):
        if abs(x) <= 2 ** 53:
            return str(x)
        x = _as_float(x)
    if x != x:
        return "NaN"
    if math.isinf(x):
        return "Infinity" if x > 0 else "-Infinity"
    if x == 0:
        return "0"
    sign = "-" if x < 0 else ""
    r = repr(abs(x))
    mant, _, exp = r.partition("e")
    exp = int(exp) if exp else 0
    ip, _, fp = mant.partition(".")
    digits = (ip + fp).lstrip("0")
    e10 = exp - len(fp)
    stripped = digits.rstrip("0")
    e10 += len(digits) - len(stripped)
    digits = stripped
    k = len(digits)
    n = k + e10
    if k <= n <= 21:
        out = digits + "0" * (n - k)
    elif 0 < n <= 21:
        out = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        out = "0." + "0" * (-n) + digits
    else:
        e = n - 1
        out = (digits if k == 1 else digits[0] + "." + digits[1:]) + "e" + ("+" if e >= 0 else "-") + str(abs(e))
    return sign + out


def js_str(v):
    """String(v)."""
    if isinstance(v, str):
        return v
    if v is UNDEF:
        return "undefined"
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if is_num(v):
        return num_str(v)
    if isinstance(v, list):
        return ",".join("" if x is None or x is UNDEF else js_str(x) for x in v)
    return "[object Object]"


def non_empty(v):
    return isinstance(v, str) and js_trim(v) != ""


def js_keys(o):
    """Object.keys order: array-index keys ascending, then the rest as written."""
    if isinstance(o, list):
        return [str(i) for i in range(len(o))]
    if not isinstance(o, dict):
        return []
    idx = sorted((k for k in o if _INDEX.fullmatch(k) and int(k) < 4294967295), key=int)
    seen = set(idx)
    return idx + [k for k in o if k not in seen]


def own(o, k):
    return isinstance(o, dict) and isinstance(k, str) and k in o


def pick(table, key):
    return table[key] if isinstance(key, str) and key in table else UNDEF


def arr_of(v):
    return v if isinstance(v, list) else []


def js_round(x):
    """Math.round: the nearest integer, a half going up."""
    if not is_num(x) or x != x or math.isinf(x):
        return x
    f = math.floor(x)
    return f + 1 if x - f >= 0.5 else f


def to_json_value(v):
    """The value JSON.stringify would write: undefined keys dropped, undefined and
    non-finite numbers in arrays as null, -0 as 0."""
    if isinstance(v, dict):
        return {k: to_json_value(x) for k, x in v.items() if x is not UNDEF}
    if isinstance(v, list):
        return [None if x is UNDEF else to_json_value(x) for x in v]
    if isinstance(v, float):
        if v != v or math.isinf(v):
            return None
        if v == 0:
            return 0
        if v.is_integer() and abs(v) <= 2 ** 53:
            return int(v)
    return v


def clone(v):
    """JSON.parse(JSON.stringify(v))."""
    return json.loads(json.dumps(to_json_value(v)))


# --------------------------------------------------------------------------------------
# The export (web/fhir.js, encounterToBundle .. serverResources)
# --------------------------------------------------------------------------------------

LOINC = "http://loinc.org"
UCUM = "http://unitsofmeasure.org"
OBS_CATEGORY = "http://terminology.hl7.org/CodeSystem/observation-category"
ACT_CODE = "http://terminology.hl7.org/CodeSystem/v3-ActCode"
RISK_PROBABILITY = "http://terminology.hl7.org/CodeSystem/risk-probability"
CONSENT_SCOPE = "http://terminology.hl7.org/CodeSystem/consentscope"

RISK_TO_PROBABILITY = {"RED": "high", "YELLOW": "moderate", "GREEN": "low"}
URGENCY_TO_PRIORITY = {"immediate": "stat", "within 24h": "urgent", "routine": "routine"}
SEX_TO_GENDER = {"Female": "female", "Male": "male"}

_FLOAT_PREFIX = re.compile(_WS + r"*([+-]?(?:Infinity|(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?))")


def parse_float(s):
    m = _FLOAT_PREFIX.match(s)
    if not m:
        return math.nan
    t = m.group(1)
    if t.lstrip("+-") == "Infinity":
        return -math.inf if t.startswith("-") else math.inf
    try:
        return float(t)
    except (ValueError, OverflowError):
        return math.nan


def to_num(v):
    if is_num(v) and not math.isinf(_as_float(v)) and v == v:
        return v
    if isinstance(v, str) and js_trim(v) != "":
        n = parse_float(v)
        if n == n and not math.isinf(n):
            return n
    return None


_YEAR = "([0-9]([0-9]([0-9][1-9]|[1-9]0)|[1-9]00)|[1-9]000)"
FHIR_DATE = re.compile(_YEAR + "(-(0[1-9]|1[0-2])(-(0[1-9]|[1-2][0-9]|3[0-1]))?)?")
FHIR_DATETIME = re.compile(
    _YEAR + "(-(0[1-9]|1[0-2])(-(0[1-9]|[1-2][0-9]|3[0-1])(T([01][0-9]|2[0-3]):[0-5][0-9]:([0-5][0-9]|60)"
    r"(\.[0-9]+)?(Z|(\+|-)((0[0-9]|1[0-3]):[0-5][0-9]|14:00)))?)?)?")
_DAY_PREFIX = re.compile("([0-9]{4})-([0-9]{2})-([0-9]{2})")


def _leap(y):
    return (y % 4 == 0 and y % 100 != 0) or y % 400 == 0


def real_day(v):
    m = _DAY_PREFIX.match(v)
    if not m:
        return True
    y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
    days = [31, 29 if _leap(y) else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    return d <= days[mo - 1]


def date_of(v):
    return isinstance(v, str) and FHIR_DATE.fullmatch(v) is not None and real_day(v)


def date_time_of(v):
    return isinstance(v, str) and FHIR_DATETIME.fullmatch(v) is not None and real_day(v)


def fnv1a(s, basis=None):
    h = (0x811C9DC5 if basis is None else basis) & 0xFFFFFFFF
    for unit in _units(s):
        h ^= unit
        h = (h * 16777619) & 0xFFFFFFFF
    return h


def hex8(n):
    return ("00000000" + format(n, "x"))[-8:]


def deterministic_uuid(seed):
    s = js_str(seed)
    h1 = fnv1a(s)
    h2 = fnv1a(s + "#2", h1)
    h3 = fnv1a(s + "#3", h2)
    h4 = fnv1a(s + "#4", h3)
    hx = hex8(h1) + hex8(h2) + hex8(h3) + hex8(h4)
    variant = format((int(hx[16], 16) & 0x3) | 0x8, "x")
    hx = hx[:12] + "4" + hx[13:16] + variant + hx[17:]
    return hx[0:8] + "-" + hx[8:12] + "-" + hx[12:16] + "-" + hx[16:20] + "-" + hx[20:]


def ref(urn):
    return {"reference": urn}


def declined(enc):
    c = get(enc, "consent")
    return is_object(c) and get(c, "asked") is not False and not truthy(get(c, "given"))


def health_id_key(v):
    s = re.sub("[^0-9A-Z]", "", js_str(v).upper())
    return s[3:] if s.startswith("PHL") else s


def _seed_of_record(enc):
    i = get(enc, "id")
    return js_str(i) if truthy(i) else ""


def identities(enc):
    seed = _seed_of_record(enc)

    def per(kind):
        return deterministic_uuid(seed + "/" + kind)

    out = {"per": per, "shared": {}}
    hid = health_id_key(get(enc, "patientId")) if not declined(enc) and non_empty(get(enc, "patientId")) else ""
    out["patient"] = deterministic_uuid("Patient|health-id|" + hid) if hid else per("Patient")
    if hid:
        out["shared"]["patient"] = True
    chw, fac = get(enc, "chwId"), get(enc, "facilityId")
    if non_empty(chw):
        out["practitioner"] = deterministic_uuid("Practitioner|chw|" + (fac if non_empty(fac) else "") + "|" + chw)
        out["shared"]["practitioner"] = True
    else:
        out["practitioner"] = per("Practitioner")
    if non_empty(fac):
        out["organization"] = deterministic_uuid("Organization|facility|" + fac)
        out["shared"]["organization"] = True
    else:
        out["organization"] = per("Organization")
    to = get(enc, "referralTo")
    if is_object(to) and non_empty(get(to, "id")):
        out["destination"] = deterministic_uuid("Organization|referral-destination|" + get(to, "id"))
        out["shared"]["destination"] = True
    else:
        out["destination"] = per("Organization-destination")
    out["encounter"] = per("Encounter")
    return out


def build_patient(enc):
    patient = {"resourceType": "Patient"}
    named = not declined(enc)
    pid, name, dob = get(enc, "patientId"), get(enc, "name"), get(enc, "dob")
    if named and non_empty(pid):
        patient["identifier"] = [{"system": "urn:phila:health-id", "value": pid}]
    if named and non_empty(name) and name != "(anonymous)":
        patient["name"] = [{"text": name}]
    if truthy(pick(SEX_TO_GENDER, get(enc, "sex"))):
        patient["gender"] = pick(SEX_TO_GENDER, get(enc, "sex"))
    if named and non_empty(dob) and date_of(u16slice(js_str(dob), 0, 10)):
        patient["birthDate"] = u16slice(js_str(dob), 0, 10)
    if named and non_empty(get(enc, "phone")):
        patient["telecom"] = [{"system": "phone", "value": get(enc, "phone")}]
    if named and non_empty(get(enc, "area")):
        patient["address"] = [{"text": get(enc, "area")}]
    return patient


def build_destination(enc):
    to = get(enc, "referralTo") if truthy(enc) else enc
    if not truthy(to) or typeof(to) != "object" or not non_empty(get(to, "name")):
        return None
    org = {"resourceType": "Organization", "name": get(to, "name")}
    if non_empty(get(to, "id")):
        org["identifier"] = [{"system": "urn:phila:referral-destination", "value": get(to, "id")}]
    if non_empty(get(to, "phone")):
        org["telecom"] = [{"system": "phone", "value": get(to, "phone")}]
    if non_empty(get(to, "district")):
        org["address"] = [{"text": get(to, "district")}]
    return org


def build_practitioner(enc):
    chw, name = get(enc, "chwId"), get(enc, "chwName")
    if not non_empty(chw) and not non_empty(name):
        return None
    practitioner = {"resourceType": "Practitioner"}
    if non_empty(chw):
        practitioner["identifier"] = [{"system": "urn:phila:chw", "value": chw}]
    if non_empty(name):
        practitioner["name"] = [{"text": name}]
    return practitioner


def build_organization(enc):
    fac = get(enc, "facilityId")
    if not non_empty(fac):
        return None
    return {"resourceType": "Organization", "identifier": [{"system": "urn:phila:facility", "value": fac}], "name": fac}


def build_encounter(enc, urns, has_practitioner, has_organization, episodes):
    encounter = {
        "resourceType": "Encounter",
        "status": "finished",
        "class": {"system": ACT_CODE, "code": "AMB", "display": "ambulatory"},
        "subject": ref(urns["patient"]),
    }
    if episodes:
        encounter["episodeOfCare"] = [ref(e) for e in episodes]
    if date_time_of(get(enc, "capturedAt")):
        encounter["period"] = {"start": get(enc, "capturedAt")}
    if has_practitioner:
        encounter["participant"] = [{"individual": ref(urns["practitioner"])}]
    if has_organization:
        encounter["serviceProvider"] = ref(urns["organization"])
    return encounter


def base_observation(enc, urns, coding, text):
    obs = {
        "resourceType": "Observation",
        "status": "final",
        "category": [{"coding": [{"system": OBS_CATEGORY, "code": "vital-signs", "display": "Vital Signs"}]}],
        "code": {"coding": [coding], "text": text},
        "subject": ref(urns["patient"]),
        "encounter": ref(urns["encounter"]),
    }
    if date_time_of(get(enc, "capturedAt")):
        obs["effectiveDateTime"] = get(enc, "capturedAt")
    if urns.get("performer"):
        obs["performer"] = [ref(urns["performer"])]
    return obs


def _answers(enc):
    return js_or(get(enc, "answers"), {})


def build_temperature_obs(enc, urns):
    temp = to_num(get(_answers(enc), "temperature"))
    if temp is None:
        return None
    obs = base_observation(enc, urns, {"system": LOINC, "code": "8310-5", "display": "Body temperature"}, "Body temperature")
    obs["valueQuantity"] = {"value": temp, "unit": "°C", "system": UCUM, "code": "Cel"}
    return obs


def build_blood_pressure_obs(enc, urns):
    answers = _answers(enc)
    sys_, dia = to_num(get(answers, "systolic_bp")), to_num(get(answers, "diastolic_bp"))
    if sys_ is None and dia is None:
        return None
    obs = base_observation(enc, urns, {"system": LOINC, "code": "85354-9", "display": "Blood pressure panel with all children optional"},
                           "Blood pressure panel")
    obs["component"] = []
    if sys_ is not None:
        obs["component"].append({"code": {"coding": [{"system": LOINC, "code": "8480-6", "display": "Systolic blood pressure"}]},
                                 "valueQuantity": {"value": sys_, "unit": "mmHg", "system": UCUM, "code": "mm[Hg]"}})
    if dia is not None:
        obs["component"].append({"code": {"coding": [{"system": LOINC, "code": "8462-4", "display": "Diastolic blood pressure"}]},
                                 "valueQuantity": {"value": dia, "unit": "mmHg", "system": UCUM, "code": "mm[Hg]"}})
    return obs


def build_glucose_obs(enc, urns):
    glucose = to_num(get(_answers(enc), "glucose"))
    if glucose is None:
        return None
    text = "Glucose [Moles/volume] in Capillary blood by Glucometer"
    obs = base_observation(enc, urns, {"system": LOINC, "code": "14743-9", "display": text}, text)
    obs["valueQuantity"] = {"value": glucose, "unit": "mmol/L", "system": UCUM, "code": "mmol/L"}
    return obs


# What a person may read for a visit (TriageEngine.shown in web/triage-engine.js). The record keeps GREEN when a
# danger sign was not checked, because older apps know three colours only; nobody is shown Green for it.
CHECK_INCOMPLETE = "Danger sign check incomplete"
NOT_CHECKED = "Danger sign not checked: "
DANGER_SIGNS = (
    ("unconscious_convulsing", "Unconscious or convulsing", False),
    ("unable_drink_feed", "Unable to drink, feed, or keep anything down", False),
    ("chest_indrawing", "Severe chest indrawing / respiratory distress", False),
    ("vaginal_bleeding", "Vaginal bleeding in pregnancy", True),
    ("severe_headache_vision", "Severe headache or blurred vision", True),
    ("swollen_hands_face", "Swollen hands or face", True),
)


RULES = "Phila WHO-adapted rule engine"  # the method an assessment from Phila's own rules names


def _yes(v):
    if isinstance(v, str):
        return js_trim(v).lower() in ("true", "yes", "y", "1")
    return v is True or (is_num(v) and v == 1)


def _answered(v):
    if isinstance(v, str):
        return js_trim(v).lower() in ("true", "false", "yes", "no", "y", "n", "1", "0")
    return isinstance(v, bool) or (is_num(v) and v in (0, 1))


def shown(record):
    """The level, the advice and the flags to show for a stored visit: GREEN with a danger sign nobody checked is INCOMPLETE."""
    level, advice, flags = get(record, "riskLevel"), get(record, "recommendation"), get(record, "flags")
    level = level if isinstance(level, str) else ""
    out = {"level": level, "recommendation": advice if isinstance(advice, str) else "", "flags": arr_of(flags)}
    if level != "GREEN":
        return out
    if any(isinstance(f, str) and f.startswith(NOT_CHECKED) for f in out["flags"]):
        return dict(out, level="INCOMPLETE")
    answers = get(record, "answers")
    if not truthy(get(record, "engineVersion")) or truthy(get(record, "demo")) or not isinstance(answers, (dict, list)):
        return out
    names = [name for sign, name, pregnant in DANGER_SIGNS
             if (not pregnant or _yes(get(answers, "pregnant"))) and not _answered(get(answers, sign))]
    if not names:
        return out
    return {
        "level": "INCOMPLETE",
        "recommendation": "DANGER SIGN CHECK INCOMPLETE: Not all danger signs were checked. Not checked: " + "; ".join(names)
                          + ". Check each unchecked danger sign before the patient leaves. If any danger sign is present, "
                            "refer the patient immediately.",
        "flags": [NOT_CHECKED + n for n in names] + out["flags"],
    }


def build_risk_assessment(enc, urns):
    seen = shown(enc)
    level = seen["level"]
    text = "; ".join(f for f in seen["flags"] if non_empty(f))
    # A visit nobody gave a level has no assessment to send: a final one with no outcome would say the rules had judged it.
    if not non_empty(level) and not text:
        return None
    risk = {
        "resourceType": "RiskAssessment",
        "status": "final",
        "subject": ref(urns["patient"]),
        "encounter": ref(urns["encounter"]),
        "method": {"text": RULES},
    }
    if date_time_of(get(enc, "capturedAt")):
        risk["occurrenceDateTime"] = get(enc, "capturedAt")
    if non_empty(level):
        # No risk code while a danger sign is unchecked: "low" would be a result nobody has.
        prediction = {"outcome": {"text": CHECK_INCOMPLETE if level == "INCOMPLETE" else level}}
        if truthy(pick(RISK_TO_PROBABILITY, level)):
            prediction["qualitativeRisk"] = {"coding": [{"system": RISK_PROBABILITY, "code": pick(RISK_TO_PROBABILITY, level)}]}
        risk["prediction"] = [prediction]
    if text:
        risk["note"] = [{"text": text}]
    return risk


OUTCOME_TO_STATUS = {"sent": "active", "arrived": "completed", "admitted": "completed", "treated": "completed",
                     "not-arrived": "active", "declined": "revoked", "died": "completed"}


def build_service_request(enc, urns, has_destination):
    if not truthy(get(enc, "referral")):
        return None
    request = {
        "resourceType": "ServiceRequest",
        "status": "active",
        "intent": "order",
        "code": {"text": "Referral for clinical assessment"},
        "subject": ref(urns["patient"]),
        "encounter": ref(urns["encounter"]),
    }
    if truthy(pick(URGENCY_TO_PRIORITY, get(enc, "referralUrgency"))):
        request["priority"] = pick(URGENCY_TO_PRIORITY, get(enc, "referralUrgency"))
    if date_time_of(get(enc, "capturedAt")):
        request["authoredOn"] = get(enc, "capturedAt")
    if has_destination:
        request["performer"] = [ref(urns["destination"])]
    notes = []
    advice = shown(enc)["recommendation"]
    if non_empty(advice):
        notes.append(advice)
    outcome = get(enc, "referralOutcome")
    if truthy(outcome) and typeof(outcome) == "object" and non_empty(get(outcome, "status")):
        status = get(outcome, "status")
        if truthy(pick(OUTCOME_TO_STATUS, status)):
            request["status"] = pick(OUTCOME_TO_STATUS, status)
        at = get(outcome, "at")
        notes.append("Referral outcome: " + status + (" (" + at + ")" if non_empty(at) else ""))
    if notes:
        request["note"] = [{"text": " — ".join(notes)}]
    return request


PROGRAMME_NAMES = {"hiv": "HIV care & ART", "tb": "TB care & treatment", "anc": "Antenatal care",
                   "epi": "Child immunisation", "htn": "Hypertension", "dm": "Diabetes",
                   "fp": "Family planning", "mh": "Mental health"}

VACCINE_DISPLAY = {
    "bcg": "BCG", "hepb0": "Hepatitis B (birth)", "opv0": "OPV (0)", "opv1": "OPV 1", "opv2": "OPV 2", "opv3": "OPV 3",
    "ipv": "IPV (inactivated polio)", "penta1": "Pentavalent 1", "penta2": "Pentavalent 2", "penta3": "Pentavalent 3",
    "hexa1": "DTaP-IPV-Hib-HepB 1", "hexa2": "DTaP-IPV-Hib-HepB 2", "hexa3": "DTaP-IPV-Hib-HepB 3", "hexa4": "DTaP-IPV-Hib-HepB 4",
    "pcv1": "Pneumococcal 1", "pcv2": "Pneumococcal 2", "pcv3": "Pneumococcal 3",
    "rota1": "Rotavirus 1", "rota2": "Rotavirus 2", "mr1": "Measles-Rubella 1", "mr2": "Measles-Rubella 2",
    "measles1": "Measles 1", "measles2": "Measles 2", "tcv": "Typhoid conjugate", "dptb": "DPT booster", "opvb": "OPV booster",
    "td5": "Td booster", "td6": "Td", "td10": "Td booster", "td12": "Td", "hpv1": "HPV 1", "hpv2": "HPV 2",
}

PROGRAMME_OBS = [
    {"prog": "hiv", "field": "lastVl", "dateField": "lastVlDate", "code": "20447-9",
     "display": "HIV 1 RNA [#/volume] (viral load)", "unit": "copies/mL", "ucum": "{copies}/mL", "category": "laboratory"},
    {"prog": "dm", "field": "hba1c", "code": "4548-4",
     "display": "Hemoglobin A1c/Hemoglobin.total in Blood", "unit": "%", "ucum": "%", "category": "laboratory"},
    {"prog": "dm", "field": "lastGlucose", "dateField": "lastGlucoseDate", "code": "14743-9",
     "display": "Glucose [Moles/volume] in Capillary blood by Glucometer", "unit": "mmol/L", "ucum": "mmol/L", "category": "laboratory"},
    {"prog": "anc", "field": "hb", "code": "718-7",
     "display": "Hemoglobin [Mass/volume] in Blood", "unit": "g/dL", "ucum": "g/dL", "category": "laboratory"},
    {"prog": "mh", "field": "phq9", "code": "44261-6",
     "display": "Patient Health Questionnaire 9 item (PHQ-9) total score", "unit": "{score}", "ucum": "{score}", "category": "survey"},
    {"prog": "mh", "field": "phq2", "code": "55758-7",
     "display": "Patient Health Questionnaire 2 item (PHQ-2) total score", "unit": "{score}", "ucum": "{score}", "category": "survey"},
    {"prog": "epi", "field": "muac", "code": None,
     "display": "Mid-upper arm circumference", "unit": "cm", "ucum": "cm", "category": "vital-signs"},
]


def prog_of(enc, pid):
    p = get(enc, "programmes") if truthy(enc) else enc
    if not truthy(p) or typeof(p) != "object":
        return None
    s = get(p, pid)
    return s if truthy(s) and typeof(s) == "object" else None


def build_immunizations(enc, urns):
    s = prog_of(enc, "epi")
    if s is None:
        return []
    given = get(s, "dosesToday")
    given = given if is_array(given) else []
    out = []
    for code in given:
        if not non_empty(code):
            continue
        imm = {
            "resourceType": "Immunization",
            "status": "completed",
            "vaccineCode": {"text": js_or(pick(VACCINE_DISPLAY, code), code)},
            "patient": ref(urns["patient"]),
            "encounter": ref(urns["encounter"]),
            "identifier": [{"system": "urn:phila:vaccine-code", "value": code}],
        }
        if date_time_of(get(enc, "capturedAt")):
            imm["occurrenceDateTime"] = get(enc, "capturedAt")
        else:
            imm["occurrenceString"] = "date not recorded"
        out.append({"key": "Immunization-" + code, "resource": imm})
    return out


def build_programme_observations(enc, urns):
    out = []
    for m in PROGRAMME_OBS:
        s = prog_of(enc, m["prog"])
        if s is None:
            continue
        v = to_num(get(s, m["field"]))
        if v is None:
            continue
        coding = ({"system": LOINC, "code": m["code"], "display": m["display"]} if m["code"]
                  else {"system": "urn:phila:observation", "code": m["field"], "display": m["display"]})
        obs = base_observation(enc, urns, coding, m["display"])
        obs["category"] = [{"coding": [{"system": OBS_CATEGORY, "code": m["category"]}]}]
        obs["valueQuantity"] = {"value": v, "unit": m["unit"], "system": UCUM, "code": m["ucum"]}
        when = get(s, m["dateField"]) if m.get("dateField") else None
        if date_time_of(when):
            obs["effectiveDateTime"] = when
        out.append({"key": "Observation-" + m["prog"] + "-" + m["field"], "resource": obs})
    return out


def build_episodes(enc, urns):
    progs = get(enc, "programmes") if truthy(enc) else enc
    if not truthy(progs) or typeof(progs) != "object":
        return []
    out = []
    for pid in js_keys(progs):
        if not non_empty(pid):
            continue
        s = get(progs, pid)
        if not truthy(s) or typeof(s) != "object":
            continue
        if not js_keys(s):
            continue
        ep = {
            "resourceType": "EpisodeOfCare",
            "status": "active",
            "type": [{"text": js_or(pick(PROGRAMME_NAMES, pid), pid)}],
            "patient": ref(urns["patient"]),
            "identifier": [{"system": "urn:phila:programme", "value": pid}],
        }
        if date_time_of(get(enc, "capturedAt")):
            ep["period"] = {"start": get(enc, "capturedAt")}
        if non_empty(get(s, "outcome")):
            ep["status"] = "finished"
        out.append({"key": "EpisodeOfCare-" + pid, "resource": ep})
    return out


def build_consent(enc, urns):
    c = get(enc, "consent")
    if not truthy(c) or typeof(c) != "object":
        return None
    if get(c, "asked") is False:
        return None
    consent = {
        "resourceType": "Consent",
        "status": "active" if truthy(get(c, "given")) else "rejected",
        "scope": {"coding": [{"system": CONSENT_SCOPE, "code": "patient-privacy"}]},
        "category": [{"coding": [{"system": LOINC, "code": "59284-0"}]}],
        "patient": ref(urns["patient"]),
        "policy": [{"uri": "urn:phila:popia"}],
        "provision": {"data": [{"meaning": "dependents", "reference": ref(urns["encounter"])}]},
    }
    if date_time_of(get(c, "at")):
        consent["dateTime"] = get(c, "at")
    return consent


def encounter_entries(enc):
    if not truthy(enc) or typeof(enc) != "object":
        enc = {}
    who = identities(enc)
    urns = {k: "urn:uuid:" + who[k] for k in ("patient", "practitioner", "organization", "destination", "encounter")}
    practitioner = build_practitioner(enc)
    if practitioner:
        urns["performer"] = urns["practitioner"]
    organization = build_organization(enc)
    destination = build_destination(enc)
    programme = build_immunizations(enc, urns) + build_programme_observations(enc, urns) + build_episodes(enc, urns)
    episodes = ["urn:uuid:" + who["per"](x["key"]) for x in programme if x["resource"]["resourceType"] == "EpisodeOfCare"]

    entries, added = [], set()

    def add(rid, resource, shared=False):
        if not resource or rid in added:
            return
        added.add(rid)
        with_id = {"resourceType": resource["resourceType"], "id": rid}
        for k, v in resource.items():
            if k != "resourceType":
                with_id[k] = v
        entries.append({"id": rid, "fullUrl": "urn:uuid:" + rid, "resource": with_id, "shared": bool(shared)})

    add(who["patient"], build_patient(enc), who["shared"].get("patient"))
    add(who["practitioner"], practitioner, who["shared"].get("practitioner"))
    add(who["organization"], organization, who["shared"].get("organization"))
    add(who["destination"], destination, who["shared"].get("destination"))
    add(who["encounter"], build_encounter(enc, urns, bool(practitioner), bool(organization), episodes))
    add(who["per"]("Observation-temperature"), build_temperature_obs(enc, urns))
    add(who["per"]("Observation-blood-pressure"), build_blood_pressure_obs(enc, urns))
    add(who["per"]("Observation-glucose"), build_glucose_obs(enc, urns))
    add(who["per"]("RiskAssessment"), build_risk_assessment(enc, urns))
    add(who["per"]("ServiceRequest"), build_service_request(enc, urns, bool(destination)))
    add(who["per"]("Consent"), build_consent(enc, urns))
    for item in programme:
        add(who["per"](item["key"]), item["resource"])
    return entries


_ASCII_PRINTABLE = re.compile("[\x20-\x7e]*")


def rank_text(v):
    return v if isinstance(v, str) and _ASCII_PRINTABLE.fullmatch(v) else ""


def newer(a, b):
    if a["at"] != b["at"]:
        return a["at"] > b["at"]
    if a["up"] != b["up"]:
        return a["up"] > b["up"]
    return a["n"] > b["n"]


def bundle_entries(encounters, context=UNDEF):
    lst = encounters if is_array(encounters) else [encounters]
    pool = lst + (context if is_array(context) else [])
    by_record, records = {}, []
    for n, item in enumerate(pool):
        enc = item if truthy(item) and typeof(item) == "object" else {}
        key = _seed_of_record(enc)
        rank = {"at": rank_text(get(enc, "capturedAt")), "up": rank_text(get(enc, "updatedAt")), "n": n}
        held = by_record.get(key)
        if held is None:
            held = by_record[key] = {"enc": enc, "rank": rank, "sent": n < len(lst)}
            records.append(held)
        else:
            if newer(rank, held["rank"]):
                held["enc"], held["rank"] = enc, rank
            if n < len(lst):
                held["sent"] = True
    groups, order = {}, []
    for rec in records:
        for en in encounter_entries(rec["enc"]):
            g = en["resource"]["resourceType"] + "/" + en["id"]
            if g not in groups:
                groups[g] = {"fullUrl": en["fullUrl"], "copies": [], "sent": False}
                order.append(g)
            groups[g]["copies"].append({"rank": rec["rank"], "resource": en["resource"]})
            if rec["sent"]:
                groups[g]["sent"] = True
    return [{"fullUrl": groups[g]["fullUrl"], "resource": merge_copies(groups[g]["copies"])} for g in order if groups[g]["sent"]]


def merge_copies(copies):
    if len(copies) == 1:
        return copies[0]["resource"]
    import functools
    ordered = sorted(copies, key=functools.cmp_to_key(lambda a, b: -1 if newer(a["rank"], b["rank"]) else 1))
    out = {}
    for c in ordered:
        for k, v in c["resource"].items():
            if k not in out:
                out[k] = v
    return out


def collection_bundle(encounters):
    return {"resourceType": "Bundle", "type": "collection",
            "timestamp": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "entry": bundle_entries(encounters) if is_array(encounters) else []}


def transaction_bundle(encounters, options=UNDEF):
    o = js_or(options, {})
    entries = [{"fullUrl": en["fullUrl"], "resource": en["resource"],
                "request": {"method": "PUT", "url": en["resource"]["resourceType"] + "/" + en["resource"]["id"]}}
               for en in bundle_entries(encounters, get(o, "context"))]
    return {"resourceType": "Bundle", "type": "transaction", "entry": entries}


def server_resources(encounters):
    entries = bundle_entries(encounters) if is_array(encounters) else []
    local = {en["fullUrl"]: en["resource"]["resourceType"] + "/" + en["resource"]["id"] for en in entries}

    def relink(v):
        if isinstance(v, list):
            return [relink(x) for x in v]
        if not isinstance(v, dict):
            return v
        out = {}
        for k, x in v.items():
            out[k] = local[x] if k == "reference" and isinstance(x, str) and x in local else relink(x)
        return out

    return [relink(en["resource"]) for en in entries]


# --------------------------------------------------------------------------------------
# The import (web/fhir.js, fromBundle)
# --------------------------------------------------------------------------------------

BUNDLE_TYPES = {"collection": True, "transaction": True, "batch": True, "searchset": True}
GENDER_TO_SEX = {"female": "Female", "male": "Male"}
PRIORITY_TO_URGENCY = {"stat": "immediate", "urgent": "within 24h", "asap": "within 24h", "routine": "routine"}
PROBABILITY_TO_RISK = {"high": "RED", "moderate": "YELLOW", "low": "GREEN"}
RISK_LEVELS = {"RED": True, "YELLOW": True, "GREEN": True}
PROGRAMME_IDS = ["hiv", "tb", "anc", "epi", "htn", "dm", "fp", "mh", "nutrition", "cervix"]
REFERRAL_CODES = {"3457005": True, "306206005": True, "183444007": True}
ATTACH = {"Observation": 1, "Immunization": 1, "RiskAssessment": 1, "ServiceRequest": 1, "Consent": 1, "EpisodeOfCare": 1}
_RESOURCE_TYPE = re.compile("[A-Z][A-Za-z]*")


def _and(a, key):
    """a && a.key."""
    return get(a, key) if truthy(a) else a


def codings_of(cc):
    return arr_of(get(cc, "coding")) if truthy(cc) and typeof(cc) == "object" else []


def codes_of(cc, system):
    return [get(c, "code") for c in codings_of(cc) if truthy(c) and get(c, "system") == system and non_empty(get(c, "code"))]


def text_of(cc):
    if not truthy(cc) or typeof(cc) != "object":
        return ""
    if non_empty(get(cc, "text")):
        return js_trim(get(cc, "text"))
    hit = [x for x in codings_of(cc) if truthy(x) and non_empty(get(x, "display"))]
    return js_trim(get(hit[0], "display")) if hit else ""


def identifier_value(lst, system):
    hit = [i for i in arr_of(lst) if truthy(i) and get(i, "system") == system and non_empty(get(i, "value"))]
    return js_trim(get(hit[0], "value")) if hit else ""


_DAY_LABEL = re.compile("([0-9]{4}-[0-9]{2}-[0-9]{2})")


def day_label_of(v):
    m = _DAY_LABEL.match(js_str(js_or(v, "")))
    return m.group(1) if m else ""


def human_name(names):
    lst = arr_of(names)
    first = [x for x in lst if truthy(x) and get(x, "use") in ("official", "usual")]
    n = first[0] if first else (lst[0] if lst else UNDEF)
    if not truthy(n) or typeof(n) != "object":
        return ""
    if non_empty(get(n, "text")):
        return js_trim(get(n, "text"))
    family = get(n, "family")
    parts = [x for x in arr_of(get(n, "given")) + ([family] if non_empty(family) else []) if non_empty(x)]
    return js_trim(re.sub(_WS + "+", " ", " ".join(parts)))


_NN = re.compile("NN[A-Z]{3}")
_NATIONAL = re.compile(r"national|omang|\bnid\b|\bnin\b|identity", re.I | re.A)


def is_national_id(ident):
    type_codes = [js_str(js_or(_and(c, "code"), "")) for c in codings_of(_and(ident, "type"))]
    if any(c == "NI" or _NN.fullmatch(c) for c in type_codes):
        return True
    # OpenMRS (FHIR2 module) names an identifier type only in type.text ("National ID"), with no code.
    return (_NATIONAL.search(js_str(js_or(_and(ident, "system"), ""))) is not None
            or _NATIONAL.search(js_str(js_or(_and(_and(ident, "type"), "text"), ""))) is not None)


def _vaccine_by_display():
    out, seen = {}, {}
    for code, display in VACCINE_DISPLAY.items():
        d = display.lower()
        seen[d] = seen.get(d, 0) + 1
        out[d] = code
    for d, n in seen.items():
        if n > 1:
            del out[d]
    return out


VACCINE_BY_DISPLAY = _vaccine_by_display()
PROGRAMME_BY_NAME = {name.lower(): pid for pid, name in PROGRAMME_NAMES.items()}


def programme_state(enc, pid):
    if pid not in PROGRAMME_IDS:
        return None
    if not truthy(enc.get("programmes", UNDEF)):
        enc["programmes"] = {}
    if pid not in enc["programmes"]:
        enc["programmes"][pid] = {}
    return enc["programmes"][pid]


def quantity_value(r):
    q = _and(r, "valueQuantity")
    if truthy(q) and is_num(get(q, "value")) and math.isfinite(_as_float(get(q, "value"))):
        return q
    if typeof(_and(r, "valueInteger")) == "number":
        return {"value": get(r, "valueInteger")}
    return None


def apply_patient(d, p):
    e = d["enc"]
    others = []
    for ident in arr_of(get(p, "identifier")):
        if not truthy(ident) or not non_empty(get(ident, "value")):
            continue
        v = js_trim(get(ident, "value"))
        if get(ident, "system") == "urn:phila:health-id":
            if not truthy(e.get("patientId", UNDEF)):
                e["patientId"] = v
        elif is_national_id(ident):
            if not truthy(e.get("nationalId", UNDEF)):
                e["nationalId"] = v
        else:
            others.append(ident)
    # The old register number is the identifier the source marks official (OpenMRS marks its
    # preferred identifier so), else the first other one.
    official = [i for i in others if get(i, "use") == "official"]
    source = official[0] if official else (others[0] if others else UNDEF)
    if truthy(source) and not truthy(e.get("sourceId", UNDEF)):
        e["sourceId"] = js_trim(get(source, "value"))
    # Phila has no death field: a person brought in is followed up like any patient (care gaps,
    # reminders, calls), so a person the source records as deceased is kept out, with the reason.
    deceased_at = get(p, "deceasedDateTime")
    if get(p, "deceasedBoolean") is True or non_empty(deceased_at):
        d["errors"].append("The source system records this person as deceased"
                           + (" (" + u16slice(js_trim(deceased_at), 0, 10) + ")" if non_empty(deceased_at) else "")
                           + "; not brought in, so Phila does not list them for follow-up.")
    name = human_name(get(p, "name"))
    if name:
        e["name"] = name
    if truthy(pick(GENDER_TO_SEX, get(p, "gender"))):
        e["sex"] = pick(GENDER_TO_SEX, get(p, "gender"))
    bd = get(p, "birthDate")
    if non_empty(bd):
        if re.fullmatch("[0-9]{4}-[0-9]{2}-[0-9]{2}", bd):
            e["dob"] = bd
        else:
            d["warnings"].append('Date of birth "' + bd + '" is not a full date; left blank.')
    phones = [t for t in arr_of(get(p, "telecom"))
              if truthy(t) and get(t, "system") in ("phone", "sms") and non_empty(get(t, "value"))]
    if phones:
        e["phone"] = js_trim(get(phones[0], "value"))
    addrs = arr_of(get(p, "address"))
    addr = addrs[0] if addrs else UNDEF
    if truthy(addr) and typeof(addr) == "object":
        if non_empty(get(addr, "text")):
            area = js_trim(get(addr, "text"))
        else:
            parts = arr_of(get(addr, "line")) + [get(addr, "city"), get(addr, "district"), get(addr, "state")]
            area = ", ".join(x for x in parts if non_empty(x))
        if area:
            e["area"] = area
    if not d["label"]:
        d["label"] = js_or(name, e.get("patientId", UNDEF), e.get("sourceId", UNDEF), "")


def apply_encounter(d, r, resolve_ref):
    e = d["enc"]
    period = get(r, "period")
    if truthy(period) and non_empty(get(period, "start")):
        e["capturedAt"] = js_trim(get(period, "start"))
    found = [x for x in (resolve_ref(_and(pt, "individual"), "Practitioner") for pt in arr_of(get(r, "participant"))) if x is not None]
    if found:
        who = found[0]
        chw = identifier_value(get(who, "identifier"), "urn:phila:chw")
        if chw:
            e["chwId"] = chw
        nm = human_name(get(who, "name"))
        if nm:
            e["chwName"] = nm
    org = resolve_ref(get(r, "serviceProvider"), "Organization")
    fac = identifier_value(get(org, "identifier"), "urn:phila:facility") if org is not None else None
    if fac:
        e["facilityId"] = fac


def apply_observation(d, r):
    e = d["enc"]
    a = e["answers"]
    loinc = codes_of(get(r, "code"), LOINC)
    cats = []
    for c in arr_of(get(r, "category")):
        cats += codes_of(c, OBS_CATEGORY)
    q = quantity_value(r)

    def has(code):
        return code in loinc

    if has("85354-9") or (has("8480-6") and not q) or (has("8462-4") and not q):
        any_ = False
        for c in arr_of(get(r, "component")):
            cq = quantity_value(c)
            if not cq:
                continue
            cc = codes_of(get(c, "code"), LOINC)
            if "8480-6" in cc:
                a["systolic_bp"] = cq["value"] if isinstance(cq, dict) else get(cq, "value")
                any_ = True
            if "8462-4" in cc:
                a["diastolic_bp"] = cq["value"] if isinstance(cq, dict) else get(cq, "value")
                any_ = True
        return any_
    if not q:
        return False
    value = get(q, "value")
    if has("8310-5"):
        t = value
        if get(q, "code") == "[degF]" or re.search(r"F\Z", js_str(js_or(get(q, "unit"), ""))):
            t = js_round((t - 32) * 50 / 9) / 10
        a["temperature"] = t
        return True
    if has("8480-6"):
        a["systolic_bp"] = value
        return True
    if has("8462-4"):
        a["diastolic_bp"] = value
        return True
    if has("14743-9") and "laboratory" not in cats:
        a["glucose"] = value
        return True
    phila_code = codes_of(get(r, "code"), "urn:phila:observation")
    for m in PROGRAMME_OBS:
        if (not has(m["code"])) if m["code"] else (m["field"] not in phila_code):
            continue
        s = programme_state(e, m["prog"])
        s[m["field"]] = value
        eff = get(r, "effectiveDateTime")
        if m.get("dateField") and non_empty(eff) and eff != e.get("capturedAt", UNDEF):
            day = day_label_of(eff)
            if day:
                s[m["dateField"]] = day
        return True
    return False


def apply_immunization(d, r, on_encounter):
    status = get(r, "status")
    if non_empty(status) and status != "completed":
        return True
    code = identifier_value(get(r, "identifier"), "urn:phila:vaccine-code")
    if not code:
        code = VACCINE_BY_DISPLAY.get(text_of(get(r, "vaccineCode")).lower(), "")
    if not code or not re.fullmatch("[a-z0-9]+", code):
        d["warnings"].append('Vaccine "' + js_or(text_of(get(r, "vaccineCode")), "unnamed") + '" matches no dose on the schedule; left out.')
        return True
    s = programme_state(d["enc"], "epi")
    field = "dosesToday" if on_encounter else "doses"
    lst = s.get(field, UNDEF)
    if not is_array(lst):
        lst = s[field] = []
    if code not in lst:
        lst.append(code)
    return True


def apply_risk(d, r):
    preds = arr_of(get(r, "prediction"))
    p = preds[0] if preds else UNDEF
    text = text_of(get(p, "outcome")).upper() if truthy(_and(p, "outcome")) else ""
    # Stored as GREEN, as every version of the record format knows it; the note's marks keep it from being shown as one.
    level = text if truthy(pick(RISK_LEVELS, text)) else "GREEN" if text == CHECK_INCOMPLETE.upper() else ""
    if not level and truthy(p):
        probs = codes_of(get(p, "qualitativeRisk"), RISK_PROBABILITY)
        level = js_or(pick(PROBABILITY_TO_RISK, probs[0] if probs else UNDEF), "")
    if level:
        d["enc"]["riskLevel"] = level
        d["sent"]["byRules"] = isinstance(get(r, "method"), dict) and get(get(r, "method"), "text") == RULES
    notes = arr_of(get(r, "note"))
    note = notes[0] if notes else UNDEF
    if truthy(note) and non_empty(get(note, "text")):
        d["enc"]["flags"] = [x for x in get(note, "text").split("; ") if non_empty(x)]
    return True


_REFERR = re.compile("referr", re.I | re.A)
_OUTCOME_TAIL = re.compile("(" + _NOT_WS + "+)(?: \\((" + _ANY + "*)\\))?")


def is_referral(r):
    if _REFERR.search(text_of(get(r, "code"))):
        return True
    return any(truthy(pick(REFERRAL_CODES, c)) for c in codes_of(get(r, "code"), "http://snomed.info/sct"))


def apply_referral(d, r, resolve_ref):
    if not is_referral(r):
        return False
    e = d["enc"]
    e["referral"] = True
    d["sent"]["priority"] = truthy(pick(PRIORITY_TO_URGENCY, get(r, "priority")))
    e["referralUrgency"] = js_or(pick(PRIORITY_TO_URGENCY, get(r, "priority")), "routine")
    dests = [x for x in (resolve_ref(p, "Organization") for p in arr_of(get(r, "performer"))) if x is not None]
    if dests and non_empty(get(dests[0], "name")):
        dest = dests[0]
        to = {"name": js_trim(get(dest, "name"))}
        did = identifier_value(get(dest, "identifier"), "urn:phila:referral-destination")
        if did:
            to["id"] = did
        tels = [t for t in arr_of(get(dest, "telecom")) if truthy(t) and non_empty(get(t, "value"))]
        if tels:
            to["phone"] = js_trim(get(tels[0], "value"))
        ads = arr_of(get(dest, "address"))
        if ads and truthy(ads[0]) and non_empty(get(ads[0], "text")):
            to["district"] = js_trim(get(ads[0], "text"))
        e["referralTo"] = to
    texts = [get(n, "text") if truthy(n) and non_empty(get(n, "text")) else "" for n in arr_of(get(r, "note"))]
    text = " — ".join(t for t in texts if t)
    mark = "Referral outcome: "
    at = text.rfind(mark)
    if at > -1:
        om = _OUTCOME_TAIL.fullmatch(text[at + len(mark):])
        if om:
            e["referralOutcome"] = {"status": om.group(1)}
            if om.group(2):
                e["referralOutcome"]["at"] = om.group(2)
        text = re.sub(" — \\Z", "", text[:at], count=1)
    if text:
        e["recommendation"] = text
    return True


def apply_consent(d, r, now_ms):
    """The answer a Consent gives to the one question Phila asks: may this record say who the patient is?
    Only a Consent for privacy, or one that names no scope, can say yes. A refusal, a privacy Consent that has ended
    and one whose base policy is opt-out say no. A draft, a proposed one and one entered in error say nothing."""
    status, scope = get(r, "status"), get(r, "scope")
    privacy = scope is UNDEF or scope is None or "patient-privacy" in codes_of(scope, CONSENT_SCOPE)
    opt_out = any(c in ("OPTOUT", "OPTOUTE") for c in codes_of(get(r, "policyRule"), ACT_CODE))
    active = isinstance(status, str) and status == "active"
    yes = active and privacy and not opt_out
    no = isinstance(status, str) and (status == "rejected" or (privacy and (status == "inactive" or (active and opt_out))))
    if yes or no:
        c = {"asked": True, "given": yes}
        if non_empty(get(r, "dateTime")):
            c["at"] = get(r, "dateTime")
        d["enc"]["consent"] = standing(d["enc"].get("consent", UNDEF), c, now_ms)
    elif active:
        d["warnings"].append("A Consent that is not for privacy gives no consent in Phila; left out.")
    return True


def answered(c):
    return isinstance(c, dict) and get(c, "asked") is not False


_DECIDED = re.compile(r"([1-9][0-9]{3})(?:-([0-9]{2}))?(?:-([0-9]{2}))?"
                      r"(?:T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]+)?(?:Z|([+-])([0-9]{2}):([0-9]{2})))?")


def decided_at(c, now_ms):
    """When a decision counts from, to the second. Where its date is a day, a month or a year, a refusal counts from the
    end of it and a yes from the start. A date that is missing, not a FHIR dateTime or still to come dates nothing:
    such a refusal is never the earlier decision, and such a yes never the later."""
    given = truthy(get(c, "given"))
    none = -math.inf if given else math.inf
    m = _DECIDED.fullmatch(get(c, "at")) if date_time_of(get(c, "at")) else None
    if not m:
        return none
    y, mo, d, h, mi, s = (int(m.group(i) or (1 if i < 4 else 0)) for i in range(1, 7))
    t = calendar.timegm((y, mo, d, h, mi, s))
    if m.group(7):
        t -= (-1 if m.group(7) == "-" else 1) * (int(m.group(8)) * 60 + int(m.group(9))) * 60
    if t * 1000 > now_ms + 86400000:
        return none
    if given or m.group(4):
        return t
    if m.group(3):
        return t + 86400 - 1
    return calendar.timegm((y + 1, 1, 1, 0, 0, 0) if not m.group(2) or mo == 12 else (y, mo + 1, 1, 0, 0, 0)) - 1


def standing(held, sent, now_ms):
    """Of two answers about consent, the one that stands: the later. On the same second, and whenever either has no date, the refusal."""
    if not answered(sent):
        return held
    if not answered(held):
        return sent
    a, b = decided_at(held, now_ms), decided_at(sent, now_ms)
    return held if a > b or (a == b and (not truthy(get(held, "given")) or truthy(get(sent, "given")))) else sent


def apply_episode(d, r):
    pid = identifier_value(get(r, "identifier"), "urn:phila:programme")
    types = arr_of(get(r, "type"))
    first_type = types[0] if types else UNDEF
    if not pid:
        pid = PROGRAMME_BY_NAME.get(text_of(first_type).lower(), "")
    if pid not in PROGRAMME_IDS:
        d["warnings"].append('Care programme "' + js_or(text_of(first_type), pid, "unnamed") + '" is not one of Phila’s; left out.')
        return True
    d["episodes"].append({"id": pid, "status": get(r, "status")})
    return True


def when_of(r):
    return js_or(get(r, "effectiveDateTime"), get(r, "occurrenceDateTime"), get(r, "authoredOn"), get(r, "dateTime"),
                 _and(get(r, "period"), "start"), "")


def from_bundle(bundle, opts=UNDEF, trace=None):
    """web/fhir.js fromBundle. `trace`, when a dict, is filled with what the server's
    answer needs and the app's import does not: for each bundle entry, the record it
    went into ("entries": entry index -> record index), and each record's kind
    ("kinds": "visit" or "registration")."""
    out = {"records": [], "skipped": {}, "errors": [], "warnings": []}
    if not truthy(bundle) or typeof(bundle) != "object" or get(bundle, "resourceType") != "Bundle":
        out["errors"].append("This file is not a FHIR Bundle.")
        return out
    if not truthy(pick(BUNDLE_TYPES, get(bundle, "type"))):
        out["errors"].append('A FHIR Bundle of type "' + js_str(js_or(get(bundle, "type"), "unknown"))
                             + '" cannot be brought in. Send a collection or transaction bundle.')
        return out
    tr = trace if isinstance(trace, dict) else {}
    tr["entries"], tr["kinds"] = {}, []

    def skip(t):
        out["skipped"][t] = out["skipped"].get(t, 0) + 1

    sc = get(opts, "scope") if truthy(opts) else opts
    scope = sc + "|" if non_empty(sc) else ""
    now_ms = int(time.time() * 1000)

    items, by_key = [], {}
    for i, en in enumerate(arr_of(get(bundle, "entry"))):
        r = _and(en, "resource")
        rtype = get(r, "resourceType")
        if not truthy(r) or typeof(r) != "object" or not isinstance(rtype, str) or not _RESOURCE_TYPE.fullmatch(rtype):
            continue
        req = get(en, "request")
        if truthy(req) and get(req, "method") == "DELETE":
            skip(rtype)
            continue
        full = get(en, "fullUrl")
        it = {"i": len(items), "entry": i, "r": r, "fullUrl": full if non_empty(full) else ""}
        items.append(it)
        if it["fullUrl"]:
            by_key[it["fullUrl"]] = it
        if non_empty(get(r, "id")):
            by_key[rtype + "/" + get(r, "id")] = it

    def lookup(reference, rtype):
        ref_text = _and(reference, "reference")
        if not non_empty(ref_text):
            return None
        it = by_key.get(ref_text)
        if it is None:
            m = re.search(r"([A-Za-z]+/[A-Za-z0-9\-.]+)(?:/_history/[^/]+)?\Z", ref_text)
            it = by_key.get(m.group(1)) if m else None
        return it if it is not None and (not rtype or it["r"]["resourceType"] == rtype) else None

    def resolve_ref(reference, rtype):
        it = lookup(reference, rtype)
        return it["r"] if it is not None else None

    groups = {}

    def group(p_item):
        g = groups.get(p_item["i"])
        if g is None:
            g = groups[p_item["i"]] = {"patient": p_item, "encounters": [], "registration": None}
        return g

    def new_draft(seed, p_item, kind):
        d = {"n": len(out["records"]) + 1, "line": 0, "label": "", "enc": {"answers": {}},
             "sent": {"priority": False, "byRules": False}, "errors": [], "warnings": [], "notes": [], "episodes": []}
        d["enc"]["id"] = "fhir_" + deterministic_uuid(scope + seed)
        if p_item is not None:
            # Which Patient of the source this is, so the import keeps one person's visits together without reading names.
            d["person"] = deterministic_uuid(scope + seed_of(p_item))
            apply_patient(d, p_item["r"])
            tr["entries"].setdefault(p_item["entry"], len(out["records"]))
        out["records"].append(d)
        tr["kinds"].append(kind)
        return d

    def seed_of(it):
        rid = get(it["r"], "id")
        return it["fullUrl"] or (it["r"]["resourceType"] + "/" + (rid if non_empty(rid) else "#" + str(it["i"])))

    by_encounter, episode_visit = {}, {}
    for it in items:
        if it["r"]["resourceType"] != "Encounter":
            continue
        if get(it["r"], "status") in ("cancelled", "entered-in-error"):
            skip("Encounter")
            continue
        p_item = lookup(get(it["r"], "subject"), "Patient")
        tr["entries"][it["entry"]] = len(out["records"])
        d = new_draft(seed_of(it), p_item, "visit")
        if p_item is None:
            d["errors"].append("This visit names no patient in the file.")
        apply_encounter(d, it["r"], resolve_ref)
        d["when"] = js_or(d["enc"].get("capturedAt", UNDEF), "")
        by_encounter[it["i"]] = d
        if p_item is not None:
            group(p_item)["encounters"].append(d)
        for r_ in arr_of(get(it["r"], "episodeOfCare")):
            ep = lookup(r_, "EpisodeOfCare")
            if ep is not None and ep["i"] not in episode_visit:
                episode_visit[ep["i"]] = it
    for it in items:
        if it["r"]["resourceType"] != "Patient":
            continue
        g = group(it)
        if not g["encounters"] and not g["registration"]:
            g["registration"] = new_draft(seed_of(it), it, "registration")

    def for_patient(p_item, at):
        g = group(p_item)
        if not g["encounters"]:
            if not g["registration"]:
                g["registration"] = new_draft(seed_of(p_item), p_item, "registration")
            return g["registration"]
        if len(g["encounters"]) == 1:
            return g["encounters"][0]
        for d in g["encounters"]:
            if truthy(at) and isinstance(at, str) and d["when"] == at:
                return d
        return max(g["encounters"], key=lambda d: u16key(js_str(d["when"])))

    for it in items:
        rtype = it["r"]["resourceType"]
        if rtype in ("Encounter", "Patient", "Practitioner", "Organization"):
            continue
        if not truthy(pick(ATTACH, rtype)):
            skip(rtype)
            continue
        r = it["r"]
        enc_item = lookup(js_or(get(r, "encounter"), get(r, "context")), "Encounter")
        if enc_item is None and rtype == "Consent":
            hits = [x for x in (lookup(_and(x, "reference"), "Encounter") for x in arr_of(_and(get(r, "provision"), "data")))
                    if x is not None]
            enc_item = hits[0] if hits else None
        if enc_item is None and rtype == "EpisodeOfCare":
            enc_item = episode_visit.get(it["i"])
        d = by_encounter.get(enc_item["i"]) if enc_item is not None else None
        on_encounter = d is not None
        if d is None:
            p_item = lookup(js_or(get(r, "subject"), get(r, "patient")), "Patient")
            if p_item is None:
                skip(rtype)
                continue
            d = for_patient(p_item, when_of(r))
            on_encounter = d is not groups[p_item["i"]]["registration"]
        tr["entries"][it["entry"]] = out["records"].index(d)
        used = True
        if rtype == "Observation":
            used = get(r, "status") not in ("entered-in-error", "cancelled") and apply_observation(d, r)
        elif rtype == "Immunization":
            used = apply_immunization(d, r, on_encounter)
        elif rtype == "RiskAssessment":
            used = apply_risk(d, r)
        elif rtype == "ServiceRequest":
            used = apply_referral(d, r, resolve_ref)
        elif rtype == "Consent":
            used = apply_consent(d, r, now_ms)
        elif rtype == "EpisodeOfCare":
            used = apply_episode(d, r)
        if not used:
            tr["entries"].pop(it["entry"], None)
            skip(rtype)
    for i, d in enumerate(out["records"]):
        d["n"] = i + 1
        for ep in d["episodes"]:
            s = programme_state(d["enc"], ep["id"])
            if s is not None and not js_keys(s):
                s["fhirEpisode"] = js_or(ep["status"], "active")
            if ep["status"] == "finished" and isinstance(ep["status"], str):
                name = pick(PROGRAMME_NAMES, ep["id"])
                d["notes"].append(name + " closed in the source system." if truthy(name) else "A care programme closed in the source system.")
        del d["episodes"]
        d.pop("when", None)
        if not d["label"]:
            d["label"] = "Record " + str(d["n"])
    left = list(out["skipped"])
    if left:
        out["warnings"].append("Left out: " + ", ".join(str(out["skipped"][k]) + " " + k for k in left) + ".")
    if not out["records"] and not out["errors"]:
        out["errors"].append("The bundle holds no Patient or Encounter to bring in.")
    return out


# --------------------------------------------------------------------------------------
# The checks and duplicate rules of every import (web/importer.js)
# --------------------------------------------------------------------------------------

DAY_MS = 86400000
ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def _str(v):
    return js_trim(v) if isinstance(v, str) and js_trim(v) else ""


def _has(o, k):
    return truthy(o) and own(o, k)


def _is_obj(v):
    return isinstance(v, dict)


def check_char(payload):
    total = 0
    for i, ch in enumerate(payload):
        idx = ALPHABET.find(ch)
        if idx < 0:
            return None
        total += idx * (2 * i + 1)
    return ALPHABET[total % 32]


def hid_norm(v):
    s = re.sub("[^0-9A-Z]", "", js_str(js_or(v, "")).upper())
    return s[3:] if s.startswith("PHL") else s


def valid_health_id(v):
    s = hid_norm(v)
    if len(s) != 9:
        return False
    c = check_char(s[:8])
    return c is not None and c == s[8]


def format_health_id(v):
    s = hid_norm(v)
    return "PHL-" + s[0:4] + "-" + s[4:8] + "-" + s[8:] if len(s) == 9 else js_str(js_or(v, ""))


def new_health_id():
    out = "".join(ALPHABET[random.randrange(256) % 32] for _ in range(8))
    return "PHL-" + out[0:4] + "-" + out[4:8] + "-" + check_char(out)


def norm(s):
    t = js_str("" if s is None or s is UNDEF else s).lower()
    t = re.sub("[̀-ͯ]", "", unicodedata.normalize("NFD", t))
    t = re.sub("['’`]", "", t)
    return re.sub("[^a-z0-9]+", " ", t).strip(" ")


def quote(v):
    return "“" + u16slice(re.sub(_WS + "+", " ", js_str(v)), 0, 60) + "”"


def today(now_ms):
    t = time.localtime(now_ms / 1000.0)
    return "%04d-%02d-%02d" % (t.tm_year, t.tm_mon, t.tm_mday)


_ISO_TIME = re.compile(r"([0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2})(?:T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{1,9}))?)?(Z|[+-][0-9]{2}:[0-9]{2})?)?)?)?")


def _real_date(y, m, d):
    if not (1000 <= y <= 9999) or m < 1 or m > 12 or d < 1:
        return False
    return d <= [31, 29 if _leap(y) else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]


def instant_of(v):
    """web/importer.js instantOf: epoch milliseconds of an ISO 8601 time, or None."""
    m = _ISO_TIME.fullmatch(v) if isinstance(v, str) else None
    if not m:
        return None
    y = int(m.group(1))
    mo = int(m.group(2)) if m.group(2) else 1
    d = int(m.group(3)) if m.group(3) else 1
    h = int(m.group(4)) if m.group(4) else 0
    mi = int(m.group(5)) if m.group(5) else 0
    s = int(m.group(6)) if m.group(6) else 0
    ms = int((m.group(7) + "00")[:3]) if m.group(7) else 0
    if not _real_date(y, mo, d) or h > 23 or mi > 59 or s > 59:
        return None
    shift = 0
    zone = m.group(8)
    if zone and zone != "Z":
        oh, om = int(zone[1:3]), int(zone[4:6])
        if oh > 14 or om > 59:
            return None
        shift = (-1 if zone[0] == "-" else 1) * (oh * 60 + om) * 60000
    epoch = datetime(y, mo, d, h, mi, s, tzinfo=timezone.utc).timestamp()
    return int(round(epoch * 1000)) + ms - shift


def name_key(s):
    n = norm(s)
    return " ".join(sorted(x for x in n.split(" ") if x)) if n else ""


def phone_key(s):
    digits = re.sub("[^0-9]", "", js_str(js_or(s, "")))
    return digits[-9:] if len(digits) >= 7 else ""


def id_key(s):
    return norm(s).replace(" ", "")


def anonymous(name):
    return not _str(name) or name == "(anonymous)"


def new_index():
    return {"hid": {}, "nat": {}, "src": {}, "nameDob": {}, "phone": {}, "enc": {}}


def _push(table, key, who):
    if not key:
        return
    lst = table.setdefault(key, [])
    if any(w["key"] == who["key"] for w in lst):
        return
    lst.append(who)


def index_person(idx, p):
    pid = hid_norm(p.get("patientId", UNDEF))
    if len(pid) == 9:
        _push(idx["hid"], pid, p)
    _push(idx["nat"], id_key(p.get("nationalId", UNDEF)), p)
    _push(idx["src"], id_key(p.get("sourceId", UNDEF)), p)
    dob = p.get("dob", UNDEF)
    if not anonymous(p.get("name", UNDEF)) and truthy(dob):
        _push(idx["nameDob"], name_key(p["name"]) + "|" + js_str(dob), p)
    _push(idx["phone"], phone_key(p.get("phone", UNDEF)), p)
    for i in arr_of(p.get("ids", UNDEF)):
        idx["enc"][i] = p


def existing_index(encounters):
    lst = sorted((e for e in arr_of(encounters) if _is_obj(e)),
                 key=lambda e: u16key(js_str(js_or(e.get("capturedAt", UNDEF), ""))))
    people, order = {}, []
    for e in lst:
        pid = hid_norm(e.get("patientId", UNDEF))
        pkey = e.get("patientKey", UNDEF)
        if len(pid) == 9:
            key = "id:" + pid
        elif _str(pkey):
            key = "key:" + js_str(pkey).lower()
        else:
            key = "enc:" + js_str(e.get("id", UNDEF))
        p = people.get(key)
        if p is None:
            p = people[key] = {"key": key, "name": "", "patientId": "", "patientKey": "", "dob": "", "phone": "",
                               "nationalId": "", "sourceId": "", "ids": []}
            order.append(key)
        if not anonymous(e.get("name", UNDEF)):
            p["name"] = e["name"]
        if _str(e.get("patientId", UNDEF)) and len(pid) == 9:
            p["patientId"] = format_health_id(e["patientId"])
        if _str(pkey):
            p["patientKey"] = pkey
        for k in ("dob", "phone", "nationalId", "sourceId"):
            if _str(e.get(k, UNDEF)):
                p[k] = e[k]
        if e.get("id", UNDEF) is not None and e.get("id", UNDEF) is not UNDEF:
            p["ids"].append(js_str(e["id"]))
    idx = new_index()
    for k in order:
        index_person(idx, people[k])
    return idx


def shares_name_token(a, b):
    x, y = name_key(a).split(" "), name_key(b).split(" ")
    return any(t and t in y for t in x)


def find_matches(enc, idx, in_file, identity_off, person=None):
    found, order = {}, []

    def hit(who, reason, strong):
        if not who:
            return
        m = found.get(who["key"])
        if m is None:
            m = found[who["key"]] = {
                "reasons": [], "strong": False, "inFile": bool(in_file),
                "who": {"key": who["key"], "name": js_or(who.get("name", UNDEF), ""),
                        "patientId": js_or(who.get("patientId", UNDEF), ""),
                        "patientKey": js_or(who.get("patientKey", UNDEF), ""), "row": js_or(who.get("row", UNDEF), 0)}}
            order.append(who["key"])
        if reason not in m["reasons"]:
            m["reasons"].append(reason)
        if strong:
            m["strong"] = True

    def each(lst, reason, strong):
        for w in arr_of(lst):
            hit(w, reason, strong(w) if callable(strong) else strong)

    def by_number(w):
        # A child is often registered under the mother's national ID: the number settles it unless the rest names someone else.
        said = {k: enc[k] for k in ("name", "dob", "nationalId") if k in enc}
        known = {k: w.get(k, UNDEF) for k in ("name", "dob", "nationalId")}
        known["patientKey"] = "p_" + w["person"] if truthy(w.get("person", UNDEF)) else w.get("patientKey", UNDEF)
        known["capturedAt"] = enc.get("capturedAt", UNDEF)
        return not other_person(known, {"enc": said, "person": person})

    eid = enc.get("id", UNDEF)
    if eid is not None and eid is not UNDEF and js_str(eid) in idx["enc"]:
        hit(idx["enc"][js_str(eid)], "already brought in", True)
    if identity_off:
        return [found[k] for k in order]
    pid = hid_norm(enc.get("patientId", UNDEF))
    if len(pid) == 9:
        each(idx["hid"].get(pid), "same Health ID", True)
    each(idx["nat"].get(id_key(enc.get("nationalId", UNDEF))), "same national ID", by_number)
    each(idx["src"].get(id_key(enc.get("sourceId", UNDEF))), "same number in the old register",
         lambda w: shares_name_token(w.get("name", UNDEF), enc.get("name", UNDEF)))
    dob = enc.get("dob", UNDEF)
    if not anonymous(enc.get("name", UNDEF)) and truthy(dob):
        each(idx["nameDob"].get(name_key(enc["name"]) + "|" + js_str(dob)), "same name and date of birth", True)
    each(idx["phone"].get(phone_key(enc.get("phone", UNDEF))), "same phone number", False)
    return [found[k] for k in order]


DECLINED = "The file records that consent was declined: kept without name, address, phone, date of birth or identifiers."
ANOTHER_PERSON = ("This visit is already held under another person. It was left as it is: a file cannot move a visit from one "
                  "person to another.")
NOT_RECORDED = ("What was sent includes the patient’s refusal of consent. The refusal was NOT recorded, and the visit held was left as it is. "
                "To record the refusal, send the same visit again with an empty patient: no name, date of birth, number or anything else "
                "about the person.")
REFUSAL_STAYS = ("The refusal of consent stays: nothing sent for a visit already held can remove it. No name, address, phone, date of birth "
                 "or number was taken from what was sent. Consent given later is recorded on the patient’s next visit.")


def _declined_consent(e):
    c = e.get("consent", UNDEF)
    return truthy(c) and truthy(get(c, "asked")) and not truthy(get(c, "given"))


def check_draft(d, now_ms):
    e = d["enc"]
    today_label = today(now_ms)
    if _declined_consent(e):
        d["warnings"].append(DECLINED)
    if _str(e.get("patientId", UNDEF)):
        if valid_health_id(e["patientId"]):
            e["patientId"] = format_health_id(e["patientId"])
        else:
            d["warnings"].append("Health ID " + quote(e["patientId"]) + " fails its check character; "
                                 + ("left out." if truthy(e.get("sourceId", UNDEF)) else "kept as the number in your old register."))
            if not truthy(e.get("sourceId", UNDEF)):
                e["sourceId"] = e["patientId"]
            del e["patientId"]
    if truthy(e.get("capturedAt", UNDEF)):
        t = instant_of(e["capturedAt"])
        if t is None:
            d["warnings"].append("The record date was not read; today is used.")
            del e["capturedAt"]
        elif t > now_ms + DAY_MS:
            d["warnings"].append("The record date is in the future; today is used.")
            del e["capturedAt"]
    dob = e.get("dob", UNDEF)
    if truthy(dob) and (not re.fullmatch("[0-9]{4}-[0-9]{2}-[0-9]{2}", js_str(dob)) or js_str(dob) > today_label):
        d["warnings"].append("Date of birth " + quote(dob) + " was not read; left blank.")
        del e["dob"]


def check_against_held(d, seen, now_ms):
    """A visit whose id is known already, held here or earlier in the file: it must be the same person's,
    and what this file does to the consent held is said."""
    e, held = d["enc"], seen[-1].get("consent", UNDEF)
    if any(other_person(x, d) for x in seen):
        d["errors"].append(ANOTHER_PERSON)
    refuses, changes = declined(e), ""
    if declined({"consent": held}):
        if not refuses and (truthy(e.get("consent", UNDEF)) or not anonymous(e.get("name", UNDEF))
                            or any(truthy(e.get(k, UNDEF)) for k in ("patientId", "nationalId", "sourceId", "dob", "phone", "area"))):
            changes = REFUSAL_STAYS
    elif refuses:
        if d["errors"]:
            d["errors"].append(NOT_RECORDED)
        elif truthy(get(consent_onto(held, e["consent"], now_ms), "given")):
            changes = "The visit held has a yes to consent dated after the refusal in the file, so the yes stays."
    if d["errors"] or changes:
        d["warnings"] = [w for w in d["warnings"] if w != DECLINED]
    if changes and not d["errors"]:
        d["warnings"].append(changes)


def count_rows(rows):
    c = {"total": 0, "ready": 0, "problems": 0, "duplicates": 0, "warned": 0, "skipped": 0, "merged": 0}
    for r in arr_of(rows):
        c["total"] += 1
        if r["errors"]:
            c["problems"] += 1
        if r.get("matches"):
            c["duplicates"] += 1
        if r["warnings"]:
            c["warned"] += 1
        if not r["errors"] and r.get("action") in ("import", "merge"):
            c["ready"] += 1
            if r["action"] == "merge":
                c["merged"] += 1
        else:
            c["skipped"] += 1
    return c


def _now_ms(opts):
    n = opts.get("now") if isinstance(opts, dict) else None
    return int(n) if is_num(n) and math.isfinite(n) else int(time.time() * 1000)


def preview_records(drafts, opts=None):
    o = opts if isinstance(opts, dict) else {}
    now_ms = _now_ms(o)
    idx = existing_index(o.get("existing"))
    file_idx = new_index()
    visits = {}  # by record id: the visit held, then this file's own
    for x in arr_of(o.get("existing")):
        if _is_obj(x) and x.get("id") is not None:
            visits[js_str(x["id"])] = [x]
    rows = []
    for d in arr_of(drafts):
        for k in ("errors", "warnings", "notes"):
            if not is_array(d.get(k)):
                d[k] = []
        if not _is_obj(d.get("enc")):
            d["enc"] = {}
        check_draft(d, now_ms)
        e = d["enc"]
        if e.get("id") is not None:
            eid = js_str(e["id"])
            before = visits.get(eid)
            if before:
                check_against_held(d, before, now_ms)
            if not d["errors"]:
                as_held = dict(e, patientKey="p_" + d["person"]) if truthy(d.get("person")) else dict(e)
                if before:
                    was = before[-1].get("consent", UNDEF)
                    as_held["consent"] = consent_onto(was, e["consent"], now_ms) if truthy(e.get("consent", UNDEF)) else was
                visits[eid] = (before or []) + [as_held]
        dec = _declined_consent(e)
        # A visit of another person is a problem, and is not offered as the same one.
        d["matches"] = [] if ANOTHER_PERSON in d["errors"] else (
            find_matches(e, idx, False, dec, d.get("person")) + ([] if dec else find_matches(e, file_idx, True, False, d.get("person"))))
        d["action"] = "skip" if d["errors"] else ("skip" if any(m["strong"] for m in d["matches"]) else "import")
        if not dec and not d["errors"]:
            index_person(file_idx, {"key": "row:" + str(d["n"]), "row": d["n"], "name": e.get("name", UNDEF),
                                    "patientId": e.get("patientId", UNDEF), "dob": e.get("dob", UNDEF),
                                    "phone": e.get("phone", UNDEF), "nationalId": e.get("nationalId", UNDEF),
                                    "sourceId": e.get("sourceId", UNDEF), "person": d.get("person"), "ids": []})
        rows.append(d)
    registers = {}
    for r in rows:
        progs = r["enc"].get("programmes")
        if truthy(progs):
            for k in js_keys(progs):
                registers[k] = True
    return {"kind": js_or(o.get("kind", UNDEF), "csv"), "fileName": js_or(o.get("fileName", UNDEF), ""),
            "rows": rows, "counts": count_rows(rows), "registers": list(registers)}


def _iso(now_ms):
    t = datetime.fromtimestamp(now_ms // 1000, tz=timezone.utc)
    return t.strftime("%Y-%m-%dT%H:%M:%S") + ".%03dZ" % (now_ms % 1000)


_SEQ = [0]


def _new_id(now_ms, n):
    _SEQ[0] = (_SEQ[0] + 1) % 1679616

    def b36(x):
        digits = "0123456789abcdefghijklmnopqrstuvwxyz"
        out = ""
        while True:
            x, r = divmod(x, 36)
            out = digits[r] + out
            if not x:
                return out

    return "imp_" + b36(now_ms) + "_" + b36(n) + "_" + b36(_SEQ[0]) + "".join(random.choice("0123456789abcdefghijklmnopqrstuvwxyz") for _ in range(4))


def build(preview, opts=None):
    o = opts if isinstance(opts, dict) else {}
    now_ms = _now_ms(o)
    stamp = _iso(now_ms)
    staff = o.get("staff") if isinstance(o.get("staff"), dict) else {}
    kind = js_or(get(preview, "kind"), "csv")
    file_name = js_or(get(preview, "fileName"), "")
    assigned, out = {}, []
    held = {x["id"]: x for x in arr_of(o.get("existing")) if isinstance(x, dict) and x.get("id") is not None}
    for r in arr_of(get(preview, "rows")):
        if r["errors"] or r.get("action") not in ("import", "merge"):
            continue
        e = clone(r["enc"]) if r.get("enc") is not None else {}
        if e.get("id") is None:
            e["id"] = _new_id(now_ms, r["n"])
        if not _is_obj(e.get("answers")):
            e["answers"] = {}
        # A source that gives no level gives none: nobody triaged this visit here, so it is stored without one and never as Green.
        if not truthy(e.get("riskLevel", UNDEF)):
            e["riskLevel"] = None
        if not is_array(e.get("flags")):
            e["flags"] = []
        if not is_array(e.get("suspectedConditions")):
            e["suspectedConditions"] = []
        if not isinstance(e.get("recommendation"), str):
            e["recommendation"] = ""
        if not isinstance(e.get("referral"), bool):
            e["referral"] = False
        if not truthy(e.get("referralUrgency", UNDEF)):
            e["referralUrgency"] = "routine" if e["referral"] else "none"
        if "engineVersion" not in e:
            e["engineVersion"] = None
        c = e.get("consent", UNDEF)
        asked = truthy(c) and truthy(get(c, "asked"))
        e["consent"] = {"asked": True, "given": truthy(get(c, "given"))} if asked else {"asked": False, "given": False}
        if asked and truthy(get(c, "at")):
            e["consent"]["at"] = get(c, "at")
        if e["consent"]["asked"] and not e["consent"]["given"]:
            e["name"], e["area"] = "(anonymous)", ""
            for k in ("patientId", "dob", "phone", "nationalId", "sourceId", "patientKey"):
                e.pop(k, None)
            for state in (e["programmes"].values() if isinstance(e.get("programmes"), dict) else ()):
                if isinstance(state, dict):  # the registers keep a date of birth and a card number of their own
                    state.pop("dob", None)
                    state.pop("cardNo", None)
        else:
            if r["action"] == "merge" and r.get("matches"):
                strong = [x for x in r["matches"] if x["strong"]]
                m = strong[0] if strong else r["matches"][0]
                who = assigned.get(m["who"]["row"]) if m["inFile"] else m["who"]
                if who and truthy(who.get("patientId")):
                    e["patientId"] = who["patientId"]
                elif who and truthy(who.get("patientKey")):
                    e["patientKey"] = who["patientKey"]
            if not truthy(e.get("patientId", UNDEF)) and o.get("issueIds") is not False and not anonymous(e.get("name", UNDEF)):
                e["patientId"] = new_health_id()
            # Never from the name: the source's own Patient when it has one, else the record stands alone.
            if not truthy(e.get("patientKey", UNDEF)) and not anonymous(e.get("name", UNDEF)):
                e["patientKey"] = "p_" + js_str(js_or(r.get("person"), e["id"])).lower()
        if not truthy(e.get("capturedAt", UNDEF)):
            e["capturedAt"] = stamp
        e["updatedAt"] = stamp
        if not truthy(e.get("facilityId", UNDEF)) and truthy(staff.get("facilityId", UNDEF)):
            e["facilityId"] = staff["facilityId"]
        if not truthy(e.get("setting", UNDEF)) and truthy(staff.get("setting", UNDEF)):
            e["setting"] = staff["setting"]
        if not truthy(e.get("visitType", UNDEF)):
            e["visitType"] = "import"
        e["source"] = "import"
        row = js_or(r.get("line", UNDEF), r["n"])
        e["importedFrom"] = {"kind": kind, "at": stamp, "row": row}
        if truthy(r.get("person")) and not _declined_consent(e):
            e["importedFrom"]["person"] = r["person"]  # the source's own Patient, for the next update (other_person)
        if file_name:
            e["importedFrom"]["file"] = file_name
        if truthy(staff.get("chwId", UNDEF)) or truthy(staff.get("chwName", UNDEF)):
            e["importedFrom"]["by"] = js_or(staff.get("chwName", UNDEF), staff.get("chwId", UNDEF))
        where = ("Brought in from " + js_str(file_name) + (", line " + js_str(row) if kind == "csv" else "") + "."
                 if file_name else "Brought in from earlier records.")
        parts = [x for x in [e.get("clinicalNote", UNDEF), where] + arr_of(r.get("notes")) if truthy(x)]
        e["clinicalNote"] = " ".join(js_str(x) if re.search(r"[.!?]\Z", js_str(x)) else js_str(x) + "." for x in parts)
        e["synced"] = False
        progs = e.get("programmes")
        if _is_obj(progs):
            for k in list(progs):
                if not (_is_obj(progs[k]) and progs[k]):
                    del progs[k]
            if not progs:
                del e["programmes"]
        if isinstance(o.get("existing"), list):
            # The app's import. The server puts an update onto the record under its write lock instead (fhir_api._store).
            if e["id"] in held:
                e = onto_held(held[e["id"]], e, r)
                if e is None:  # the visit held changed since the check
                    r["errors"] += [ANOTHER_PERSON, NOT_RECORDED] if _declined_consent(r["enc"]) else [ANOTHER_PERSON]
                    continue
                e["synced"] = False
            held[e["id"]] = e
        out.append(e)
        assigned[r["n"]] = {"patientId": js_or(e.get("patientId", UNDEF), ""), "patientKey": js_or(e.get("patientKey", UNDEF), "")}
    return out


# --------------------------------------------------------------------------------------
# The same visit again: a file or a bundle onto the record already held (web/fhir.js ontoHeld)
# --------------------------------------------------------------------------------------

# What is left of a visit when the patient declines: what was measured and decided, and nothing the app may hold about the person.
_CLINICAL = frozenset((
    "id", "sex", "answers", "riskLevel", "flags", "suspectedConditions", "recommendation", "referral", "referralUrgency",
    "referralTo", "referralOutcome", "programmes", "engineVersion", "consent", "capturedAt", "updatedAt", "chwId", "chwName",
    "facilityId", "setting", "visitType", "source", "importedFrom", "synced"))
_IDENTITY = ("patientId", "dob", "phone", "nationalId", "sourceId", "patientKey")
_LEVEL_WORD = {"RED": "Red", "YELLOW": "Yellow", "GREEN": "Green", "INCOMPLETE": CHECK_INCOMPLETE}


def _over(old, new):
    return dict(old, **new) if isinstance(old, dict) and isinstance(new, dict) else new


def _programmes_onto(old, new):
    """Each register's own fields, one by one. A new result with no date does not take the date of the one it replaces."""
    out = dict(old) if isinstance(old, dict) else {}
    for pid, state in new.items():
        was = out.get(pid) if isinstance(out.get(pid), dict) else {}
        merged = dict(was, **state)
        for m in PROGRAMME_OBS:
            if m["prog"] == pid and m["field"] in state and m.get("dateField") and m["dateField"] not in state \
                    and state[m["field"]] != was.get(m["field"]):
                merged.pop(m["dateField"], None)
        for doses in ("doses", "dosesToday"):
            if isinstance(was.get(doses), list) and isinstance(state.get(doses), list):
                merged[doses] = was[doses] + [d for d in state[doses] if d not in was[doses]]
        out[pid] = merged
    return out


def _unnamed(programmes):
    """The registers without what they hold themselves about who the person is: a date of birth and a child health card number."""
    out = {}
    for pid, state in programmes.items():
        if isinstance(state, dict):
            state = {k: v for k, v in state.items() if k not in ("dob", "cardNo")}
            if not state:
                continue
        out[pid] = state
    return out


def words_of(name):
    """A name's words: lower case, no accents or punctuation, as the import compares names; as written in another script."""
    latin = norm(name) if non_empty(name) else ""
    words = [w for w in re.split(_WS + "+", latin or (name.lower() if non_empty(name) else "")) if w]
    return [] if latin == "anonymous" else words


def number_key(v):
    """An identifier's letters and digits; "" for one that names nobody, such as "N/A" or "000"."""
    k = re.sub("[^a-z0-9]", "", v.lower()) if non_empty(v) else ""
    return k if re.search("[1-9]", k) else ""


def tells_apart(k):
    """A number too short, or of one digit all through, is one that many people are given: it shows nobody to be the same."""
    digits = re.sub("[^0-9]", "", k)
    return len(digits) > 3 and len(set(digits)) > 1


def _agree(a, b):
    """1 when both say the same, -1 when they differ, 0 when either says nothing."""
    return 0 if not a or not b else 1 if a == b else -1


_SOURCE_PATIENT = re.compile("p_[0-9a-f]{8}-")


def _source_of(old):
    """The source's own Patient of a held visit: from the import, as the visit may be filed under a person who was held already."""
    person, key = get(get(old, "importedFrom"), "person"), get(old, "patientKey")
    if isinstance(get(old, "importedFrom"), dict) and non_empty(person):
        return person
    return key[2:] if non_empty(key) and _SOURCE_PATIENT.match(key) else ""


def _newborn(born, at):
    """Whether someone born that day was under a year old at the visit."""
    b, t = instant_of(born), instant_of(day_label_of(at))
    return b is not None and t is not None and t - b < 366 * 86400000


def other_person(old, row):
    """Whether this update names another person than the visit held under the same id: a source that moved the visit, or two
    sources that both call one "Encounter/1". `row` is the draft: `enc` as the file says it, `person` its Patient.

    The source's own Patient settles it when the name or the date of birth is the same too and no number disagrees, or when
    both are the same: details get corrected. Else another Health ID or national ID is another person. A shared
    national ID is not enough: a child is filed under the mother's. Else another date of birth, a name that shares no word,
    or another Patient of the source is another person, unless the name is the same: relatives share a surname, and newborn
    twins one name. A visit whose patient refused has nothing left to compare, and takes nobody's name. In doubt the two
    stay apart."""
    e = row["enc"]
    a, b = words_of(get(old, "name")), words_of(get(e, "name"))
    silent = declined(e) and not b
    hid = _agree(*[k if len(k) == 9 else "" for k in (health_id_key(v) if non_empty(v) else "" for v in (get(old, "patientId"), get(e, "patientId")))])
    nat, register = (_agree(*[number_key(get(x, k)) for x in (old, e)]) for k in ("nationalId", "sourceId"))
    name = _agree(" ".join(sorted(a)), " ".join(sorted(b)))
    dob = _agree(day_label_of(get(old, "dob")), day_label_of(get(e, "dob")))
    source = _agree(_source_of(old), row.get("person") if non_empty(row.get("person")) else "")

    if source > 0 and name > 0 and dob > 0:
        return False
    if hid < 0 or nat < 0:
        return True
    if hid > 0:
        return False
    if source > 0 and (silent or (register >= 0 and (name > 0 or dob > 0))):
        return False
    if nat > 0 and tells_apart(number_key(get(old, "nationalId"))):
        return name < 0 and (dob < 0 or (dob == 0 and source < 0))
    if dob < 0 or (name < 0 and not set(a) & set(b)):
        return True
    if source >= 0 or register > 0 or silent:  # Phila's own export of a refusal names nobody, under a Patient of its own
        return False
    if name > 0:
        return _newborn(day_label_of(get(old, "dob")) or day_label_of(get(e, "dob")), get(old, "capturedAt") or get(e, "capturedAt"))
    return bool(a or b)


def consent_onto(held, sent, now_ms):
    """The consent a held visit is left with when an update gives `sent`. No update lifts a refusal, whatever its date: the visit
    has nothing left to show that it is the same person's. Else the answer that stands, never with the date of another."""
    lifts = answered(held) and not truthy(get(held, "given")) and not (answered(sent) and not truthy(get(sent, "given")))
    if lifts or standing(held, sent, now_ms) is not sent:
        return held
    if not answered(held) or truthy(get(held, "given")) != truthy(get(sent, "given")):
        return sent
    out = dict(held, **sent)
    if "at" not in sent:
        out.pop("at", None)
    return out


def onto_held(old, record, row):
    """The visit already held, with what this update carries put onto it, or None when it names another person (other_person).
    What it leaves out stays as it was.

    `record` is the visit build() made from the bundle alone, where everything the bundle does not carry is a default;
    `row["enc"]` holds only what it carries. A correction that takes something back is made in Phila, where it can be said."""
    if other_person(old, row):
        return None
    said, sent = row["enc"], row.get("sent") or {}
    out = dict(old, id=record["id"], updatedAt=record["updatedAt"])
    # An update that refuses consent has given the name up; whether the held one goes too is for the later answer to say.
    out.update((k, record[k]) for k in said if k in record and not (declined(record) and k in ("name", "area")))
    if "consent" in said:
        out["consent"] = consent_onto(old.get("consent", UNDEF), record["consent"], instant_of(record["updatedAt"]))
    if not truthy(out.get("capturedAt", UNDEF)):
        out["capturedAt"] = record["capturedAt"]
    if non_empty(get(old, "patientId")) and len(health_id_key(old["patientId"])) == 9:
        out["patientId"] = old["patientId"]  # the one held stays
    if row["action"] == "merge":
        for k in ("patientId", "patientKey"):
            if k in record:
                out.setdefault(k, record[k])
    out["answers"] = _over(old.get("answers"), record["answers"])
    if isinstance(record.get("programmes"), dict):
        out["programmes"] = _programmes_onto(old.get("programmes"), record["programmes"])

    # The referral: a priority it did not come with is not routine, and one place's phone is never given to another.
    if "referral" in said and not sent.get("priority") and old.get("referral") is True and old.get("referralUrgency") not in (None, "", "none"):
        out["referralUrgency"] = old["referralUrgency"]
    for k, same in (("referralTo", "name"), ("referralOutcome", "status")):
        if k in said and isinstance(old.get(k), dict) and old[k].get(same) == record[k].get(same):
            out[k] = _over(old[k], record[k])

    # The level, and the findings and the advice that were given with it.
    before, level, flags = shown(old), "riskLevel" in said, "flags" in said
    if level:
        out["engineVersion"] = record["engineVersion"]  # the sender's judgement, not the rules' that gave the held one
    if level or flags:
        # Phila's own rules name every sign left unchecked, so their result settles them; another system's does not.
        kept = [] if level and sent.get("byRules") else [f for f in before["flags"] if not (level and flags)
                                                         or (isinstance(f, str) and f.startswith(NOT_CHECKED))]
        out["flags"] = kept + [f for f in record["flags"] if f not in kept]
    notes = list(row["notes"])
    advice = old.get("recommendation")
    if before["level"] and shown(out)["level"] != before["level"] and "recommendation" not in said and non_empty(advice):
        # Advice for one level never stands beside another ("home care" beside RED): it moves to the note, with the level it was for.
        out["recommendation"] = ""
        notes.append("Advice given with the earlier result (%s): %s" % (_LEVEL_WORD.get(before["level"], before["level"]), advice))

    if declined(out):
        if declined(record):
            out = {k: v for k, v in out.items() if k in _CLINICAL}
            out["clinicalNote"] = record["clinicalNote"]
        out["name"], out["area"] = "(anonymous)", ""
        for k in _IDENTITY:
            out.pop(k, None)
        if isinstance(out.get("importedFrom"), dict):
            out["importedFrom"] = {k: v for k, v in out["importedFrom"].items() if k != "person"}
        if isinstance(out.get("programmes"), dict):
            out["programmes"] = _unnamed(out["programmes"])
            if not out["programmes"]:
                del out["programmes"]
    note = out.get("clinicalNote") if isinstance(out.get("clinicalNote"), str) else ""
    fresh = [n for n in notes if n not in note]
    if fresh:
        out["clinicalNote"] = " ".join([x for x in [note] if x] + fresh)
    return out


# --------------------------------------------------------------------------------------
# The parity test's door: a JSON list of jobs on standard input, the answers out
# --------------------------------------------------------------------------------------

def _run(job):
    op, a = job.get("op"), job.get("args") or []
    if op == "entries":
        return bundle_entries(a[0], a[1] if len(a) > 1 else UNDEF)
    if op == "transaction":
        return transaction_bundle(a[0], a[1] if len(a) > 1 else UNDEF)
    if op == "collection":
        b = collection_bundle(a[0])
        b.pop("timestamp", None)
        return b
    if op == "server":
        return server_resources(a[0])
    if op == "import":
        bundle, opts = a[0], (a[1] if len(a) > 1 else UNDEF)
        parsed = from_bundle(bundle, opts)
        if not job.get("checks"):
            return parsed
        preview = preview_records(parsed["records"], {"existing": job.get("existing"), "now": job.get("now")})
        opts = {"now": job.get("now"), "issueIds": False, "staff": job.get("staff") or {}}
        if job.get("again"):  # the file's own visits are held already: onto them
            for row in preview["rows"]:
                if not row["errors"]:
                    row["action"] = job["again"]
            opts["existing"] = job.get("existing")
        built = build(preview, opts)
        return {"parsed": {k: parsed[k] for k in ("skipped", "errors", "warnings")}, "preview": preview, "built": built}
    if op == "person":
        return other_person(a[0], a[1])
    if op == "consent":
        return [consent_onto(*a)]
    if op == "instant":
        return [instant_of(v) for v in a[0]]
    raise ValueError("unknown job " + str(op))


def main():
    jobs = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    answers = [to_json_value(_run(job)) for job in jobs]
    sys.stdout.write(json.dumps(answers, ensure_ascii=True))


if __name__ == "__main__":
    main()
