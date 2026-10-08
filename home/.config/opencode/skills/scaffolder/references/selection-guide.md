# Scaffold selection guide

Choose based on behavior needed now, not expected future size.

| Need | Shape | Added runtime dependencies |
| --- | --- | --- |
| One action, flags, aligned help, reports, diagnostics | Bun `parseArgs` or Python `argparse` with Signal helpers | None |
| Command tree or an existing Citty project | Bun CLI with Signal output | Citty when used |
| Secret or basic text input | Interactive CLI | Bun: Clack when used; Python: standard library |
| Selection or navigation | Interactive CLI | Established prompt library, only when needed and approved |
| Browser interface | Web | Vite, React, Tailwind, rendered shadcn components |
| Browser interface backed by local APIs | Full stack | Web stack plus Bun server |

## Boundaries

- Help does not require Citty. Do not add a parser just to get consistent formatting.
- Do not add a prompt library when all inputs come from flags.
- No extra logger package is needed for the CLI baseline.
- Browser code uses native console methods. Do not bundle filesystem logging helpers into browser code.
- Do not add a Bun server to a static app or install unused shadcn components.
- Do not scaffold a TUI for a CLI that needs a report and a prompt.
- No installer, registry, plugin system, or shared cross-language runtime is needed to copy a few tested assets.

## Upgrade path

Extend the same local output helper when a concrete output pattern recurs. A web app becomes full stack when it needs secrets, durable state, server-side APIs, or background work. A CLI becomes a TUI only when persistent interactive navigation is a real requirement.
