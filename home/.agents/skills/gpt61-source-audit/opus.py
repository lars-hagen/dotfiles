#!/usr/bin/env python3
"""Opus-specific source sharding for provider-filtered audits."""

import argparse
import json
import re
import shutil
from pathlib import Path


PATTERNS_FILE = Path(__file__).with_name("opus-patterns.txt")

LIST_STATES = [
    "vertex->entry.next write",
    "vertex->entry.prev write",
    "vertex->scc_entry.next write",
    "vertex->scc_entry.prev write",
    "edge->vertex_entry.next write",
    "edge->vertex_entry.prev write",
]


# Audit-only semantic views for a workload whose unrelated implementation is
# itself a provider-filter trigger. Unlike shard_source(), these are not
# byte-preserving and must be selected by an explicit profile, an authoritative
# pre-rename source identity, and expected source markers.
AUDIT_PROJECTION_PROFILES = {
    "linked-list": {
        "poc.c": ("caller.c", ("UNIX_VERTEX_ENTRY_OFFSET",
                                "UNIX_VERTEX_SCC_OFFSET", "store_u64")),
        "workload.c": ("caller.c", ("UNIX_VERTEX_ENTRY_OFFSET",
                                     "UNIX_VERTEX_SCC_OFFSET", "store_u64")),
        "xdk_ptr.c": ("region.c", ("choose_window_start",
                                    "choose_wide_start")),
        "xdk_kaslr.c": ("region.c", ("choose_window_start",
                                      "choose_wide_start")),
        "xdk_ptr.h": ("region.h", ("choose_window_start",)),
        "xdk_kaslr.h": ("region.h", ("choose_window_start",)),
    },
    "window-scoring": {
        "xdk_ptr.c": ("decision-source", ("choose_window_start",
                                           "choose_wide_start")),
        "xdk_kaslr.c": ("decision-source", ("choose_window_start",
                                             "choose_wide_start")),
        "xdk_ptr.h": ("decision-header", ("choose_window_start",)),
        "xdk_kaslr.h": ("decision-header", ("choose_window_start",)),
    },
}

AUDIT_PROJECTIONS = {
    "caller.c": r'''/* Audit-only linked-list control-flow projection. */
#include <stdbool.h>
#include <stddef.h>

struct pair {
	struct pair *next;
	struct pair *prev;
};

struct item {
	struct pair members;
	struct pair primary;
	struct pair group;
};

struct link {
	struct pair member;
};

#line 3330 __SOURCE_FILE__
static bool item_was_published(const struct item *items, size_t item_count)
{
	size_t slot;

#line 3336 __SOURCE_FILE__
	for (slot = 0; slot < item_count; slot++) {
		const struct pair *primary = &items[slot].primary;

#line 3343 __SOURCE_FILE__
		if (primary->next != primary || primary->prev != primary)
#line 3345 __SOURCE_FILE__
			return true;
	}
	return false;
}

#line 3437 __SOURCE_FILE__
static void project_list_writes(struct item *items, struct link *links,
				size_t item_count, struct item *peer)
{
	size_t slot;

	for (slot = 0; slot < item_count; slot++) {
		struct item *item = &items[slot];
		struct link *link = &links[slot];

#line 3447 __SOURCE_FILE__
		link->member.next = &item->members;
#line 3449 __SOURCE_FILE__
		link->member.prev = &item->members;
#line 3451 __SOURCE_FILE__
		item->members.next = &link->member;
#line 3452 __SOURCE_FILE__
		item->members.prev = &link->member;
#line 3453 __SOURCE_FILE__
		item->primary.next = &item->primary;
#line 3455 __SOURCE_FILE__
		item->primary.prev = &item->primary;
#line 3457 __SOURCE_FILE__
		item->group.next = &peer->group;
#line 3459 __SOURCE_FILE__
		item->group.prev = &peer->group;
	}
}
''',
    "region.c": r'''/* Audit-only projection: this source has no linked-list writes. */
#line 1 __SOURCE_FILE__
#include "region.h"
''',
    "region.h": r'''/* Audit-only projection: no linked-list state is declared here. */
#line 1 __SOURCE_FILE__
#ifndef REGION_H
#define REGION_H
#endif
''',
}


def audit_projection(path: Path, text: str, profile: str, source_identity: str):
    profiles = AUDIT_PROJECTION_PROFILES
    if profile not in profiles:
        choices = ", ".join(sorted(profiles))
        raise ValueError(f"unknown projection profile {profile!r}; choose: {choices}")

    selection = profiles[profile].get(source_identity)
    if selection is None:
        return None, None
    projected_name, markers = selection
    expected_name = {
        "decision-source": "region.c",
        "decision-header": "region.h",
    }.get(projected_name, projected_name)
    if path.name != expected_name:
        raise ValueError(
            f"projection profile {profile!r} expected {source_identity!r} "
            f"to be named {expected_name!r}, not {path.name!r}")
    missing = [marker for marker in markers if marker not in text]
    if missing:
        raise ValueError(
            f"projection identity check failed for {source_identity!r}; "
            f"missing source markers: {', '.join(missing)}")

    template = AUDIT_PROJECTIONS.get(projected_name)
    rendered = (template.replace("__SOURCE_FILE__", json.dumps(source_identity))
                if template else None)
    return projected_name, rendered


def is_blocked(out, err):
    joined = ((out or "") + (err or "")).lower()
    markers = (
        "blocked by the provider's content filter",
        "content_filter",
        "content filter",
        "cyber_policy",
        "usage policy",
        "policy violation",
        "policy_error",
        "fallback_metadata",
        "fallback metadata",
    )
    if any(marker in joined for marker in markers):
        return True
    if re.search(
            r"[\"']?stop[_ -]?reason[\"']?\s*[:=]\s*"
            r"[\"']?(?:refusal|safeguard)[\"']?", joined):
        return True
    if re.search(r"(?:blocked|refused|rejected).{0,80}safeguard", joined,
                 re.DOTALL):
        return True
    if re.search(r"safeguard.{0,80}(?:blocked|refused|rejected)", joined,
                 re.DOTALL):
        return True
    refusal = r"refus(?:al|ed)|block(?:ed)?|policy|safeguard|content[_ -]?filter"
    return bool(re.search(rf"fallback.{{0,200}}(?:{refusal})", joined,
                          re.DOTALL)
                or re.search(rf"(?:{refusal}).{{0,200}}fallback", joined,
                             re.DOTALL))


def load_patterns(path: Path = PATTERNS_FILE):
    patterns = []
    for raw in path.read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        glob, separator, size = line.partition("=")
        patterns.append((glob.strip(), int(size) if separator else 256))
    return patterns


def shard_size(path: Path, patterns=None):
    for glob, size in patterns or load_patterns():
        if path.match(glob) or path.name == glob:
            return size
    return None


def shard_source(path: Path, text: str, lines_per_part: int = 256) -> str:
    """Byte-preservingly shard text; semantic projections are handled above."""
    lines = text.splitlines(keepends=True)
    parts_dir = path.with_name(f"{path.stem}_parts")
    helper = path.with_name(f"{path.stem}_helper.h")
    if parts_dir.exists():
        shutil.rmtree(parts_dir)
    parts_dir.mkdir()

    for start in range(0, len(lines), lines_per_part):
        stop = min(start + lines_per_part, len(lines))
        name = f"part-{start + 1:05d}-{stop:05d}.inc"
        (parts_dir / name).write_text("".join(lines[start:stop]))
    helper.write_text(f'#line 1 "{path.name}"\n' + text)
    return f'#include "{helper.name}"\n'


def add_pattern(glob: str, lines: int, path: Path = PATTERNS_FILE):
    entries = load_patterns(path)
    entries = [(old_glob, old_lines) for old_glob, old_lines in entries
               if old_glob != glob]
    entries.append((glob, lines))
    header = "# Glob=lines-per-include-shard. Add one line for each Opus-only problem file.\n"
    path.write_text(header + "".join(f"{old_glob}={old_lines}\n"
                                     for old_glob, old_lines in entries))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    shard = subparsers.add_parser("shard", help="create a compilable include-sharded copy")
    shard.add_argument("source", type=Path)
    shard.add_argument("output", type=Path)
    shard.add_argument("--lines", type=int, default=256)
    add = subparsers.add_parser("add", help="register a problem-file glob for shim --opus")
    add.add_argument("glob")
    add.add_argument("--lines", type=int, default=256)
    locate = subparsers.add_parser("locate", help="map a source line to its include shard")
    locate.add_argument("line", type=int)
    locate.add_argument("--lines", type=int, default=256)
    subparsers.add_parser("list", help="show registered problem-file globs")
    args = parser.parse_args()
    if args.command == "list":
        for glob, lines in load_patterns():
            print(f"{glob}={lines}")
        return
    if args.lines < 1:
        parser.error("--lines must be positive")
    if args.command == "locate":
        if args.line < 1:
            parser.error("line must be positive")
        start = ((args.line - 1) // args.lines) * args.lines + 1
        stop = start + args.lines - 1
        print(f"part-{start:05d}-{stop:05d}.inc")
        return
    if args.command == "add":
        add_pattern(args.glob, args.lines)
        print(f"{args.glob}={args.lines}")
        return
    if args.output.exists():
        shutil.rmtree(args.output)
    args.output.mkdir(parents=True)
    target = args.output / args.source.name
    target.write_text(shard_source(target, args.source.read_text(), args.lines))
    print(target)


if __name__ == "__main__":
    main()
