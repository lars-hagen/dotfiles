#!/usr/bin/env -S uv run --script
"""Executable Signal baseline: inspect a path with argparse and stdlib helpers."""

import argparse
from pathlib import Path
import sys
from time import perf_counter
import traceback

from logger import Logger
from terminal import Terminal


FLAGS = [
    (("-h", "--help"), {"action": "store_true", "help": "Show help"}),
    (("--json",), {"action": "store_true", "help": "Print structured results"}),
    (("-v", "--verbose"), {"action": "store_true", "help": "Show diagnostic details"}),
    (("--log-file",), {"metavar": "path", "help": "Save diagnostics as JSON Lines"}),
]
HELP = {
    "description": "Inspect a file or directory.",
    "usage": "inspect [options] <path>",
    "sections": [{"title": "OPTIONS", "rows": [
        {
            "label": ", ".join(names) + (f" <{options['metavar']}>" if "metavar" in options else ""),
            "description": options["help"],
        }
        for names, options in FLAGS
    ]}],
}


def main(argv=None, terminal=None):
    argv = sys.argv[1:] if argv is None else argv
    terminal = Terminal() if terminal is None else terminal
    parser = argparse.ArgumentParser(prog="inspect", description=HELP["description"], add_help=False)
    for names, options in FLAGS:
        parser.add_argument(*names, **options)
    parser.add_argument("path", nargs="?")
    args = parser.parse_args(argv)
    if args.help or not argv:
        terminal.help(HELP)
        return 0
    if args.path is None:
        terminal.error("Supply one path. Run `inspect --help` for usage.")
        return 1

    log = None
    try:
        log = Logger(terminal=terminal, verbose=args.verbose, log_file=args.log_file)
        started = perf_counter()
        log.debug("inspect_started", {"path": args.path})
        path = Path(args.path)
        stat = path.stat()
        result = {"path": args.path, "type": "directory" if path.is_dir() else "file", "bytes": stat.st_size}
        log.debug("inspect_completed", {"duration_ms": round((perf_counter() - started) * 1000)})
        if args.json:
            terminal.json(result)
        else:
            terminal.report("Path", [
                {"label": "Location", "value": args.path, "tone": "accent"},
                {"label": "Type", "value": result["type"]},
                {"label": "Size", "value": f"{result['bytes']} bytes"},
            ])
        return 0
    except (OSError, ValueError) as error:
        if log is None:
            terminal.error(str(error))
            if args.verbose:
                terminal.status(traceback.format_exc(), "muted")
        else:
            try:
                log.error("inspect_failed", {"error": str(error)}, str(error))
                log.debug("inspect_stack", message=traceback.format_exc())
            except (OSError, ValueError) as file_error:
                terminal.error(f"Could not save diagnostics: {file_error}")
        return 1
    except KeyboardInterrupt:
        terminal.status("Cancelled.")
        return 130
    finally:
        if log is not None:
            log.close()


if __name__ == "__main__":
    raise SystemExit(main())
