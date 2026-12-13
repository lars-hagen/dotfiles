import { Logger, type ILogObj } from "tslog";

/** Rename this to a command-specific variable, for example MYTOOL_DEBUG. */
export const diagnosticsEnabled = Boolean(process.env.CLI_DEBUG);

const baseLogger = new Logger<ILogObj>({
  minLevel: diagnosticsEnabled ? "INFO" : "ERROR",
  pretty: {
    style: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR,
    template: "{{hh}}:{{MM}}:{{ss}} {{logLevelName}}\t[{{name}}] ",
    timeZone: "local",
    styles: {
      hh: "dim",
      MM: "dim",
      ss: "dim",
      logLevelName: {
        INFO: ["bold", "blue"],
        WARN: ["bold", "yellow"],
        ERROR: ["bold", "red"],
        FATAL: ["bold", "redBright"],
        "*": "bold",
      },
      name: ["bold", "cyan"],
    },
    inspectOptions: { compact: true, breakLength: Infinity },
  },
  stack: { capture: "off" },
  mask: { keys: ["apiKey", "api_key", "authorization", "token", "key"] },
});

export type SubLogger = Pick<Logger<ILogObj>, "info" | "warn" | "error">;

const children = new Map<string, SubLogger>();
const silentLogger = {
  info: (): void => {},
  warn: (): void => {},
  error: (): void => {},
} as SubLogger;

export function childLogger(subsystem: string): SubLogger {
  if (!diagnosticsEnabled) return silentLogger;
  const existing = children.get(subsystem);
  if (existing) return existing;
  const child = baseLogger.getSubLogger({ name: subsystem });
  children.set(subsystem, child);
  return child;
}

/** Diagnostics are opt-in. The wrapped operation always runs. */
export async function logStage<T>(
  subsystem: string,
  event: string,
  context: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  if (!diagnosticsEnabled) return fn();
  const log = childLogger(subsystem);
  const started = performance.now();
  log.info(`${event}_start`, context);
  try {
    const result = await fn();
    log.info(`${event}_ok`, { ...context, duration_ms: Math.round(performance.now() - started) });
    return result;
  } catch (error) {
    log.error(`${event}_error`, {
      ...context,
      duration_ms: Math.round(performance.now() - started),
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
