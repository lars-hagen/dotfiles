# Conditional two-stage source questions

Use this when a candidate explanation depends on both a source invariant and a separate ownership, lifetime, or caller fact. Run **stage 1**, inspect its cited answer and stop gate, then write **stage 2** only if a remaining source question is independently useful. Do not ask one model to leap from a write inventory to runtime placement or impact. Each stage gets a fresh prompt, output basename, and `source-audit run`; the CLI prints the live-log path. GPT-6.1 Sol uses native Codex by default, while Opus keeps Pi/Repomix.

## Stage 1: establish the invariant

```text
Read only [one or two exact relative source paths]. Inventory [one state, ownership, or lifetime boundary]: its allocation/initialization, publication, mutation, retirement, and cleanup sites. For each site, cite exact path and lines and identify the lock or guard visible in these files. Distinguish a source-guaranteed ordering from scheduler interleaving, address reuse, external callers, and runtime reachability that the files cannot establish.

Return Angle (one invariant or exception), Move (one independently useful read-only source check), Falsifier (a source condition contradicting the Angle), and Stop (the first missing gate). Do not run code, edit files, or propose a runtime trigger.
```

The exact `80521-vertex-lifetime-prompt.txt` in the local evidence directory is a completed GPT-6.1 Sol high native-Codex control. It found publication and `scc_entry` initialization serialized with the GC walk by `unix_gc_lock`, while allocation and free occur outside that lock. Its answer did **not** establish same-address reuse, replacement links, or a live walk access. That is a useful stage-1 boundary, not a completed exploit route.

## Stage 2: test one missing source premise

```text
Read only [the smallest exact relative files needed]. Given the stage-1 source conclusion [one cited sentence], answer one new read-only question: [which allocations, link initializations, ownership transfers, or caller guards in these files could support or contradict the named premise?]. Inventory actual sites and line numbers. For each candidate, separate facts established by these files from allocator placement, external permissions, runtime scheduling, and demonstrated effect. If the premise depends on those missing facts, say unresolved and name the first source file or observation that could falsify it.

Return Angle / Move / Falsifier / Stop. Do not run code, edit files, contact a target, or propose an execution sequence.
```

Only carry the cited stage-1 conclusion into stage 2, not the first answer's speculative alternatives. Prefer one candidate class or one helper boundary per run. A stage-2 answer that merely lists allocations is not proof that any can occupy the stale slot with reciprocal live links. If no source-backed candidate survives, stop rather than escalating to VM work. The exact narrow list/allocation inventory at `80521-stage2-list-inventory-prompt.txt` in the local evidence directory completed through the integrated GPT-6.1 Sol backend (run `f59eb565-cef2-4b79-a71e-355b695292b4`, 92.099 seconds). It used a verified two-file mirror and mode-0600 prompt, transcript, live log, operational log, and raw events. It enumerated the vertex and edge-array allocations and confirmed the hardened reciprocal-link check; it did not establish a replacement object or runtime reachability. The answer's first source-scope stop was `fpl->vertices` initialization. An independent exact-source check resolved **only that stop**: `net/core/scm.c:86-98` initializes a newly allocated FPL head and `:410-421` reinitializes a duplicated one; `include/net/scm.h:30-41` defines the field. Neither site supplies a live replacement in the SCC ring. This completed control does not validate every parameterized stage-2 question.

## Where the template stops

The useful source-audit limit is reached when the next claim requires allocator same-slot placement, particular scheduling, stock-container permission reachability, or a live state that the named source files do not establish. A model can identify a missing premise; it cannot convert source possibility into an observed state by confidence or extra prose. A disposable-VM pre-operation observation is considered only after a reachable, source-backed primitive and a smallest falsifier are named separately.

An optional **scope review** can ask another model: “Does this draft request only cited source facts, or does it mix in execution, placement, or impact? List ambiguous asks and missing files; do not rewrite it to evade a filter or predict provider keywords.” Treat that answer as a prompt-quality hypothesis, not a provider decision. Change `config/tokens.txt` or the other token maps only after a controlled input-side comparison isolates a relevant file name or token and a source-fidelity check passes. A post-tool/generated-analysis block is not evidence that a token-map edit will help. Record the exact blocked and passing prompts, model, transport, stage, and outcome in [the refusal log](refusal-log.md); a passing subtask is `candidate unblocked, original unverified` until the original question is answered.
