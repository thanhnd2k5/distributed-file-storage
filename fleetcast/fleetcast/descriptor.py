"""The package descriptor: which kind of content a release carries.

A package may hold a small ``fleetcast.json`` at its root::

    {"format": 1, "kind": "container", "name": "shop-api", "tag": "2.0.0"}

``kind`` is ``model`` (an AI model: weights, prompt, prices, eval set),
``container`` (an OCI-like container image), ``images`` (a product-image
bundle) or ``files`` (any other files: configuration, documents, data). A
package without a descriptor is a ``model`` package, so every release built
before descriptors existed keeps working.

The descriptor only names the kind. The checks a kind must pass are owned by
the validator (code constants in :mod:`fleetcast.container`,
:mod:`fleetcast.imageset` and :mod:`fleetcast.fileset`), never shipped inside
the package: a bad package cannot weaken its own checks. The distribution core (chunks, P2P, Raft, 2PC,
revocation) never reads the descriptor; :mod:`fleetcast.package` copies the
kind into the manifest as ``package_kind`` for display only.
"""

from __future__ import annotations

import json
from typing import Any

DESCRIPTOR_FILE = "fleetcast.json"
PACKAGE_KINDS = ("model", "container", "images", "files")
DEFAULT_KIND = "model"


class DescriptorError(ValueError):
    """The descriptor is malformed or names an unknown kind."""


def parse_descriptor(data: bytes) -> dict[str, Any]:
    try:
        doc = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise DescriptorError(f"{DESCRIPTOR_FILE} is not valid JSON: {exc}") from exc
    if not isinstance(doc, dict):
        raise DescriptorError(f"{DESCRIPTOR_FILE} must be a JSON object")
    kind = doc.get("kind")
    if kind not in PACKAGE_KINDS:
        raise DescriptorError(f"unknown package kind {kind!r} (choose from {', '.join(PACKAGE_KINDS)})")
    return doc


def descriptor_bytes(kind: str, **fields: Any) -> bytes:
    if kind not in PACKAGE_KINDS:
        raise DescriptorError(f"unknown package kind {kind!r}")
    doc = {"format": 1, "kind": kind, **fields}
    return (json.dumps(doc, ensure_ascii=False, indent=1, sort_keys=True) + "\n").encode("utf-8")


def kind_of_files(files: dict[str, bytes]) -> str:
    """The kind of an in-memory package (strict: a malformed descriptor raises)."""
    data = files.get(DESCRIPTOR_FILE)
    return DEFAULT_KIND if data is None else str(parse_descriptor(data)["kind"])


def label_kind(data: bytes | None) -> str:
    """Lenient kind for display (manifests, dashboards): ``unknown`` instead of raising."""
    if data is None:
        return DEFAULT_KIND
    try:
        return str(parse_descriptor(data)["kind"])
    except DescriptorError:
        return "unknown"
