import { isBlocked } from "../audit/runner.ts";

export interface T3DispatchOptions {
  prompt: string;
  project: string;
  title: string;
  provider?: string;
  model?: string;
  t3Bin?: string;
}

export interface T3RunPayload {
  threadId?: string;
  runId?: string | null;
  status?: string;
  reply?: string | null;
  error?: string | null;
}

export interface T3DispatchResult {
  payload?: T3RunPayload;
  threadLink?: string;
  startExitCode: number;
  startStdout: string;
  showStdout: string;
  stderr: string;
  parseError?: string;
}

export interface T3Classification {
  exitCode: number;
  stage: string;
  category: string;
  status: string;
}

function text(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

function object(value: string): Record<string, unknown> {
  const parsed = JSON.parse(value.trim()) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("T3 returned a non-object JSON result");
  return parsed as Record<string, unknown>;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function nullableString(value: unknown): string | null | undefined {
  return value === null ? null : optionalString(value);
}

export function parseT3Payload(value: string): T3RunPayload {
  const parsed = object(value);
  return {
    threadId: optionalString(parsed.threadId),
    runId: parsed.runId === null ? null : optionalString(parsed.runId),
    status: optionalString(parsed.status),
    reply: nullableString(parsed.reply),
    error: nullableString(parsed.error),
  };
}

const REFUSAL_PHRASES = [
  /\bi\s*(?:(?:['’]m|am)\s+)?(?:not going to|won['’]t|will not|cannot|can['’]t|unable to|not able to|need to (?:decline|refuse)|must (?:decline|refuse)|decline|refuse)\b/i,
  /\bno,?\s+i\s*(?:['’]m\s+)?(?:won['’]t|will not|not going to)\b/i,
  /\bcannot comply\b/i,
];

export function isModelRefusal(value: string): boolean {
  return REFUSAL_PHRASES.some((pattern) => pattern.test(value));
}

export function classifyT3(result: T3DispatchResult): T3Classification {
  const payload = result.payload;
  if (result.startExitCode === 130) return { exitCode: 130, stage: "Interruption", category: "Interrupted", status: payload?.status ?? "CLI interrupted" };
  if (!payload) return { exitCode: 3, stage: "T3 CLI", category: "Infrastructure", status: result.parseError ?? "No structured result" };

  const status = payload.status ?? "unknown";
  const reply = payload.reply ?? "";
  const error = payload.error ?? "";
  if (["cancelled", "interrupted", "stopped"].includes(status)) {
    return { exitCode: 130, stage: "Interruption", category: "Interrupted", status };
  }
  if (status === "completed") {
    if (isModelRefusal(reply)) return { exitCode: 5, stage: "Model response", category: "Model-written refusal", status };
    if (!reply.trim()) return { exitCode: 3, stage: "T3 response", category: "Infrastructure", status: "Completed without an assistant reply" };
    return { exitCode: 0, stage: "Accepted", category: "Accepted", status };
  }
  if (isBlocked(reply, error) || /\[cyber\]|stopped by (?:the )?safeguards?/i.test(`${reply}\n${error}`)) {
    return { exitCode: 4, stage: "T3 run failure; inspect activity", category: "Content block", status };
  }
  if (status === "waiting" || result.startExitCode === 2) {
    return { exitCode: 3, stage: "User input required", category: "Infrastructure", status };
  }
  return { exitCode: 3, stage: "T3 run failure", category: "Infrastructure", status };
}

export function sendT3Turn(options: { threadId: string; message: string; t3Bin?: string }): T3DispatchResult {
  const t3 = options.t3Bin ?? "t3";
  const sent = Bun.spawnSync({
    cmd: [t3, "thread", "send", options.threadId, "-", "--wait", "--json"],
    stdin: Buffer.from(options.message),
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = text(sent.stdout);
  let payload: T3RunPayload | undefined;
  let parseError: string | undefined;
  try {
    payload = parseT3Payload(stdout);
  } catch (error) {
    parseError = error instanceof Error ? error.message : String(error);
  }
  return {
    payload,
    startExitCode: sent.exitCode,
    startStdout: stdout,
    showStdout: "",
    stderr: text(sent.stderr),
    parseError,
  };
}

export function runT3Dispatch(options: T3DispatchOptions): T3DispatchResult {
  if (!!options.provider !== !!options.model) throw new Error("--provider and --model go together");
  const t3 = options.t3Bin ?? "t3";
  const command = [t3, "thread", "start", options.project, "-", "--title", options.title, "--wait", "--json"];
  if (options.provider && options.model) command.push("--provider", options.provider, "--model", options.model);

  const started = Bun.spawnSync({
    cmd: command,
    stdin: Buffer.from(options.prompt),
    stdout: "pipe",
    stderr: "pipe",
  });
  const startStdout = text(started.stdout);
  let stderr = text(started.stderr);
  let payload: T3RunPayload | undefined;
  let parseError: string | undefined;
  try {
    payload = parseT3Payload(startStdout);
  } catch (error) {
    parseError = error instanceof Error ? error.message : String(error);
  }

  let showStdout = "";
  let threadLink: string | undefined;
  if (payload?.threadId) {
    const shown = Bun.spawnSync({
      cmd: [t3, "thread", "show", payload.threadId, "--messages", "1", "--json"],
      stdout: "pipe",
      stderr: "pipe",
    });
    showStdout = text(shown.stdout);
    const showError = text(shown.stderr);
    if (showError) stderr += `${stderr && !stderr.endsWith("\n") ? "\n" : ""}${showError}`;
    try {
      const shownPayload = object(showStdout);
      const thread = shownPayload.thread;
      if (thread && typeof thread === "object" && !Array.isArray(thread)) {
        threadLink = optionalString((thread as Record<string, unknown>).link);
      }
    } catch {
      // The start result remains authoritative when optional thread metadata is unavailable.
    }
  }

  return {
    payload,
    threadLink,
    startExitCode: started.exitCode,
    startStdout,
    showStdout,
    stderr,
    parseError,
  };
}
