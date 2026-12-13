"""Quiet source-audit packer backed by the Repomix CLI."""

import os
import subprocess
import sys
from pathlib import Path


def run_repomix(args, *, cwd=None, timeout=None):
    env = os.environ.copy()
    env["NO_COLOR"] = "1"
    return subprocess.run(
        ["bunx", "repomix", *args],
        cwd=str(cwd) if cwd is not None else None,
        capture_output=True,
        text=True,
        timeout=timeout,
        env=env,
    )


def cli():
    proc = run_repomix(sys.argv[1:], cwd=Path.cwd())
    if proc.returncode:
        detail = proc.stderr or proc.stdout
        if detail:
            home = str(Path.home())
            if home and home != "/":
                detail = detail.replace(home, "<home>")
            sys.stderr.write(detail)
        return proc.returncode
    return 0


if __name__ == "__main__":
    raise SystemExit(cli())
