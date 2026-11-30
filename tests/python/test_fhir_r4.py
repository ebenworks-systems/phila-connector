"""phila_connector.fhir_r4 on its own, with no Node: the synthetic records against the golden files
the JavaScript mapping wrote (fixtures/golden/), and the rules a FHIR server relies on.

    python3 -m unittest discover -s tests/python -v
"""
import json
import os
import subprocess
import sys
import time
import unittest
from pathlib import Path

# The importer reads day labels in the clinic's zone, as the golden files were made.
os.environ["TZ"] = "Africa/Harare"
if hasattr(time, "tzset"):
    time.tzset()

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import phila_connector as pc  # noqa: E402
from phila_connector import fhir_r4  # noqa: E402

RECORDS = json.loads((ROOT / "fixtures" / "synthetic-records.json").read_text(encoding="utf-8"))["records"]
GOLDEN = ROOT / "fixtures" / "golden"


def plain(value):
    """The value as JSON carries it, so a Python answer compares with a JavaScript one."""
    return json.loads(json.dumps(pc.to_json_value(value)))


def golden(name):
    return json.loads((GOLDEN / name).read_text(encoding="utf-8"))


class SameAsJavaScript(unittest.TestCase):
    """The Python twin gives what src/fhir.js and src/importer.js gave for the same records."""

    def test_transaction_bundle(self):
        self.assertEqual(plain(pc.transaction_bundle(RECORDS)), golden("transaction.json"))

    def test_server_resources(self):
        self.assertEqual(plain(pc.server_resources(RECORDS)), golden("server-resources.json"))

    def test_import_checks_and_build(self):
        g = golden("import.json")
        parsed = pc.from_bundle(pc.transaction_bundle(RECORDS))
        self.assertEqual(plain(parsed), g["parsed"])
        preview = pc.preview_records(parsed["records"], {"existing": [], "now": g["now"]})
        self.assertEqual(plain(preview), g["preview"])
        built = pc.build(preview, {"now": g["now"], "issueIds": False, "staff": g["staff"]})
        self.assertEqual(plain(built), g["built"])


class ServerRules(unittest.TestCase):
    """What a FHIR server built on this module can rely on."""

    def test_every_transaction_entry_is_a_put_to_the_resource_own_id(self):
        bundle = plain(pc.transaction_bundle(RECORDS))
        self.assertEqual(bundle["type"], "transaction")
        self.assertTrue(bundle["entry"])
        for e in bundle["entry"]:
            r = e["resource"]
            self.assertEqual(e["request"], {"method": "PUT", "url": r["resourceType"] + "/" + r["id"]})
            self.assertEqual(e["fullUrl"], "urn:uuid:" + r["id"])

    def test_ids_are_deterministic(self):
        self.assertEqual(plain(pc.transaction_bundle(RECORDS)), plain(pc.transaction_bundle(json.loads(json.dumps(RECORDS)))))

    def test_one_patient_per_health_id(self):
        patients = [r for r in plain(pc.server_resources(RECORDS)) if r["resourceType"] == "Patient"]
        ids = [i["value"] for p in patients for i in p.get("identifier", []) if i.get("system") == "urn:phila:health-id"]
        self.assertEqual(len(ids), len(set(ids)), "a Health ID names one Patient")

    def test_a_declined_consent_exports_no_identity(self):
        declined = [r for r in RECORDS if (r.get("consent") or {}).get("asked") and not (r.get("consent") or {}).get("given")]
        self.assertTrue(declined, "the fixtures hold a declined consent")
        for rec in declined:
            patients = [e["resource"] for e in plain(pc.transaction_bundle([rec]))["entry"]
                        if e["resource"]["resourceType"] == "Patient"]
            self.assertEqual(len(patients), 1)
            for key in ("name", "identifier", "telecom", "address", "birthDate"):
                self.assertNotIn(key, patients[0], key + " stays out of a declined record's Patient")

    def test_export_then_import_gives_every_record_back(self):
        parsed = pc.from_bundle(pc.transaction_bundle(RECORDS))
        self.assertEqual(parsed["errors"], [])
        self.assertEqual(len(parsed["records"]), len(RECORDS))
        consented = {r["name"] for r in RECORDS if (r.get("consent") or {}).get("given")}
        back = {d["enc"].get("name") for d in parsed["records"]}
        self.assertTrue(consented <= back, "every consented name comes back")

    def test_a_second_import_finds_every_record_already_held(self):
        bundle = pc.transaction_bundle(RECORDS)
        first = pc.build(pc.preview_records(pc.from_bundle(bundle)["records"], {"now": 0}), {"now": 0, "issueIds": False})
        again = pc.preview_records(pc.from_bundle(bundle)["records"], {"existing": first, "now": 0})
        self.assertTrue(again["rows"])
        for row in again["rows"]:
            self.assertEqual(row["action"], "skip", "row %s is already held" % row["n"])

    def test_what_is_not_a_bundle_is_refused_with_a_reason(self):
        self.assertEqual(pc.from_bundle({"resourceType": "Patient"})["errors"], ["This file is not a FHIR Bundle."])
        self.assertTrue(pc.from_bundle({"resourceType": "Bundle", "type": "document"})["errors"])

    def test_health_ids(self):
        ids = json.loads((ROOT / "tests" / "fixtures" / "health-ids.json").read_text(encoding="utf-8"))["ids"]
        for hid in ids:
            self.assertTrue(pc.valid_health_id(hid), hid)
        for _ in range(200):
            self.assertTrue(pc.valid_health_id(pc.new_health_id()))
        self.assertFalse(pc.valid_health_id("PHL-0000-0000-1"))

    def test_the_job_door_answers_on_standard_output(self):
        jobs = json.dumps([{"op": "transaction", "args": [RECORDS[:1]]}])
        out = subprocess.run([sys.executable, "-m", "phila_connector.fhir_r4"], input=jobs.encode("utf-8"),
                             capture_output=True, cwd=str(ROOT), check=True)
        answer = json.loads(out.stdout.decode("utf-8"))
        self.assertEqual(answer[0], plain(pc.transaction_bundle(RECORDS[:1])))


if __name__ == "__main__":
    unittest.main()
