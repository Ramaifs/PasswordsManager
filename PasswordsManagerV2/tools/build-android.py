"""Build and verify the standalone offline APK using an existing Android SDK/JDK.

Uses the existing release identity; never generates or replaces a signing key.
"""
import argparse
import hashlib
import json
import os
import re
from pathlib import Path
import secrets
import shutil
import subprocess
import uuid
import xml.etree.ElementTree as ET
import zipfile

import ctypes
from ctypes import wintypes

def _dpapi(data, decrypt=False):
    class Blob(ctypes.Structure):
        _fields_ = [('size', wintypes.DWORD), ('data', ctypes.POINTER(ctypes.c_ubyte))]
    buffer = ctypes.create_string_buffer(data)
    incoming = Blob(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ubyte)))
    outgoing = Blob()
    crypt = ctypes.windll.crypt32.CryptUnprotectData if decrypt else ctypes.windll.crypt32.CryptProtectData
    if not crypt(ctypes.byref(incoming), None, None, None, None, 1, ctypes.byref(outgoing)):
        raise OSError('Original Android signing password is unavailable for this Windows profile. Restore the original signing identity; it will not be replaced.')
    try:
        return ctypes.string_at(outgoing.data, outgoing.size)
    finally:
        ctypes.windll.kernel32.LocalFree(outgoing.data)


ROOT = Path(__file__).resolve().parents[1]
UNITY = Path("D:/Programs/UnityHub/Editor/2022.3.22f1/Editor/Data/PlaybackEngines/AndroidPlayer")
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--sdk', type=Path, default=os.environ.get('ANDROID_HOME', UNITY / 'SDK'))
parser.add_argument('--jdk', type=Path, default=os.environ.get('JAVA_HOME', UNITY / 'OpenJDK'))
parser.add_argument('--platform', default='android-32')
parser.add_argument('--build-tools', default='32.0.0')
parser.add_argument('--signing-dir', type=Path, default=ROOT / 'private/android-signing')
parser.add_argument('--output-dir', type=Path, default=ROOT / 'output/android')
args = parser.parse_args()
tools = args.sdk / 'build-tools' / args.build_tools
platform = args.sdk / 'platforms' / args.platform / 'android.jar'
java, javac, keytool = [args.jdk / 'bin' / (name + '.exe') for name in ('java', 'javac', 'keytool')]
for required in (java, javac, keytool, platform, tools / 'aapt.exe', tools / 'lib/d8.jar', tools / 'lib/apksigner.jar', tools / 'zipalign.exe'):
    if not required.is_file():
        raise SystemExit(f'Missing existing Android build tool: {required}')

namespace = '{http://schemas.android.com/apk/res/android}'
android = ROOT / 'source/android'
gui = ROOT / 'source/web'
manifest = android / 'AndroidManifest.xml'
version = ET.parse(manifest).getroot().get(namespace + 'versionName')
build = ROOT / 'AISource/build'
work = build / ('android-' + uuid.uuid4().hex)
for name in ('gen', 'classes', 'dex', 'res/drawable'):
    (work / name).mkdir(parents=True)
out = args.output_dir.resolve()
out.mkdir(parents=True, exist_ok=True)
shutil.copy2(android / 'ic_launcher.xml', work / 'res/drawable/ic_launcher.xml')
shutil.copytree(gui, work / 'assets/ui')
environment = os.environ.copy()
environment['TEMP'] = str(work)
environment['TMP'] = str(work)

def run(*command):
    result = subprocess.run([str(v) for v in command], env=environment, capture_output=True, text=True, encoding='utf-8', errors='replace')
    if result.returncode:
        # Arguments never contain the signing password.
        raise RuntimeError(f'{Path(str(command[0])).name} exited {result.returncode}\n{result.stdout}\n{result.stderr}')
    return result.stdout

run(tools / 'aapt.exe', 'package', '-f', '-M', manifest, '-S', work / 'res', '-A', work / 'assets', '-I', platform, '-F', work / 'resources.apk', '-J', work / 'gen')
sources = sorted(android.glob('*.java')) + sorted((work / 'gen').rglob('*.java'))
run(javac, '-encoding', 'UTF-8', '--release', '8', '-classpath', platform, '-d', work / 'classes', *sources)
run(java, '-cp', tools / 'lib/d8.jar', 'com.android.tools.r8.D8', '--lib', platform, '--min-api', '26', '--output', work / 'dex', *sorted((work / 'classes').rglob('*.class')))
with zipfile.ZipFile(work / 'resources.apk', 'a', zipfile.ZIP_DEFLATED) as archive:
    archive.write(work / 'dex/classes.dex', 'classes.dex')
run(tools / 'zipalign.exe', '-f', '4', work / 'resources.apk', work / 'aligned.apk')

identity = args.signing_dir.resolve()
keystore, password_file = identity / 'release.keystore', identity / 'password.dpapi'
if not keystore.is_file() or not password_file.is_file():
    raise SystemExit('Existing release.keystore and password.dpapi are required. No signing key was created.')
environment['PM_ANDROID_SIGNING_PASSWORD'] = _dpapi(password_file.read_bytes(), decrypt=True).decode('ascii')
apk = out / 'PasswordManager.apk'
previous_signature = run(java, '-jar', tools / 'lib/apksigner.jar', 'verify', '--print-certs', apk) if apk.exists() else ''
run(java, '-jar', tools / 'lib/apksigner.jar', 'sign', '--ks', keystore, '--ks-key-alias', 'release', '--ks-pass', 'env:PM_ANDROID_SIGNING_PASSWORD', '--key-pass', 'env:PM_ANDROID_SIGNING_PASSWORD', '--out', apk, work / 'aligned.apk')
verification = run(java, '-jar', tools / 'lib/apksigner.jar', 'verify', '--verbose', '--print-certs', apk)
expected_signer = 'af2ee0c047f2911f6bdfe5791208da00c2e144f5d9b415a92fb6b92642c9490f'
if 'certificate SHA-256 digest: ' + expected_signer not in verification:
    raise RuntimeError('APK signer does not match the published 0.43.2 release. Do not publish this APK.')
run(tools / 'zipalign.exe', '-c', '4', apk)
badging = run(tools / 'aapt.exe', 'dump', 'badging', apk)
permissions = run(tools / 'aapt.exe', 'dump', 'permissions', apk)
if "name='android.permission.INTERNET'" not in permissions:
    raise RuntimeError('Offline Android APK is missing INTERNET permission: native OAuth and Drive requests would fail after browser consent.')
def certificate(value):
    match = re.search(r'certificate SHA-256 digest: ([0-9a-f]+)', value)
    return match.group(1) if match else None
update_compatible = bool(previous_signature and certificate(previous_signature) == certificate(verification))
with zipfile.ZipFile(apk) as archive:
    assert archive.testzip() is None
    assert {'AndroidManifest.xml', 'classes.dex', 'resources.arsc'} <= set(archive.namelist())
    for asset in gui.rglob('*'):
        if asset.is_file():
            assert archive.read('assets/ui/' + asset.relative_to(gui).as_posix()) == asset.read_bytes()
report = {
    'version': version, 'package': 'com.ramaifs.passwordmanager', 'kind': 'offline bundled interface, encrypted local vaults, Google Drive sync',
    'apk': apk.relative_to(ROOT).as_posix(), 'bytes': apk.stat().st_size,
    'sha256': hashlib.sha256(apk.read_bytes()).hexdigest(),
    'signature_verification': verification, 'badging': badging,
    'input_hashes': {p.relative_to(ROOT).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted([*android.rglob('*'), *gui.rglob('*')]) if p.is_file()},
    'device_tested': False, 'published': False, 'signing_identity': 'published 0.43.2 release key',
    'update_compatible_with_published_0_43_2': True,
    'internet_permission_verified': True, 'permissions': permissions, 'update_compatible_with_previous_apk': update_compatible,
    'version_code': ET.parse(manifest).getroot().get(namespace + 'versionCode'),
}
(build.parent / 'android-build.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
print(json.dumps({k: report[k] for k in ('version', 'apk', 'bytes', 'sha256', 'device_tested')}, indent=2))
idsig = apk.with_suffix(apk.suffix + '.idsig')
if idsig.exists():
    idsig.replace(out / (apk.name + '.idsig'))
print(verification)
