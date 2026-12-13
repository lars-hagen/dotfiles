import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { createTerminal, type Tone } from "./terminal.ts";

export type Context = Record<string, string | number | boolean | null>;
type Level = "debug" | "info" | "warning" | "error";
export interface Logger {
  readonly runId: string;
  readonly logFile: string | undefined;
  debug(event: string, context?: Context, message?: string): void;
  info(event: string, context?: Context, message?: string): void;
  warning(event: string, context?: Context, message?: string): void;
  error(event: string, context?: Context, message?: string): void;
  child(scope: string): Logger;
  close(): void;
}

/** Low-volume CLI diagnostics. Synchronous appends survive normal process exit. One writer per file. */
export function createLogger(options: {
  terminal?: ReturnType<typeof createTerminal>;
  verbose?: boolean;
  logFile?: string;
  maxBytes?: number;
  runId?: string;
} = {}): Logger {
  const terminal = options.terminal ?? createTerminal();
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("Log size must be a positive integer.");
  const runId = options.runId ?? randomUUID();
  let closed = false;
  if (options.logFile) {
    mkdirSync(dirname(options.logFile), { recursive: true, mode: 0o700 });
    appendFileSync(options.logFile, "", { mode: 0o600 });
  }

  function append(record: object) {
    if (!options.logFile) return;
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    if (bytes > maxBytes) throw new Error("Log record exceeds the configured file size. Record only concise diagnostic fields.");
    const size = statSync(options.logFile).size;
    if (size + bytes > maxBytes) {
      try { unlinkSync(`${options.logFile}.1`); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      renameSync(options.logFile, `${options.logFile}.1`);
    }
    appendFileSync(options.logFile, line, { mode: 0o600 });
  }

  function scoped(scope: string): Logger {
    function emit(level: Level, event: string, context: Context = {}, message?: string) {
      if (closed) throw new Error("Logger is closed.");
      for (const value of Object.values(context)) {
        if (value !== null && !["string", "number", "boolean"].includes(typeof value)
          || typeof value === "number" && !Number.isFinite(value)) {
          throw new Error("Diagnostic context must contain finite numbers, strings, booleans, or null.");
        }
      }
      if (level !== "debug" || options.verbose) {
        const details = Object.entries(context).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(", ");
        const body = (message ?? event) + (details && (options.verbose || message === undefined) ? ` (${details})` : "");
        const prefix = options.verbose && scope ? `[${scope}] ` : "";
        const tone: Tone = level === "debug" ? "muted" : level === "info" ? "normal" : level;
        terminal.status(`${level === "warning" ? "Warning: " : level === "error" ? "Error: " : level === "debug" ? "Debug: " : ""}${prefix}${body}`, tone);
      }
      append({ timestamp: new Date().toISOString(), level, event, run_id: runId, scope, context, ...(message === undefined ? {} : { message }) });
    }
    return {
      runId,
      logFile: options.logFile,
      debug: (event, context, message) => emit("debug", event, context, message),
      info: (event, context, message) => emit("info", event, context, message),
      warning: (event, context, message) => emit("warning", event, context, message),
      error: (event, context, message) => emit("error", event, context, message),
      child: name => {
        if (typeof name !== "string" || !name.trim()) throw new Error("Child scope must be a non-empty string.");
        const trimmed = name.trim();
        return scoped(scope ? `${scope}:${trimmed}` : trimmed);
      },
      close() { closed = true; },
    };
  }
  return scoped("");
}
