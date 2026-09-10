# Citty interactive flows and comparisons

Install only the package used by each section. Consola already vendors its basic prompt implementation, so `consola.prompt` does not need standalone Clack.

## Logs with consola

Run `bun add citty consola`.

```ts
import { defineCommand } from "citty";
import { consola } from "consola";

const cmd = defineCommand({
  meta: { name: "research", description: "Research a topic" },
  args: {
    topic: { type: "positional", description: "Topic", required: true },
  },
  setup() {
    consola.start("research started");
  },
  run({ args }) {
    consola.info(`topic: ${args.topic}`);
    consola.success("brief ready");
  },
  cleanup() {
    consola.debug("cleanup finished");
  },
});
```

Consola handles levels and formatting. Plain `console.log` stays fine for tiny CLIs.

## Color with picocolors

Run `bun add picocolors`.

```ts
import pc from "picocolors";

console.log(pc.green("done") + " " + pc.dim("(2 files)"));
console.error(pc.red("error:") + " missing topic");
```

Keep colors behind `NO_COLOR` aware helpers in scripts. Picocolors respects it.

## Wizard with @clack/prompts

For a broader wizard API than `consola.prompt`, run `bun add citty @clack/prompts` and use Clack directly.

```ts
import * as p from "@clack/prompts";
import { defineCommand } from "citty";

const cmd = defineCommand({
  meta: { name: "draft", description: "Draft a note" },
  run: async () => {
    const title = await p.text({ message: "Note title?" });
    if (p.isCancel(title)) {
      p.cancel("aborted");
      process.exit(0);
    }
    const level = await p.select({
      message: "Depth?",
      options: [
        { value: "shallow", label: "Shallow" },
        { value: "deep", label: "Deep" },
      ],
    });
    if (p.isCancel(level)) {
      p.cancel("aborted");
      process.exit(0);
    }
    p.outro(`draft: ${title} (${level})`);
  },
});
```

Collect flags with citty args first, then prompt only for what is missing. Always handle `p.isCancel`, since Ctrl-C returns a cancel symbol, not a value.

## Citty versus the alternatives

| Tool | Pick it when |
| ---- | ------------ |
| `node:util` parseArgs | One command, a few flags, no help page needed. Zero deps. |
| citty | You want auto `--help`, subcommands, and validation with little code. |
| cac | You want the shortest possible file and already think in its API. |
| commander | The team knows it and the CLI stays conventional. |
| stricli | You want strict static types and are happy with more ceremony. |

Rule of thumb: no subcommands and no help page means parseArgs. Help page or subcommands means citty. Strict type level checks mean stricli.

## Bun compiled binary

```bash
bun build --compile ./cli.ts --outfile notes
./notes research --help
```

Lazy `() => import()` defers when the module body runs, but the bundler still includes every subcommand in the binary. It does not shrink the binary or its unpack cost. For deps with slow startup, prefer fewer top level imports over relying on lazy loading.
