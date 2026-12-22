"""Initialize an offline release identity or sign a release manifest. Never prints secrets."""

import argparse
import base64
import ctypes
from ctypes import wintypes
import json
import getpass
from pathlib import Path
import secrets

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization

ROOT = Path(__file__).resolve().parents[1]


def dpapi(data, *, decrypt=False):
    class Blob(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_ubyte))]
    buffer = ctypes.create_string_buffer(data)
    incoming = Blob(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ubyte)))
    outgoing = Blob()
    crypt = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32")
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    operation = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    if not operation(ctypes.byref(incoming), None, None, None, None, 1, ctypes.byref(outgoing)):
        raise RuntimeError("Release signing password is unavailable in this Windows profile")
    try:
        return ctypes.string_at(outgoing.data, outgoing.size)
    finally:
        kernel.LocalFree(outgoing.data)


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("init", "sign", "export"))
    parser.add_argument("--identity", type=Path, default=ROOT / "private/release-signing")
    parser.add_argument("--manifest", type=Path)
    parser.add_argument("--backup", type=Path, help="New encrypted backup file; password is entered locally")
    args = parser.parse_args()
    private = args.identity / "release-private.pem"
    protected = args.identity / "password.dpapi"
    if args.action == "init":
        if private.exists() or protected.exists():
            raise SystemExit("Identity already exists; it must not be replaced")
        source = ROOT / "source/pc/updates.py"
        text = source.read_text(encoding="utf-8")
        if text.count('RELEASE_PUBLIC_KEY_NOT_INITIALIZED') != 1:
            raise SystemExit("A release key is already pinned; restore its private identity")
        key = Ed25519PrivateKey.generate()
        password = secrets.token_urlsafe(48).encode()
        args.identity.mkdir(parents=True, exist_ok=True)
        protected.write_bytes(dpapi(password))
        private.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                              serialization.BestAvailableEncryption(password)))
        public = key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw).hex()
        source.write_text(text.replace('RELEASE_PUBLIC_KEY_NOT_INITIALIZED', public), encoding="utf-8", newline="\n")
        (args.identity / "public-key.txt").write_text(public + "\n", encoding="ascii")
        print("Release identity created and public verification key pinned. Back up the private identity securely.")
    else:
        password = dpapi(protected.read_bytes(), decrypt=True)
        key = serialization.load_pem_private_key(private.read_bytes(), password)
        if not isinstance(key, Ed25519PrivateKey):
            raise SystemExit("Unexpected signing key type")
        public = key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw).hex()
        if f'RELEASE_PUBLIC_KEY = "{public}"' not in (ROOT / "source/pc/updates.py").read_text(encoding="utf-8"):
            raise SystemExit("Signing identity does not match the pinned public key")
        if args.action == "export":
            if not args.backup:
                parser.error("--backup is required")
            backup_password = getpass.getpass("Backup password (at least 20 characters): ")
            confirmation = getpass.getpass("Repeat backup password: ")
            if len(backup_password) < 20 or backup_password != confirmation:
                raise SystemExit("Passwords differ or are too short; no backup created")
            encrypted = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                         serialization.BestAvailableEncryption(backup_password.encode("utf-8")))
            with args.backup.open("xb") as stream:
                stream.write(encrypted)
            print("Encrypted portable backup created. Store its password separately; never publish either file.")
            return
        if not args.manifest:
            parser.error("--manifest is required")
        value = json.loads(args.manifest.read_text(encoding="utf-8"))
        value.pop("signature", None)
        signature = key.sign(canonical(value))
        value["signature"] = {"algorithm": "Ed25519", "value": base64.b64encode(signature).decode("ascii")}
        args.manifest.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print("Manifest signed")


if __name__ == "__main__":
    main()
