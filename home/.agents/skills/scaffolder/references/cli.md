# Signal CLI scaffold

Read [signal.md](signal.md) first. It defines the output, interaction, and logging standard for both Bun and Python. Copy the selected assets; do not rebuild a terminal framework in each project.

## Choose the smallest shape

| Need | Use |
| --- | --- |
| One action with flags and aligned help | Bun `node:util.parseArgs` or Python `argparse` |
| Command trees or Citty already used by the project | Citty with the same output helpers; read [citty.md](citty.md) |
| Missing input needs text, secret, confirmation, or selection | Add only the relevant prompt library or standard-library prompt |

Help does not require Citty. Styling does not depend on the parser. Do not add a command router, custom parser, plugin system, or generic event-to-sentence mapper.

## Start as a script; grow when needed

Global `AGENTS.md` owns execution defaults. This recipe owns dependency declarations, entry points, packaging, and Signal output. A disposable script does not need every helper, a manifest, or a `src/` directory.

| Shape | Use it when | Run it with |
| --- | --- | --- |
| Standalone script | One action is still easy to develop and test in one file | `uv run cli.py` or `bun cli.ts` |
| Small project | Multiple modules need shared dependencies, project-wide tests/type checking, or an installable command | `uv run cli.py` or `bun cli.ts`, with project metadata and a lockfile |
| Installed local command | The user wants to invoke it from anywhere | `uv tool install -e .` or `bun link` |

Project packaging and command installation are separate decisions. A packaged tool can still be one source file. A milestone is a good review point, not a trigger for restructuring or global installation.

### Standalone dependencies

For Python, put needed dependencies in inline script metadata. For example:

```python
# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx==0.28.1"]
# ///
```

Run with `uv run cli.py`. `uv add --script cli.py 'httpx==0.28.1'` maintains the declaration. Inline metadata isolates the script from enclosing project dependencies; declare everything it needs there. A standard-library-only script needs no third-party dependency declaration.

For disposable snippets, use `uv run --no-project --with 'httpx==0.28.1' python -c 'import httpx; print(httpx.__version__)'`. Use `--no-project` only when the snippet should not use or modify the enclosing project's environment. Project checks use `uv run` in that project instead.

Bun has no equivalent dependency header. A standalone dependency can carry its version in the import:

```ts
import { z } from "zod@3.23.8";
```

Run with `bun cli.ts`. Normal auto-install applies when no `node_modules` exists in the working directory or its ancestors. Run independent scripts from their standalone directory; inside an existing project, use its declared dependencies. Do not delete `node_modules` to force script execution. These packages illustrate declaration syntax, not default scaffold dependencies. Prefer exact direct versions for reusable standalone scripts; add `uv lock --script cli.py` if locking transitive Python dependencies matters.

### Keep the next shape inexpensive

- For reusable scripts, put work behind Python `main(argv=None) -> int` or an exported Bun `main(argv)`. Parsing and output belong at that boundary; keep operational logic in ordinary functions. No base classes, service container, or command framework.
- Imports must not start requests, prompt, mutate state, or terminate the process. Python applies `SystemExit(main())` only under `if __name__ == "__main__"`; Bun applies `process.exitCode = await main(...)` only under `if (import.meta.main)`.
- Use a valid Python module filename, such as `cli.py`. Locate bundled resources relative to the module, not the caller's directory; user-supplied relative paths still follow the caller's directory. Do not hardcode development paths or patch import search paths.
- Keep invocation, exit codes, output, and logging stable when adding metadata. Extract a module only when a real responsibility needs separation. Preserve the existing tests rather than redesigning the tool.

### Add project metadata without rewriting the action

Python: move inline dependency declarations into `pyproject.toml` and remove the inline block so `uv run cli.py` uses the project environment. For a flat `cli.py`, this is enough to make it installable:

```toml
[build-system]
requires = ["setuptools"]
build-backend = "setuptools.build_meta"

[project]
name = "mytool"
version = "0.1.0"
requires-python = ">=3.11"
dependencies = []

[project.scripts]
mytool = "cli:main"

[tool.setuptools]
py-modules = ["cli"]
```

List actual runtime dependencies and sibling modules. With copied Signal helpers, `py-modules` becomes `["cli", "terminal", "logger"]`. Preserve an existing build backend instead of replacing it. `uv sync` creates the project environment and `uv.lock`; develop and test with `uv run`. When requested, `uv tool install -e .` exposes `mytool` in a separate tool environment, linked to the same source.

Bun: move versions from imports into `package.json`, changing imports such as `"zod@3.23.8"` to `"zod"`. Keep the source layout. A dependency-free flat entry needs:

```json
{
  "name": "mytool",
  "version": "0.1.0",
  "type": "module",
  "bin": { "mytool": "./cli.ts" }
}
```

Add actual dependencies, then run `bun install` to create `bun.lock`. Keep `#!/usr/bin/env bun` as the entry's first line. When requested, `chmod +x cli.ts && bun link` registers the package and exposes its command through Bun's global binary directory. Bare `bun link` is sufficient; `bun link <package>` is for linking a registered package into another project.

Both editable commands reflect source changes on the next invocation; neither is a compiled standalone binary. After dependency or command-metadata changes, refresh the installation: `uv tool install --reinstall -e .` for Python; `bun install` and, if bin mappings changed, `bun link` for Bun. Keep manifests and lockfiles with the project. Do not assume `uv tool install` consumes the project's `uv.lock`.

## Bun assets

Copy the needed assets as siblings. Keep one-off scripts flat. When a tool already has several independently testable workflows or external boundaries, put code under `src/` and group it by responsibilities that exist today; keep the executable entry thin. Add files or directories for real implementations, not proposed features:

- [terminal.ts](../assets/cli/terminal.ts): dependency-free output, aligned help, reports, tables, stream-specific colors.
- [logger.ts](../assets/cli/logger.ts): visible lifecycle messages, verbose diagnostics, optional rotating JSONL file.
- [parseargs.ts](../assets/cli/parseargs.ts): executable one-command baseline; copy as `cli.ts` or `src/cli.ts` to match the chosen layout, then replace the path-inspection action with the requested command.
- [signal.test.ts](../assets/cli/signal.test.ts): helper contract tests; adjust its entry import from `./parseargs.ts` to the copied entry. Add tests for the real action.

The core needs no runtime dependencies. Install TypeScript and matching Bun types only when the project uses type checking. Citty and Clack remain optional existing recipe choices; the verified integration baseline is Citty 0.2.2 and Clack 1.8.0. Check authoritative registries when adding them to a new project.

```ts
const terminal = createTerminal();
const log = createLogger({ terminal, verbose: values.verbose, logFile: values["log-file"] });
try {
  log.info("sync_started", { file_count: 107 }, "Syncing 107 files from remote");
  log.debug("remote_selected", { host: "storage.example.com" });
} finally {
  log.close();
}
```

The helpers accept injected streams for tests. `formatHelp`, `formatReport`, and `formatTable` are pure. Help uses structured sections, not regex changes to a parser's rendered string. Tones are explicit; the helper does not guess that a word like `ready` means success.

For a CLI with subcommands, use `tool [OPTIONS] <COMMAND>` as the top-level usage and list available commands in `COMMANDS`. When extending help, add a dedicated `EXAMPLES` section using command strings as labels and concise outcome descriptions as values. Follow [Signal's command help and examples](signal.md#command-help-and-examples), including its mandatory no-space rule wherever usage alternatives are needed. The helper stacks long labels and their descriptions on narrow terminals; preserve that readable command-then-explanation grouping when adapting the renderer for examples.

`result`, `report`, `table`, `help`, and `json` use stdout. `status`, `warning`, `error`, and logger methods use stderr. Keep routine terminal writes in the helper; the logger uses it too. Use the prompt library's own stream handling for input. No regex output linter is needed.

## Python assets

Copy these siblings next to the entry script:

- [terminal.py](../assets/cli/terminal.py) and [logger.py](../assets/cli/logger.py): the same output and diagnostic contracts, using only the standard library.
- [argparse_cli.py](../assets/cli/argparse_cli.py): executable native-parser baseline with help, JSON, verbose, file capture, and retained failures. Replace the path-inspection action with the requested command.
- [test_signal.py](../assets/cli/test_signal.py) and [test_argparse_cli.py](../assets/cli/test_argparse_cli.py): helper and entry-point contracts. Adjust imports when renaming the entry script and add tests for the real action.

`argparse` keeps its existing invalid-flag/exit behavior. The entry script disables automatic help, adds an explicit help flag, and derives Signal help rows from its local flag definitions. Positionals are optional at the parsing layer so help is reachable; the entry point validates action inputs before work. Do not replace `argparse` with a custom parser.

Both native-parser baselines show help on bare invocation, print clean JSON when requested, and save error plus stack detail to an enabled file even without verbose. Their entry functions return a status code; executable boundaries apply it. Keep an explicit version flag when distributing a versioned tool; print only its package version. Add other flags only when the command implements them.

## Prompts and progress

Flags come first. Prompt only for missing values, and call `terminal.requireInteractive()` / `terminal.require_interactive()` before input. Non-interactive use fails with the missing flag named. Help and JSON must not enter raw mode.

For Bun, use Clack directly for text, password, confirm, or select. Send prompts to stderr, handle `isCancel`, and catch cancellation in the entry point with exit 130. Do not require Clack intros, outros, or ornamental workflow rails. Do not write raw key-handling code.

```ts
terminal.requireInteractive();
const { password, isCancel } = await import("@clack/prompts");
const token = await password({
  message: "API token", input: process.stdin, output: process.stderr, withGuide: false,
  validate: value => value?.trim() ? undefined : "A token is required.",
});
if (isCancel(token)) { terminal.status("Cancelled. No changes made."); return 130; }
```

For Python, `getpass.getpass` covers secrets. A basic prompt can write through `terminal.status` and read from stdin without an stdout prompt. Use an established prompt library only for real selection or navigation requirements, with approval before adding a dependency. Handle EOF and KeyboardInterrupt without a traceback or writes.

For both: validate a candidate before committing durable changes. Preserve unrelated entries; write config atomically. Cancellation must leave existing state intact. Progress is optional: use a library-managed spinner only while the matching output stream is a TTY, always stop it in `finally`, and keep final stage outcomes in scrollback. In pipes, print meaningful stage lines instead. Do not mix active animation and logger writes without the library's supported coordination.

## File diagnostics

`--log-file <path>` records all levels independently of `--verbose`. Records have timestamp, level, stable event, run id, scope, and flat context. Use concise scalar context, never raw request/response/config objects. Callers select safe fields; do not include credentials. Correlation ids stay in the file unless they help the user act.

The helpers append synchronously and rotate at 5 MiB by default, keeping one `.1` backup. A single record larger than the configured bound fails visibly. These are low-volume CLI sinks, not high-throughput server loggers. One writer owns each file. Concurrent jobs need separate paths. Existing file permissions are preserved; newly created files are private.

For long-running/background or expensive-to-reproduce commands, choose a predictable default file such as `~/.local/state/<command>/run.jsonl` and say where it is. Provide `--log-file` to override it. Do not create a file by default for trivial foreground actions. File setup must succeed before consequential work starts. File errors are real errors, not silently ignored. When reporting an operation failure, guard the diagnostic append so a file error does not replace the original failure; report both through `terminal.error` if necessary.

## Verification

Tests must cover the real entry point as well as the helpers:

- Bare help, explicit help, version if present, missing values, malformed flags, unknown commands, and exit codes.
- stdout contains only results in JSON and piped modes; statuses and errors use stderr.
- TTY, pipes, `NO_COLOR`, forced color, and separate stdout/stderr capabilities.
- Aligned help, narrow reports, Unicode text, and lossless plain tables.
- Visible normal stages, debug visibility under verbose, all levels saved to a file, append/rotation, file errors, and shared run ids.
- Prompt cancellation and no durable writes before validation.

Run the selected project's final gate once:

```bash
bun run typecheck && bun test && bun run build
```

For Python:

```bash
PYTHONDONTWRITEBYTECODE=1 uv run python -m unittest discover -v
```

Add only tools the project already uses or needs. A tiny script does not need a build system just to inherit Signal.
