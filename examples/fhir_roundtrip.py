"""Export the synthetic records as a FHIR R4 transaction in Python, read the bundle back and build
the records to store: the same steps as examples/fhir-roundtrip.mjs, with the same results.

    python3 examples/fhir_roundtrip.py
"""
import json
import os
import sys
import time
from collections import Counter
from pathlib import Path

os.environ.setdefault("TZ", "Africa/Harare")  # the importer reads day labels in the clinic's zone
if hasattr(time, "tzset"):
    time.tzset()

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))  # not needed once the package is installed with pip

from phila_connector import build, count_rows, from_bundle, preview_records, to_json_value, transaction_bundle  # noqa: E402

records = json.loads((ROOT / "fixtures" / "synthetic-records.json").read_text(encoding="utf-8"))["records"]

# 1. Export: one transaction, every entry a PUT to the resource's own deterministic id.
bundle = to_json_value(transaction_bundle(records))
types = Counter(e["resource"]["resourceType"] for e in bundle["entry"])
print("Exported %d records as %d resources:" % (len(records), len(bundle["entry"])))
for name, n in types.items():
    print("  %-16s %d" % (name, n))
first = bundle["entry"][0]["request"]
print("  first entry: %s %s" % (first["method"], first["url"]))

# 2. Import: the bundle back into drafts, then the checks a store runs before it writes.
parsed = from_bundle(bundle)
print("\nRead back %d records (%d errors, %d warnings)." % (len(parsed["records"]), len(parsed["errors"]), len(parsed["warnings"])))
now = 1795773600000  # 27 Nov 2026 10:00 UTC, in milliseconds as JavaScript counts them
preview = preview_records(parsed["records"], {"existing": [], "now": now, "kind": "fhir"})
c = preview["counts"]
print("Into an empty store: %d ready to write, %d likely duplicates, %d with problems." % (c["ready"], c["duplicates"], c["problems"]))
# A second visit of a person already in the file is held back as a likely duplicate; a store files it
# under that person instead of making a new one (what setAction(preview, n, "merge") does in JavaScript):
for row in preview["rows"]:
    if row["action"] == "skip" and not row["errors"] and row["matches"]:
        row["action"] = "merge"
preview["counts"] = count_rows(preview["rows"])
print("After filing repeat visits under their person: %d ready, %d merged." % (preview["counts"]["ready"], preview["counts"]["merged"]))
built = to_json_value(build(preview, {"now": now, "issueIds": False, "staff": {"facilityId": "SANDBOX-CLINIC-A"}}))
print("Built %d records, each tagged source \"%s\"." % (len(built), built[0]["source"]))

# 3. The same bundle again: every person is found already held.
again = preview_records(from_bundle(bundle)["records"], {"existing": built, "now": now, "kind": "fhir"})
print("Sent again: %d ready to write, %d found already held." % (again["counts"]["ready"], again["counts"]["skipped"]))
