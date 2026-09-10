import * as fs from "node:fs";
import * as path from "node:path";
import { ApiMakerError } from "./error.ts";
import { MANAGED_EXECUTABLES } from "./scope.ts";

export interface ManagedRunOptions {
  env: Record<string, string>;
  timeoutSeconds: number;
  stdoutPath?: string | null;
  stderrPath?: string | null;
  stdinPath?: string | null;
}

export interface CapturedOutput {
  exitStatus: number;
  output: string;
  timedOut: boolean;
}

export function assertManagedExecutable(argv: string[]): string {
  if (!argv || argv.length === 0 || !argv[0]) {
    throw new ApiMakerError("execute requires a command after --");
  }
  const executable = path.basename(argv[0] as string);
  if (!MANAGED_EXECUTABLES.has(executable)) {
    throw new ApiMakerError(`executable is not managed by run-state: ${executable}`);
  }
  return executable;
}

function prepareOutputFile(outputPath: string | null | undefined): void {
  if (!outputPath) return;
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, Buffer.alloc(0), { mode: 0o600 });
  try {
    fs.chmodSync(outputPath, 0o600);
  } catch {
    // best effort
  }
}

function kill(proc: unknown): void {
  try {
    (proc as { kill: (signal: "SIGKILL") => void }).kill("SIGKILL");
  } catch {
    // already exited
  }
}

function readPipe(stream: unknown): Promise<ArrayBuffer> {
  return new Response(stream as ReadableStream<Uint8Array>).arrayBuffer();
}

export async function runManagedCommand(argv: string[], opts: ManagedRunOptions): Promise<number> {
  let stdinData: Buffer | undefined;
  if (opts.stdinPath) {
    stdinData = fs.readFileSync(opts.stdinPath);
  }
  prepareOutputFile(opts.stdoutPath);
  prepareOutputFile(opts.stderrPath);

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv as [string, ...string[]], {
      stdin: stdinData ? stdinData : undefined,
      stdout: "pipe",
      stderr: "pipe",
      env: opts.env,
    });
  } catch (err) {
    if (opts.stderrPath) {
      try {
        fs.appendFileSync(opts.stderrPath, `${String(err)}\n`);
      } catch {
        // stderr sink unavailable; exit status still reports the failure
      }
    }
    return 127;
  }

  let done = false;
  let timedOut = false;
  const timer = setTimeout(() => {
    if (!done) {
      timedOut = true;
      kill(proc);
    }
  }, opts.timeoutSeconds * 1000);
  if (typeof (timer as unknown as { unref?: () => void }).unref === "function") {
    (timer as unknown as { unref: () => void }).unref();
  }
  try {
    const [out, err, code] = await Promise.all([
      readPipe(proc.stdout),
      readPipe(proc.stderr),
      proc.exited,
    ]);
    done = true;
    if (opts.stdoutPath) {
      fs.writeFileSync(opts.stdoutPath, Buffer.from(out));
      try {
        fs.chmodSync(opts.stdoutPath, 0o600);
      } catch {
        // best effort
      }
    }
    if (opts.stderrPath) {
      fs.writeFileSync(opts.stderrPath, Buffer.from(err));
      try {
        fs.chmodSync(opts.stderrPath, 0o600);
      } catch {
        // best effort
      }
    }
    if (timedOut) return 124;
    return code;
  } catch {
    return timedOut ? 124 : 127;
  } finally {
    done = true;
    clearTimeout(timer);
  }
}

export async function captureOutput(
  argv: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<CapturedOutput> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv as [string, ...string[]], {
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
  } catch (err) {
    return { exitStatus: 127, output: String(err).slice(0, 4000), timedOut: false };
  }
  let done = false;
  let timedOut = false;
  const timer = setTimeout(() => {
    if (!done) {
      timedOut = true;
      kill(proc);
    }
  }, timeoutMs);
  if (typeof (timer as unknown as { unref?: () => void }).unref === "function") {
    (timer as unknown as { unref: () => void }).unref();
  }
  try {
    const [out, err, code] = await Promise.all([
      readPipe(proc.stdout),
      readPipe(proc.stderr),
      proc.exited,
    ]);
    done = true;
    const output = Buffer.concat([Buffer.from(out), Buffer.from(err)])
      .toString("utf-8", 0, 8000)
      .replace(/\s+$/, "")
      .slice(0, 4000);
    if (timedOut) return { exitStatus: 124, output: output || "command timed out", timedOut: true };
    return { exitStatus: code, output, timedOut: false };
  } catch (err) {
    return { exitStatus: timedOut ? 124 : 127, output: String(err).slice(0, 4000), timedOut };
  } finally {
    done = true;
    clearTimeout(timer);
  }
}
