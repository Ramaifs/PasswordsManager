"""Exercise the local HTTP broker with the extracted desktop vault modules."""

from hashlib import sha256
import http.client
from pathlib import Path
import re
import shutil
import sys
from threading import Thread
import unittest
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "source"))

from pc.vault import crypto_module, errors_module, model_module
from weblocal.launcher import DriveSession, create_server


class LocalWebSharedModulesTest(unittest.TestCase):
    def setUp(self):
        self.parent = (ROOT / "AISource/build").resolve()
        self.directory = self.parent / ("localweb-split-check-" + uuid4().hex)
        self.directory.mkdir(parents=True)
        self.addCleanup(self.remove_fixture)
        self.access, _ = crypto_module().Access.create("Synthetic broker master phrase")
        self.document = model_module().new_document()
        self.path = self.directory / "synthetic.pmvault"
        self.original = self.access.encode(self.document)
        self.path.write_bytes(self.original)
        self.server = create_server(b'<meta content="__PM_LOCAL_TOKEN__">', picker=lambda: self.path)
        self.thread = Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop_server)
        self.host = f"127.0.0.1:{self.server.server_port}"
        status, _, page = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.token = re.search(rb'content="([A-Za-z0-9_-]+)"', page)[1].decode()

    def remove_fixture(self):
        target = self.directory.resolve()
        if target.parent != self.parent or not target.name.startswith("localweb-split-check-"):
            raise RuntimeError("Unexpected broker fixture directory")
        shutil.rmtree(target)

    def stop_server(self):
        self.server.shutdown()
        self.thread.join(timeout=5)
        self.server.server_close()

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def headers(self):
        return {"Origin": f"http://{self.host}", "X-PM-Local": self.token}

    def test_selected_vault_round_trip_and_external_change(self):
        status, headers, body = self.request("POST", "/file/pick", headers=self.headers())
        self.assertEqual(status, 200)
        self.assertEqual(body, self.original)
        model_module().save_entry(self.document, {"title": "Synthetic", "password": "synthetic-secret"})
        changed = self.access.encode(self.document)
        save_headers = {**self.headers(), "X-PM-File": headers["X-PM-File"],
                        "X-PM-Hash": sha256(body).hexdigest()}
        status, _, _ = self.request("POST", "/file/save", changed, save_headers)
        self.assertEqual(status, 204)
        _, reopened = crypto_module().unlock(self.path.read_bytes(), "Synthetic broker master phrase")
        self.assertEqual(next(iter(reopened["entries"].values()))["title"], "Synthetic")
        external = self.access.encode(model_module().new_document())
        self.path.write_bytes(external)
        save_headers["X-PM-Hash"] = sha256(changed).hexdigest()
        status, _, _ = self.request("POST", "/file/save", changed, save_headers)
        self.assertEqual(status, 409)
        self.assertEqual(self.path.read_bytes(), external)

    def test_rejects_missing_token_and_foreign_origin(self):
        for headers in ({"Origin": f"http://{self.host}"},
                        {"Origin": "https://example.invalid", "X-PM-Local": self.token}):
            status, _, _ = self.request("POST", "/file/pick", headers=headers)
            self.assertEqual(status, 403)

    def test_google_connection_uses_shared_error_type(self):
        with self.assertRaises(errors_module().VaultError):
            DriveSession(ROOT / "source/pc/google-desktop.json").load()


if __name__ == "__main__":
    unittest.main()
