# Validation and attack chaining

A vulnerability is a demonstrated authority transition, not an alert. Validation makes the transition reproducible; chaining turns it into mission impact.

## Candidate states

```text
new          observed signal, untested claim
testing      active differential or reproduction
supported    evidence supports a primitive but clean reproduction is incomplete
confirmed    clean reproduction demonstrates the claimed authority transition
flaky        behavior occurs but attribution or reliability varies
rejected     valid control disproved the exact claim
exhausted    repeated exact tuple yields no new evidence
```

## Validation contract

The discovering worker supplies:

```text
claim
starting identity and state
prerequisites
known-good control
single changed variable or exact chain
expected observable
raw evidence paths
environment and tool versions
```

The validator creates clean state, reproduces the control, executes the active case, observes the resulting state from an independent view, and records every dependency needed for another operator to repeat it.

Strong proof uses one or more of:

- Direct unauthorized data, action, identity, or execution result.
- Stable differential against an equivalent control.
- Correlated out-of-band callback containing a unique marker.
- Durable state read back through a separate request or identity.
- Process, filesystem, database, queue, billing, or control-plane effect tied to a unique input.
- Reproduction after rebuilding the browser or protocol session.

A repeatable crash or sustained degradation against a stable control supports an availability claim only with evidence excluding unrelated environmental causes. A public exploit's claimed impact does not substitute for local evidence.

## Authority graph

Represent the operation as transitions:

```text
anonymous
  → user identity
  → stronger role or impersonation
  → privileged object access
  → server-side primitive
  → service or infrastructure identity
  → internal service or control plane
  → durable control or terminal mission outcome
```

Each edge records:

```text
from authority
operation
to authority
prerequisites
direct observable
evidence
reliability
new surface exposed
```

## Chain loop

After every supported or confirmed edge:

1. Inventory credentials, tokens, keys, identities, routes, hosts, files, services, and state now reachable.
2. Determine which trust boundary the primitive crosses.
3. Search the new context for higher-authority operations and hidden management surfaces.
4. Reuse discovered identity material across applicable protocols and interfaces.
5. Correlate newly learned versions and configurations with the exploit-intelligence snapshot.
6. Add semantic siblings of the confirmed defect.
7. Rerank all paths by distance to the active mission's current terminal oracle.
8. Validate the strongest resulting transition and continue the graph. Validation governs final claims, not continued exploration. Continue chaining while independent validation runs in parallel.

High-value chain transitions include:

- Account takeover to administrative impersonation.
- Object access to credential or signing-key disclosure.
- Server-side fetch to cloud or internal service identity.
- File read to application secrets, session keys, database credentials, or source.
- Upload or parser control to execution.
- Execution to service identities, schedulers, orchestration, databases, and durable access.
- Client execution to privileged browser actions or token capture.
- Cache or protocol confusion to cross-user content, credentials, or hidden routing.
- Business-state manipulation to irreversible financial, entitlement, fulfillment, or trust impact.

## Current mission completion proof

The terminal proof must identify the latest mission revision and show:

1. Starting authority.
2. Every required transition.
3. The exact working call or workflow.
4. The terminal observable.
5. Current access and durable state.
6. Artifact paths sufficient for independent reproduction.

Report the chain as one coherent impact story. Keep intermediate weaknesses as supporting edges rather than inflating the finding count.
