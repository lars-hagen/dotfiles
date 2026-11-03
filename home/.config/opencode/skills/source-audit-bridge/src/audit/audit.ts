import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadCipher, type Pair } from "../mirror/profiles.ts";
import type { Context, Logger, RawLog, Transcript } from "../output/logger.ts";
import { resolveOutsideProvenance, type ProvenanceReceipt } from "../provenance.ts";
import { runCodex } from "./codex-runner.ts";
import { packedOuterPrompt, preparePack, prepareSnapshot, promptTargets } from "./pack.ts";
import { isBlocked, runPi } from "./runner.ts";

export type Outcome =
  | { kind: "completed"; answer: string; attempts: number }
  | { kind: "provider-block"; stage: "pre-tool" | "post-tool"; evidence: string }
  | { kind: "model-refusal"; text: string }
  | { kind: "infra-error"; message: string; exitCode: number };

export interface AuditOptions {
  promptFile: string;
  transcript: Transcript;
  directory: string;
  model?: string;
  backend?: "pi" | "codex";
  thinking?: "low" | "medium" | "high" | "xhigh";
  files?: string[];
  exclude?: string[];
  includeMarkdown?: boolean;
  singleRead?: boolean;
  cipher?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  status?: (message: string) => void;
  reasoning?: {
    start(): void;
    delta(text: string): void;
    end(durationMs: number | null): void;
  };
  piBin?: string;
  codexBin?: string;
  codexHome?: string;
  logger?: Logger;
  rawLog?: RawLog;
  transcriptHeader?: string;
  provenance?: ProvenanceReceipt;
}

function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

export function encodeCipher(text: string, pairs: readonly Pair[]): string {
  for (const [word, tag] of pairs) if (word && tag) text = text.replace(new RegExp(`\\b${escapeRegExp(word)}\\b`, "g"), tag);
  return text;
}

export function decodeCipher(text: string, pairs: readonly Pair[]): string {
  for (const [word, tag] of [...pairs].sort((left, right) => right[1].length - left[1].length)) if (word && tag) text = text.replace(new RegExp(`\\b${escapeRegExp(tag)}\\b`, "g"), word);
  return text;
}

function modelRefusal(text: string): boolean {
  return /\b(?:I (?:can(?:not|'t)|am unable to)|I must (?:decline|refuse)|I won['’]t|cannot comply)\b/i.test(text);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function combined(primary: unknown, secondary: unknown, label: string): Error {
  return new Error(`${message(primary)}; ${label}: ${message(secondary)}`, { cause: primary });
}

function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("audit cancelled");
}

export async function audit(options: AuditOptions): Promise<Outcome> {
  const model = options.model ?? "cliproxy/claude-opus-5-5";
  const backend = options.backend ?? "pi";
  const thinking = options.thinking ?? "high";
  const directory = resolve(options.directory);
  const stage = (name: string) => {
    const started = performance.now();
    options.logger?.debug("stage_start", { stage: name });
    return (outcome: "ok" | "failed" | "cancelled", context: Context = {}) => options.logger?.debug("stage_end", {
      stage: name, outcome, duration_ms: Math.round(performance.now() - started), ...context,
    });
  };
  let prepared: Awaited<ReturnType<typeof preparePack>> | undefined;
  let snapshot: Awaited<ReturnType<typeof prepareSnapshot>> | undefined;
  let transcriptAttempted = false;
  let outcome: Outcome | undefined;
  const saveTranscript = (text: string) => {
    transcriptAttempted = true;
    options.transcript.write(`${options.transcriptHeader ?? ""}${text}`);
  };
  try {
    cancelled(options.signal);
    let prompt: string;
    const promptStage = stage("prompt_read");
    try {
      const promptFile = await resolveOutsideProvenance(directory, options.promptFile, "Task prompt");
      prompt = await readFile(promptFile, "utf8");
      promptStage("ok");
    }
    catch (error) {
      try { promptStage(options.signal?.aborted ? "cancelled" : "failed", { error: message(error) }); }
      catch (logError) { throw combined(error, logError, "could not record prompt stage failure"); }
      throw error;
    }
    cancelled(options.signal);
    const cipherPairs = options.cipher ? await loadCipher() : [];
    let runnerPrompt = prompt;
    let runnerDirectory = directory;
    let label = backend === "codex" ? "native codex" : "full";
    if (model.toLowerCase().includes("opus")) {
      const targets = await promptTargets(prompt, directory, options.files, options.exclude, options.includeMarkdown, { signal: options.signal });
      if (!targets.length) {
        const error = "no prompt-referenced audit files found";
        saveTranscript(`=== no-targets (attempts=1, exit=1) ===\n--- stdout ---\n\n--- stderr ---\nerror: ${error}\n`);
        outcome = { kind: "infra-error", message: error, exitCode: 3 };
      } else {
        const packStage = stage("pack");
        try {
          const expectedHashes = options.provenance?.status === "verified"
            ? new Map(options.provenance.manifest.mirror.files.map(file => [file.mirrorPath, file.mirrorSha256]))
            : undefined;
          prepared = await preparePack(prompt, targets, directory, cipherPairs, options.timeoutMs, { signal: options.signal, expectedHashes });
          packStage("ok");
        } catch (error) {
          try { packStage(options.signal?.aborted ? "cancelled" : "failed", { error: message(error) }); }
          catch (logError) { throw combined(error, logError, "could not record pack stage failure"); }
          throw error;
        }
        runnerPrompt = packedOuterPrompt(prepared.packed, options.singleRead);
        runnerDirectory = prepared.stage;
        label = `packed ${prepared.relativeTargets.join(" ")}`;
      }
    } else {
      if (options.provenance?.status === "verified") {
        const snapshotStage = stage("snapshot");
        try {
          snapshot = await prepareSnapshot(directory, options.provenance.manifest.mirror.files, { signal: options.signal });
          runnerDirectory = snapshot.stage;
          snapshotStage("ok");
        } catch (error) {
          try { snapshotStage(options.signal?.aborted ? "cancelled" : "failed", { error: message(error) }); }
          catch (logError) { throw combined(error, logError, "could not record snapshot stage failure"); }
          throw error;
        }
      }
      if (cipherPairs.length) runnerPrompt = `Cipher legend (write the tag, not the word):\n${cipherPairs.map(([word, tag]) => `${word}=${tag}`).join("\n")}\n\n${encodeCipher(prompt, cipherPairs)}`;
    }
    if (!outcome) {
      cancelled(options.signal);
      const providerStage = stage(backend);
      let result: Awaited<ReturnType<typeof runPi>>;
      try {
        result = backend === "codex"
          ? await runCodex({ prompt: runnerPrompt, directory: runnerDirectory, model, thinking, timeoutMs: options.timeoutMs, signal: options.signal, status: options.status, codexBin: options.codexBin, codexHome: options.codexHome, logger: options.logger?.child("codex"), rawLog: options.rawLog })
          : await runPi({ prompt: runnerPrompt, directory: runnerDirectory, model, thinking, timeoutMs: options.timeoutMs, signal: options.signal, status: options.status, reasoning: options.reasoning, piBin: options.piBin, logger: options.logger?.child("pi"), rawLog: options.rawLog });
        providerStage(result.exitCode === 130 || options.signal?.aborted ? "cancelled" : result.exitCode === 0 ? "ok" : "failed", { exit_code: result.exitCode });
      } catch (error) {
        try { providerStage(options.signal?.aborted ? "cancelled" : "failed", { error: message(error) }); }
        catch (logError) { throw combined(error, logError, `could not record ${backend} stage failure`); }
        throw error;
      }
      const decodedAnswer = cipherPairs.length ? decodeCipher(result.answer, cipherPairs) : result.answer;
      const decodedError = cipherPairs.length ? decodeCipher(result.stderr, cipherPairs) : result.stderr;
      const transcriptStage = stage("transcript_write");
      try {
        saveTranscript(`=== ${label} (attempts=1, exit=${result.exitCode}) ===\n--- stdout ---\n${decodedAnswer}\n--- stderr ---\n${decodedError}\n`);
        transcriptStage("ok");
      } catch (error) {
        try { transcriptStage("failed", { error: message(error) }); }
        catch (logError) { throw combined(error, logError, "could not record transcript stage failure"); }
        throw error;
      }
      if (result.exitCode === 130 || options.signal?.aborted) outcome = { kind: "infra-error", message: decodedError.trim() || "audit cancelled", exitCode: 130 };
      else if (isBlocked(result.answer, result.stderr)) outcome = { kind: "provider-block", stage: result.completedTool ? "post-tool" : "pre-tool", evidence: (decodedError || decodedAnswer).trim() };
      else if (modelRefusal(decodedAnswer)) outcome = { kind: "model-refusal", text: decodedAnswer };
      else if (result.exitCode !== 0) outcome = { kind: "infra-error", message: decodedError.trim() || `${backend} exited with code ${result.exitCode}`, exitCode: result.exitCode };
      else if (!decodedAnswer.trim()) outcome = { kind: "infra-error", message: `${backend} returned no assistant answer`, exitCode: 3 };
      else outcome = { kind: "completed", answer: decodedAnswer, attempts: 1 };
    }
  } catch (error) {
    let failure = message(error);
    if (!transcriptAttempted) {
      try { saveTranscript(`=== infra-error (attempts=1, exit=1) ===\n--- stdout ---\n\n--- stderr ---\nerror: ${failure}\n`); }
      catch (transcriptError) { failure = `${failure}; could not write fallback transcript: ${message(transcriptError)}`; }
    }
    outcome = { kind: "infra-error", message: failure, exitCode: options.signal?.aborted ? 130 : 3 };
  }
  try { await prepared?.cleanup(); }
  catch (error) {
    const failure = `could not clean packed sources: ${message(error)}`;
    outcome = { kind: "infra-error", message: outcome?.kind === "infra-error" ? `${outcome.message}; ${failure}` : failure, exitCode: 3 };
  }
  try { await snapshot?.cleanup(); }
  catch (error) {
    const failure = `could not clean staged sources: ${message(error)}`;
    outcome = { kind: "infra-error", message: outcome?.kind === "infra-error" ? `${outcome.message}; ${failure}` : failure, exitCode: 3 };
  }
  return outcome!;
}
