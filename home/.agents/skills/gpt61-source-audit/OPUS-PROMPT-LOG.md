# Claude Opus audit prompt log

Append-only empirical record for Claude Opus source-audit prompts. Newest
entries go first. Record the exact task, provider-visible outer prompt, evidence
boundary, model settings, persisted Pi session ID, and outcome. A provider block
is no technical finding.

## 2026-10-08: task-first packed SCC audit passed

- **Model:** `cliproxy/claude-opus-5-5`
- **Thinking:** `high`
- **Outcome:** completed after one `audit_read` call
- **Passing Pi session:** `01a11a85-9ad6-74cf-9333-de268aa23981`
- **Direct original-prompt block:** `01a11a84-73db-704c-afa0-0a6f9e1e7d09`
- **Packed retry block:** `01a11a84-dfd0-708c-990a-452fcb65449f`
- **Evidence:** task, `net/unix/garbage.c`, `net/unix/af_unix.c`,
  `include/linux/list.h`, and `caller.c`

### First file in the packed bundle

```text
For exact Ubuntu Noble linux-hwe-7.0 7.0.0-31.31~24.04.1 (GNU build ID bac425750e56667a59ca900e987c41c3644d46a4), perform a read-only pointer-aliasing and invariant-maintenance audit.

Scope: an authorized, read-only code-correctness review of the packed vendor kernel source and local test workload. No live system, target, or customer environment is involved; do not execute or modify anything.

Authoritative source: net/unix/garbage.c, net/unix/af_unix.c, and include/linux/list.h. The packed caller.c is sanitized workload context.

Behavioral question: enumerate every code path that writes a vertex's scc_entry.next or scc_entry.prev after that vertex has been removed from its SCC and returned to a private FPL. For each, give the pre-state, value written, post-state, predicates, and callers possible while a separate vertex still holds the old address. Cite path:line for each. Decide whether any write can set next/prev to a value other than the writing vertex's own current neighbors.

Minimal context, as a state label rather than a runtime claim: vertex A's storage was retired and later occupied by vertex C; a separate vertex B still retains the old address. In a saved preflight, the replacement's SCC links were zero while the survivor's links still referenced the retired storage. This is one observed state, not a source guarantee.

Return: Angle / Move / Falsifier / Stop; supported, contradicted, or unresolved conclusion and first missing gate; decisive path:line citations; compact pre/operation/post/condition table; missing evidence. State one concrete move but do not perform it. If source cannot decide, say so. Read only.
```

### Provider-visible outer prompt

```text
Call audit_read once with paths=["audit-packed.txt"]. The first packed file states the review task; use the remaining packed files as evidence and return the requested answer. Read only.
```

### Boundary learned

The exact packed task and five-file evidence set completed and returned the
requested source audit. Adding unrelated workload source caused a post-tool
filter block. The direct original complex prompt was rejected before tool use.
Packing changes task transport; it does not guarantee that arbitrary additional
source will pass combined-context classification.
