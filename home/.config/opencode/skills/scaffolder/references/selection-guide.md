# Scaffold selection guide

Choose based on behavior, not expected future size.

| Need now | Shape | Dependencies |
| --- | --- | --- |
| A few flags and one action | Bun script | None, or `tslog` for operational work |
| Generated help or argument validation | Bun CLI | `citty`, `tslog` |
| Subcommands | Bun CLI | `citty`, `tslog` |
| Text, confirm, select, or multiselect input | Interactive Bun CLI | `citty`, `tslog`, `@clack/prompts` 1.x |
| Browser interface | Web | Vite, React, Tailwind, required shadcn packages |
| Browser interface backed by local APIs | Full stack | Web stack plus Bun server and `tslog` |

## Boundaries

- Do not add Citty to a one-command script solely for consistency.
- Do not add Clack when every input can be expressed as a flag.
- Do not add tslog to browser bundles. Browser code logs to `console`; Vite can forward development warnings and errors to the server logger.
- Do not add a Bun server to a static browser app.
- Do not install every shadcn component. Add only those rendered by the requested interface.
- Lazy Citty subcommands defer module evaluation but do not reduce a `bun build --compile` binary.

## Upgrade path

A script becomes a Citty CLI when it needs generated help, validation, or subcommands. A web app becomes full stack when it needs secrets, durable state, server-side APIs, or background work. Make that boundary explicit rather than hiding server behavior in Vite plugins.
