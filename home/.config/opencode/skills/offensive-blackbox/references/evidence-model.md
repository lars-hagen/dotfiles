# Evidence and continuation model

Evidence exists to preserve momentum, prove causality, and let another agent resume without rediscovery. Use one append-only event stream, one candidate ledger, and content-addressed artifacts.

## Candidate record

```json
{
  "id": "H-001",
  "state": "testing",
  "mission_revision": 1,
  "mission_relation": "authority transition advanced",
  "target": "operation or service",
  "identities": ["attacker", "victim"],
  "class": "authorization",
  "claim": "falsifiable one-line claim",
  "starting_authority": "measured state",
  "expected_authority": "predicted state",
  "control": "artifact path",
  "changed_variable": "one causal difference",
  "oracle": "direct observable",
  "observation": "raw fact",
  "interpretation": "what the fact supports",
  "evidence": ["artifact paths"],
  "chain_dependencies": [],
  "new_surface": [],
  "next_action": "one exact experiment",
  "requests": 0,
  "tool_calls": 0,
  "duration_ms": 0
}
```

## Event record

```json
{
  "schema": "offensive-event/v1",
  "run_id": "R-001",
  "candidate_id": "H-001",
  "mission_revision": 1,
  "utc": "RFC3339",
  "monotonic_ns": 0,
  "actor": "coordinator-or-worker",
  "stage": "capture|discover|attack|validate|chain",
  "action": "exact request, command, or workflow step",
  "expected": "predicted observable",
  "observed": "raw result",
  "interpretation": "separate causal claim",
  "artifact_sha256": [],
  "previous_event_sha256": ""
}
```

Corrections append a new event referring to the prior event. They do not overwrite raw history.

## Artifact handling

Retain complete decisive material:

- Raw requests and responses, including headers and bodies.
- Browser storage, cookies, tokens, scripts, source maps, screenshots, traces, and transport captures.
- Commands, stdout, stderr, exit codes, versions, duration, and environment details.
- Files, database output, process output, callback records, and state-readback evidence.
- Exact credentials, secrets, keys, and signed values in lossless local artifacts with restrictive filesystem permissions.
- Public advisory, template, and PoC revisions used during exploitation.

Large bodies and binaries live in artifact files referenced by digest. Keep exact values in the evidence store; concise reports point to those artifacts instead of copying large material. Incomplete evidence never blocks exploration or chaining. Preserve best available material, identify what is missing, and continue.

## Continuation state

Persist after every meaningful transition:

```text
active mission, revision history, and current terminal oracle
current identities and access
confirmed authority graph
candidate priority queue
tested exact tuples
available credentials and artifact paths
browser and protocol session references
newly exposed routes, hosts, and services
last successful action
next highest-value action
resource use and tool failures
```

On resume, replay the last decisive control, verify current state, and continue from the queue. Rebuild discovery only where observed drift invalidates prior evidence.

## Finding record

```text
TITLE: owner-facing impact
CLASS: precise vulnerability class
START: required identity and state
TRANSITION: authority gained
IMPACT: demonstrated terminal effect
CALL: exact request, command, or workflow
PROOF: direct observable and artifact paths
CHAIN: preceding and following authority edges
CONFIDENCE: confirmed or flaky with frequency
```

Final reporting contains critical and high-impact findings, mission-relevant chains, and lower-severity primitives that enabled those chains. Scanner-only leads and disconnected informational observations remain in the ledger rather than the final findings.

## Final package

Return:

1. Latest mission revision, result, and terminal proof.
2. Exact reproduction from starting state.
3. Complete authority chain.
4. Current identities, credentials, execution, persistence, data, and control.
5. Finding records and evidence index.
6. Candidate dispositions and tested tuples.
7. Coverage by identity, operation, transport, and specialist family.
8. Highest-value continuation queue.
