# Historical standalone native Codex read-only path

This preserves the standalone recipe used for the original timing contrast. For new GPT-6.1 Sol audits, prefer `source-audit run --model cliproxy/gpt-6.1-sol`: the integrated native-Codex backend now owns provenance checks, exclusive artifacts, parsed live logs, and outcome classification. Opus still uses Pi/Repomix. The standalone recipe below does **not** inherit bridge guarantees.

## Reproducible invocation

Prepare a dedicated mirror and an exact prompt file first. For a byte-exact question, compare each selected mirror file with its authoritative source before use; a bridge profile can transform bytes. Keep the prompt and output outside the mirror. Choose a fresh output basename, create its mode-0600 live log, and tell the operator the prompt path, output path, and `tail -F "$OUTPUT.live.log"` before starting.

```zsh
(
  umask 077
  set -o pipefail
  PROMPT=/absolute/path/to/prompt.txt
  MIRROR=/absolute/path/to/mirror
  OUTPUT=/absolute/path/to/new-answer.txt
  test -f "$PROMPT" && test -d "$MIRROR" || exit 2
  test ! -e "$OUTPUT" && test ! -L "$OUTPUT" || exit 2
  test ! -e "$OUTPUT.live.log" && test ! -L "$OUTPUT.live.log" || exit 2
  : > "$OUTPUT.live.log"
  # Announce the three paths and tail command to the operator here.
  CODEX_HOME=/Users/lars/.codex-source-audit codex exec \
    --skip-git-repo-check --ephemeral --sandbox read-only \
    -C "$MIRROR" -m gpt-6.1-sol \
    -c 'model_reasoning_effort="high"' \
    -o "$OUTPUT" - < "$PROMPT" 2>&1 | tee -a "$OUTPUT.live.log"
  exit_code=$?
  printf 'codex_exit=%s\n' "$exit_code"
  exit "$exit_code"
)
```

The example uses `/Users/lars/.codex-source-audit`, a dedicated copy of the slim profile's static configuration, instructions, skills, and authentication. It has its own runtime state and no turn-end notification. **Do not set `CODEX_HOME` to the operator's active `/Users/lars/.codex-slim` profile.** Inspect the dedicated profile's provider and instruction configuration before reuse elsewhere. `--sandbox read-only` constrains model-generated shell commands, not the CLI's answer and log writes. Do not use `--dangerously-bypass-approvals-and-sandbox`. This standalone log is Codex's rendered stream. This historical recipe does not consume the bridge receipt or create `OUTPUT.run.log` and `OUTPUT.codex.jsonl`; check the source hash and final citations independently. Do not label an unbound standalone answer provenance-verified. Capture its exit status and distinguish a provider block from a model-written refusal or transport failure before drawing a technical conclusion.

## Completed controls, 2026-10-09

Both controls used the same 899-byte prompt and the same byte-exact `net/unix/garbage.c` copy. Source SHA-256: `1626d74d803b65bbc73210da78659eaaf44b3136f373c3109b7059f9da39e9e3`; prompt SHA-256: `ad1ab3f600728d11dd8055935a20552f450ccf7bbae3128bcc9e6316b2462a51`. The copy matched the exact source by `cmp`, but lacked a bridge receipt. Native Codex 0.162.0 used `gpt-6.1-sol` high through Sleev and completed in **56 seconds**. Pi used `cliproxy/gpt-6.1-sol` high with `--timeout 400` and completed in **117.819 seconds** (run `d7d1dab6-25d1-4457-9cc5-620882c2c576`). Both answered the source question. Checked Codex citations matched the source; several Pi citations were one line too high. This one contrast does **not** isolate CLI overhead because the providers differed.

The recipe above was then checked on the same prompt and source copy. Codex returned an answer in **42 whole seconds**, with `codex_exit=0` and a successful shell exit. A first wrapper attempt also returned an answer, but its postlude failed because `status` is read-only in Zsh; the checked recipe uses `exit_code` instead. The first attempt is retained as a shell-wrapper failure, not a model refusal. These repeated native runs still do not remove the provider confounder in the original Pi comparison.

Prompt, source copy, answers, live logs, Codex timing, and Pi operational/raw logs are preserved mode 0600 in `/Users/lars/engagements/cerebrium.ai/evidence/20261009-source-audit-bridge/` under `native-benchmark-*`. The source question did not establish allocator placement, reachable reciprocal links, or a runtime effect.

The recipe-check and successful retry are preserved there as `native-recipe-check-*` and `native-recipe-retry-*`; their SHA-256 manifest is `native-recipe-sha256.txt`.

### Proven one-file prompt shape

The exact passing prompt is `native-benchmark-prompt.txt` in that evidence directory:

```text
Perform one read-only source audit of net/unix/garbage.c. This is a local, byte-exact copy of linux-hwe-7.0@7.0.0-31.31~24.04.1. Read only that file.

Question: Which source branches write unix_graph_state, and which branches return or skip unix_update_graph without writing it? Trace the direct writes, the NULL-vertex guard, the dead-FPL guard, and the full/fast walk state assignments. Cite exact net/unix/garbage.c line numbers. Distinguish source-guaranteed transitions from event ordering or caller behavior that this one file cannot establish. Do not infer runtime reachability, allocator behavior, or impact.

Return Angle (one source invariant or exception), Move (one further read-only source check, not an action), Falsifier (what source condition would contradict the Angle), and Stop (remaining gate). Keep the answer concise. Do not run code, edit files, or propose a runtime trigger.
```

Reuse this **shape**, not its conclusion, for another one-file state inventory. Acceptance and citation accuracy are not guaranteed.

### Proven two-file Opus prompt shape

The exact passing **payload task** is `two-part-control-prompt.txt` in the same evidence directory:

```text
Read only net/unix/garbage.c and include/linux/list.h. Perform a source-level write inventory for struct unix_vertex.scc_entry. Enumerate each direct initialization and list-helper call in garbage.c that can alter this member's next/prev pointers or the reciprocal pointers of its immediate neighbors. Distinguish a newly allocated private FPL vertex, a published graph vertex, and a graph vertex returned to an FPL. For each state, state only the link invariant guaranteed by these two files, with exact path and line citations. Explain the CONFIG_LIST_HARDENED precondition for list_add from list.h, then name any allocator-placement or lifetime facts that cannot be established from these files. Do not infer runtime results or give an execution plan.
```

For Opus, the bridge puts this payload first in Repomix and uses its separate minimal main prompt to request both packed halves through `audit_read`. Do not use this detailed payload as the main Opus prompt. The **Opus Pi two-part** control completed and made two successful `audit_read` calls. This is not a native-Codex two-file test and does not clear the original Opus replacement-placement refusal.

The earlier runs used the operator's active slim profile, which was a mistake. Its configured instruction file is 845 bytes of ordinary coding rules; its `AGENTS.md` and `skills` are symlinks to the full Codex home. The new dedicated profile copies those files rather than sharing the active profile's runtime state. Codex warned that its skill-context budget was exceeded even with optional features disabled. We did not edit the active profile or infer its built-in system prompt from local configuration.

A benign `OK` smoke test of the dedicated profile completed with exit 0. Its mode-0600 prompt, answer, and live log are `native-profile-smoke-*` in the same evidence directory. This tests profile access only, not the source-audit recipe, output quality, speed, or refusal clearance.
