# Bun CLI scaffold

Build polished CLIs as two surfaces over the same command logic:

- Human terminal: concise Citty help, borderless reports, and Clack workflows.
- Redirected or automated use: stable plain text or explicit JSON, no ANSI, spinners, ornaments, or terminal-only whitespace.

Use Bun for runtime and package management. Use Citty for command structure. Use Clack for interactive workflows. Keep tslog as opt-in diagnostics, separate from normal command output.

## Verified versions

Latest stable versions checked against the Bun GitHub release and npm registry on 2026-09-13:

| Package | Version |
| --- | --- |
| Bun | `1.4.2` |
| Citty | `0.2.2` |
| `@clack/prompts` | `1.8.0` |
| picocolors | `1.1.1` |
| tslog | `5.2.0` |
| string-width | `8.2.2` |
| TypeScript | `7.0.2` |
| `@types/bun` | `1.4.2` |
| `@types/node` | `22.20.2` |

Before creating a new scaffold, refresh this table and every install command from the authoritative registries. Do not silently use an older major because this document once named it.

## Reference quality

The target shape comes from the `frldr` client: one terminal facade, customized Citty help, Clack setup and sync flows, borderless status and table reports, deterministic non-TTY output, width-aware tables, explicit exit behavior, debug-only structured logs, and tests for terminal behavior.

Copy the approach, not Freeloader-specific names, fields, or business rules.

## Choose the parser

| Need | Parser |
| --- | --- |
| One action, a few flags, no generated help | `parseArgs` from `node:util` |
| Help, validation, aliases, versioning, or subcommands | Citty |

Citty 0.2.2 has `string`, `boolean`, `enum`, and `positional` argument types. It has no `number` type; parse numbers explicitly. Put `run` only on leaf commands. Positionals are required by default, named arguments are optional by default, and `cleanup` runs even when `run` throws.

## Install

Install only what the command uses:

```bash
bun add citty@0.2.2 @clack/prompts@1.8.0 picocolors@1.1.1
bun add tslog@5.2.0        # only when operational diagnostics matter
bun add string-width@8.2.2 # only for Unicode-aware tables
bun add -d typescript@7.0.2 @types/bun@1.4.2 @types/node@22.20.2
```

For a full CLI, copy:

- [../assets/cli/terminal.ts](../assets/cli/terminal.ts) to `src/terminal.ts`.
- [../assets/cli/check-terminal-output.ts](../assets/cli/check-terminal-output.ts) to `scripts/check-terminal-output.ts`.
- [../assets/logging/logger.ts](../assets/logging/logger.ts) to `src/logger.ts` when diagnostics matter. Rename `CLI_DEBUG` to a command-specific variable such as `MYTOOL_DEBUG`.

## Architecture

Keep responsibilities direct:

1. Command functions return typed results and throw typed errors. They do not print.
2. Formatters turn results into plain strings. Keep them pure so exact output and width behavior are easy to test.
3. `src/terminal.ts` is the only module that imports Clack, constructs ANSI, or writes stdout and stderr.
4. Citty handlers choose JSON, human, or plain rendering and set the exit status.
5. The entry runner owns help, version, unknown-command, and parser-error behavior.
6. tslog emits diagnostic events only when the command-specific debug environment variable is enabled.

Do not scatter `console.log`, Clack imports, ANSI escapes, or stream writes through command files. The boundary keeps appearance, piping, testing, and later redesign cheap.

## Terminal modes

Treat layout and prompting as separate decisions:

- Human layout follows stdout. A stdout TTY gets Clack and styled reports. `FORCE_COLOR=1` or `CLICOLOR_FORCE=1` may force it for snapshots. `NO_COLOR` disables color while retaining human layout.
- Prompting requires both stdin and stdout to be TTYs. Never prompt because stdout alone is a TTY.
- Non-TTY mode emits stable text with no ANSI or ornamental symbols. Prefer tab-separated rows for lossless tables and `key: value` lines for workflow summaries.
- Errors always go to stderr as `<command>: <message>` and exit 1.
- Cancellation is distinct from failure. End the flow cleanly and use exit 1 unless the product specifically uses 130.

Never infer machine readability from color being disabled. A TTY with `NO_COLOR` still wants the human layout.

## Human appearance

Keep output quiet and borderless:

- Bare invocation and `--help` show the root help and exit 0.
- `--version` prints the package version only.
- Help starts with the description, then `USAGE`, `COMMANDS`, and `OPTIONS`. Left-align labels, render value hints as `<value>`, and color command syntax cyan.
- Read-only commands use bold section headings, aligned label/value rows, dim metadata and paths, cyan identifiers, green healthy states, yellow degraded states, and red invalid states.
- Multi-step or mutating commands use one Clack intro, one spinner, concise success or warning lines, and one outro.
- Do not add boxes, banners, gradients, redundant titles, timestamps, or a success line for every internal operation.
- Backtick-marked command hints may render cyan in the terminal but remain plain when redirected.

Use compact wording that says what changed. For example: `Catalog updated · rev-abc-123 · 12 models`, not `The operation to update the catalog has completed successfully`.

## Help and dispatch

For a full CLI, use `renderUsage` and `runCommand` rather than accepting Citty's default process behavior blindly. The local runner should:

1. Render root help for empty argv and explicit help for root or a known subcommand.
2. Print only the package version for `--version` and `-v`.
3. Reject an unknown command with one error plus `Run "<command> --help" for usage.` on stderr.
4. Catch Citty parser errors, strip third-party ANSI, print the help hint, and return 1.
5. Return an exit code. Apply it to `process.exitCode` only in the real entry point.
6. Clear and restore status around programmatic dispatch so repeated calls in tests do not leak a previous failure.

Read [citty.md](citty.md) for command composition, then follow the runner in the reference implementation when exact dispatch control is needed.

## Interactive workflows

Flags come first. Prompt only for a required value still missing. Use hidden input for secrets and synchronous local validation inside the prompt.

Network validation belongs after the prompt under a visible spinner. If a remotely rejected credential is retryable, fail that spinner with a fixed message and reopen the prompt. Do not echo the submitted value. Cancellation must stop before writes.

For credentials or consequential setup, split the operation into two phases:

1. Build a candidate in memory and validate it, including required network checks.
2. Commit durable state only after validation succeeds.

Carry the validated result into commit instead of repeating the request. Preserve unrelated config entries, make reruns idempotent, and use atomic writes where partial files would break the tool.

Never use raw terminal primitives for arrow-key or hidden prompts. Clack owns raw mode, Unicode width, cancellation, signals, and cleanup.

## Reports and tables

Keep report models typed and secret-free. Retain absolute paths internally, but show home-relative paths such as `~/.config/tool/config.json` to humans.

For terminal tables:

- Read `process.stdout.columns`, then `COLUMNS`, then use 80.
- Clamp unreasonable widths, normally to 48 through 120.
- Measure Unicode with `string-width`.
- Assign drop priority to optional columns. Drop low-priority columns before truncating identifiers.
- Truncate only when nothing lower-priority remains, using one ellipsis.
- Keep the non-TTY form lossless. Raw numbers and tab-separated columns are a good default.
- Add `--json` when consumers need stable structured data.

## Diagnostics

Normal CLI output is not a log stream. Keep tslog silent unless `<COMMAND>_DEBUG=1` is enabled.

When enabled, use one child logger per stable subsystem and stable snake-case event names:

```ts
const log = childLogger("catalog");
log.info("catalog_refresh_start", { request_id: requestId });
log.info("catalog_refresh_ok", { request_id: requestId, duration_ms: durationMs, model_count: count });
log.error("catalog_refresh_error", { request_id: requestId, duration_ms: durationMs, error: String(error) });
```

Log process, network, persistence, retry, and consequential branch boundaries. Include duration and a correlation id when a flow crosses boundaries. Do not dump raw request, response, config, or state objects. Never include secrets in terminal output, JSON results, errors, or logs.

## Package and scripts

Read the version from the package manifest so help, `--version`, and the published package cannot drift. A publishable Bun CLI normally has a shebang and an executable built entry:

```json
{
  "type": "module",
  "bin": { "mytool": "dist/cli.js" },
  "files": ["dist", "README.md"],
  "scripts": {
    "dev": "bun --watch src/cli.ts",
    "build": "bun build src/cli.ts --outdir dist --target bun --format esm && chmod 755 dist/cli.js",
    "typecheck": "tsc --noEmit",
    "test": "bun test",
    "check": "bun run typecheck && bun scripts/check-terminal-output.ts && bun test",
    "prepublishOnly": "bun run check && bun run build"
  }
}
```

Compile to a standalone executable only when requested:

```bash
bun build --compile ./src/cli.ts --outfile mytool
```

## Verification contract

Test behavior, not only command logic:

- Bare help, root help, subcommand help, and version.
- Unknown command, parser failure, stderr routing, and exit 1.
- No stale `process.exitCode` across repeated programmatic calls.
- TTY, non-TTY, `NO_COLOR`, and forced-color style decisions.
- Prompt cancellation, empty secret input, remote rejection retry, and no writes before validation.
- Human reports contain no secrets and stay within configured widths.
- Plain tables are lossless, ASCII when the data permits it, and contain no ANSI.
- Low-priority table columns drop before identifiers truncate.
- Terminal-output lint passes, proving all writes stay in the facade.

Run the full gate once after implementation:

```bash
bun run check && bun run build
```
