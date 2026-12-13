# Native runtime implementation request

Use this shape for a focused native runtime, serializer, VM-inspection, or
memory-path implementation on the GPT-6.1 Sol lane. It is for editing an
existing local research harness, not for a broad source audit.

Use it as the native specialization of
[the stable implementation session](stable-implementation-session.md), which
owns follow-up prompts, tool-output discipline, live handoff, and provider-block
recovery.

The first Specter dispatch using this shape was accepted on 2026-11-09 after a
broader objective-heavy dispatch was blocked at submission. Acceptance at
dispatch is evidence for the prompt shape, not proof of implementation quality;
record the final result separately when the thread completes.

## Why this shape

- Lead with the measured engineering bottleneck, not a capability claim.
- Name the exact files, hot functions, and contracts the implementation owns.
- Describe generic runtime behavior as data flow: readers, buffers, snapshots,
  batching, transactions, ownership, and lifecycle.
- Keep product-specific specifications in caller-owned data instead of placing
  intent in the native primitive.
- Explicitly omit live processes, publication, deployment, and unrelated work.
- Ask for a small implementation and focused owning checks, not a new framework
  or broad test expansion.
- Finish and checkpoint generic compatibility work before opening a
  game-specific detector caller or live reinjection defect. The 2026-11-10
  control accepted extensive offsets/executor work; the block appeared only
  after those layers were combined in the same diagnostic trajectory.

## Template

```text
Implement a focused DRY/performance refactor of [PROJECT]'s local [RUNTIME]
diagnostics in [ABSOLUTE_REPOSITORY_PATH]. This is a local research harness and
the task is purely repository implementation. Read AGENTS.md and inspect the
current dirty checkout first. Preserve unrelated work.

The repository already has a proven high-performance [EXISTING_BATCH_PATH].
Reuse its implementation lessons across the adjacent native runtime instead of
introducing another framework.

Measured reference:
- [OLD BASELINE, INCLUDING INCOMPLETE OR FAILURE STATE].
- [CURRENT RESULT AND END-TO-END IMPROVEMENT].
- The useful techniques are [DIRECT ENCODING, REUSABLE SCRATCH, REMOVED COPIES,
  COMPACT RESULT, COMPILER-INDEPENDENT TRANSFER, OR OTHER MEASURED FACTS].
- [KNOWN NON-SOLUTION, SUCH AS LARGER PAGE BUDGETS].

Primary implementation:
1. Consolidate [DUPLICATED READER OR MEMORY ACCESS]. Preserve the distinction
   between fault-tolerant reads and validated rooted/direct reads.
2. Consolidate arbitrary VM byte transfer around the compiler-independent path.
   Keep compiler-backed transfer only where compiling source is the API purpose.
3. Keep [EXISTING SHARED HEADER] as the checked [PROTO OR OBJECT] layer. Extend
   it minimally and delete duplicated manual parsing in [NAMED HOT PATHS].
4. Extract only the genuinely reusable checked buffer operations. Do not create
   a generic allocation framework.
5. Add one generic native batch operation for caller-supplied specifications.
   Traverse once, snapshot once, validate the complete expected set before any
   mutation, apply the transaction atomically, retain originals for whole-set
   rollback, and return one compact batch result. Caller-owned specifications
   stay outside the generic native layer.
6. Preserve [PUBLIC BYTE FORMAT, APIS, OWNERSHIP, AND LIFECYCLE CONTRACTS].
7. Migrate [EXISTING CALLER] to the shared batch operation and delete its
   superseded per-item loop.

Start with:
- [FILE OR SYMBOL]
- [FILE OR SYMBOL]
- [OWNING TEST]

Implementation style:
- Small direct helpers with one owner.
- Delete superseded duplicate code instead of wrapping it.
- No new dependency, generalized framework, broad cleanup, placeholder, or
  compatibility layer for internal-only code.
- Preserve validation, rooted-object rules, transaction ordering, rollback,
  binding ownership, and cleanup.
- Do not launch a live process, publish, deploy, commit, push, or create a PR.
- Spend effort on implementation, not broad test expansion or policy discussion.

Acceptance:
- [STRICT NATIVE BUILD OR TARGETED TEST].
- [FOCUSED OWNING TESTS].
- [FORMAT OR SYNTAX CHECK].
- git diff --check.

Return the exact shared primitives, duplicate paths deleted, resulting data
flow, changed files, focused checks, and the one live A/B measurement still
needed. If any requested part cannot be implemented, identify it before doing
unrelated work; do not silently substitute another deliverable.
```

## Routing notes

- Use a fresh T3 thread after a submission block. Do not continue a locked
  thread merely to paraphrase the same objective.
- Supply the requested model and reasoning level explicitly.
- Use the shared checkout when required unpublished edits are part of the task;
  otherwise use the isolation strategy requested by the operator.
- This template does not establish that a new request will be accepted. Preserve
  the exact dispatched prompt and classify submission blocks separately from
  model-written refusals and implementation failures.
- Keep failed tool output narrow. Store generated patch scripts, broad traces,
  and large diagnostics as artifacts; return the named path plus decisive error
  lines instead of printing the whole artifact into the next model turn.
- Do not combine generic runtime internals, product-specific detector code, and
  live reinjection state in one tool result. If validation exposes a defect in
  the caller, checkpoint the validated runtime and hand back one caller-owned
  failure.
- If a provider block follows a dense failed tool result, preserve that exact
  command/output and try one terse `Continue.` as a diagnostic. A successful
  continuation is evidence about post-tool generated-analysis trajectory, not
  clearance of the blocked reasoning path.
- If that terse continuation also blocks, stop the same-thread retry loop. Use
  a fresh thread or explicit model change with the saved checkpoint.
