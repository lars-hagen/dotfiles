# Citty with Signal

Citty owns command definitions and parsing. Signal owns output. Do not regex-rewrite `renderUsage`, replace Citty with a custom dispatcher, or introduce a Citty-only terminal API.

The integration baseline is Citty 0.2.2. It has `boolean`, `string`, `enum`, and `positional` arguments, not a numeric type. Parse and validate numeric inputs explicitly. Its parser tolerates unknown flags; prefer native `node:util.parseArgs` when strict flag rejection is important. Do not promise stricter behavior than the chosen parser provides.

## Aligned help from command data

Keep the help shape parser-independent. For a concrete command, derive its option rows from the same argument definitions rather than scraping rendered text:

```ts
import { defineCommand, runCommand, type ArgsDef } from "citty";
import { createTerminal, type HelpSpec } from "./terminal.ts";

const terminal = createTerminal();
const args = {
  help: { type: "boolean", alias: "h", description: "Show help" },
  json: { type: "boolean", description: "Print structured results" },
} satisfies ArgsDef;
const help: HelpSpec = {
  description: "Show the runtime version.",
  usage: "runtime [options]",
  sections: [{ title: "OPTIONS", rows: Object.entries(args).map(([name, arg]) => ({
    label: `${"alias" in arg ? `-${arg.alias}, ` : ""}--${name}${"valueHint" in arg ? ` <${arg.valueHint}>` : ""}`,
    description: arg.description,
  })) }],
};
const command = defineCommand({
  meta: { name: "runtime", description: help.description },
  args,
  run({ args }) {
    if (args.help) { terminal.help(help); return; }
    const version = process.versions.bun ?? process.version;
    if (args.json) terminal.json({ version });
    else terminal.result(version);
  },
});

export async function main(argv: string[]): Promise<number> {
  try {
    await runCommand(command, { rawArgs: argv });
    return 0;
  } catch (error) {
    terminal.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
```

Only advertise flags the actual command implements. In an operational command, wire `verbose` and `log-file` to `createLogger` as in [cli.md](cli.md); the runtime-only example above needs no diagnostics.

For aliases that are arrays, enum values, defaults, and negative boolean forms, include their real labels/descriptions in the help model. Do not grow this short concrete mapping into a general Citty compatibility layer. A complex existing command can retain stock Citty help rather than losing supported behavior to a custom renderer.

## Entry points

- Prefer `runCommand` for a controlled entry point. It throws errors and returns `{ result }` without calling `process.exit`. Return a code, then set `process.exitCode` at the executable boundary.
- `runMain` is acceptable when stock help and error behavior fit. It can call `process.exit`; do not wrap it and pretend it is a reusable non-terminating function.
- Help must be reachable without required action arguments. For a prompted command, leave those arguments optional in the parser and validate them after handling help. For complex command trees, retain Citty's native help resolution rather than recreating it.
- Parent `runCommand` dispatch does not bubble a child's result. Render in the actual leaf handler or invoke that leaf when the caller needs its return value.
- Place `run` on actionable leaves, not routing parents. Cleanup belongs in `finally` or Citty cleanup hooks, not detached promises.
- Global flags do not automatically propagate into leaf contexts. Define the flags where they are used and test their documented placement.

Test the specific tree, not an invented reusable dispatcher: bare help, leaf help, unknown command, required input, aliases, enum failures, cleanup, and repeated programmatic calls. Use the same Signal terminal/logger contracts regardless of parser.
