"""Package the local web launcher with its shared vault and Google modules."""

import argparse
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "source"
OUTPUT = ROOT / "output/web/weblocal"
BUILD = ROOT / "AISource/build"


def build(output=OUTPUT):
    output.mkdir(parents=True, exist_ok=True)
    BUILD.mkdir(parents=True, exist_ok=True)
    subprocess.run([
        sys.executable, "-m", "PyInstaller", "--noconfirm", "--onefile", "--windowed",
        "--name", "WebMainLocal", "--distpath", str(output),
        "--workpath", str(BUILD / "localweb"), "--specpath", str(BUILD),
        "--paths", str(SOURCE), "--exclude-module", "PySide6",
        "--exclude-module", "shiboken6",
        "--add-data", f"{SOURCE / 'pc/google-desktop.json'}:pc",
        str(SOURCE / "weblocal/launcher.py"),
    ], cwd=ROOT, check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, default=OUTPUT)
    build(parser.parse_args().output_dir)
