"""Package the Windows application from its editable Main.py entry point."""

import argparse
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "source/pc"
OUTPUT = ROOT / "output/pc"
BUILD = ROOT / "AISource/build"


def build(output=OUTPUT, *, onefile=True):
    output.mkdir(parents=True, exist_ok=True)
    BUILD.mkdir(parents=True, exist_ok=True)
    command = [
        sys.executable, "-m", "PyInstaller", "--noconfirm",
        "--onefile" if onefile else "--onedir", "--windowed",
        "--name", "PasswordManager", "--distpath", str(output),
        "--workpath", str(BUILD / "desktop"), "--specpath", str(BUILD),
        "--paths", str(ROOT / "source"), "--paths", str(ROOT / "tests"),
        "--icon", str(SOURCE / "assets/app.ico"),
        "--add-data", f"{SOURCE / 'assets'}:pc/assets",
        "--add-data", f"{SOURCE / 'google-desktop.json'}:pc",
        str(SOURCE / "Main.py"),
    ]
    subprocess.run(command, cwd=ROOT, check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, default=OUTPUT)
    parser.add_argument("--onedir", action="store_true", help="Build without temporary self-extraction")
    args = parser.parse_args()
    build(args.output_dir, onefile=not args.onedir)
