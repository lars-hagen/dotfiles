# Opus filter workflow

GPT mirrors continue to use the `source-audit` command directly. Opus-only problem files are
registered in `opus-patterns.txt` and moved behind one ordinary header include by
`--opus`. Sharding preserves the input text byte for byte; `--harden` is a
separate, explicit semantic sanitization mode and implies `--opus`.

## Run an Opus audit from a human prompt

The prompt is the primary audit interface. Write the behavioral question in
ordinary prose and name every required file relative to the audit directory:

```sh
source-audit /tmp/audit-prompt.txt /tmp/audit-output.txt \
  --model cliproxy/claude-opus-5-5 --variant high --dir "$MIRROR"
```

Pi writes each run to its normal local session store so the audit can be
reopened after the temporary packed view is deleted.

Record verified prompts, exact evidence boundaries, session IDs, and outcomes
in the append-only [Opus prompt log](OPUS-PROMPT-LOG.md).

For every Opus model, the shim detects the prompt-named files in `$MIRROR`,
copies only those files into a temporary view, writes a compacted task as the
first file, and creates one line-numbered packed bundle. Pi receives a tiny
outer instruction and one `audit_read` call returns that bundle. The user does
not need `--composite`, `--chunk`, or `--files`. `--files` remains an override
for an ambiguous basename.

The task compactor removes obsolete tool cadence, neutralizes a small known set
of pointer-state phrases, and compresses a numbered output contract without
summarizing the behavioral question. If the prompt names no resolvable audit
file, the shim records `no-targets`. Markdown remains excluded unless
`--include-md` is explicit. The temporary view is deleted after the run and the
source mirror is not modified.

## Register and mirror a new problem file

```sh
python3 opus.py add 'new-file.c' --lines 256
python3 opus.py list
source-audit "$SOURCE" "$MIRROR" --harden --names --textonly --nodocs
```

The mirrored `new-file.c` contains one include of `new-file_helper.h`. That
header contains the complete source behind a `#line` directive, preserving its
original logical filename and line numbering. Audit-only copies are split into
`new-file_parts/part-*.inc` for narrow probes and rewrites; the build does not
include those arbitrary shards.
Prompt detection prevents unrelated top-level files from entering the packed
provider context.

If the implementation itself triggers the filter even after token hardening,
use an explicit, registered audit-only control-flow projection instead of
exposing a shard:

```sh
source-audit "$SOURCE" "$MIRROR" --harden --names \
  --projection-profile linked-list --textonly --nodocs
```

The profile checks the pre-rename source identity and expected source markers
before replacing content. A projection must retain every guard, branch, value,
alias, write order, and logical `path:line` needed by the narrow audit, while
omitting unrelated payload or sampling code. Its `#line` directives retain the
authoritative pre-rename path. The authoritative source remains unchanged.

## Isolate a blocked line or shard

```sh
python3 opus.py locate 3412 --lines 256
python3 opus.py shard path/to/problem.c /tmp/opus-probe --lines 32
```

Decrease `--lines` only for a blocked shard. Audit or rewrite one resulting
part at a time, then keep the neutral rewrite as the Opus-facing view. The GPT
path can continue reading the unsplit mirror.

## Why this is behavior-preserving

For ordinary sharding, the top-level file includes one helper header containing
the original text in one preprocessing unit. Concatenating the audit-only
`part-*.inc` copies also reproduces the input byte for byte. A control-flow
projection is the explicit exception: use it only when the content itself is
the trigger and verify its narrow state-machine mapping against the original.
