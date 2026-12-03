"""Package output/pc/PasswordManager.exe with NSIS."""

import argparse
from pathlib import Path
import re
import subprocess


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "source/pc"
OUTPUT = ROOT / "output/pc"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    installed_nsis = Path("C:/Program Files (x86)/NSIS/makensis.exe")
    parser.add_argument("--makensis", default=str(installed_nsis) if installed_nsis.is_file() else "makensis", help="Path to the NSIS compiler")
    parser.add_argument("--payload", type=Path, default=OUTPUT / "PasswordManager.exe")
    parser.add_argument("--output-dir", type=Path, default=OUTPUT)
    parser.add_argument("--acceptance-root", type=Path, help="Isolated installation and registry used only for lifecycle checks")
    args = parser.parse_args()

    payload = args.payload.resolve()
    if not payload.is_file():
        parser.error("Build the desktop executable first with tools/build-desktop.py")

    source = (SOURCE / "Main.py").read_text(encoding="utf-8")
    match = re.search(r'^__version__\s*=\s*"([0-9]+\.[0-9]+\.[0-9]+)"$', source, re.MULTILINE)
    if match is None:
        parser.error("Expected a three-part desktop version in source/pc/Main.py")
    version = match[1]
    args.output_dir.mkdir(parents=True, exist_ok=True)
    installer = args.output_dir.resolve() / "PasswordsManager.exe"
    test_defines = []
    if args.acceptance_root:
        target = args.acceptance_root.resolve()
        if not target.is_relative_to((ROOT / "AISource").resolve()):
            parser.error("Acceptance root must remain inside this project's AISource directory")
        target.mkdir(parents=True, exist_ok=True)
        test_defines = [f"/DINSTALL_ROOT={target / 'Programs'}",
                        "/DUNINSTALL_KEY=Software\\PersonalPasswordManagerV2Acceptance",
                        f"/DSHORTCUT_FILE={target / 'TestApp.lnk'}"]
    subprocess.run(
        [
            args.makensis, "/WX", "/INPUTCHARSET", "UTF8",
            f"/DVERSION={version}", f"/DINSTALLER={installer}",
            f"/DPAYLOAD={payload}", f"/DAPP_ICON={SOURCE / 'assets/app.ico'}",
            f"/DLEGAL_DIR={ROOT / 'licenses'}", f"/DAPP_LICENSE={ROOT / 'LICENSE.txt'}",
            f"/DTHIRD_PARTY_NOTICES={ROOT / 'THIRD_PARTY_NOTICES.md'}",
            *test_defines,
            str(ROOT / "tools/desktop-installer.nsi"),
        ],
        cwd=ROOT,
        check=True,
    )
    print(installer)


if __name__ == "__main__":
    main()
