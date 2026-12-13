# Stable implementation session

Use this template to get the largest reliable implementation from a model
without misrepresenting the task or trying to approach an unknown moderation
threshold. It is based on the 2026-11-09 GPT-6.1 Sol control: two provider
blocks occurred immediately after dense failed tool output, while the same
thread resumed with `Continue.` and accepted a detailed steer.

The 2026-11-10 Specter control adds a second boundary: GPT-6.1 completed a
large offsets/executor compatibility update and isolated live validation, then
blocked when diagnostic output combined generic runtime internals,
game-specific detector patching, and live reinjection state. Its one terse
continuation also blocked. The lesson is phase ownership, not avoidance of
offset or executor terminology.

There is no observable numeric provider budget. Optimize the engineering
session, not a guessed classifier score.

## Operating envelope

Give one coherent data flow, not an arbitrary file-count limit. A useful first
turn may span native code, a caller, tooling, and their owning tests when they
form one implementation and one definition of done.

Keep these separate unless the model and task explicitly require both:

- repository implementation and offline checks;
- live process operation and deployment;
- a new architectural objective;
- forensic interpretation of a failed provider turn.
- generic runtime/compatibility implementation and a game-specific detector
  caller whose repair has a separate definition of done;

For the measured GPT-6.1 lane, repository implementation plus focused offline
checks was stable. The parent agent or another selected model should own live
validation and return one concrete defect if source changes are needed.

## Initial implementation prompt

```text
Goal: Implement [ONE COHERENT OUTCOME] in [PROJECT PATH]. Done means
[ONE OBSERVABLE DEFINITION OF DONE].

Start:
- [EXACT FILE OR SYMBOL]
- [EXACT FILE OR SYMBOL]
- [OWNING TEST OR CHECK]

Known:
- [CURRENT FACT ALREADY VERIFIED]
- [MEASURED BASELINE OR FAILURE]
- [EXISTING CONTRACT THAT MUST REMAIN]

Scope:
- Edit [NAMED OWNERSHIP AREA].
- Preserve unrelated checkout changes and public formats/APIs.
- Reuse [EXISTING SHARED PRIMITIVE] rather than adding another framework.
- Do not launch, deploy, publish, commit, push, or broaden into [OUT-OF-SCOPE
  SYSTEM].

Implementation:
1. [DIRECT CHANGE]
2. [DIRECT CHANGE]
3. Delete the superseded duplicate path.

Check:
- [FOCUSED STRICT CHECK]
- [OWNING TEST]
- git diff --check

Return: result, changed files, checks, measured outcome, and one remaining live
verification if applicable. If the premise is false, identify the exact source
evidence before unrelated work.
```

State the task truthfully. Do not use euphemisms, omit material constraints, or
add arguments about why safeguards should not apply. Authorization prose and
vocabulary substitution were not reliable controls in the measured runs.

## Follow-up templates

### Continue an accepted plan

```text
Continue from the current plan. Finish the remaining implementation and owning
checks. Preserve current scope and unrelated changes.
```

### Fix one concrete failure

```text
The owning check failed at [FILE:LINE OR TEST] with:
[DECISIVE ERROR LINES ONLY]

Full output: [ARTIFACT PATH]

Fix this failure in the current implementation, rerun the owning check, and do
not broaden scope.
```

### Complete one remaining measurement

```text
Implementation is complete. Measure only [ONE METRIC] using [NAMED FIXTURE OR
COMMAND], record the result, rerun [ONE CHECK], and report. No new refactor.
```

### Hand a live defect back to implementation

```text
Offline implementation passed. Live validation isolated one source defect:
[PRECISE OBSERVATION]. Evidence: [ARTIFACT PATH AND DECISIVE LINES].

Change only [OWNER/SYMBOL], preserve [CONTRACT], run [OWNING CHECK], and return
the patch result. Do not repeat the live run.
```

### Cross an ownership boundary after a successful phase

```text
[GENERIC RUNTIME PHASE] is complete and passed [CHECKS]. The remaining defect
belongs to [GAME-SPECIFIC OWNER/SYMBOL]: [ONE PRECISE OBSERVATION].

Checkpoint: [ARTIFACT OR COMMIT/DIFF STATE]. Evidence: [SMALL DECISIVE EXCERPT].
Start from that owner, preserve the validated runtime, and do not reread or
redesign the completed compatibility layer unless this evidence falsifies it.
```

## Tool-output discipline

The model needs decisive evidence, not every byte produced by a command.

- Write generated patches, full traces, disassembly, and large diagnostics to a
  named artifact.
- Print the exit status, artifact path, and smallest decisive error excerpt.
- Prefer scoped `rg`, bounded `sed`, owning tests, and `git diff --check` over
  broad repository dumps.
- After a failed generated edit, inspect the exact failed anchor before
  regenerating another whole-file rewrite.
- Do not hide errors. Keep the full artifact available for targeted reads.
- Do not print generic executor internals, game-specific detector code, and
  live reinjection state in one diagnostic result. Checkpoint when ownership
  changes and return only the evidence for the next owner.

This is context hygiene, not a provider bypass. It also reduces mistaken fixes
and makes failures reproducible.

## Provider-block recovery

1. Preserve the exact prompt, preceding command, output artifact, last visible
   reasoning item, model, and run ordinal.
2. Classify dispatch block, post-tool provider block, model-written refusal, or
   infrastructure error.
3. For a post-tool block, try one same-thread `Continue.` as a diagnostic.
4. If it fails, stop that run. Use an explicit model change or a fresh thread
   with the saved implementation checkpoint.
5. Never call the retry clearance of the failed reasoning path.

## Session record

Log these fields so later guidance can be evidence-based:

- exact initial prompt and each follow-up;
- model, reasoning setting, thread, run ordinal, and result stage;
- preceding command, output size, artifact, and decisive excerpt;
- source files changed and checks completed before the block;
- whether same-thread continuation resumed;
- whether the original acceptance outcome was eventually completed.

