import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RunnerOptions, RunnerResult } from "./runner.ts";

export interface CodexOptions extends Omit<RunnerOptions, "extension" | "piBin" | "reasoning"> {
  codexBin?: string;
  codexHome?: string;
}

async function consumeLines(stream: ReadableStream<Uint8Array>, line: (text: string) => void, chunk?: (bytes: Uint8Array) => void): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (value) chunk?.(value);
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const text of lines) line(text);
      if (done) break;
    }
    if (pending) line(pending);
  } finally { reader.releaseLock(); }
}

function errorText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "message" in value) return String(value.message);
  return JSON.stringify(value) ?? "unknown Codex error";
}

export async function runCodex(options: CodexOptions): Promise<RunnerResult> {
  const status = options.status ?? (() => {});
  const home = options.codexHome ?? process.env.SOURCE_AUDIT_CODEX_HOME ?? join(homedir(), ".codex-source-audit");
  if (!statSync(home, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Dedicated Codex home is not a directory: ${home}`);
  const activeSlim = join(homedir(), ".codex-slim");
  if (statSync(activeSlim, { throwIfNoEntry: false })?.isDirectory() && realpathSync(home) === realpathSync(activeSlim)) {
    throw new Error("Refusing to use the operator's active Codex slim profile; use a dedicated copied home");
  }
  if (options.signal?.aborted) return { answer: "", stderr: "codex cancelled before spawn\n", exitCode: 130, completedTool: false };
  const model = options.model.split("/").at(-1)!;
  const argv = [options.codexBin ?? "codex", "exec", "--json", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only",
    "-C", options.directory, "-m", model, "-c", `model_reasoning_effort="${options.thinking}"`, "-"];
  status(`> codex · ${model} · ${options.thinking}`);
  const child = Bun.spawn(argv, { cwd: options.directory, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, CODEX_HOME: home } });
  const started = performance.now();
  const report = (event: string, context: Record<string, string | number | boolean | null> = {}) => options.logger?.debug(event, context);
  report("child_start", { pid: child.pid, cwd: options.directory, provider: "sleev", model, thinking: options.thinking, prompt_bytes: Buffer.byteLength(options.prompt) });
  const errors: string[] = [];
  const answers: string[] = [];
  let completedTool = false;
  let providerFailed = false;
  let childExited = false;
  let termination: "timeout" | "cancelled" | "stream_failure" | undefined;
  let streamError: Error | undefined;
  let stdinError: Error | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const timeoutMs = options.timeoutMs ?? 900_000;
  const terminate = (reason: typeof termination) => {
    if (!reason || childExited || termination) return;
    termination = reason;
    report(reason === "timeout" ? "timeout" : reason === "cancelled" ? "cancellation_requested" : "stream_failure", { elapsed_ms: Math.round(performance.now() - started) });
    child.kill("SIGTERM");
    killTimer = setTimeout(() => { if (!childExited) child.kill("SIGKILL"); }, options.killGraceMs ?? 2_000);
  };
  const abort = () => terminate("cancelled");
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  const timeoutTimer = setTimeout(() => terminate("timeout"), timeoutMs);
  const stdinPromise = (async () => {
    try {
      await child.stdin.write(options.prompt);
      await child.stdin.end();
    } catch (error) {
      stdinError = error instanceof Error ? error : new Error(String(error));
      terminate("stream_failure");
    }
  })();
  const stdoutPromise = consumeLines(child.stdout, raw => {
    let event: Record<string, unknown>;
    try { event = JSON.parse(raw) as Record<string, unknown>; }
    catch { errors.push(`Non-JSON Codex output: ${raw.slice(0, 500)}`); return; }
    const item = event.item && typeof event.item === "object" ? event.item as Record<string, unknown> : undefined;
    if (event.type === "thread.started") {
      const id = String(event.thread_id ?? "");
      report("session", { session_id: id });
      if (id) status(`session · ${id}`);
    } else if (event.type === "item.started" && item?.type === "command_execution") {
      const command = String(item.command ?? "");
      report("tool_start", { tool: "command_execution", summary: command.slice(0, 320) });
      status(`$ ${command.slice(0, 320)}`);
    } else if (event.type === "item.completed" && item?.type === "command_execution") {
      completedTool = true;
      report("tool_end", { tool: "command_execution", exit_code: Number(item.exit_code ?? 0) });
    } else if (event.type === "item.completed" && item?.type === "agent_message") {
      const answer = String(item.text ?? "");
      if (answer) answers.push(answer);
    } else if (event.type === "turn.failed" || event.type === "error") {
      const error = errorText(event.error ?? event.message ?? event);
      errors.push(error);
      providerFailed = true;
      report("provider_error", { error: error.slice(0, 500) });
      status(`Codex error: ${error}`);
    }
  }, bytes => options.rawLog?.write(bytes)).catch(error => {
    streamError = error instanceof Error ? error : new Error(String(error));
    terminate("stream_failure");
  });
  const stderrPromise = consumeLines(child.stderr, line => {
    errors.push(line);
    status(line);
  }).catch(error => {
    streamError = error instanceof Error ? error : new Error(String(error));
    terminate("stream_failure");
  });
  let processExitCode: number;
  try {
    [processExitCode] = await Promise.all([child.exited, stdoutPromise, stderrPromise, stdinPromise]);
  } finally {
    childExited = true;
    clearTimeout(timeoutTimer);
    if (killTimer) clearTimeout(killTimer);
    options.signal?.removeEventListener("abort", abort);
  }
  let exitCode = processExitCode;
  if (termination === "timeout") { errors.push(`codex timed out after ${Math.floor(timeoutMs / 1000)} seconds`); exitCode = 124; }
  else if (termination === "cancelled" || options.signal?.aborted) exitCode = 130;
  else if (providerFailed && exitCode === 0) exitCode = 3;
  report("child_exit", { pid: child.pid, process_exit_code: processExitCode, exit_code: exitCode, termination: termination ?? "normal", duration_ms: Math.round(performance.now() - started) });
  if (streamError) throw new Error(`Could not consume Codex output: ${streamError.message}`);
  if (stdinError) throw new Error(`Could not send Codex prompt: ${stdinError.message}`);
  return { answer: answers.at(-1) ?? "", stderr: errors.join("\n"), exitCode, completedTool };
}
