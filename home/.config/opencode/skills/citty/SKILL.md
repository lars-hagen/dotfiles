---
name: citty
description: >-
  Citty v0.2.2. Click-like CLI builder for Bun: defineCommand, runMain,
  runCommand, meta plus args plus subCommands, arg types
  (string, boolean, enum, positional), required and default values,
  setup and run and cleanup hooks, nested and lazy subcommands, auto
  usage and help output. Pairing with consola, picocolors, and
  @clack/prompts for interactive CLIs. When to prefer citty over
  node:util parseArgs, cac, commander, or stricli. Bun compiled binary
  notes. All examples run under Bun.
---

# Citty (v0.2.2)

Citty is a zero dependency CLI builder on top of `node:util` parseArgs.
You declare a command object and citty parses args, validates them,
and prints usage and help for free. Same job as Click in Python.

## Top rules

1. There is no `number` arg type. Valid types are `string`, `boolean`, `enum`, and `positional`. Parse numbers yourself with `Number(args.port)`.
2. Put `run` only on leaf commands. A parent with `subCommands` still runs its own `run` after dispatching to the subcommand.
3. `run` and `default` conflict on the same command. Pick one.
4. Every command traversed by `runCommand` runs its own plugins, `setup`, and `cleanup`. On dispatch, parent setup runs before leaf setup; leaf cleanup finishes before the parent `run` and cleanup. `cleanup` still runs when `run` throws.
5. `--help` and `--version` are automatic. Defining `help` removes both `--help` and `-h`; defining `h` removes only `-h`. The same rule applies to `version` and `v`.
6. Positionals are required by default. Mark optional ones with `required: false` or a `default`.
7. Lazy subcommands defer module evaluation, not binary size. `bun build --compile` still bundles every subcommand.
8. Every code example below runs under Bun as written. Optional UI deps need one `bun add` first.

## Decision Guide

| Goal | Approach |
| ---- | -------- |
| Flags and positionals, no subcommands, no help page | `parseArgs` from `node:util` (no dependency) |
| Auto `--help`, subcommands, arg validation | citty (`bun add citty`) |
| Smallest possible CLI in one file | cac |
| Familiar API the team already knows | commander |
| Strict types with static analysis | stricli |
| Logs, prompts, spinners in a citty CLI | consola, see [references/interactive.md](references/interactive.md) |
| Colors in a citty CLI | picocolors, see [references/interactive.md](references/interactive.md) |
| Text, confirm, select, or multiselect prompt | `consola.prompt`; do not install standalone Clack. See [references/interactive.md](references/interactive.md). |
| Broader multi step wizard inside a command | Use `@clack/prompts` directly. See [references/interactive.md](references/interactive.md). |
| Ship the citty CLI as one file | `bun build --compile`, see [references/interactive.md](references/interactive.md) |
| Full command patterns (nested, lazy, hooks, plugins) | See [references/commands.md](references/commands.md) |

## API index

| Function | One line |
| -------- | -------- |
| `defineCommand(def)` | Type helper that defines one command |
| `runMain(cmd, opts?)` | Run with `process.argv`, auto help, version, and error exit codes |
| `createMain(cmd)` | Wrap a command so calling it runs `runMain` |
| `runCommand(cmd, opts)` | Parse `rawArgs` and run, returns `{ result }` from a direct `run` |
| `parseArgs(rawArgs, argsDef)` | Parse and validate args, apply defaults, no command needed |
| `renderUsage(cmd, parent?)` | Usage text as a string |
| `showUsage(cmd, parent?)` | Print usage to console |
| `defineCittyPlugin(def)` | Type helper that defines a reusable setup and cleanup pair |

`runMain` accepts `{ rawArgs, showUsage }`. `runCommand` accepts `{ rawArgs, data, showUsage }`. `data` passes through on the context object.

## Minimal CLI

```ts
import { defineCommand, runMain } from "citty";

const main = defineCommand({
  meta: { name: "notes", version: "0.1.0", description: "Demo notes CLI" },
  args: {
    topic: { type: "positional", description: "Topic to research", required: true },
    depth: {
      type: "enum",
      description: "How deep to go",
      options: ["shallow", "deep"],
      default: "shallow",
    },
    json: { type: "boolean", description: "Print JSON output" },
  },
  run({ args }) {
    const brief = { topic: args.topic, depth: args.depth };
    console.log(args.json ? JSON.stringify(brief) : `${args.topic} (${args.depth})`);
  },
});

runMain(main);
```

```bash
bun notes.ts --help
bun notes.ts ai --depth deep
bun notes.ts ai --json
```

`--help` prints USAGE, ARGUMENTS, and OPTIONS sections. An enum renders as `--depth=<shallow|deep>` with its default shown.

## Subcommands

```ts
import { defineCommand, runMain } from "citty";

const research = defineCommand({
  meta: { name: "research", description: "Research a topic and print a brief" },
  args: {
    topic: { type: "positional", description: "Topic to research", required: true },
  },
  run({ args }) {
    console.log(`researching ${args.topic}`);
  },
});

const main = defineCommand({
  meta: { name: "notes", version: "0.1.0", description: "Demo notes CLI" },
  subCommands: {
    research: () => research,
    draft: () => defineCommand({
      meta: { name: "draft", description: "Draft a note" },
      run() {
        console.log("drafting");
      },
    }),
  },
});

runMain(main);
```

```bash
bun notes.ts --help
bun notes.ts research --help
bun notes.ts research ai
```

The parent help lists a COMMANDS section plus a `Use notes <command> --help` hint. `meta.alias` adds alternate names, `meta.hidden: true` hides a command from help. `meta`, `args`, and `subCommands` each accept a plain value, a Promise, or a function, so `() => import()` loads a subcommand only when used.

## Hooks

```ts
import { defineCommand } from "citty";

const cmd = defineCommand({
  meta: { name: "research", description: "Research a topic" },
  setup({ args }) {
    console.log("setup once before run");
  },
  async run({ args }) {
    console.log("work goes here");
  },
  cleanup({ args }) {
    console.log("always runs, even on failure");
  },
});
```

Plugin hooks run around the command hooks: plugin `setup` first in order, plugin `cleanup` last in reverse. See [references/commands.md](references/commands.md).

## Essential Commands

| Task | Command |
| ---- | ------- |
| Add citty | `bun add citty` |
| Run with help | `bun cli.ts --help` |
| Help for one subcommand | `bun cli.ts research --help` |
| Print version | `bun cli.ts --version` |
| Add logging and basic prompts | `bun add consola` |
| Add colors | `bun add picocolors` |
| Add broader wizard prompts | `bun add @clack/prompts` |
| Ship one binary | `bun build --compile ./cli.ts --outfile notes` |

## Common Misconceptions

| Claim | Reality |
| ----- | ------- |
| "`type: \"number\"` parses a port flag" | **Incorrect.** Citty 0.2.2 has no number type. Use `type: "string"` and convert with `Number()`. |
| "Parent `run` is skipped when a subcommand matches" | **Incorrect.** Verified: parent `run` executes after the subcommand. Keep `run` on leaves only. |
| "Lazy `() => import()` shrinks the compiled binary" | **Incorrect.** It defers module evaluation at runtime. `bun build --compile` still bundles all subcommands. |
| "Only the leaf command's hooks run" | **Incorrect.** Every traversed command runs its own plugins, `setup`, and `cleanup`; the parent then runs its own `run`. Keep behavior-bearing `run` on leaves. |
| "`cleanup` is skipped when `run` throws" | **Incorrect.** `cleanup` always runs. Its own errors are collected and rethrown after. |
| "`--help` always works" | **Incomplete.** Defining `help` disables `--help` and `-h`; defining `h` disables only `-h`. Defining `version` or `v` follows the same long-name versus short-name rule. |
| "Named args are required by default" | **Incorrect.** Named args are optional unless `required: true`. Positionals are the ones required by default. |
| "`run` plus `default` gives a fallback with behavior" | **Incorrect.** They conflict and throw. Use `default: "research"` with no `run` for a fallback subcommand. |
| "`--version` works in any position" | **Incorrect.** It triggers only when it is the single argument. |

## Known Quirks

1. Kebab and camel access are interchangeable. `args["output-dir"]` and `args.outputDir` read the same value.
2. Boolean flags accept a `--no-` prefix. The negative form appears in help only when `default: true` or `negativeDescription` is set.
3. Single character aliases behave as short flags. `alias: "t"` renders as `-t` next to `--title`.
4. `alias` is not allowed on positionals. The type definition omits it.
5. An `enum` without `options` validates nothing. Always pass the `options` array.
6. Unknown flags do not throw. The parser runs non strict, so validate what matters with `required` and `enum`.
7. Subcommand version headers inherit the parent version, for example `notes research v0.1.0`.
