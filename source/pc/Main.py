"""Password Manager for Windows: version and application entry point."""

__version__ = "2.0.0"


def main():
    import os
    from pathlib import Path
    import sys

    # Support both python source/pc/Main.py and python -m pc.Main.
    if not __package__ and not getattr(sys, "frozen", False):
        sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

    if len(sys.argv) == 3 and sys.argv[1] == "--self-test":
        os.environ["QT_QPA_PLATFORM"] = "offscreen"
        if not getattr(sys, "frozen", False):
            sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tests"))
        from desktop_self_test import run
        return run(Path(sys.argv[2]))

    from pc.interface import app_module
    return app_module().main()


if __name__ == "__main__":
    raise SystemExit(main())
