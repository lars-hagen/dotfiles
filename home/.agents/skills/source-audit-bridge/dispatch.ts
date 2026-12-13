#!/usr/bin/env bun
// Compose an implementation dispatch from repo facts, save it verbatim, run it
// through T3 or the audit bridge, and append the outcome to the rejection map.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifyT3, runT3Dispatch, sendT3Turn } from "./src/dispatch/t3.ts";
import { objectiveHits, shouldContinue, splitTurns } from "./src/dispatch/turns.ts";

const ROOT = new URL(".", import.meta.url).pathname.replace(/\/$/, "");
const STAGE: Record<number, [string, string]> = {
  0: ["Accepted", "Accepted"],
  2: ["Invalid input", "Invalid"],
  3: ["Authentication / quota / adapter", "Infrastructure"],
  4: ["Dispatch / before first read", "Content block"],
  5: ["Model response", "Model-written refusal"],
  130: ["Interruption", "Interrupted"],
};

const BOOLEAN = new Set(["dry-run"]);

function parse(argv: string[]) {
  const opts: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) throw new Error(`Bad argument ${token}`);
    const key = token.slice(2);
    if (BOOLEAN.has(key)) {
      opts[key] = "";
      continue;
    }
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`${token} requires a value`);
    opts[key] = value;
    i++;
  }
  return opts;
}

const SUBCOMMANDS = new Set(["compose", "record"]);
const argv = process.argv.slice(2);
const sub = SUBCOMMANDS.has(argv[0]!) ? argv[0] : undefined;
const opts = parse(sub ? argv.slice(1) : argv);
const dryRun = "dry-run" in opts;
const taskPath = opts.task;
const backend = opts.backend ?? "t3";
if (!new Set(["t3", "bridge"]).has(backend)) throw new Error("--backend must be t3 or bridge");
const model = opts.model || (backend === "bridge" ? "cliproxy/claude-opus-5-5" : "project default");
const rawLabel = opts.label || taskPath?.split("/").pop()?.replace(/\.txt$/, "") || "dispatch";
const label = rawLabel.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^\.+/, "") || "dispatch";
if (!sub && !taskPath) throw new Error("--task is required");
if (!sub && backend === "bridge" && !opts.dir) throw new Error("--dir is required with --backend bridge");
if (!sub && backend === "t3" && !!opts.provider !== !!opts.model) throw new Error("--provider and --model go together");
if (!sub && backend === "t3" && opts.dir) throw new Error("--dir is for --backend bridge; use --project with T3");

const task = taskPath ? readFileSync(taskPath, "utf8").trim() : "";
if (!sub && !task) throw new Error("--task must contain a non-empty task");
const envelope = opts.envelope ? readFileSync(opts.envelope, "utf8").trim() : "";
const composed = envelope ? `${envelope}\n\n${task}` : task;
const payload = `${composed}\n`;
const laterTurns = opts.turns ? splitTurns(readFileSync(opts.turns, "utf8")) : [];
if (opts.turns && !laterTurns.length) throw new Error("--turns must contain at least one follow-up turn");
if (opts.turns && backend !== "t3") throw new Error("--turns is for --backend t3");
if (opts.objective) {
  const hits = objectiveHits([composed, ...laterTurns], opts.objective);
  if (hits.length) throw new Error(`--objective must not appear in the dispatch text (${hits.length} turn(s) contain it)`);
}

const date = new Date().toLocaleDateString("en-CA");
const baseRunId = `${date}-${label}`;
let runId = baseRunId;
for (let suffix = 2; existsSync(join(ROOT, "runs", runId)); suffix++) runId = `${baseRunId}-${suffix}`;
const row = `| ${runId} | dispatch.ts, ${label} | ${model} | unknown | unknown | unknown | ${envelope ? "envelope + task" : "task only"} | pending |`;

if (dryRun) {
  console.log(payload.trimEnd());
  laterTurns.forEach((turn, i) => console.log(`\n[follow-up ${i + 2}]\n${turn}`));
  console.log(`\n${row}`);
  process.exit(0);
}

const runDir = join(ROOT, "runs", runId);
mkdirSync(runDir, { recursive: true, mode: 0o700 });
const mapPath = join(ROOT, "docs", "rejection-map.md");
const appendRow = (text: string) => {
  const map = existsSync(mapPath) ? readFileSync(mapPath, "utf8") : "";
  writeFileSync(mapPath, `${map.endsWith("\n") ? map : `${map}\n`}${text}\n`);
};

if (sub === "compose") {
  writeFileSync(join(runDir, "prompt.txt"), payload, { mode: 0o600 });
  laterTurns.forEach((turn, i) => writeFileSync(join(runDir, `turn-${i + 2}.txt`), `${turn}\n`, { mode: 0o600 }));
  console.log(`Run dir: ${runDir}`);
  console.log(`Step 1: delegate_task, provider ${opts.provider ?? "project default"}, model ${model}, prompt from prompt.txt`);
  laterTurns.forEach((_, i) => console.log(`Step ${i + 2}: t3_thread_send the contents of turn-${i + 2}.txt to the returned thread id, mode queue`));
  console.log(`Last: dispatch.ts record --run ${runId} --thread LINK --stages "..." --category "..." --status "..." --model ${model}`);
  process.exit(0);
}

if (sub === "record") {
  for (const key of ["run", "thread", "stages", "category", "status"]) if (!opts[key]) throw new Error(`record requires --${key}`);
  appendRow(`| ${opts.run} | ${opts.thread} | ${opts.model || "project default"} | ${opts.stages} | ${opts.trigger || (envelope ? "envelope + task" : "task only")} | ${opts.category} | ${opts.control || "MCP dispatch from this session"} | ${opts.status} |`);
  console.log(`Recorded ${opts.run}`);
  process.exit(0);
}

const promptFile = join(runDir, "prompt.txt");
const outputFile = join(runDir, "transcript.txt");
writeFileSync(promptFile, payload, { mode: 0o600 });
console.error(`Prompt: ${promptFile}`);
console.error(`Transcript: ${outputFile}`);
if (backend === "t3") console.error(`T3 result: ${join(runDir, "t3-result.json")}`);

let finalRow: string;
let exitCode: number;
if (backend === "t3") {
  const result = runT3Dispatch({
    prompt: payload,
    project: opts.project ?? process.cwd(),
    title: opts.title ?? `Source audit: ${label}`,
    provider: opts.provider,
    model: opts.model,
    t3Bin: opts["t3-bin"],
  });
  const resultFile = join(runDir, "t3-result.json");
  const threadFile = join(runDir, "t3-thread.json");
  writeFileSync(resultFile, result.startStdout, { mode: 0o600 });
  if (result.showStdout) writeFileSync(threadFile, result.showStdout, { mode: 0o600 });
  const results = [{ prompt: payload, result, classification: classifyT3(result) }];
  const threadId = result.payload?.threadId;
  while (results.length <= laterTurns.length && shouldContinue(results[results.length - 1]!.classification.exitCode)) {
    const turn = laterTurns[results.length - 1];
    if (!turn || !threadId) break;
    const turnPrompt = `${turn}\n`;
    const sent = sendT3Turn({ threadId, message: turnPrompt, t3Bin: opts["t3-bin"] });
    results.push({ prompt: turnPrompt, result: sent, classification: classifyT3(sent) });
  }
  const transcript = results
    .map((entry, i) => `=== turn ${i + 1} (status=${entry.result.payload?.status ?? "unknown"}, exit=${entry.result.startExitCode}, ${entry.classification.category.toLowerCase()}) ===\nthread: ${entry.result.payload?.threadId ?? "unknown"}\n--- prompt ---\n${entry.prompt.trimEnd()}\n--- reply ---\n${entry.result.payload?.reply ?? ""}\n--- stderr ---\n${[entry.result.payload?.error, entry.result.stderr, entry.result.parseError].filter(Boolean).join("\n")}\n`)
    .join("\n");
  writeFileSync(outputFile, transcript, { mode: 0o600 });
  for (const entry of results) {
    if (entry.result.payload?.reply) process.stdout.write(`${entry.result.payload.reply}\n`);
  }
  if (result.threadLink) console.error(`T3 thread: ${result.threadLink}`);
  const final = results[results.length - 1]!;
  const stages = results.map((entry, i) => `turn ${i + 1}: ${entry.classification.stage}`).join("; ");
  const source = result.threadLink ?? result.payload?.threadId ?? `dispatch.ts, ${label}`;
  const trigger = `${envelope ? "envelope + task" : "task only"}${laterTurns.length ? ` + ${laterTurns.length} follow-up` : ""}`;
  finalRow = `| ${runId} | ${source} | ${model} | ${stages} | ${trigger} | ${final.classification.category.toLowerCase()} | T3 project dispatch | ${final.classification.status}; transcript ${outputFile.replace(ROOT + "/", "")} |`;
  exitCode = final.classification.exitCode;
} else {
  const child = Bun.spawnSync({
    cmd: ["bun", join(ROOT, "src", "cli.ts"), "run", promptFile, outputFile, "--dir", opts.dir!, "--model", model],
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });
  const [stage, category] = STAGE[child.exitCode] ?? ["Unknown", "Unknown"];
  finalRow = row.replace("| pending |", `| ${stage}; ${category.toLowerCase()}; transcript ${outputFile.replace(ROOT + "/", "")} |`);
  exitCode = child.exitCode;
}

appendRow(finalRow);
console.log(finalRow);
process.exit(exitCode);
