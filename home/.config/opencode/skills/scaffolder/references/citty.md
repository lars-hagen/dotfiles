# Citty command patterns

All snippets target Bun 1.4.2 and Citty 0.2.2. Install with `bun add citty@0.2.2`.

## Full CLI with two subcommands

```ts
import { defineCommand, runMain } from "citty";
import * as term from "./terminal.js";

const research = defineCommand({
  meta: { name: "research", description: "Research a topic and print a brief" },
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
    term.printLine(args.json ? JSON.stringify(brief) : `${args.topic} (${args.depth})`);
  },
});

const draft = defineCommand({
  meta: { name: "draft", description: "Draft a note", alias: ["d"] },
  args: {
    title: { type: "string", description: "Note title", alias: "t", default: "Untitled" },
    picking: { type: "boolean", description: "Pick interactively", default: false },
  },
  run({ args }) {
    term.printLine(`draft: ${args.title}`);
  },
});

const main = defineCommand({
  meta: { name: "notes", version: "0.1.0", description: "Demo notes CLI" },
  args: {
    verbose: { type: "boolean", description: "Verbose output" },
  },
  subCommands: {
    research,
    draft,
  },
});

runMain(main);
```

## Arg fields

| Field | Notes |
| ----- | ----- |
| `type` | `string`, `boolean`, `enum`, or `positional`. No number type. |
| `description` | Help text for the arg. |
| `required` | Named args default to optional, positionals default to required. |
| `default` | Fills the value and shows `(Default: x)` in help. |
| `alias` | String or array, for example `alias: "t"` or `alias: ["f"]`. Not for positionals. |
| `options` | Optional in the API, but supply it for value validation and useful inferred types. Renders as `--level=<debug\|info>`. |
| `valueHint` | Overrides the hint, for example `valueHint: "host"` renders `--name=<host>`. |
| `negativeDescription` | Help text for the `--no-` form of a boolean. |

## Nested levels and defaults

```ts
import { defineCommand, runMain } from "citty";
import * as term from "./terminal.js";

const root = defineCommand({
  meta: { name: "notes", version: "0.1.0", description: "Demo notes CLI" },
  default: "research",
  subCommands: {
    research: defineCommand({
      meta: { name: "research", description: "Research a topic" },
      run() {
        term.printLine("researching");
      },
    }),
    admin: defineCommand({
      meta: { name: "admin", description: "Admin area" },
      subCommands: {
        prune: defineCommand({
          meta: { name: "prune", description: "Prune old notes" },
          run() {
            term.printLine("pruning");
          },
        }),
      },
    }),
  },
});

runMain(root);
```

`default: "research"` runs that subcommand when argv names no subcommand. Do not add `run` next to `default`. A bare positional counts as a name first, so the default path suits empty argv or flag only invocations. Nesting is a plain `subCommands` map at each level.

## Hooks and plugins

```ts
import { defineCittyPlugin, defineCommand } from "citty";

const lifecycle: string[] = [];

const timing = defineCittyPlugin({
  name: "timing",
  setup() {
    lifecycle.push("plugin setup");
  },
  cleanup() {
    lifecycle.push("plugin cleanup");
  },
});

const cmd = defineCommand({
  meta: { name: "research", description: "Research a topic" },
  plugins: [timing],
  setup() {
    lifecycle.push("command setup");
  },
  run() {
    lifecycle.push("run");
  },
  cleanup() {
    lifecycle.push("command cleanup");
  },
});
```

Order is plugin setups, command setup, run, command cleanup, plugin cleanups in reverse.

## Programmatic use

```ts
import { defineCommand, parseArgs, renderUsage, runCommand } from "citty";
import * as term from "./terminal.js";

const researchArgs = {
  topic: { type: "positional", description: "Topic", required: true },
} as const;
const research = defineCommand({
  meta: { name: "research", description: "Research a topic" },
  args: researchArgs,
  run({ args }) {
    return `researching ${args.topic}`;
  },
});
const main = defineCommand({
  meta: { name: "notes", description: "Demo notes CLI" },
  subCommands: { research },
});

const parsed = parseArgs(["ai"], researchArgs);
const { result } = await runCommand(research, { rawArgs: ["ai"] });
term.printLine(`${parsed.topic}: ${result}`);
term.showHelp(await renderUsage(research, main));
```

`runCommand` takes `{ rawArgs, data?, showUsage? }` and resolves `{ result }` from `run`. `data` arrives on the context as `ctx.data`. Dispatching through a parent with `subCommands` runs the leaf but does not bubble its return value, so call `runCommand` on the leaf when you need `result`.
