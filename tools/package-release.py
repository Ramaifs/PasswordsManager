"""Assemble, audit and sign the local 2.0.0 release candidate. Does not publish."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[1]
CANDIDATE = ROOT / "output/candidate-2.0.0"
OUTPUT = ROOT / "output/releases/2.0.0"


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def archive(destination, entries):
    with zipfile.ZipFile(destination, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as output:
        for path, name in sorted(entries, key=lambda x:x[1]):
            output.write(path, name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--library-sources", type=Path, default=ROOT / "release-materials/library-sources")
    args = parser.parse_args()
    if OUTPUT.exists():
        raise SystemExit("Release candidate already exists; preserve it for review")
    apk_report = json.loads((ROOT / "AISource/android-build.json").read_text(encoding="utf-8"))
    if not apk_report.get("update_compatible_with_published_0_43_2") or apk_report["version"] != "2.0.0":
        raise SystemExit("Android version/signature verification is missing")
    for name, digest in apk_report["input_hashes"].items():
        if sha256(ROOT / name) != digest:
            raise SystemExit("APK input changed after the verified build: " + name)
    OUTPUT.mkdir(parents=True)
    shutil.copyfile(CANDIDATE / "installer/PasswordsManager.exe", OUTPUT / "PasswordsManager.exe")
    shutil.copyfile(CANDIDATE / "android/PasswordManager.apk", OUTPUT / "PasswordManager-android.apk")
    portable = CANDIDATE / "desktop-runtime/PasswordManager"
    entries = [(p, "PasswordManager/" + p.relative_to(portable).as_posix()) for p in portable.rglob("*") if p.is_file()]
    for folder in (ROOT / "licenses",):
        entries += [(p, "PasswordManager/licenses/" + p.relative_to(folder).as_posix()) for p in folder.rglob("*") if p.is_file()]
    entries += [(ROOT / n, "PasswordManager/" + n) for n in ("LICENSE.txt", "THIRD_PARTY_NOTICES.md", "README.md")]
    portable_flag = ROOT / "AISource/build/portable.flag"
    portable_flag.write_text("Use ./data for this portable installation.\n", encoding="ascii")
    entries.append((portable_flag, "PasswordManager/portable.flag"))
    archive(OUTPUT / "PasswordManager-portable.zip", entries)
    legal = [(ROOT / "LICENSE.txt", "LICENSE.txt"), (ROOT / "source/web/vendor/hash-wasm.LICENSE", "hash-wasm.LICENSE")]
    archive(OUTPUT / "PasswordManager-localweb.zip", legal + [(CANDIDATE / "web/weblocal" / n, n) for n in ("WebMainLocal.exe", "WebMainLocal.html")])
    archive(OUTPUT / "PasswordManager-web.zip", legal + [(CANDIDATE / "web/website/WebMain.html", "WebMain.html")])
    library_sources = args.library_sources
    archive(OUTPUT / "PasswordManager-third-party-sources.zip", [(p, p.name) for p in library_sources.iterdir() if p.is_file()])
    blocked = re.compile(r"(?i)(\.keystore$|\.jks$|\.dpapi$|\.pmvault$|(^|/)\.env|(^|/)\.dev.vars)")
    private = re.compile(rb"-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=\r\n]{80,}")
    tokens = re.compile(rb"(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|ya29\.[A-Za-z0-9_-]{20,}|1//[A-Za-z0-9_-]{30,})")
    for path in OUTPUT.iterdir():
        if path.suffix not in (".zip", ".apk"):
            continue
        with zipfile.ZipFile(path) as output:
            if output.testzip():
                raise SystemExit("Corrupted archive: " + path.name)
            for name in output.namelist():
                if blocked.search(name):
                    raise SystemExit("Private filename in release archive: " + path.name)
                # Third party source archives are included intact and have their own hashes.
                if path.name.endswith("third-party-sources.zip"):
                    continue
                data = output.read(name)
                if private.search(data) or tokens.search(data):
                    raise SystemExit("Possible private material in release: " + path.name + "/" + name)
    files = {p.name:{"bytes":p.stat().st_size,"sha256":sha256(p)} for p in sorted(OUTPUT.iterdir())}
    manifest = OUTPUT / "manifest.json"
    manifest.write_text(json.dumps({"version":"2.0.0","files":files}, indent=2) + "\n", encoding="utf-8")
    subprocess.run([sys.executable, str(ROOT / "tools/release-signing.py"), "sign", "--manifest", str(manifest)], check=True)
    sys.path.insert(0, str(ROOT / "source"))
    from pc.updates import verify_manifest
    assert verify_manifest(json.loads(manifest.read_text(encoding="utf-8")))["files"] == files
    (OUTPUT / "SHA256SUMS.txt").write_text("".join(v["sha256"] + "  " + n + "\n" for n,v in files.items()), encoding="ascii")
    print(json.dumps({"folder":str(OUTPUT),"assets":files,"signature_verified":True,"published":False}, indent=2))


if __name__ == "__main__":
    main()
