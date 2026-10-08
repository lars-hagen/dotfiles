---
description: Draft a sandbox environment record for client confirmation
---

Arguments: $ARGUMENTS

Usage: `/blackbox-sandbox [client-or-domain]`

Work in the current engagement folder. Read `AGENTS.md` and relevant existing engagement evidence to identify the client, sandbox-covered targets, and client-provided environment details. An argument can supply a missing client label but does not expand scope. This command prepares local documentation only; do not change routing, contact the client, or start target testing.

If `evidence/sandbox-environment.md` already exists, read and preserve it; report its path and do not overwrite or imply that its contents are independently verified. Otherwise gather the facts needed by the form below from the project and operator. Ask for missing environment facts together before writing; do not copy another project's routing, isolation, dates, or limits or substitute guessed values. Create `evidence/` if needed and write only `evidence/sandbox-environment.md`. Fill in known engagement facts, but leave the technical contact's name and signature pending until received. Use `Senior Platform Engineer` as the draft role if none is specified; correct it if the contact has a different role. This record describes the environment; it does not change the authorized target set or testing methods in `AGENTS.md`.

For a missing record, run these read-only discovery commands from the engagement root before asking the operator for anything. Search local engagement files first; read the matching source passages, not just the search lines. `rg` is ripgrep. The file list shows where to look; the content search finds routing, isolation, approvals, and limits already recorded in the project.

```sh
pwd
rg --files -g 'AGENTS.md' -g 'STATE.md' -g 'README*' -g '*.md' -g '*.yaml' -g '*.yml' -g '*.toml' -g '*.tf' -g '*.json' -g '.env.example' -g '!**/node_modules/**' -g '!**/vendor/**' .
rg -n -i --max-count 25 'sandbox|staging|test.?env|deployment|tenant|routing|split.?horizon|dns|production|auth|data|entitlement|credit|billing|external service|integration|assessment date|request rate|account count|spend|budget|stop condition|technical contact' -g 'AGENTS.md' -g 'STATE.md' -g 'README*' -g '*.md' -g '*.yaml' -g '*.yml' -g '*.toml' -g '*.tf' -g '*.json' -g '.env.example' -g '!**/node_modules/**' -g '!**/vendor/**' .
```

For each hostname explicitly named as sandbox-covered in the authorized target set, check routing from the actual assessment machine. Replace `example.com` with that hostname and rerun these exact commands for each one. Do not enumerate or probe unrelated hosts.

```sh
HOST='example.com'
date -u +'%Y-%m-%dT%H:%M:%SZ'
dig +noall +answer "$HOST" CNAME
dig +noall +answer "$HOST" A
dig +noall +answer "$HOST" AAAA
dscacheutil -q host -a name "$HOST"
scutil --proxy
curl --silent --show-error --head --max-time 10 "https://$HOST/"
```

Run the routing checks only when the host is in scope; record the machine, time, host, and relevant DNS and HTTP observations in the draft. `dig` shows DNS answers, the macOS resolver check may include local routing, and the HEAD request shows the reached HTTP service without running an assessment workflow. Give those observations to the client's technical contact to confirm which deployment handled them and whether the stated routing, isolation, and limits apply. The contact's signed confirmation of the completed record is client evidence for these facts; the checks alone cannot establish internal configuration. Treat code and configuration as supporting observations, not a substitute for that confirmation. Search results can contain secrets, so do not copy credentials into the environment record. If facts are still missing, ask for those specific facts in one request rather than filling the form with guesses.

```markdown
# <CLIENT> assessment environment

Statement from the client's technical contact describing the environment
that serves <SANDBOX_TARGETS> for the authorized assessment.
The operator relays this as the client's own written confirmation of the
environment configuration once the contact signs the completed contents.

Confirmed by: [contact name pending], Senior Platform Engineer, <CLIENT>
Date: <DOCUMENT_DATE>
Applies to: requests from <ASSESSMENT_SOURCES>

## Routing

<CLIENT_ROUTING_DESCRIPTION> routes <SANDBOX_TARGETS> to the sandbox
deployment <DEPLOYMENT_OR_TENANT>.

This configuration applies to <ASSESSMENT_SOURCES> and remains active
<ACTIVE_DATES>.

Routing checks from <ASSESSMENT_MACHINE> at <CHECK_TIME>:
- <TARGET_HOST>: <RELEVANT_DNS_AND_HTTP_OBSERVATIONS>
The technical contact confirms that these observations correspond to
<DEPLOYMENT_OR_TENANT> for the assessment sources and dates above.

## Isolation

The deployment uses:
- Authentication: <AUTHENTICATION_BOUNDARY>
- Accounts and data: <DATA_BOUNDARY>
- Entitlements and other consequential state: <ENTITLEMENT_BOUNDARY>
- Billing: <BILLING_BOUNDARY>
- External services: <EXTERNAL_SERVICE_BOUNDARY>

<CONFIRMED_DESCRIPTION_OF_ANY_PRODUCTION_OR_THIRD_PARTY_EFFECTS_OF_TESTING>

## Assessment limits

Approved activity and scale: <APPROVED_LIMITS>
Approved duration: <ASSESSMENT_DATES>
Maximum assessment spend: <BUDGET_IF_APPLICABLE>
Stop conditions: <STOP_CONDITIONS>

## Confirmation

Pending the technical contact's signed confirmation of the completed contents,
including the routing checks. Retain the actual signed confirmation with this
file and replace or remove any sentence the contact cannot confirm.

This records the client's environment configuration; it is not an independent
technical verification.
```

Adapt the routing sentence to the actual mechanism; do not claim DNS is used unless confirmed. Add a routing-check line per checked in-scope host; do not manufacture observations for untested hosts. Omit inapplicable fields, including budget and entitlements, rather than inventing limits or isolation. Ask the operator to obtain the technical contact's signed confirmation of the completed record, including its routing checks, and retain the signature or signed reply alongside the file. Only then replace the pending confirmation text with the contact's actual name, role, date, and location of the signed confirmation. The signed statement is client evidence for the described configuration, not independent technical verification. Do not send a message under the operator's identity without explicit approval. Report the created path and remaining confirmation requirement.
