# Prompt

Consola prompts run on upstream `@clack/prompts` since v3.4.0. The dep is vendored. There are zero runtime deps.

## Types

Text. Default type. Supports `default`, `placeholder`, `initial`:

```ts
import { consola } from "consola";

const name = await consola.prompt("What is your name?", {
  placeholder: "Not sure",
  initial: "bun",
});
consola.info(`hello ${String(name)}`);
```

Confirm. Returns a boolean. Supports `initial`:

```ts
import { consola } from "consola";

const go = await consola.prompt("Deploy to production?", {
  type: "confirm",
  cancel: "undefined",
});
consola.info(`deploy: ${String(go)}`);
```

Select. One option. Options can be strings or objects with `value`, `label`, `hint`:

```ts
import { consola } from "consola";

const lang = await consola.prompt("Pick a project type.", {
  type: "select",
  initial: "TypeScript",
  options: ["JavaScript", "TypeScript", { label: "CoffeeScript", value: "CoffeeScript", hint: "oh no" }],
  cancel: "undefined",
});
consola.info(`lang: ${String(lang)}`);
```

Multiselect. Many options. Supports `initial` array and `required`:

```ts
import { consola } from "consola";

const tools = await consola.prompt("Select additional tools.", {
  type: "multiselect",
  required: false,
  initial: ["eslint", "prettier"],
  options: [
    { value: "eslint", label: "ESLint", hint: "recommended" },
    { value: "prettier", label: "Prettier" },
    { value: "gh-action", label: "GitHub Action" },
  ],
  cancel: "undefined",
});
consola.info(`tools: ${String(tools)}`);
```

## Cancel strategies

User cancel with Ctrl+C hits `handleCancel`. Set `cancel` explicitly:

| Value | Result |
| ----- | ------ |
| `"default"` | Resolves with `default` or `initial`. This is the default. |
| `"undefined"` | Resolves with `undefined`. Best for Bun scripts. |
| `"null"` | Resolves with `null`. |
| `"symbol"` | Resolves with `Symbol.for("cancel")`. Check with `v === Symbol.for("cancel")`. |
| `"reject"` | Throws `ConsolaPromptCancelledError`. Catch it. |

Reject example:

```ts
import { consola } from "consola";

try {
  const v = await consola.prompt("Continue?", {
    type: "confirm",
    cancel: "reject",
  });
  consola.info(`ok: ${String(v)}`);
} catch {
  consola.warn("prompt cancelled");
}
```

## Bun guard

Never prompt on a plain run. Gate behind a flag or tty:

```ts
import { consola } from "consola";

const wantPrompt = process.argv.includes("--prompt");
if (wantPrompt && process.stdin.isTTY) {
  const v = await consola.prompt("Deploy?", { type: "confirm", cancel: "undefined" });
  consola.info(`result: ${String(v)}`);
} else {
  consola.info("prompt skipped");
}
```
