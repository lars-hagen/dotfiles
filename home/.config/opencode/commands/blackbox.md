---
description: Bootstrap a black-box mission for <client-or-domain> [domain]
---

Arguments: $ARGUMENTS

Usage: `/blackbox <client-or-domain> [domain]`

Create the local mission guide in the current working folder. This invocation selects `default + shared platform` scope for the target identified in the arguments; it does not start target testing.

Read the mission bootstrap and scope legend in `../skills/offensive-blackbox/SKILL.md` and the guide template in `../skills/offensive-blackbox/AGENTS.template.md`. Resolve both paths relative to the directory containing this command file (`commands/`), not the engagement folder. Do not use `@` file expansion here; it resolves relative to the working folder.

Interpret the arguments as a domain alone (`example.com`), a client and domain (`"Example Client" example.com`), or a client alone (`"Example Client"`). A named domain bounds the default portion to that domain and its subdomains even when a client is also named; a client alone uses the template's client-owned-systems rule. Use the domain as the client label when no separate client is supplied. If the target or which name is the domain is unclear, ask before writing; do not invent domains or expand to unrelated provider systems.

In a new empty folder, create only `AGENTS.md` from the template. Fill `<CLIENT>`, `<TARGET_SET>`, and `<SCOPE_PRESET>` with the supplied client or target, the concrete target set defined by this preset, and `default + shared platform`. Preserve an existing `AGENTS.md` and its engagement details instead of overwriting it. Do not create state files, empty directories, or start probing the target. Report the created guide and resolved target set briefly.
