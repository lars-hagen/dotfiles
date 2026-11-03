import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, unlinkSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { createTerminal, formatThoughtDuration, plain, type Tone } from "./terminal.ts";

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
  discard(): void;
}

export interface RawLog {
  readonly path: string;
  write(chunk: Uint8Array): void;
  close(): void;
  discard(): void;
}

export interface Transcript {
  readonly path: string;
  write(text: string): void;
  close(): void;
  discard(): void;
}

interface ExclusiveFile {
  path: string;
  write(chunk: Uint8Array): void;
  close(): void;
  discard(): void;
}

function openExclusive(path: string): ExclusiveFile {
  const absolute = resolve(path);
  mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
  const fd = openSync(absolute, "wx", 0o600);
  const identity = fstatSync(fd);
  try { fchmodSync(fd, 0o600); }
  catch (error) {
    closeSync(fd);
    const current = lstatSync(absolute, { throwIfNoEntry: false });
    if (current?.dev === identity.dev && current.ino === identity.ino) unlinkSync(absolute);
    throw error;
  }
  let closed = false;
  return {
    path: absolute,
    write(chunk) {
      if (closed) throw new Error(`File is closed: ${absolute}`);
      writeAll(fd, chunk);
    },
    close() {
      if (closed) return;
      closed = true;
      closeSync(fd);
    },
    discard() {
      let closeError: unknown;
      try { this.close(); }
      catch (error) { closeError = error; }
      const current = lstatSync(absolute, { throwIfNoEntry: false });
      if (current?.dev === identity.dev && current.ino === identity.ino) unlinkSync(absolute);
      if (closeError) throw closeError;
    },
  };
}

function writeAll(fd: number, chunk: Uint8Array): void {
  const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
}

function clean(value: string): string {
  return stripVTControlCharacters(value)
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function field(value: string | number | boolean | null): string {
  if (typeof value !== "string") return String(value);
  return JSON.stringify(clean(value));
}

/** Exact, non-rotating event or live-log capture. The caller owns its lifetime. */
export function createRawLog(path: string): RawLog {
  const opened = openExclusive(path);
  return {
    path: opened.path,
    write: chunk => opened.write(chunk),
    close: () => opened.close(),
    discard: () => opened.discard(),
  };
}

/** Exclusively reserved transcript written through its original descriptor. */
export function createTranscript(path: string): Transcript {
  const opened = openExclusive(path);
  return {
    path: opened.path,
    write: text => opened.write(Buffer.from(text)),
    close: () => opened.close(),
    discard: () => opened.discard(),
  };
}

/** Line-flushed operational events. Synchronous writes survive normal process exit. */
export function createLogger(options: {
  terminal?: ReturnType<typeof createTerminal>;
  verbose?: boolean;
  logFile?: string;
  maxBytes?: number;
  runId?: string;
} = {}): Logger {
  const terminal = options.terminal ?? createTerminal();
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("Log record size must be a positive integer.");
  const runId = options.runId ?? randomUUID();
  const opened = options.logFile ? openExclusive(options.logFile) : undefined;
  const state = { closed: false };

  function append(level: Level, event: string, scope: string, context: Context, message?: string) {
    if (!opened) return;
    const parts = [
      `timestamp=${field(new Date().toISOString())}`,
      `level=${field(level)}`,
      `event=${field(event)}`,
      `run_id=${field(runId)}`,
      `scope=${field(scope)}`,
      ...Object.entries(context).map(([key, value]) => `${clean(key)}=${field(value)}`),
      ...(message === undefined ? [] : [`message=${field(message)}`]),
    ];
    const line = `${parts.join(" ")}\n`;
    if (Buffer.byteLength(line) > maxBytes) throw new Error("Operational log record exceeds the configured limit. Record only concise fields.");
    opened.write(Buffer.from(line));
  }

  function scoped(scope: string): Logger {
    function emit(level: Level, event: string, context: Context = {}, message?: string) {
      if (state.closed) throw new Error("Logger is closed.");
      for (const value of Object.values(context)) {
        if (value !== null && !["string", "number", "boolean"].includes(typeof value)
          || typeof value === "number" && !Number.isFinite(value)) {
          throw new Error("Operational context must contain finite numbers, strings, booleans, or null.");
        }
      }
      if (level !== "debug" || options.verbose) {
        const details = Object.entries(context).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(", ");
        const body = (message ?? event) + (details && (options.verbose || message === undefined) ? ` (${details})` : "");
        const prefix = options.verbose && scope ? `[${scope}] ` : "";
        const tone: Tone = level === "debug" ? "muted" : level === "info" ? "normal" : level;
        terminal.status(`${level === "warning" ? "Warning: " : level === "error" ? "Error: " : level === "debug" ? "Debug: " : ""}${prefix}${body}`, tone);
      }
      append(level, clean(event), scope, context, message);
    }
    return {
      runId,
      logFile: opened?.path,
      debug: (event, context, message) => emit("debug", event, context, message),
      info: (event, context, message) => emit("info", event, context, message),
      warning: (event, context, message) => emit("warning", event, context, message),
      error: (event, context, message) => emit("error", event, context, message),
      child: name => {
        if (typeof name !== "string" || !name.trim()) throw new Error("Child scope must be a non-empty string.");
        const trimmed = name.trim();
        return scoped(scope ? `${scope}:${trimmed}` : trimmed);
      },
      close() {
        if (state.closed) return;
        state.closed = true;
        opened?.close();
      },
      discard() {
        if (state.closed) return;
        state.closed = true;
        opened?.discard();
      },
    };
  }
  return scoped("");
}


export interface RunFiles {
  transcript: Transcript;
  logger: Logger;
  rawLog: RawLog;
  liveLog: RawLog;
  terminal: ReturnType<typeof createTerminal>;
}

/** Reserve all run artifacts. Partial initialization removes only files opened here. */
export function createRunFiles(options: {
  transcriptFile: string;
  operationalFile: string;
  rawFile: string;
  liveFile: string;
  terminal?: ReturnType<typeof createTerminal>;
  verbose?: boolean;
}): RunFiles {
  let transcript: Transcript | undefined;
  let logger: Logger | undefined;
  let rawLog: RawLog | undefined;
  let liveLog: RawLog | undefined;
  try {
    transcript = createTranscript(options.transcriptFile);
    liveLog = createRawLog(options.liveFile);
    const base = options.terminal ?? createTerminal();
    let reasoningVisible = false;
    const writeLive = (text: string) => liveLog!.write(Buffer.from(text));
    const status: typeof base.status = (message, tone) => {
      if (reasoningVisible) { writeLive("\n"); reasoningVisible = false; }
      base.status(message, tone);
      writeLive(`${plain(message)}\n`);
    };
    const terminal: ReturnType<typeof createTerminal> = {
      ...base,
      status,
      warning: message => status(`Warning: ${message}`, "warning"),
      error: message => status(`Error: ${message}`, "error"),
      reasoning: {
        start: () => base.reasoning.start(),
        delta: text => {
          base.reasoning.delta(text);
          if (!reasoningVisible) { writeLive("Thinking: "); reasoningVisible = true; }
          writeLive(plain(text));
        },
        end: durationMs => {
          base.reasoning.end(durationMs);
          if (reasoningVisible) writeLive(`${durationMs === null ? "" : ` · ${formatThoughtDuration(durationMs)}`}\n`);
          else if (durationMs !== null) writeLive(`Thinking · ${formatThoughtDuration(durationMs)}\n`);
          reasoningVisible = false;
        },
      },
    };
    logger = createLogger({ terminal, verbose: options.verbose, logFile: options.operationalFile });
    rawLog = createRawLog(options.rawFile);
    return { transcript, logger, rawLog, liveLog, terminal };
  } catch (error) {
    const cleanupErrors: string[] = [];
    for (const resource of [rawLog, logger, liveLog, transcript]) {
      try { resource?.discard(); }
      catch (cleanupError) { cleanupErrors.push(cleanupError instanceof Error ? cleanupError.message : String(cleanupError)); }
    }
    if (cleanupErrors.length) {
      const primary = error instanceof Error ? error.message : String(error);
      throw new Error(`${primary}; cleanup failed: ${cleanupErrors.join("; ")}`, { cause: error });
    }
    throw error;
  }
}
