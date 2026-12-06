"""Set up the Python and Angular dependencies from the repository root.

Usage:
    python setup.py
    python setup.py --build
    python setup.py --check
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import venv
from pathlib import Path


ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
VENV = ROOT / ".venv"
PYTHON = VENV / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")


def run(*command: str) -> None:
    print("+", subprocess.list2cmdline(command), flush=True)
    subprocess.run(command, cwd=ROOT, check=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build", action="store_true", help="Build the Angular app after installing dependencies")
    parser.add_argument("--check", action="store_true", help="Check prerequisites without installing anything")
    args = parser.parse_args()

    if not (ROOT / "requirements.lock.txt").is_file() or not (WEB / "package-lock.json").is_file():
        parser.error("requirements.lock.txt and web/package-lock.json are required")

    npm = shutil.which("npm") or shutil.which("npm.cmd")
    if not npm:
        parser.error("npm is not on PATH; install Node.js and npm first")

    if args.check:
        run(sys.executable, "--version")
        run(npm, "--version")
        run(npm, "--prefix", str(WEB), "run")
        return 0

    if not PYTHON.is_file():
        print("Creating .venv", flush=True)
        venv.create(VENV, with_pip=True)

    run(str(PYTHON), "-m", "pip", "install", "-r", str(ROOT / "requirements.lock.txt"))
    run(npm, "--prefix", str(WEB), "ci")
    if args.build:
        run(npm, "--prefix", str(WEB), "run", "build")
    print("Setup complete.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except subprocess.CalledProcessError as exc:
        raise SystemExit(exc.returncode) from exc
