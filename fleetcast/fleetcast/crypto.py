"""Ed25519 signatures for manifests, approvals, death certificates, commits, rollbacks.

DS4 §9.2.3 (digital signatures). Only the three origin nodes hold the private key;
every other role verifies with the public key from the cluster config.

A signed document is ``{"body": <canonical JSON text>, "sig": <hex signature>}``:
the signature covers exactly the UTF-8 bytes of ``body`` so re-serialisation can
never change what was signed.
"""

from __future__ import annotations

import json
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)
from cryptography.hazmat.primitives.serialization import (
    Encoding,
    NoEncryption,
    PrivateFormat,
    PublicFormat,
)

from fleetcast.util import canonical_json


class SignatureError(ValueError):
    """A document's signature or kind does not verify."""


def generate_keypair() -> tuple[str, str]:
    """Return (private seed hex, public key hex)."""
    key = Ed25519PrivateKey.generate()
    seed = key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption()).hex()
    pub = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
    return seed, pub


def public_from_seed(seed_hex: str) -> str:
    key = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(seed_hex))
    return key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()


class Signer:
    def __init__(self, seed_hex: str):
        self._key = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(seed_hex))
        self.public_hex = public_from_seed(seed_hex)

    def sign(self, kind: str, doc: dict[str, Any]) -> dict[str, str]:
        body = canonical_json({**doc, "kind": kind})
        return {"body": body, "sig": self._key.sign(body.encode()).hex()}


class Verifier:
    def __init__(self, public_hex: str):
        self._key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(public_hex))

    def verify(self, signed: dict[str, str] | None, kind: str) -> dict[str, Any]:
        """Return the document if the signature and kind are valid, else raise."""
        if not signed or "body" not in signed or "sig" not in signed:
            raise SignatureError("missing signed document")
        try:
            self._key.verify(bytes.fromhex(signed["sig"]), signed["body"].encode())
        except (InvalidSignature, ValueError) as exc:
            raise SignatureError(f"bad signature on {kind}") from exc
        doc = json.loads(signed["body"])
        if doc.get("kind") != kind:
            raise SignatureError(f"expected {kind}, got {doc.get('kind')}")
        return doc

    def ok(self, signed: dict[str, str] | None, kind: str) -> bool:
        try:
            self.verify(signed, kind)
            return True
        except SignatureError:
            return False
