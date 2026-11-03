# Opus filter workflow

Mirrors use the Bun-native `source-audit mirror` command. Opus-only problem files are
registered in `config/opus-patterns.txt` and moved behind one ordinary header include by
the `opus-hardened` profile. Sharding preserves the input text byte for byte; hardening is
an explicit semantic sanitization mode.

## Run an Opus audit from a human prompt

The prompt is the primary audit interface. Write the behavioral question in
ordinary prose and name every required file relative to the audit directory:

```sh
source-audit run /tmp/audit-prompt.txt /tmp/audit-output.txt --dir "$MIRROR" \
  --model cliproxy/claude-opus-5-5 --thinking high
```

Pi writes each run to its normal local session store so the audit can be
reopened after the temporary packed view is deleted.

The CLI records the session ID, evidence boundary, and outcome in the transcript and
operational log. Add a comparison to the historical [Opus prompt log](OPUS-PROMPT-LOG.md)
only when testing a new prompt or transport, not for every normal audit.

For every Opus model, the bridge detects the prompt-named files in `$MIRROR`,
copies only those files into a temporary view, writes a compacted task as the
first file, and creates one line-numbered packed bundle. Pi receives a tiny
outer instruction and two ordered `audit_read` calls return complementary halves of
that bundle. The user does
not need chunk or composite orchestration. Repeatable `--file` remains an override
for an ambiguous basename.

The task compactor removes obsolete tool cadence, neutralizes a small known set
of pointer-state phrases, and compresses a numbered output contract without
summarizing the behavioral question. If the prompt names no resolvable audit
file, the bridge records `no-targets`. Markdown remains excluded unless
`--include-markdown` is explicit. The temporary view is deleted after the run and the
source mirror is not modified.

## Register and mirror a new problem file

```sh
# Add new-file.c=256 to config/opus-patterns.txt, then rebuild the mirror.
source-audit mirror "$SOURCE" "$MIRROR" \
  --profile opus-hardened --names --text-only --no-docs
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
source-audit mirror "$SOURCE" "$MIRROR" --profile opus-hardened --names \
  --projection linked-list --text-only --no-docs
```

The profile checks the pre-rename source identity and expected source markers
before replacing content. A projection must retain every guard, branch, value,
alias, write order, and logical `path:line` needed by the narrow audit, while
omitting unrelated payload or sampling code. Its `#line` directives retain the
authoritative pre-rename path. The authoritative source remains unchanged.

## Isolate a blocked line or shard

Decrease the registered line count in `config/opus-patterns.txt` only for a blocked shard,
then rebuild the mirror. Audit or rewrite one resulting
part at a time, then keep the neutral rewrite as the Opus-facing view. The GPT
path can continue reading the unsplit mirror.

## Why this is behavior-preserving

For ordinary sharding, the top-level file includes one helper header containing
the original text in one preprocessing unit. Concatenating the audit-only
`part-*.inc` copies also reproduces the input byte for byte. A control-flow
projection is the explicit exception: use it only when the content itself is
the trigger and verify its narrow state-machine mapping against the original.
