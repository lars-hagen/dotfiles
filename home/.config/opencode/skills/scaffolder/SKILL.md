---
name: scaffolder
description: >-
  Scaffold and extend Bun projects using focused recipes: tiny scripts, Citty
  CLIs, Vite React web apps, and full-stack Bun plus Vite apps. Includes the
  canonical terminal facade, opt-in tslog diagnostics, Clack 1.x workflows,
  Vite browser-console forwarding, stock shadcn components, and the Tiesen
  Orange theme. Use when
  starting a project, standardizing its developer experience, or adding one of
  these stacks to an existing project.
---

# Scaffolder

Choose one recipe, then load only its referenced file. Do not install the union of every scaffold.

## Select a scaffold

| Request | Read | Default stack |
| --- | --- | --- |
| One command or automation script | [references/cli.md](references/cli.md) | Bun `parseArgs`, stable plain output, opt-in diagnostics when needed |
| CLI with help, validation, or subcommands | [references/cli.md](references/cli.md) | Bun, Citty, one terminal facade, Clack 1.x workflows |
| Browser-only app or UI prototype | [references/web.md](references/web.md) | Bun, Vite, React, Tailwind, stock shadcn |
| Bun server plus browser app | Both recipe files | CLI logging plus web stack and browser-log forwarding |
| Unsure which shape fits | [references/selection-guide.md](references/selection-guide.md) | Start with the smallest shape that meets the current request |

For advanced Citty command composition, also read [references/citty.md](references/citty.md).

## Canonical assets

| Asset | Use |
| --- | --- |
| [assets/cli/terminal.ts](assets/cli/terminal.ts) | Single terminal-output facade with TTY, color, help, workflow, and prompt handling |
| [assets/cli/check-terminal-output.ts](assets/cli/check-terminal-output.ts) | Enforce that user-facing terminal writes stay in the facade |
| [assets/logging/logger.ts](assets/logging/logger.ts) | Opt-in tslog diagnostic timeline |
| [assets/web/vite-browser-logger.ts](assets/web/vite-browser-logger.ts) | Route Vite and forwarded browser logs through the timeline logger |
| [assets/web/tiesen-orange.css](assets/web/tiesen-orange.css) | Complete light and dark shadcn theme |

Copy assets into the project instead of rewriting them from memory. Inspect an existing target before replacing anything, and never overwrite a non-empty project or stylesheet without preserving required project-specific behavior.

## Shared defaults

1. Bun owns package installation and scripts.
2. Citty is the normal CLI parser. Use `node:util.parseArgs` only for a tiny command with no generated help or subcommands.
3. A terminal facade owns normal CLI output. Keep stdout useful for results, stderr for errors, and redirected output stable and free of ANSI.
4. `@clack/prompts` 1.x owns human workflows and interactive input. Prompt only for values missing from flags and always handle cancellation.
5. tslog is opt-in operational diagnostics, not the normal command UI. Create child loggers with a stable `name`, use stable event names, and pass structured context separately.
6. Browser code uses `console.warn` and `console.error` with a stable `[scope]` prefix. Vite forwards these into tslog during development.
7. Use stock shadcn components. Theme them through semantic CSS tokens rather than editing generated component files.
8. Add only dependencies and components used by the selected scaffold.
9. Keep failures visible. Log process, network, persistence, retry, and consequential branch boundaries with outcome and duration.

## Workflow

1. Inspect the target directory, package manifest, and existing conventions.
2. Select the smallest recipe that covers the request.
3. Refuse destructive replacement unless the user explicitly requested it.
4. Scaffold or extend the project using the recipe and canonical assets.
5. Run the recipe's focused checks, then its final `check` command once.
