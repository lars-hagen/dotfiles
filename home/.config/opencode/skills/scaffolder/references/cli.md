# Signal CLI scaffold

Read [signal.md](signal.md) first. It defines the output, interaction, and logging standard for both Bun and Python. Copy the selected assets; do not rebuild a terminal framework in each project.

## Choose the smallest shape

| Need | Use |
| --- | --- |
| One action with flags and aligned help | Bun `node:util.parseArgs` or Python `argparse` |
| Command trees or Citty already used by the project | Citty with the same output helpers; read [citty.md](citty.md) |
| Missing input needs text, secret, confirmation, or selection | Add only the relevant prompt library or standard-library prompt |

Help does not require Citty. Styling does not depend on the parser. Do not add a command router, custom parser, plugin system, or generic event-to-sentence mapper.

## Bun assets

Copy these siblings into `src/`:

- [terminal.ts](../assets/cli/terminal.ts): dependency-free output, aligned help, reports, tables, stream-specific colors.
- [logger.ts](../assets/cli/logger.ts): visible lifecycle messages, verbose diagnostics, optional rotating JSONL file.
- [parseargs.ts](../assets/cli/parseargs.ts): executable one-command baseline; copy as `src/cli.ts` and replace the path-inspection action with the requested command.
- [signal.test.ts](../assets/cli/signal.test.ts): helper contract tests; adjust its entry import from `./parseargs.ts` to `./cli.ts` when copying. Add tests for the real action.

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
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -v
```

Add only tools the project already uses or needs. A tiny script does not need a build system just to inherit Signal.
