#!/usr/bin/env bun
import { statSync } from "node:fs";
import { parseArgs } from "node:util";
import { createLogger } from "./logger.ts";
import { createTerminal, type HelpSpec } from "./terminal.ts";

// An executable baseline: inspect a path, with clean results and optional diagnostics.
const options = {
  help: { type: "boolean", short: "h", description: "Show help" },
  json: { type: "boolean", description: "Print structured results" },
  verbose: { type: "boolean", short: "v", description: "Show diagnostic details" },
  "log-file": { type: "string", description: "Save diagnostics as JSON Lines", hint: "path" },
} as const;
const help: HelpSpec = {
  description: "Inspect a file or directory.",
  usage: "inspect [options] <path>",
  sections: [{ title: "OPTIONS", rows: Object.entries(options).map(([name, option]) => ({
    label: `${"short" in option ? `-${option.short}, ` : ""}--${name}${"hint" in option ? ` <${option.hint}>` : ""}`,
    description: option.description,
  })) }],
};

export function main(argv: string[], terminal = createTerminal()): number {
  let log: ReturnType<typeof createLogger> | undefined;
  const separator = argv.indexOf("--");
  const flags = separator === -1 ? argv : argv.slice(0, separator);
  let verbose = flags.some(arg => arg === "--verbose" || arg === "-v");
  try {
    const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
    verbose = Boolean(values.verbose);
    if (values.help || argv.length === 0) { terminal.help(help); return 0; }
    if (positionals.length !== 1) throw new Error("Supply one path. Run `inspect --help` for usage.");
    log = createLogger({ terminal, verbose, logFile: values["log-file"] });
    const path = positionals[0]!;
    const started = performance.now();
    log.debug("inspect_started", { path });
    const stat = statSync(path);
    const result = { path, type: stat.isDirectory() ? "directory" : "file", bytes: stat.size };
    log.debug("inspect_completed", { duration_ms: Math.round(performance.now() - started) });
    if (values.json) terminal.json(result);
    else terminal.report("Path", [
      { label: "Location", value: path, tone: "accent" },
      { label: "Type", value: result.type },
      { label: "Size", value: `${result.bytes} bytes` },
    ]);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (log) {
      try {
        log.error("inspect_failed", { error: message }, message);
        if (error instanceof Error && error.stack) log.debug("inspect_stack", {}, error.stack);
      } catch (fileError) {
        terminal.error(`Could not save diagnostics: ${fileError instanceof Error ? fileError.message : String(fileError)}`);
      }
    } else {
      terminal.error(message);
      if (verbose && error instanceof Error && error.stack) terminal.status(error.stack, "muted");
    }
    return 1;
  } finally {
    log?.close();
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
