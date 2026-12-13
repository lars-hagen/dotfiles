# Evidence and continuation model

Evidence exists to prove significant results and let another agent resume without rediscovery. Do not create an event stream, candidate ledger, or artifact for each attempt by default. Save only information that changes the next decision, records a material scope or authority change, or makes high-value impact reproducible.

## Continuation

Keep `STATE.md` to one screen: current objective and observable success condition, confirmed access or impact, a blocker if material, and one next action. Link to a finding or raw proof instead of copying it. Update after a material change or handoff; replace obsolete status and next actions, but retain independent historical proof. On resume, check the actual target state before repeating an interrupted mutation, exploit, or persistence step. Rediscover only what changed.

Do not maintain manual per-attempt events or an exhaustive candidate matrix. For a long-running, expensive, or one-shot action whose failure would be hard to diagnose, emit bounded operational events at critical stages if needed to make the next run decisive; that is runtime instrumentation, not a prose ledger. Preserve those logs only when they explain a material result.

## Artifact handling

For a significant finding or observation expensive to reproduce, save the exact command, request, or workflow and its required identity, target, configuration, and starting state. Keep the smallest direct proof of the result: the relevant response, state readback, tool activity, or callback. Save full raw bodies, traces, versions, timestamps, secrets, or hashes only when they are needed to establish causality, provenance, or reproducibility. Keep sensitive proof local with restricted permissions; do not copy it into summaries. Routine commands and failed attempts need no files. If the only evidence is incomplete, name the gap without inventing a result.

## Finding and report

In `findings/<id>.md`, write only the impact, required starting state, exact reproduction call or workflow, direct proof and evidence path, and any limitation or cleanup status that changes the claim. Reproduce independently before asserting impact. If an action could be harmful to replay, state the prerequisites and guard instead of making the report an auto-running exploit. Report critical and high-impact findings and lower-severity primitives that materially enable them; omit disconnected scanner leads and speculative severity.

At handoff or final report, give the current result, exact reproduction, decisive proof, material access and cleanup state, and the next action if work continues. When asked what remains untried, or when a gap changes a final claim, distinguish the relevant attempted, untested, and blocked paths; do not generate a coverage matrix by default. Write no filler or repeated history.
