#!/usr/bin/env bun
import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { audit } from "./audit/audit.ts";
import { mirrorSource } from "./mirror/mirror.ts";
import type { Profile } from "./mirror/profiles.ts";
import { createLogger, createRunFiles, type RunFiles } from "./output/logger.ts";
import { createTerminal, type HelpSpec, type ReportRow } from "./output/terminal.ts";
import { resolveOutsideProvenance, verifyMirrorProvenance } from "./provenance.ts";

const common = {
  help: { type: "boolean", short: "h", description: "Show help" },
  verbose: { type: "boolean", short: "v", description: "Show diagnostic details" },
  "log-file": { type: "string", description: "Readable operational log path", hint: "path" },
} as const;
const mirrorOptions = {
  ...common,
  profile: { type: "string", description: "Select standard, opus, or opus-hardened", hint: "profile" },
  projection: { type: "string", description: "Use a registered audit-only projection", hint: "name" },
  names: { type: "boolean", description: "Apply the neutral filename map" },
  "text-only": { type: "boolean", description: "Remove files containing NUL bytes" },
  only: { type: "string", multiple: true, description: "Keep one file; repeatable", hint: "file" },
  story: { type: "boolean", description: "Replace copied project notes with the neutral story" },
  "no-docs": { type: "boolean", description: "Remove Markdown files" },
  "no-prose": { type: "boolean", description: "Remove Markdown and plain-text files" },
} as const;
const runOptions = {
  ...common,
  dir: { type: "string", description: "Audit mirror directory", hint: "mirror" },
  model: { type: "string", description: "Model; GPT-6.1 Sol defaults to native Codex", hint: "provider/model" },
  backend: { type: "string", description: "Select auto, pi, or codex (default auto)", hint: "backend" },
  thinking: { type: "string", description: "Select low, medium, high, or xhigh", hint: "level" },
  timeout: { type: "string", description: "Limit pack and model stages in seconds (default 900)", hint: "seconds" },
  file: { type: "string", multiple: true, description: "Override an audit source; repeatable", hint: "path" },
  exclude: { type: "string", multiple: true, description: "Exclude a source; repeatable", hint: "path" },
  "include-markdown": { type: "boolean", description: "Allow Markdown audit sources" },
  "single-read": { type: "boolean", description: "Deliver the full Opus Repomix bundle in one audit_read call" },
  cipher: { type: "boolean", description: "Use the configured substitution legend" },
  "raw-log-file": { type: "string", description: "Exact raw provider JSONL path", hint: "path" },
} as const;

function rows(options: Record<string, { description: string; hint?: string; short?: string }>) {
  return Object.entries(options).map(([name, option]) => ({
    label: `${option.short ? `-${option.short}, ` : ""}--${name}${option.hint ? ` <${option.hint}>` : ""}`,
    description: option.description,
  }));
}
const rootHelp: HelpSpec = {
  description: "Create neutral source mirrors and run bounded source audits.",
  usage: "source-audit <mirror|run> [options]",
  sections: [{ title: "COMMANDS", rows: [
    { label: "mirror SOURCE OUTPUT", description: "Copy and sanitize a source tree" },
    { label: "run PROMPT OUTPUT --dir MIRROR", description: "Pack named sources and run the audit" },
  ] }],
};
const mirrorHelp: HelpSpec = { description: "Copy a source tree into a neutral audit mirror.", usage: "source-audit mirror SOURCE OUTPUT [options]", sections: [{ title: "OPTIONS", rows: rows(mirrorOptions) }] };
const runHelp: HelpSpec = { description: "Run a source audit and write its transcript.", usage: "source-audit run PROMPT OUTPUT --dir MIRROR [options]", sections: [{ title: "OPTIONS", rows: rows(runOptions) }] };

function displayPath(path: string): string {
  const absolute = resolve(path);
  const rel = relative(process.cwd(), absolute);
  return rel && !rel.startsWith("..") ? rel : absolute.split("/").at(-1) ?? path;
}

function statusRows(terminal: ReturnType<typeof createTerminal>, rows: readonly ReportRow[]): void {
  const width = Math.max(10, ...rows.map(row => row.label.length)) + 3;
  for (const row of rows) terminal.status(`${row.label.padEnd(width)}${row.value}`, row.tone);
}

function provenanceStatus(terminal: ReturnType<typeof createTerminal>, details: {
  source: string; state: "recorded" | "verified" | "unbound"; fileCount?: number; manifest?: string;
}): void {
  statusRows(terminal, [
    { label: "Source", value: details.source },
    { label: "Provenance", value: details.fileCount === undefined
      ? details.state : `${details.state} (${details.fileCount} ${details.fileCount === 1 ? "file" : "files"})`,
      tone: details.state === "unbound" ? "warning" : undefined },
    ...(details.manifest ? [{ label: "Manifest", value: details.manifest }] : []),
  ]);
}

function canonicalDestination(path: string): string {
  const absolute = resolve(path);
  const suffix = [basename(absolute)];
  let parent = dirname(absolute);
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    const next = dirname(parent);
    if (next === parent) throw new Error(`Could not resolve destination parent: ${absolute}`);
    suffix.unshift(basename(parent));
    parent = next;
  }
  return resolve(realpathSync(parent), ...suffix);
}

function atOrBelow(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !rel || rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function validateRunPaths(prompt: string, output: string, operational: string, raw: string, live: string, mirror: string): void {
  const destinations = { transcript: output, operational, raw, live };
  const mirrorRoot = realpathSync(mirror);
  const paths = {
    prompt: realpathSync(prompt),
    ...Object.fromEntries(Object.entries(destinations).map(([label, path]) => [label, canonicalDestination(path)])),
  };
  const seen = new Map<string, string>();
  for (const [label, path] of Object.entries(paths)) {
    const previous = seen.get(path);
    if (previous) throw new Error(`${previous} and ${label} resolve to the same path: ${path}`);
    seen.set(path, label);
  }
  for (const [label, path] of Object.entries(paths).filter(([label]) => label !== "prompt")) {
    if (atOrBelow(mirrorRoot, path)) throw new Error(`${label} destination must be outside the audited mirror: ${path}`);
  }
  for (const [label, path] of Object.entries(destinations)) {
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error(`Refusing to overwrite existing ${label} file: ${path}`);
  }
}

type RunFilesFactory = typeof createRunFiles;

export async function main(argv: string[], terminal = createTerminal(), signal?: AbortSignal, runFilesFactory: RunFilesFactory = createRunFiles): Promise<number> {
  if (!argv.length || argv[0] === "--help" || argv[0] === "-h") { terminal.help(rootHelp); return 0; }
  const command = argv[0];
  const args = argv.slice(1);
  const flags = args.slice(0, args.indexOf("--") < 0 ? args.length : args.indexOf("--"));
  let verbose = flags.some(value => value === "--verbose" || value === "-v");
  let log: ReturnType<typeof createLogger> | undefined;
  try {
    if (command === "mirror") {
      const { values, positionals } = parseArgs({ args, options: mirrorOptions, allowPositionals: true, strict: true });
      verbose = Boolean(values.verbose);
      if (values.help) { terminal.help(mirrorHelp); return 0; }
      if (positionals.length !== 2) throw new Error("Supply SOURCE and OUTPUT. Run `source-audit mirror --help` for usage.");
      const profile = (values.profile ?? "standard") as Profile;
      if (!["standard", "opus", "opus-hardened"].includes(profile)) throw new Error("--profile must be standard, opus, or opus-hardened");
      log = createLogger({ terminal, verbose, logFile: values["log-file"] });
      log.debug("mirror_started", { source: positionals[0]!, output: positionals[1]!, profile });
      const result = await mirrorSource(positionals[0]!, positionals[1]!, { profile, projection: values.projection, names: values.names, textOnly: values["text-only"], only: values.only, story: values.story, noDocs: values["no-docs"], noProse: values["no-prose"] });
      log.debug("mirror_completed", { output: result.output });
      statusRows(terminal, [{ label: "Mirror", value: result.output }]);
      provenanceStatus(terminal, {
        source: result.provenance.manifest.source.id,
        state: "recorded",
        fileCount: result.provenance.manifest.mirror.files.length,
        manifest: result.provenance.path,
      });
      terminal.result(displayPath(result.output));
      return 0;
    }
    if (command === "run") {
      const { values, positionals } = parseArgs({ args, options: runOptions, allowPositionals: true, strict: true });
      verbose = Boolean(values.verbose);
      if (values.help) { terminal.help(runHelp); return 0; }
      if (positionals.length !== 2 || !values.dir) throw new Error("Supply PROMPT and OUTPUT with --dir MIRROR. Run `source-audit run --help` for usage.");
      const thinking = values.thinking ?? "high";
      if (!["low", "medium", "high", "xhigh"].includes(thinking)) throw new Error("--thinking must be low, medium, high, or xhigh");
      const model = values.model ?? "cliproxy/claude-opus-5-5";
      const backend = values.backend ?? "auto";
      if (!["auto", "pi", "codex"].includes(backend)) throw new Error("--backend must be auto, pi, or codex");
      const nativeModel = model.split("/").at(-1)?.toLowerCase() === "gpt-6.1-sol";
      if (backend === "codex" && !nativeModel) throw new Error("--backend codex currently supports only gpt-6.1-sol");
      const selectedBackend: "pi" | "codex" = backend === "auto" ? nativeModel ? "codex" : "pi" : backend as "pi" | "codex";
      const timeout = values.timeout;
      if (timeout !== undefined && (!/^[1-9]\d*$/.test(timeout) || Number(timeout) > 2_147_483)) {
        throw new Error("--timeout must be an integer from 1 to 2147483 seconds");
      }
      const timeoutMs = timeout === undefined ? undefined : Number(timeout) * 1000;
      const promptFile = resolve(positionals[0]!);
      const outputFile = resolve(positionals[1]!);
      const operationalFile = resolve(values["log-file"] ?? `${outputFile}.run.log`);
      const rawFile = resolve(values["raw-log-file"] ?? `${outputFile}.${selectedBackend}.jsonl`);
      const liveFile = resolve(`${outputFile}.live.log`);
      if (!statSync(promptFile, { throwIfNoEntry: false })?.isFile()) throw new Error(`${displayPath(promptFile)} is not a file`);
      if (!statSync(values.dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${displayPath(values.dir)} is not a directory`);
      const provenance = await verifyMirrorProvenance(values.dir);
      const canonicalPromptFile = await resolveOutsideProvenance(values.dir, promptFile, "Task prompt");
      validateRunPaths(canonicalPromptFile, outputFile, operationalFile, rawFile, liveFile, values.dir);
      const files: RunFiles = runFilesFactory({ transcriptFile: outputFile, operationalFile, rawFile, liveFile, terminal, verbose });
      log = files.logger;
      const runTerminal = files.terminal;
      const runStartedAt = performance.now();
      let decision: { exitCode: number; outcome: string; answer?: string; error?: string };
      try {
        statusRows(runTerminal, [
          { label: "Run", value: log.runId },
          { label: "Transcript", value: outputFile },
          { label: "Live log", value: liveFile },
          { label: "Operations", value: operationalFile },
          { label: "Raw events", value: rawFile },
          { label: "Backend", value: selectedBackend === "codex" ? "Codex (Sleev)" : "Pi" },
        ]);
        runTerminal.status("");
        if (provenance.status === "verified") {
          provenanceStatus(runTerminal, {
            source: provenance.manifest.source.id,
            state: "verified",
            fileCount: provenance.fileCount,
            manifest: provenance.manifestPath,
          });
          log.debug("provenance_verified", {
            source_id: provenance.manifest.source.id,
            manifest: provenance.manifestPath,
            manifest_sha256: provenance.manifestSha256,
            mirror_files: provenance.fileCount,
            source_files: provenance.sourceFileCount,
            profile: provenance.manifest.mirror.profile,
            runtime_build_id: provenance.manifest.runtime?.buildId ?? null,
            runtime_btf_sha256: provenance.manifest.runtime?.btfSha256 ?? null,
          });
        } else {
          provenanceStatus(runTerminal, { source: "unknown", state: "unbound" });
          log.warning("provenance_unbound", { directory: resolve(values.dir) }, "Mirror has no provenance receipt");
        }
        runTerminal.status("");
        log.debug("run_start", { prompt: promptFile, transcript: outputFile, operational_log: operationalFile, live_log: liveFile, raw_log: rawFile, backend: selectedBackend, model, timeout_ms: timeoutMs ?? 900_000 });
        const outcome = await audit({ promptFile: canonicalPromptFile, transcript: files.transcript, transcriptHeader: provenance.transcriptHeader, provenance, directory: values.dir, model, backend: selectedBackend, thinking: thinking as "low" | "medium" | "high" | "xhigh", timeoutMs, files: values.file, exclude: values.exclude, includeMarkdown: values["include-markdown"], singleRead: values["single-read"], cipher: values.cipher, signal, status: message => runTerminal.status(message), reasoning: runTerminal.reasoning, logger: log.child("audit"), rawLog: files.rawLog });
        if (outcome.kind === "completed") decision = { exitCode: 0, outcome: "completed", answer: outcome.answer };
        else if (outcome.kind === "provider-block") decision = { exitCode: 4, outcome: "provider_block", error: `Provider block (${outcome.stage}): ${outcome.evidence || "no evidence text"}` };
        else if (outcome.kind === "model-refusal") decision = { exitCode: 5, outcome: "model_refusal", error: outcome.text };
        else {
          const exitCode = outcome.exitCode === 130 ? 130 : 3;
          decision = { exitCode, outcome: exitCode === 130 ? "cancelled" : "infra_error", error: outcome.message };
        }
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        decision = { exitCode: signal?.aborted ? 130 : 3, outcome: signal?.aborted ? "cancelled" : "infra_error", error: text };
      }
      const finalizationErrors: string[] = [];
      for (const [name, resource] of [["transcript", files.transcript], ["raw provider log", files.rawLog]] as const) {
        try { resource.close(); }
        catch (error) { finalizationErrors.push(`Could not close ${name}: ${error instanceof Error ? error.message : String(error)}`); }
      }
      if (finalizationErrors.length) {
        decision = { exitCode: 3, outcome: "infra_error", error: [decision.error, ...finalizationErrors].filter(Boolean).join("; ") };
        try { log.error("finalization_failed", { error: finalizationErrors.join("; ") }, finalizationErrors.join("; ")); }
        catch (error) { finalizationErrors.push(`Could not record finalization failure: ${error instanceof Error ? error.message : String(error)}`); }
      }
      try { log.debug("run_end", { outcome: decision.outcome, exit_code: decision.exitCode, duration_ms: Math.round(performance.now() - runStartedAt) }); }
      catch (error) { finalizationErrors.push(`Could not write final run event: ${error instanceof Error ? error.message : String(error)}`); }
      try { log.close(); }
      catch (error) { finalizationErrors.push(`Could not close operational log: ${error instanceof Error ? error.message : String(error)}`); }
      log = undefined;
      try { files.liveLog.close(); }
      catch (error) { finalizationErrors.push(`Could not close live log: ${error instanceof Error ? error.message : String(error)}`); }
      if (finalizationErrors.length && decision.exitCode !== 3) {
        decision = { exitCode: 3, outcome: "infra_error", error: [decision.error, ...finalizationErrors].filter(Boolean).join("; ") };
      } else if (finalizationErrors.length) {
        decision.error = [decision.error, ...finalizationErrors.filter(error => !decision.error?.includes(error))].filter(Boolean).join("; ");
      }
      if (decision.exitCode === 0) {
        terminal.status("");
        terminal.result(decision.answer ?? "");
      } else terminal.error(decision.error ?? `Run failed with exit code ${decision.exitCode}`);
      return decision.exitCode;
    }
    throw new Error(`Unknown command ${JSON.stringify(command)}. Run \`source-audit --help\` for usage.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (log) {
      try {
        log.error("command_failed", { error: message }, message);
      }
      catch (fileError) { terminal.error(`Could not save diagnostics: ${fileError instanceof Error ? fileError.message : String(fileError)}`); }
    } else {
      terminal.error(message);
      if (verbose && error instanceof Error && error.stack) terminal.status(error.stack, "muted");
    }
    return signal?.aborted ? 130 : 2;
  } finally {
    try { log?.close(); }
    catch (error) { terminal.error(`Could not close operational log: ${error instanceof Error ? error.message : String(error)}`); }
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try { process.exitCode = await main(process.argv.slice(2), createTerminal(), controller.signal); }
  finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
  }
}
