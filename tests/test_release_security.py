"""Release authenticity and non-destructive profile migration regressions."""

import base64
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import shutil
import sys
from threading import Event
import unittest
from unittest.mock import patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "source"))

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization
from pc import updates
from pc.vault import crypto_module, errors_module, model_module, paths_module, storage_module


class ReleaseSecurityTest(unittest.TestCase):
    def setUp(self):
        self.parent = (ROOT / "AISource/build").resolve()
        self.directory = self.parent / ("release-security-" + uuid4().hex)
        self.directory.mkdir(parents=True)
        self.addCleanup(self.cleanup)
        self.key = Ed25519PrivateKey.generate()
        public = self.key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw).hex()
        self.pin = patch.object(updates, "RELEASE_PUBLIC_KEY", public)
        self.pin.start()
        self.addCleanup(self.pin.stop)
        self.payload = b"synthetic-installer-payload"
        self.manifest = {"version": "2.0.0", "files": {"PasswordsManager.exe": {
            "bytes": len(self.payload), "sha256": hashlib.sha256(self.payload).hexdigest()}}}

    def cleanup(self):
        target = self.directory.resolve()
        if target.parent != self.parent or not target.name.startswith("release-security-"):
            raise RuntimeError("Unexpected fixture directory")
        shutil.rmtree(target)

    def signed(self, payload=None):
        value = deepcopy(payload or self.manifest)
        signature = self.key.sign(crypto_module().canonical(value))
        value["signature"] = {"algorithm": "Ed25519", "value": base64.b64encode(signature).decode()}
        return value

    def test_signature_accepts_original_and_rejects_replaced_hash(self):
        value = self.signed()
        self.assertEqual(updates.verify_manifest(value), self.manifest)
        value["files"]["PasswordsManager.exe"]["sha256"] = "0" * 64
        with self.assertRaises(errors_module().VaultError):
            updates.verify_manifest(value)

    def test_unsigned_wrong_key_and_malformed_signatures_fail_closed(self):
        values = [self.manifest, {**self.manifest, "signature": None},
                  {**self.manifest, "signature": {"algorithm": "Ed25519", "value": "!"}}]
        value = self.signed()
        other = Ed25519PrivateKey.generate()
        value["signature"]["value"] = base64.b64encode(other.sign(crypto_module().canonical(self.manifest))).decode()
        values.append(value)
        for value in values:
            with self.subTest(value_type=type(value).__name__):
                with self.assertRaises(errors_module().VaultError):
                    updates.verify_manifest(value)

    def download(self, payload, manifest=None, version="2.0.0"):
        encoded = json.dumps(manifest or self.signed()).encode()
        def stream(url, **kwargs):
            yield encoded if url.endswith("manifest.json") else payload
        return updates.updates_module().download_release({"tag": "v" + version}, self.directory,
                                                         cancel=Event(), stream=stream)

    def test_signed_download_and_corrupted_installer(self):
        result = self.download(self.payload)
        self.assertEqual(result["path"].read_bytes(), self.payload)
        result["path"].unlink()
        with self.assertRaises(errors_module().VaultError):
            self.download(b"replaced-installer-payload!")
        self.assertEqual(list((self.directory / "updates").iterdir()), [])

    def test_rollback_and_signed_version_mismatch_are_rejected(self):
        with self.assertRaises(errors_module().VaultError):
            self.download(self.payload, version="1.9.0")
        value = deepcopy(self.manifest)
        value["version"] = "2.0.1"
        with self.assertRaises(errors_module().VaultError):
            self.download(self.payload, manifest=self.signed(value))

    def create_legacy(self):
        legacy = self.directory / "PersonalPasswordManager"
        store = storage_module().Store(legacy)
        access, document, _ = store.create("Synthetic migration password")
        model_module().save_entry(document, {"title": "Legacy", "password": "synthetic"})
        store.commit(access, document)
        return legacy, store

    def test_profile_copy_reopens_and_preserves_original(self):
        legacy, store = self.create_legacy()
        before = {p.relative_to(legacy).as_posix():p.read_bytes() for p in store.snapshots()}
        before["CURRENT"] = (legacy / "CURRENT").read_bytes()
        store.close()
        destination = self.directory / "PersonalPasswordManagerV2"
        self.assertTrue(paths_module().migrate_legacy(destination))
        copied = storage_module().Store(destination)
        try:
            _, document = copied.open("Synthetic migration password")
            self.assertEqual(next(iter(document["entries"].values()))["title"], "Legacy")
        finally:
            copied.close()
        for name, content in before.items():
            self.assertEqual((legacy / name).read_bytes(), content)
        self.assertFalse(paths_module().migrate_legacy(destination))

    def test_running_legacy_is_not_copied(self):
        _, store = self.create_legacy()
        destination = self.directory / "PersonalPasswordManagerV2"
        try:
            with self.assertRaises(errors_module().VaultError):
                paths_module().migrate_legacy(destination)
        finally:
            store.close()
        self.assertFalse(destination.exists())


if __name__ == "__main__":
    unittest.main()
