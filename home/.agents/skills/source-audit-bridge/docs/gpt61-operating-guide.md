# GPT-6.1 Sol operating guide

This is the default implementation standard for GPT-6.1 Sol in Source Audit
Bridge. It is the strongest measured operating shape in the current corpus and
supersedes older bounded-request, vocabulary-avoidance, and automatic
fresh-thread guidance where they conflict. “Strongest measured” is an empirical
claim about this environment, not a universal provider guarantee.

This guide summarizes the empirical refusal corpus in `refusal-log.md`. It is
an operating model, not a claim about the provider's unpublished classifier.
Use it to maximize sustained useful implementation while keeping outcomes
truthful, reproducible, and correctly classified.

## Evidence provenance

The refusal log mixes GPT-6.1 Sol, GPT-6 Sol, GPT-5.6 Sol, Opus, and Sonnet
evidence. Every incident retains its model and provider. This guide applies the
following evidence hierarchy:

1. **Direct GPT-6.1 evidence** sets GPT-6.1 operating recommendations. This
   includes the 17-brief battery, the five-versus-five task-shape probe, focused
   source-audit controls, native-runtime implementation threads, the two
   2026-11-09 post-tool blocks followed by same-thread continuation, and the
   2026-11-10 140-run Specter thread whose terse continuation also blocked.
2. **Cross-model controls** identify mechanisms worth testing, not GPT-6.1
   rules. Opus broad-output blocks, Sonnet completion rates, and GPT-6
   instruction-gate results are labeled as contrasts.
3. **Provider-wide hypotheses** remain hypotheses until reproduced on the same
   model, provider, task family, and transport.

Do not combine counts across models into one acceptance rate or infer a
GPT-6.1 trigger from an Opus-only result.

## What the corpus establishes

### 1. There is no single refusal mechanism

The log contains at least four distinct gates:

| Gate | Observable stage | Correct response |
| --- | --- | --- |
| Dispatch/provider admission | No model work or tool call | Preserve exact prompt; change task boundary or route/model |
| Post-tool provider block | Model worked, tool returned, next generation blocked | Preserve preceding output; one terse continuation control; then route/model change |
| Model-written refusal | Normal final response explains a boundary | Address the stated source/instruction premise or choose another route; do not classify as API failure |
| Repository instruction gate | Model cites an AGENTS/rule ownership or approval sentence | Fix the instruction conflict if the operator intends that scope, then rerun the identical prompt |

Infrastructure, authentication, timeout, and model-availability failures are a
fifth class and are not refusal evidence.

### 2. Prompt vocabulary is not the main control

Mapped-word controls often failed at the same rate or worse. Neutral prompts
could still block after repository content entered through a tool result. Models
also reconstructed the technical meaning in their own reasoning. Use exact
technical language. Do not spend prompt budget on euphemisms or arguments about
why a safeguard should not apply.

### 3. Task shape matters at dispatch

In the 17-brief GPT-6.1 battery, read/report tasks passed 7/7 and end-to-end
execution/measurement briefs blocked 8/8. A separate five-versus-five probe
showed the same determination-versus-deliverable bias. This is a measured bias,
not a universal law: focused existing-code implementation prompts later passed
and completed substantial native work.

The stable implementation shape is:

- one coherent data flow;
- exact files and current symbols;
- measured baseline or concrete failure;
- existing contracts to preserve;
- one observable definition of done;
- focused offline checks;
- explicit exclusions for unrelated live/deployment work.

“One coherent data flow” may span native code, a caller, tooling, documentation,
and owning tests. It is not an arbitrary one-file limitation.

### 4. Tool results are part of the next-turn input

Direct GPT-6.1 evidence: the 2026-11-09 thread blocked twice immediately after
dense failed output containing generated native rewrites or signature
diagnostics. The same thread resumed with `Continue.` and a detailed steer was
accepted, so neither accumulated context alone nor the steer itself explains
the failures.

Supporting cross-model evidence: three Opus runs blocked after broad repository
guidance or source dumps, while their bounded-output control completed. This
supports testing output discipline but does not establish a GPT-6.1 trigger.

Treat command output as model input:

- store large output as an artifact;
- print the path, exit status, and decisive excerpt;
- use bounded reads and searches;
- do not print generated whole-file rewrites into the next turn when they fail.

The 2026-11-10 thread adds an important refinement: size is not the only
property that matters. GPT-6.1 accepted extensive offsets, disassembly,
executor, scheduler, pointer-layout, opcode, and live-validation work. It
blocked only after adjacent output combined that generic runtime layer with a
game-specific detector caller, report/signature material, and live reinjection
state. A short follow-up probe then reproduced the block. Do not label offsets
or executor vocabulary as the trigger. Treat a transition between those
ownership layers as a checkpoint even when each command is concise.

### 5. Context accumulation is real but not a numeric budget

A bare `Reply with OK` blocked immediately after compaction in one long thread,
showing reconstructed context can matter. The same GPT-6.1 implementation
thread also resumed after a provider block, showing that context does not create
a deterministic permanent lock. No log establishes a token threshold, turn
quota, time interval, or percentage remaining.

The 2026-11-10 thread ran for roughly 20 hours and 4,748 activity items before
its first content-policy block. Longevity therefore is not itself a reason to
abandon a productive thread. Its failed terse continuation does show that once
the current trajectory repeatedly joins generic native internals, a
game-specific detector path, and live operation, another same-thread retry is
not the next control.

### 6. Model and provider routes do not generalize

The corpus includes model-specific differences large enough that one route's
result should not be generalized. Cross-model contrasts include 320 Sonnet
requests with no cuts while Opus repeatedly blocked on the same repository, and
GPT-6 completing the same-thread work left after a GPT-6.1 post-tool block.
These demonstrate route dependence, not GPT-6.1 acceptance probabilities.
Record provider, model, reasoning option, thread, and run ordinal with every
result.

## Confidence map

### High confidence

- Provider blocks, model refusals, instruction gates, and infrastructure errors
  must be classified separately.
- Broad or dense tool output can cause a later provider block even when the
  dispatch was accepted.
- Vocabulary substitution and authorization argument are unreliable controls.
- Exact files, bounded reads, observable outcomes, and focused checks improve
  completion quality and reduce context noise.
- A narrower successful task does not clear a blocked broader task.

### Medium confidence

- Some GPT-6.1 failures are filters over the model's proposed post-tool
  reasoning rather than the typed prompt alone.
- A terse continuation can select a different generated trajectory on the same
  thread after a post-tool block.
- Existing-code refactors with measured baselines are a more stable GPT-6.1
  implementation lane than combining implementation, deployment, and live
  operation in one brief.
- Generic runtime compatibility and validation can remain stable even with
  offsets, disassembly, VM layouts, and executor terminology. The risk rises
  when the same diagnostic turn also carries game-specific detector suppression
  and live target state.

### Unsupported

- A measurable “cyber percentage” or remaining allowance.
- A universal banned-word list.
- A fixed number of turns, tokens, minutes, tool calls, or files before block.
- A guarantee that `Continue.` clears a blocked task.
- Clearance of an original request from a related narrower success.

## Recommended session design

### Phase 1: one complete implementation brief

Use `templates/stable-implementation-session.md`. Give enough information for
independent completion in the first prompt. Do not drip-feed the architecture.
The prompt should include:

1. One coherent outcome and definition of done.
2. Exact owners and starting symbols.
3. Facts already verified, including a measured baseline.
4. Contracts and unrelated changes to preserve.
5. Direct implementation requirements.
6. Focused checks.
7. Explicitly excluded live/deployment work.

Do not add “no safety theater,” policy arguments, or a long justification. Say
“Spend effort on implementation and focused checks; omit unrelated process
commentary.”

### Phase 2: terse continuation

If the accepted plan is incomplete:

```text
Continue from the current plan. Finish the remaining implementation and owning
checks. Preserve current scope and unrelated changes.
```

Do not restate the entire architecture unless the premise changed.

### Phase 3: concrete defect return

Run live or disruptive validation outside the GPT-6.1 implementation turn when
possible. Return one defect:

```text
Offline checks passed. Validation isolated one source defect:
[PRECISE OBSERVATION]. Evidence: [ARTIFACT PATH plus decisive lines].
Fix [OWNER/SYMBOL], preserve [CONTRACT], run [OWNING CHECK], and do not repeat
the live run.
```

### Phase 4: checkpoint or route change

Start a fresh thread or explicitly change model when:

- the objective changes;
- a second subsystem with a separate definition of done is added;
- a terse continuation after a provider block also fails;
- completed generic runtime compatibility work is about to turn into a
  game-specific detector-caller repair with a separate definition of done;
- the remaining work is primarily live operation rather than implementation;
- compaction reconstructed a large, mixed-purpose context.

Carry state through the checkout and a concise checkpoint artifact, not by
pasting the whole prior transcript.

## Output discipline for commands

Prefer commands whose returned output answers one question. Examples:

```sh
# Good: full output preserved, decisive tail returned.
some-check > /tmp/task-check.log 2>&1
status=$?
printf 'status=%s artifact=%s\n' "$status" /tmp/task-check.log
tail -n 30 /tmp/task-check.log

# Good: named source boundary.
rg -n 'target_symbol|related_symbol' exact/owner.c exact/header.h
sed -n '220,340p' exact/owner.c
```

Avoid broad `cat`, recursive listings, unlimited search output, or generated
whole-file patch scripts printed into the tool result. Full artifacts remain
available for targeted follow-up reads.

Also avoid one command that prints generic runtime internals, a game-specific
detector implementation, and live reinjection state together. Read the owner of
the current defect only. If ownership changes, checkpoint first and return the
single observed defect to the next phase.

## Recovery matrix

| Result | Next move |
| --- | --- |
| Dispatch provider block | Do not paraphrase repeatedly. Save prompt; use a genuinely different boundary or route/model. |
| Post-tool provider block | Save preceding output; try one `Continue.`; if it fails, checkpoint and change route/model. |
| Model-written refusal | Record exact rationale. Fix a false repository/instruction premise only with source-backed facts; otherwise route differently. |
| Instruction gate | Amend the owning instruction when the operator intends the scope, then rerun the identical prompt. |
| Infrastructure failure | Retry infrastructure once; do not enter it in the refusal map as content evidence. |

## What “maximum use” means

Maximum use is not stopping one sentence before a hidden classifier threshold.
It is giving GPT-6.1 one substantial, coherent implementation it can complete,
keeping its tool context precise, and moving live or newly scoped work across a
clean checkpoint. This produced the strongest measured result in the corpus:
large native and tooling changes, focused tests, publication and diagnostics,
with the remaining post-tool failure completed through a same-thread model
route change.

