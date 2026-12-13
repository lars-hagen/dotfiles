import { homedir } from "node:os";
import { join } from "node:path";
import type { Logger, RawLog } from "../output/logger.ts";
import { formatThoughtDuration } from "../output/terminal.ts";

export interface RunnerOptions {
  prompt: string;
  directory: string;
  model: string;
  thinking: "low" | "medium" | "high" | "xhigh";
  timeoutMs?: number;
  extension?: string;
  piBin?: string;
  signal?: AbortSignal;
  status?: (message: string) => void;
  reasoning?: {
    start(): void;
    delta(text: string): void;
    end(durationMs: number | null): void;
  };
  logger?: Logger;
  rawLog?: RawLog;
  killGraceMs?: number;
  maxOperationalEvents?: number;
}

export interface RunnerResult {
  answer: string;
  stderr: string;
  exitCode: number;
  sessionId?: string;
  completedTool: boolean;
}

function redact(text: string): string {
  return text.replaceAll(homedir(), "<home>").replace(/\/Users\/[^/\s]+/g, "<home>");
}

function bounded(text: string, limit = 320): string {
  const clean = redact(text).replace(/[\r\n\t]+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(block => block && typeof block === "object" && (block as { type?: string }).type === "text")
    .map(block => String((block as { text?: string }).text ?? "")).join("");
}

async function consumeLines(stream: ReadableStream<Uint8Array>, consume: (line: string) => void, chunk?: (value: Uint8Array) => void) {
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
      for (const line of lines) consume(line);
      if (done) break;
    }
    if (pending) consume(pending);
  } finally {
    reader.releaseLock();
  }
}

function toolSummary(name: string, args: Record<string, unknown>): string {
  if (name === "read" || name === "write") return bounded(String(args.path ?? ""));
  if (name === "audit_read") return bounded((Array.isArray(args.paths) ? args.paths : []).map(String).join(", "));
  if (name === "bash") return bounded(String(args.command ?? ""));
  if (name === "edit") return "1 file";
  return bounded(Object.keys(args).sort().join(", "));
}

function renderToolStart(event: Record<string, unknown>, status: (message: string) => void) {
  const name = String(event.toolName ?? "tool");
  const args = event.args && typeof event.args === "object" ? event.args as Record<string, unknown> : {};
  if (name === "read") status(`→ Read ${bounded(String(args.path ?? ""))}`);
  else if (name === "audit_read") {
    const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
    status(`→ Read${paths.length ? ` ${bounded(paths.join(", "))}` : ""}`);
  } else if (name === "bash") status(`$ ${bounded(String(args.command ?? ""))}`);
  else if (name === "edit") status("% Patch 1 file");
  else if (name === "write") status(`% Write ${bounded(String(args.path ?? ""))}`);
  else status(`→ ${name}${Object.keys(args).length ? ` ${toolSummary(name, args)}` : ""}`);
}

function renderToolResult(event: Record<string, unknown>, status: (message: string) => void) {
  const name = String(event.toolName ?? "tool");
  const result = event.result;
  const text = result && typeof result === "object" ? contentText((result as { content?: unknown }).content) : "";
  if (!event.isError && ["read", "audit_read", "edit", "write"].includes(name)) return;
  if (text) status(text.length > 1000 ? `${text.slice(0, 1000)}\n[... ${text.length - 1000} characters omitted]` : text);
}

export async function runPi(options: RunnerOptions): Promise<RunnerResult> {
  const status = options.status ?? (() => {});
  const slash = options.model.indexOf("/");
  const provider = slash < 0 ? "cliproxy" : options.model.slice(0, slash);
  const model = slash < 0 ? options.model : options.model.slice(slash + 1);
  const extension = options.extension ?? join(import.meta.dir, "../../extensions/audit-read.ts");
  const argv = [options.piBin ?? "pi", "--mode", "json", "--provider", provider, "--model", model,
    "--thinking", options.thinking, "--no-mcp", "--extension", extension, "--tools", "audit_read"];
  const maxOperationalEvents = options.maxOperationalEvents ?? 200;
  if (!Number.isSafeInteger(maxOperationalEvents) || maxOperationalEvents < 0) throw new Error("Operational event limit must be a non-negative integer.");
  if (options.signal?.aborted) {
    options.logger?.debug("cancellation_requested", { phase: "before_spawn", elapsed_ms: 0 });
    status("pi cancelled before spawn");
    return { answer: "", stderr: "pi cancelled before spawn\n", exitCode: 130, completedTool: false };
  }
  status(`> build · ${model}`);
  const child = Bun.spawn(argv, { cwd: options.directory, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const childStarted = performance.now();
  let operationalError: Error | undefined;
  let rawError: Error | undefined;
  let streamError: Error | undefined;
  let stdinError: Error | undefined;
  let childExited = false;
  let termination: "timeout" | "cancelled" | "log_failure" | "stream_failure" | "stdin_failure" | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let noisyEvents = 0;
  let omittedEvents = 0;

  const report = (event: string, context: Record<string, string | number | boolean | null> = {}) => {
    if (operationalError || !options.logger) return;
    try { options.logger.debug(event, context); }
    catch (error) {
      operationalError = error instanceof Error ? error : new Error(String(error));
      status(`Operational log failure: ${operationalError.message}`);
      requestTermination("log_failure");
    }
  };

  const reportNoisy = (event: string, context: Record<string, string | number | boolean | null> = {}): boolean => {
    if (noisyEvents >= maxOperationalEvents) {
      omittedEvents++;
      return false;
    }
    noisyEvents++;
    report(event, context);
    return true;
  };

  function requestTermination(reason: "timeout" | "cancelled" | "log_failure" | "stream_failure" | "stdin_failure") {
    if (childExited || termination) return;
    termination = reason;
    report(reason === "timeout" ? "timeout" : reason === "cancelled" ? "cancellation_requested" : reason, {
      elapsed_ms: Math.round(performance.now() - childStarted),
    });
    report("signal_sent", { signal: "SIGTERM", reason });
    child.kill("SIGTERM");
    killTimer = setTimeout(() => {
      if (childExited) return;
      report("kill_fallback", { signal: "SIGKILL", reason, grace_ms: options.killGraceMs ?? 2_000 });
      child.kill("SIGKILL");
    }, options.killGraceMs ?? 2_000);
  }

  report("child_start", {
    pid: child.pid,
    cwd: bounded(options.directory, 500),
    provider: bounded(provider, 200),
    model: bounded(model, 200),
    thinking: options.thinking,
    prompt_bytes: Buffer.byteLength(options.prompt),
  });
  const stderrParts: string[] = [];
  const answers: string[] = [];
  const pendingTools = new Map<string, { event: Record<string, unknown>; started: number }>();
  let thinkingStarted: number | undefined;
  let lastRenderedActivity: "none" | "tool" | "reasoning" = "none";
  let sessionId: string | undefined;
  let sessionRecorded = false;
  let assistantStopReason: string | undefined;
  let providerFailed = false;
  let providerErrorRecorded = false;
  let completedTool = false;
  const timeoutMs = options.timeoutMs ?? 900_000;
  timeoutTimer = setTimeout(() => requestTermination("timeout"), timeoutMs);
  const abort = () => requestTermination("cancelled");
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();

  let stdinClosed = false;
  const closeStdin = async () => {
    if (stdinClosed) return;
    await child.stdin.end();
    stdinClosed = true;
  };
  const stdinPromise = (async () => {
    try {
      if (!termination) await child.stdin.write(options.prompt);
      await closeStdin();
    } catch (error) {
      if (!termination) {
        stdinError = error instanceof Error ? error : new Error(String(error));
        status(`Pi stdin failure: ${stdinError.message}`);
        requestTermination("stdin_failure");
      }
      try { await closeStdin(); }
      catch (closeError) {
        if (stdinError) stdinError = new Error(`${stdinError.message}; could not close Pi stdin: ${closeError instanceof Error ? closeError.message : String(closeError)}`);
      }
    }
  })();

  const stderrPromise = consumeLines(child.stderr, raw => {
    const line = redact(raw);
    stderrParts.push(line + "\n");
    if (reportNoisy("child_stderr", { preview: bounded(line, 500) })) status(line);
  }).catch(error => {
    streamError = error instanceof Error ? error : new Error(String(error));
    status(`Pi stderr stream failure: ${streamError.message}`);
    requestTermination("stream_failure");
  });
  const stdoutPromise = consumeLines(child.stdout, raw => {
    let event: Record<string, unknown>;
    try { event = JSON.parse(raw) as Record<string, unknown>; }
    catch {
      stderrParts.push(raw + "\n");
      if (reportNoisy("stdout_non_json", { preview: bounded(raw, 500) })) status(raw);
      return;
    }
    const type = event.type;
    if (type === "session") {
      if (!sessionRecorded) {
        sessionId = typeof event.id === "string" ? event.id : undefined;
        sessionRecorded = true;
        report("session", { session_id: bounded(sessionId ?? "", 500) });
        if (sessionId) {
          status(`session · ${sessionId}`);
          status("");
          lastRenderedActivity = "none";
        }
      }
    } else if (type === "message_update") {
      const update = event.assistantMessageEvent as Record<string, unknown> | undefined;
      if (update?.type === "thinking_start") {
        thinkingStarted = performance.now();
        reportNoisy("thinking_start");
        if (lastRenderedActivity === "tool") status("");
        if (options.reasoning) options.reasoning.start();
        else status("Thinking…");
        lastRenderedActivity = "reasoning";
      } else if (update?.type === "thinking_delta") {
        options.reasoning?.delta(String(update.delta ?? ""));
      } else if (update?.type === "thinking_end") {
        const duration = thinkingStarted === undefined ? null : Math.round(performance.now() - thinkingStarted);
        reportNoisy("thinking_end", { duration_ms: duration });
        if (options.reasoning) options.reasoning.end(duration);
        else if (duration !== null) status(`Thinking · ${formatThoughtDuration(duration)}`);
        thinkingStarted = undefined;
      } else if (update?.type === "error") {
        const error = String(update.error ?? update.reason ?? "provider stream error");
        providerFailed = true;
        stderrParts.push(error + "\n");
        if (!providerErrorRecorded) {
          providerErrorRecorded = true;
          report("provider_error", { error: bounded(error, 500) });
          status(error);
        } else omittedEvents++;
      }
    } else if (type === "tool_execution_start") {
      const id = String(event.toolCallId ?? "");
      const name = String(event.toolName ?? "tool");
      const args = event.args && typeof event.args === "object" ? event.args as Record<string, unknown> : {};
      pendingTools.set(id, { event, started: performance.now() });
      if (reportNoisy("tool_start", { tool_call_id: id, tool: name, summary: toolSummary(name, args) })) {
        if (lastRenderedActivity === "reasoning") status("");
        renderToolStart(event, status);
        lastRenderedActivity = "tool";
      }
    } else if (type === "tool_execution_end") {
      completedTool = true;
      const id = String(event.toolCallId ?? "");
      const pending = pendingTools.get(id);
      pendingTools.delete(id);
      const started = pending?.event ?? {};
      const name = String(event.toolName ?? started.toolName ?? "tool");
      const args = event.args && typeof event.args === "object" ? event.args as Record<string, unknown>
        : started.args && typeof started.args === "object" ? started.args as Record<string, unknown> : {};
      if (reportNoisy("tool_end", { tool_call_id: id, tool: name, summary: toolSummary(name, args), error: Boolean(event.isError), duration_ms: pending ? Math.round(performance.now() - pending.started) : null })) {
        renderToolResult({ ...started, ...event, args }, status);
      }
    } else if (type === "message_end") {
      const message = event.message as Record<string, unknown> | undefined;
      if (message?.role !== "assistant") return;
      const stopReason = String(message.stopReason ?? event.stopReason ?? "unknown");
      assistantStopReason = stopReason;
      const text = contentText(message.content);
      if (text) answers.push(text);
      if (stopReason === "error") {
        const error = String(message.errorMessage ?? message.rawStopReason ?? event.errorMessage ?? event.rawStopReason ?? "pi provider error");
        providerFailed = true;
        if (!stderrParts.join("").includes(error)) stderrParts.push(error + "\n");
        if (!providerErrorRecorded) {
          providerErrorRecorded = true;
          report("provider_error", { error: bounded(error, 500) });
          status(error);
        } else omittedEvents++;
      }
    }
  }, chunk => {
    if (rawError || !options.rawLog) return;
    try { options.rawLog.write(chunk); }
    catch (error) {
      rawError = error instanceof Error ? error : new Error(String(error));
      status(`Raw Pi log failure: ${rawError.message}`);
      report("raw_log_failure", { error: bounded(rawError.message, 500) });
      requestTermination("log_failure");
    }
  }).catch(error => {
    streamError = error instanceof Error ? error : new Error(String(error));
    status(`Pi stdout stream failure: ${streamError.message}`);
    requestTermination("stream_failure");
  });

  const exitCodePromise = child.exited.then(code => {
    childExited = true;
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (killTimer) clearTimeout(killTimer);
    return code;
  });
  let processExitCode: number;
  try {
    [processExitCode] = await Promise.all([exitCodePromise, stdoutPromise, stderrPromise, stdinPromise]);
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (killTimer) clearTimeout(killTimer);
    options.signal?.removeEventListener("abort", abort);
    try { await closeStdin(); }
    catch (error) {
      if (!termination || termination === "stdin_failure") stdinError ??= error instanceof Error ? error : new Error(String(error));
    }
  }
  let exitCode = processExitCode;
  if (thinkingStarted !== undefined) {
    options.reasoning?.end(Math.round(performance.now() - thinkingStarted));
    thinkingStarted = undefined;
  }
  if (termination === "timeout") {
    const message = `pi timed out after ${Math.floor(timeoutMs / 1000)} seconds`;
    stderrParts.push(message + "\n");
    status(message);
    exitCode = 124;
  } else if (termination === "cancelled" || options.signal?.aborted) exitCode = 130;
  else if (providerFailed && exitCode === 0) exitCode = 3;
  if (assistantStopReason !== undefined) report("assistant_stop", { stop_reason: bounded(assistantStopReason, 200) });
  if (omittedEvents) report("events_omitted", { count: omittedEvents, limit: maxOperationalEvents });
  report("child_exit", { pid: child.pid, process_exit_code: processExitCode, exit_code: exitCode, termination: termination ?? "normal", duration_ms: Math.round(performance.now() - childStarted) });
  if (rawError) throw new Error(`Could not write raw Pi log: ${rawError.message}`);
  if (operationalError) throw new Error(`Could not write operational log: ${operationalError.message}`);
  if (stdinError) throw new Error(`Could not send Pi prompt: ${stdinError.message}`);
  if (streamError) throw new Error(`Could not consume Pi output: ${streamError.message}`);
  return { answer: answers.join("\n\n"), stderr: stderrParts.join(""), exitCode, sessionId, completedTool };
}

export function isBlocked(output: string, error: string): boolean {
  const joined = `${output}${error}`.toLowerCase();
  const markers = ["blocked by the provider's content filter", "content_filter", "content filter", "cyber_policy", "usage policy", "policy violation", "policy_error", "fallback_metadata", "fallback metadata"];
  if (markers.some(marker => joined.includes(marker))) return true;
  if (/["']?stop[_ -]?reason["']?\s*[:=]\s*["']?(?:refusal|safeguard)["']?/.test(joined)) return true;
  if (/(?:blocked|refused|rejected).{0,80}safeguard/s.test(joined) || /safeguard.{0,80}(?:blocked|refused|rejected)/s.test(joined)) return true;
  const refusal = "refus(?:al|ed)|block(?:ed)?|policy|safeguard|content[_ -]?filter";
  return new RegExp(`fallback.{0,200}(?:${refusal})`, "s").test(joined) || new RegExp(`(?:${refusal}).{0,200}fallback`, "s").test(joined);
}
