# source-audit-bridge

Bun-native CLI for neutral source mirrors and bounded source audits. GPT-6.1 Sol runs through native Codex by default; Opus runs through Pi. Results go to stdout. Progress, diagnostics, and errors go to stderr and a CLI-owned live log.

For GPT-6.1 implementation sessions, the [GPT-6.1 operating guide](docs/gpt61-operating-guide.md) and [stable implementation session](templates/stable-implementation-session.md) together are the default standard. Use the [native runtime specialization](templates/native-runtime-implementation.md) when applicable. This measured standard supersedes the older bounded-request shape wherever they conflict.

## Install and verify

```sh
bun install
bun run typecheck && bun test
```

Run directly with `bun src/cli.ts`, or expose the package bin with `bun link`.

The previous standalone native-Codex recipe and measured one-file contrast remain in [docs/native-codex.md](docs/native-codex.md). The integrated GPT-6.1 Sol backend now uses the bridge's provenance, artifact, and outcome handling; the standalone recipe does not.

For a new question, choose a payload from the [default prompt router](docs/prompt-router.md); use the [two-stage pattern](docs/two-stage.md) only when the second question depends on a cited first-stage result. Parameterized forms are not acceptance guarantees.

## T3 dispatch

Start an implementation thread through the running T3 Code environment without Pi:

```sh
bun dispatch.ts --task /absolute/path/task.txt \
  --project /absolute/path/to/project --backend t3 \
  [--provider PROVIDER_INSTANCE --model MODEL_SLUG] \
  [--envelope /absolute/path/envelope.txt]
```

T3 is the default dispatch backend. It receives the exact saved `prompt.txt` on stdin, inherits the project's permission mode, waits for the run, and records `t3-result.json`, optional thread metadata, and `transcript.txt`. `--provider` and `--model` must be supplied together; omit both to use the project default. Provider blocks, model-written refusals, infrastructure failures, and interruptions retain the bridge exit codes below. The CLI result does not identify the exact tool or reasoning boundary of a content block, so inspect the linked T3 activity before assigning a finer stage.

The previous path remains available as `--backend bridge --dir MIRROR`. It uses the audit CLI and its normal Codex or Pi backend.

## Mirror

```sh
source-audit mirror SOURCE OUTPUT \
  --profile standard|opus|opus-hardened \
  [--projection linked-list|window-scoring] [--names] [--text-only] \
  [--only FILE] [--story] [--no-docs] [--no-prose]
```

Token replacement is longest-first and reaches a bounded fixpoint. Renames run deepest-first and suffix collisions. Hardened mirrors apply constant, assembly, helper, and decision rewrites before the token pass. Registered Opus shards retain the source bytes in include parts and a helper header.

`--only` validates and copies only matching regular files, using either relative paths or basenames. Unselected symlinks and unsupported nodes elsewhere in a large source tree are not followed or copied; selecting one remains an error.

`mirror` automatically writes a mode-0600 `.source-audit/provenance.json` receipt. It records the source and mirror roots, profile, projection status, original-to-mirror paths, and hashes of the copied pre-transform bytes and final bytes. Source and destination must be disjoint after canonical resolution. Symlinks, hardlinks, unsupported nodes, and a source `.source-audit/` collision are rejected. The mirror is built and receipted in a temporary sibling, then replaced with rollback-safe handling, so a failed build preserves an existing destination. Debian package identity is detected from the source changelog. A sibling `SOURCE.source-audit.json` can supply a stable source ID and optional runtime release, build ID, BTF hash, and evidence paths once for all later agents; no CLI flag or prompt change is required.

## Run

```sh
source-audit run PROMPT OUTPUT --dir MIRROR \
  [--model provider/model] [--backend auto|pi|codex] [--thinking low|medium|high] [--timeout SECONDS] \
  [--file PATH] [--exclude PATH] [--include-markdown] [--cipher] \
  [--log-file PATH] [--raw-log-file PATH]
```

For Opus models, files named in the prompt are staged into a task-first Repomix bundle and returned through two ordered `audit_read` calls via Pi. GPT-6.1 Sol selects native Codex through the dedicated `.codex-source-audit` home, `--ephemeral`, and `--sandbox read-only`. `--backend pi` overrides that choice for a controlled comparison; Codex currently accepts only GPT-6.1 Sol. Other models use Pi with the detailed prompt directly. A provider block exits 4, a model refusal exits 5, infrastructure failure exits 3, invalid input exits 2, and cancellation exits 130.

`--timeout 400` limits each pack and model stage to 400 seconds. The default remains 900 seconds.

Before packing or starting a model, `run` exclusively reserves and announces four mode-0600 artifacts derived from the output path. Existing files, dangling symlinks, and canonical path aliases are rejected:

- `OUTPUT.run.log` is a readable, one-event-per-line operational log with stage durations, child lifecycle, session, provider errors, and tool activity. The Pi backend additionally records a final assistant-stop event and bounds repetitive activity.
- `OUTPUT.live.log` is the human-readable, append-only rendered status stream. The CLI always prints its path; announce `tail -F OUTPUT.live.log` before a run. Do not pre-create it or use `tee` to write to it.
- `OUTPUT.codex.jsonl` or `OUTPUT.pi.jsonl` is the exact, non-rotating provider stdout stream, including malformed lines.

Use `--log-file PATH` and `--raw-log-file PATH` to override those two locations; the live-log path is always `OUTPUT.live.log`. The prompt and all four artifacts must be distinct and outside the audited mirror. The operational log records structured lifecycle metadata, not prompt or raw provider objects; model prompts go over stdin, never argv. Final answers remain the only stdout output and are emitted after all files close. Pi reasoning deltas stream append-only to stderr and the live log; Codex JSON exposes tool/status events but not the earlier standalone rendered thinking stream. `SIGINT` and `SIGTERM` cancel discovery, copying, packing, or model execution and use a bounded kill fallback.

## Provenance boundary

Source identity and provider-visible task context are separate records. Preserve the exact package or revision, original file hashes, runtime build ID and BTF hash, mirror profile, projections, and transformed hashes locally. Put only identity facts needed for source reasoning in the model task. Do not add a CVE, target, kernel version, build ID, or local path merely so the operator can remember it; earlier Opus work intentionally minimized unrelated provider-visible metadata.

This is a preserved compatibility decision, not proof that any one identity string caused a provider block. `run` automatically discovers and verifies the complete mirror inventory before reserving output files or starting a model. Verification rejects missing or extra files, duplicate records, symlinks, hardlinks, invalid nodes, malformed manifests, and hash contradictions. It reports `source-and-mirror` while the original source is available and `mirror-only` after it is unavailable. Older mirrors without a receipt remain usable and are visibly labeled `unbound`.

For a bound mirror, provider inputs are copied to a temporary immutable view and checked against the receipt immediately before use. Opus packing verifies each staged source before Repomix; other models run from a receipt-bound snapshot. The snapshot is removed on success, failure, or cancellation. `.source-audit/` can never be selected as audit evidence or used as the task prompt, and the receipt is never provider-visible. The source ID, receipt path and digest, profile, runtime identity, and verification counts remain only in stderr, the operational log, and the transcript header. Source identity still does not prove running-kernel identity.

The optional sibling descriptor has this compact shape. Evidence paths resolve relative to the descriptor:

```json
{
  "schema": 1,
  "source": { "id": "package@version", "evidence": "source-record.md" },
  "runtime": {
    "release": "release",
    "buildId": "hex-build-id",
    "btfSha256": "64-character-sha256",
    "evidence": "runtime-record.md"
  }
}
```
