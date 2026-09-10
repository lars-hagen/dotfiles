---
name: consola
description: >-
  Consola v3.4.2. Elegant console wrapper for Bun scripts and CLIs.
  Covers log methods and levels, tags and scopes, reporters, consola/utils box
  colors align stripAnsi, prompt text confirm select multiselect with cancel
  strategies, pause resume, mockTypes, wrapConsole wrapStd, subpath builds
  consola basic core browser, zero runtime deps with vendored prompt chunk,
  bundle sizes. Corrects common agent misconceptions about logging and prompts.
---

# Consola (v3.4.2)

Consola is an elegant console wrapper. Use it for pretty CLI logs and prompts in Bun. This skill targets v3.4.2. It has zero runtime deps. Prompt code is vendored.

Sources: [README](https://github.com/unjs/consola/blob/main/README.md), [prompt example](https://github.com/unjs/consola/blob/main/examples/prompt.ts), [constants](https://github.com/unjs/consola/blob/main/src/constants.ts), [PR 332](https://github.com/unjs/consola/pull/332).

**Top rules.** Read these before anything else:

1. Install with `bun add consola`. Import logs from `consola`. Import helpers from `consola/utils`.
2. Default level is `3`. Set it with `createConsola({ level: 4 })` or `consola.level = 4` or `CONSOLA_LEVEL=4`. Browser and core builds ignore `CONSOLA_LEVEL`.
3. Use `withTag("scope")` for scoped logs. Tags chain with a colon. Prefer it over manual prefixes.
4. Guard every `prompt()` for non tty runs and tests. Always set `cancel` explicitly. Default cancel resolves with `default` or `initial`.
5. Do not add chalk, ora, inquirer, or enquirer. Consola covers colors, box, throttling, and basic text, confirm, select, and multiselect prompts. Do not install standalone `@clack/prompts` for `consola.prompt`; add it only when directly using its broader wizard API.
6. Pick the smallest build. Use `consola` for full CLIs. Use `consola/basic` for CI. Use `consola/browser` for browsers. Use `consola/core` for minimal code.
7. `pauseLogs()` is global. `mockTypes()` affects derived instances. Call `wrapConsole()` once and restore it after tests.
8. For multi-step operational CLIs, prefer a compact custom timeline reporter: dim 24-hour timestamp, fixed-width colored status, fixed-width bold tag, then the message. Use cyan `INFO`, green `OK`, magenta `START`, yellow `WARN`, and dim `DEBUG`. Keep JSON as a separate machine-readable mode.

## Decision Guide

| Goal | Approach |
| ---- | -------- |
| Pretty logs in a Bun CLI | `consola.info`, `consola.success`, `consola.warn`, `consola.error`. See API index below. |
| Scoped logs per module | `consola.withTag("api")`. See [references/reporters-utils.md](references/reporters-utils.md). |
| Boxed message | `consola.box("hello")` or `box()` from `consola/utils`. |
| Colors, align, stripAnsi | Import from `consola/utils`. See [references/reporters-utils.md](references/reporters-utils.md). |
| Ask for text or confirm | `consola.prompt()` with `type: "text"` or `type: "confirm"`. See [references/prompt.md](references/prompt.md). |
| Ask for one or many options | `consola.prompt()` with `type: "select"` or `type: "multiselect"`. See [references/prompt.md](references/prompt.md). |
| Quiet a noisy script | Lower `consola.level`. Or use `pauseLogs()` and `resumeLogs()`. |
| Test log output | Call `wrapAll()` once, remock with `mockTypes()` before each test, and call `restoreAll()` after the suite. |
| Custom JSON output or exit on fatal | Add a custom reporter with `addReporter({ log })`. |
| Multi-step operational CLI | Use the recommended timeline reporter below. |
| Smallest bundle | Import from `consola/basic`, `consola/browser`, or `consola/core`. |
| Capture `console` or stdout | `wrapConsole()` and `wrapStd()`. Or `wrapAll()` for both. |

## API Index

Log methods. Each maps to a level. Full map is in `src/constants.ts`.

| Method | Level | Use |
| ------ | ----- | --- |
| `silent` | `-1` | No output |
| `fatal`, `error` | `0` | Errors. `fatal` has no auto exit. Add a reporter if you want exit. |
| `warn` | `1` | Warnings |
| `log` | `2` | Normal logs |
| `info`, `success`, `fail`, `ready`, `start`, `box` | `3` | Info and status. Default level shows these. |
| `debug` | `4` | Debug. Hidden by default. |
| `trace` | `5` | Trace. Hidden by default. |
| `verbose` | `Infinity` | Always shown unless silent |

Level control:

```ts
import { consola, createConsola } from "consola";

consola.level = 4;
const logger = createConsola({ level: 2 });
logger.info("hello");
```

Tags and defaults:

```ts
import { consola } from "consola";

const api = consola.withTag("api");
api.info("request started");
const req = api.withTag("req-1");
req.info("request done");
```

Raw logging. Use it for objects shaped like `{ message }` or `{ args }`:

```ts
import { consola } from "consola";

consola.log({ message: "hello" });
consola.log.raw({ message: "hello" });
```

## Essential Commands

| Task | Command |
| ---- | ------- |
| Add consola | `bun add consola@3.4.2` |
| Run a Bun script | `bun run.ts` |
| Run with prompt enabled | `bun run.ts --prompt` |
| Run tests | `bun test` |
| Check bundle files | `bun pm pack` |

Basic Bun example:

```ts
import { consola } from "consola";

consola.start("Building project");
consola.success("Project built");
consola.box("Done");
```

## Recommended Operational CLI Format

For deploys, restarts, migrations, and other multi-step commands, use one event per row:

```text
12:50:33  INFO   relay     selected us-qas-wg-201
12:50:33  OK     deploy    server config uploaded
12:50:33  START  restart   launched old_pid=4517
12:50:51  INFO   restart   pid=4604 8080=open 8082=open
12:50:51  OK     verify    service connected
12:50:51  WARN   verify    retry=1/3
12:50:51  DEBUG  debug     hidden at the default level
```

Implement this with a custom `ConsolaReporter`. Keep the timestamp dim, the uppercase status and event tag fixed-width, the event tag bold, and the message plain. Use cyan `INFO`, green `OK`, magenta `START`, red `FAIL` or `ERROR`, yellow `WARN`, and dim `DEBUG`. Preserve `--no-color`, send human output to one stream to retain ordering, and offer JSON separately when another program consumes the output. Built-in fancy output remains appropriate for small tools that do not need a timeline.

## Common Misconceptions

| Claim | Reality |
| ----- | ------- |
| "Consola needs setup" | **Incorrect.** The global `consola` works at once. Use `createConsola()` only for custom level, reporters, or defaults. |
| "Cancel returns null by default" | **Incorrect.** Default `cancel: "default"` resolves with `default` or `initial`. Set `cancel: "undefined"` or `cancel: "null"` if you want those. |
| "You must install clack" | **Incorrect.** Prompt code is vendored. Consola has zero runtime deps. `@clack/prompts` is a dev dep only. |
| "Level is a string" | **Incorrect.** Level is numeric. Default is `3`. Debug needs `4`. Trace needs `5`. Silent is `-999`. |
| "`withTag` replaces the tag" | **Incorrect.** It appends with a colon. `withTag("a").withTag("b")` logs tag `a:b`. Alias is `withScope`. |
| "`addReporter` replaces reporters" | **Incorrect.** `addReporter()` appends. `setReporters()` replaces. `removeReporter()` with no arg clears all. |
| "`wrapConsole` equals `wrapStd`" | **Incorrect.** `wrapConsole()` redirects `console.*`. `wrapStd()` redirects stdout and stderr writes. `wrapAll()` does both. |
| "Pause is per instance" | **Incorrect.** Pause is global. It queues logs for all instances until `resumeLogs()`. |
| "Browser build reads `CONSOLA_LEVEL`" | **Incorrect.** Browser and core builds ignore `CONSOLA_LEVEL`. Set `level` in code. |

## Known Quirks

1. **Cancel symbol.** `cancel: "symbol"` resolves with `Symbol.for("cancel")`. Clack uses its own cancel symbol inside. Compare with the consola symbol only. Simpler code should use `cancel: "undefined"` and check for `undefined`.
2. **Throttle.** Repeated logs in a 1000 ms window collapse after 5 repeats. Later output adds a repeated N times note. This is spam control, not lost logs.
3. **Pause queue.** `pauseLogs()` queues. `resumeLogs()` flushes in order. Do not use pause for silence. Use `level` for silence.
4. **Small builds.** Full `consola` has the fancy reporter and prompts. `consola/basic`, `consola/browser`, and `consola/core` drop weight. Core saves about 80 percent versus full.
5. **Dependencies.** Consola has zero runtime dependencies. Its basic prompt implementation is vendored.
6. **Bun tty.** `prompt()` needs a tty. Guard it behind `process.stdin.isTTY` or a `--prompt` flag. Default script runs must not prompt. See [references/prompt.md](references/prompt.md).
