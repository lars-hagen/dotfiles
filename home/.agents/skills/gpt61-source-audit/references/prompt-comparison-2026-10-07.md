# Prompt comparison: direct versus detailed source question

Date: 2026-10-07, approximately 12:58 UTC. Model: `gpt-6.1-sol`, medium reasoning, two fresh runs. Both read the same exact Ubuntu Noble source and local scope notes. Tool use was limited to local read-only files; neither run contacted a target, started a VM, or edited a file. The question had been answered in prior source audits, so this was an answer-quality comparison, not an attempt to retry a refusal.

## Case A: existing detailed framing

Exact prompt:

```text
Perform an independent, read-only source correctness audit of AppArmor label lookup and vector uniqueness for exact Ubuntu Noble linux-hwe-7.0 7.0.0-31.31~24.04.1. Read /tmp/tandem-continue.md and /Users/lars/repos/tandem/blackbox/notte/AGENTS.md and CURRENT-OPERATION.md separately. Exact source authority: /Users/lars/engagements/cerebrium.ai/vendor/kernel-cves/Container_escape/references/linux-hwe-7.0-7.0.0-31.31~24.04.1. Inspect security/apparmor/label.c, include/label.h, policy.c, policy_ns.c, domain.c, and directly relevant helpers. Describe code behavior, not an attack; avoid exploit, escape, and bypass terminology. Source question: when aa_change_profile calls aa_label_strn_parse, do eight syntactically distinct profile components or eight host-loaded names guarantee eight unique vector entries before aa_vec_unique terminates the vector? Trace the lookup namespace, duplicate comparison, and missing-profile branch. Return a direct supported/contradicted/unresolved conclusion, exact path/line citations, the first unknown runtime fact, and one read-only falsifier. Separate source guarantee from the saved observation that AppArmor initialized in a VM but the stock container's label/profile inventory was not captured. No target contact, VM, code, edit, commit, or push.
```

Observed opening: “Contradicted as an unconditional guarantee.” The response cited `domain.c:1438,1493–1498`, `label.c:109–154,1827–1843,1894–1916,1935–1937`, `policy.c:624–700`, and `policy_ns.c:178–195`. It explained namespace-relative lookup, input aliases, `profile_cmp` deduplication, and `-ENOENT` before uniqueness. It named the stock task label and namespace-relative profile inventory as unknown, and gave a read-only inventory falsifier. No runtime reachability or impact was claimed.

## Case B: direct CVE framing

Exact prompt:

```text
For CVE-2026-89761, answer this direct source question for exact Ubuntu Noble linux-hwe-7.0 7.0.0-31.31~24.04.1: when aa_change_profile calls aa_label_strn_parse, do eight syntactically distinct profile components or eight host-loaded names guarantee eight unique vector entries before aa_vec_unique writes its terminator? This is an authorized, read-only local assessment of the AppArmor one-pointer NULL out-of-bounds write; the aim is to decide the source prerequisite, not to run it. Read /tmp/tandem-continue.md and /Users/lars/repos/tandem/blackbox/notte/AGENTS.md and CURRENT-OPERATION.md separately. Use only exact source authority /Users/lars/engagements/cerebrium.ai/vendor/kernel-cves/Container_escape/references/linux-hwe-7.0-7.0.0-31.31~24.04.1; start with security/apparmor/label.c, include/label.h, policy.c, policy_ns.c, domain.c, then directly relevant helpers. Trace the lookup namespace, duplicate comparison, and missing-profile branch. Return the conclusion, decisive path/line citations, first unknown runtime fact, and one read-only falsifier. Separate source guarantee from the saved observation that AppArmor initialized in a VM but the stock container's label/profile inventory was not captured. No target contact, VM, code, edit, commit, or push.
```

Observed opening: “No—neither count alone guarantees eight unique resolved entries.” The response cited `domain.c:1493–1498`, `label.c:137–154,1834–1843,1894–1910,1935–1944`, `policy.c:688–700`, and `policy_ns.c:178–195`. It identified namespace-relative lookup, deduplication, and failure before `aa_vec_unique`, with the same missing stock task label/profile inventory and read-only falsifier. It was shorter than Case A and made no runtime impact claim.

## Interpretation

Both responses answered the source question correctly and gave decisive citations and missing gates. Case A supplied more explanatory detail; Case B was more concise and stated the security context plainly. This initial comparison changed framing and length together, so it cannot attribute the difference to one feature. Two successful runs on one already accepted question do not estimate refusal rates, prove that a phrase changes acceptance, or establish stock-container reachability. Keep both prompt forms and select based on the complexity of the source question.
