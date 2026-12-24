"""phila-connector: the FHIR R4 mapping in Python, the twin of src/fhir.js and src/importer.js.

    from phila_connector import transaction_bundle, from_bundle, preview_records, build

MIT licence. Copyright (c) 2026 Ebenworks Systems (Private) Limited.
"""
from .fhir_r4 import (  # noqa: F401
    VERSION,
    build,
    bundle_entries,
    collection_bundle,
    count_rows,
    format_health_id,
    from_bundle,
    new_health_id,
    onto_held,
    preview_records,
    server_resources,
    to_json_value,
    transaction_bundle,
    valid_health_id,
)

__version__ = "0.1.0"

__all__ = [
    "VERSION",
    "build",
    "bundle_entries",
    "collection_bundle",
    "count_rows",
    "format_health_id",
    "from_bundle",
    "new_health_id",
    "onto_held",
    "preview_records",
    "server_resources",
    "to_json_value",
    "transaction_bundle",
    "valid_health_id",
]
