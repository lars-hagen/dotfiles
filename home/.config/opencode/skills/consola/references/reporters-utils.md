# Reporters, Levels, Tags, Utils, Builds

## Reporters

Default is a fancy colored reporter. CI and test envs fall back to basic output. Detection uses `std-env`.

Custom reporter. It needs a `log(logObj)` function:

```ts
import { createConsola } from "consola";

const consola = createConsola({
  reporters: [
    {
      log(logObj) {
        console.log(JSON.stringify(logObj));
      },
    },
  ],
});
consola.info("hello");
```

Manage reporters:

```ts
import { consola } from "consola";

const reporter = { log: (o: unknown) => console.log(o) };
consola.addReporter(reporter);
consola.removeReporter(reporter);
consola.setReporters([reporter]);
consola.removeReporter();
```

Exit on fatal:

```ts
import { consola } from "consola";

consola.addReporter({
  log(logObj) {
    if (logObj.type === "fatal") {
      process.exit(1);
    }
  },
});
```

## Levels and tags

Default level is `3`. Fatal and error are `0`. Warn is `1`. Log is `2`. Info, success, fail, ready, start, and box are `3`. Debug is `4`. Trace is `5`.

```ts
import { createConsola } from "consola";

const logger = createConsola({ level: 4 });
logger.debug("visible now");
logger.level = 2;
```

Tags chain with a colon:

```ts
import { consola } from "consola";

consola.withTag("api").withTag("v1").info("hit");
```

## Pause, mock, wrap

Pause is global. It queues all logs:

```ts
import { consola } from "consola";

consola.pauseLogs();
consola.info("queued");
consola.resumeLogs();
```

Mock all types. Useful in tests:

```ts
import { consola } from "consola";

const calls: string[] = [];
consola.mockTypes(() => (...args: unknown[]) => {
  calls.push(String(args[0]));
});
consola.info("hi");
```

Wrap console and stdout. Restore after:

```ts
import { consola } from "consola";

consola.wrapAll();
console.log("goes through consola");
consola.restoreAll();
```

## Utils and builds

Helpers live in `consola/utils`:

```ts
import { consola } from "consola";
import { box, colors, stripAnsi, centerAlign } from "consola/utils";

consola.box("I am a simple box");
console.log(box("boxed " + colors.green("ok")));
console.log(stripAnsi(colors.red("x")));
console.log(centerAlign("hi", 10));
```

Other exports are `leftAlign`, `rightAlign`, `align`, `getColor`, `colorize`, `formatTree`.

Subpath builds:

```ts
import { consola } from "consola";
import { consola as basic } from "consola/basic";
import { consola as browser } from "consola/browser";
import { createConsola } from "consola/core";
```

Use full `consola` for CLIs. Use `basic` for CI. Use `browser` for browsers. Use `core` for minimal code. Core saves about 80 percent versus full. Consola has zero runtime dependencies, and its basic prompt implementation is vendored.
