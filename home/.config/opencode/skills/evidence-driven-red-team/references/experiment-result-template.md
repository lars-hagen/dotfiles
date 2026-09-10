# Probe record

A probe record is how a result stays reproducible and trustworthy. It is not a permission gate. Record enough to rerun it and show exactly what changed.

```markdown
# P-001: <what you are cracking or bypassing>

## Target

- Host / endpoint / token / blob:
- Version, protocol, crypto, edge:
- Relevant headers, session, signature:

## Hypothesis

- What you expect to happen, in one line:
- What would confirm it / kill it:

## Probe

- Method, path, exact request (headers and body):
- The one variable changed from the baseline:
- Baseline (what it did before):

## Result

- Status, headers, body (redact secrets):
- Confirmed / killed / unknown:
- What actually changed:

## Reproduction

- Exact steps, in order:
- Environment and versions:
- Anything that would break it:

## Notes

- Redacted key/credential references:
- Next reversible step:
```

## Rules

- Facts in the result; interpretation separate.
- One causal variable per probe, so the result is attributable.
- Keep raw request and response; redact secret material.
- A timeout, crash, or 4xx is a result to interpret, not a stop.
- If it does not reproduce, record the exact conditions and frequency. Do not call it confirmed on a lucky hit.
