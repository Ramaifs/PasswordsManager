"""Round-trip a synthetic 0.43.2 vault through both source trees."""

import importlib
from pathlib import Path
import shutil
import subprocess
import sys
from uuid import uuid4


PASSWORD = "Synthetic compatibility passphrase 2026"


def edit(module, root, expected, replacement):
    if module.__name__ == "pc.vault":
        model = module.model_module()
        Store = module.storage_module().Store
    else:
        model = importlib.import_module(f"{module.__name__}.model")
        Store = importlib.import_module(f"{module.__name__}.storage").Store

    store = Store(root)
    try:
        if expected is None:
            access, document, _ = store.create(PASSWORD)
            model.save_entry(document, {"title": replacement, "password": "synthetic"})
        else:
            access, document = store.open(PASSWORD)
            [(entry_id, entry)] = document["entries"].items()
            assert entry["title"] == expected
            assert entry["password"] == "synthetic"
            if replacement is None:
                return
            model.save_entry(document, {"password": entry["password"], "title": replacement}, entry_id)
        store.commit(access, document)
    finally:
        store.close()


def round_trip(legacy):
    project = Path(__file__).resolve().parents[1]
    desktop = project / "source"
    temporary = project / f'pm-v2-compat-{uuid4().hex}'
    temporary.mkdir()
    try:
        fixture = Path(temporary) / "fixture"
        candidate = Path(temporary) / "candidate"

        def run(source, package, vault, expected="", replacement=""):
            subprocess.run(
                [sys.executable, "-B", __file__, "--edit", str(source), package,
                 str(vault), expected, replacement],
                check=True,
            )

        run(legacy, "password_manager", fixture, replacement="Original")
        shutil.copytree(fixture, candidate)
        run(desktop, "pc.vault", candidate, "Original", "Edited in v2")
        run(legacy, "password_manager", candidate, "Edited in v2", "Edited in 0.43.2")
        run(desktop, "pc.vault", candidate, "Edited in 0.43.2")
        run(legacy, "password_manager", fixture, "Original")
    finally:
        shutil.rmtree(temporary)


if __name__ == "__main__":
    if sys.argv[1] == "--edit":
        _, _, source, package, vault, expected, replacement = sys.argv
        sys.path.insert(0, source)
        module = importlib.import_module(package)
        assert Path(module.__file__).resolve().is_relative_to(Path(source).resolve())
        edit(module, vault, expected or None, replacement or None)
    else:
        round_trip(Path(sys.argv[1]).resolve())
        print("PASS: bidirectional vault round trip")


