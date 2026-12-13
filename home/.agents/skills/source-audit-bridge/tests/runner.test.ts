import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audit, decodeCipher, encodeCipher } from "../src/audit/audit.ts";
import { isBlocked, runPi } from "../src/audit/runner.ts";
import { createLogger, createRawLog, createTranscript, type Transcript } from "../src/output/logger.ts";

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function temp() { const path = await mkdtemp(join(tmpdir(), "source-audit-runner-test-")); temporary.push(path); return path; }
async function fake(root: string, body: string) {
  const path = join(root, "pi");
  await writeFile(path, `#!/usr/bin/env bun\n${body}\n`); await chmod(path, 0o755); return path;
}
async function waitFor(path: string, needle: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const text = await readFile(path, "utf8").catch(() => "");
    if (text.includes(needle)) return text;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${needle}`);
}

describe("Pi runner fixtures", () => {
  test("parses JSONL, drains stderr, and renders completed tools", async () => {
    const root = await temp();
    const pi = await fake(root, `
console.error("diagnostic");
console.log(JSON.stringify({type:"session",id:"session-1"}));
console.log(JSON.stringify({type:"tool_execution_start",toolCallId:"t",toolName:"audit_read",args:{paths:["a.c"]}}));
console.log(JSON.stringify({type:"tool_execution_end",toolCallId:"t",toolName:"audit_read",result:{content:[{type:"text",text:"source"}]}}));
console.log(JSON.stringify({type:"message_update",assistantMessageEvent:{type:"thinking_start"}}));
console.log(JSON.stringify({type:"message_update",assistantMessageEvent:{type:"thinking_delta",delta:"checking the graph"}}));
await Bun.sleep(20);
console.log(JSON.stringify({type:"message_update",assistantMessageEvent:{type:"thinking_end"}}));
console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"answer"}],stopReason:"stop"}}));`);
    const statuses: string[] = [];
    const reasoning: string[] = [];
    const result = await runPi({ prompt: "prompt", directory: root, model: "cliproxy/model", thinking: "high", piBin: pi, status: value => statuses.push(value), reasoning: {
      start: () => reasoning.push("start"), delta: text => reasoning.push(text), end: duration => reasoning.push(`end:${duration}`),
    } });
    expect(result).toMatchObject({ answer: "answer", exitCode: 0, sessionId: "session-1", completedTool: true });
    expect(result.stderr).toContain("diagnostic");
    expect(statuses).toContain("session · session-1");
    expect(statuses).toContain("→ Read a.c");
    expect(statuses[statuses.indexOf("→ Read a.c") + 1]).toBe("");
    expect(reasoning).toEqual(["start", "checking the graph", expect.stringMatching(/^end:\d+$/)]);
  });

  test("sends the exact prompt over stdin without placing it in argv", async () => {
    const root = await temp(); const observed = join(root, "observed.json"); const ready = join(root, "ready");
    const prompt = "private prompt\nwith an exact final line";
    const pi = await fake(root, `
await Bun.write(${JSON.stringify(ready)}, "ready");
await Bun.sleep(20);
const stdin = await Bun.stdin.text();
await Bun.write(${JSON.stringify(observed)}, JSON.stringify({argv: process.argv, stdin}));
console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"received"}],stopReason:"stop"}}));`);
    let settled = false;
    const running = runPi({ prompt, directory: root, model: "p/m", thinking: "low", piBin: pi }).finally(() => { settled = true; });
    await waitFor(ready, "ready");
    expect(settled).toBe(false);
    const result = await running;
    const record = JSON.parse(await readFile(observed, "utf8")) as { argv: string[]; stdin: string };
    expect(result).toMatchObject({ answer: "received", exitCode: 0 });
    expect(record.stdin).toBe(prompt);
    expect(record.argv).not.toContain(prompt);
  });

  test("streams raw and operational logs before completion", async () => {
    const root = await temp();
    const pi = await fake(root, `
console.log(JSON.stringify({type:"session",id:"live-session"}));
console.log(JSON.stringify({type:"message_update",assistantMessageEvent:{type:"thinking_start"}}));
await Bun.sleep(100);
console.log(JSON.stringify({type:"message_update",assistantMessageEvent:{type:"thinking_end"}}));
console.log(JSON.stringify({type:"tool_execution_start",toolCallId:"t1",toolName:"audit_read",args:{paths:["a.c"]}}));
console.log(JSON.stringify({type:"tool_execution_end",toolCallId:"t1",toolName:"audit_read",result:{content:[{type:"text",text:"source bytes are not logged operationally"}]}}));
console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"answer"}],stopReason:"stop"}}));`);
    const operational = join(root, "run.log"); const rawPath = join(root, "raw.jsonl");
    const logger = createLogger({ logFile: operational }); const raw = createRawLog(rawPath);
    let settled = false;
    const running = runPi({ prompt: "private prompt bytes", directory: root, model: "p/m", thinking: "high", piBin: pi, logger, rawLog: raw }).finally(() => { settled = true; });
    expect(await waitFor(operational, 'event="thinking_start"')).toContain('event="session"');
    expect(await waitFor(rawPath, '"id":"live-session"')).toContain('"thinking_start"');
    expect(settled).toBe(false);
    const result = await running;
    raw.close(); logger.close();
    expect(result.answer).toBe("answer");
    const operations = await readFile(operational, "utf8");
    expect(operations).toContain('event="thinking_end"');
    expect(operations).toContain('event="tool_start"');
    expect(operations).toContain('event="tool_end"');
    expect(operations).toContain('event="assistant_stop"');
    expect(operations).toContain('event="child_exit"');
    expect(operations).toContain("prompt_bytes=20");
    expect(operations).not.toContain("private prompt bytes");
    expect(operations).not.toContain("source bytes are not logged operationally");
  });

  test("uses a bounded kill fallback after an explicit child-ready handshake", async () => {
    const root = await temp();
    const pi = await fake(root, `
process.on("SIGTERM", () => {});
console.log(JSON.stringify({type:"session",id:"kill-ready"}));
setInterval(() => {}, 1000);`);
    const operational = join(root, "run.log"); const rawPath = join(root, "raw.jsonl");
    const logger = createLogger({ logFile: operational }); const raw = createRawLog(rawPath);
    const controller = new AbortController();
    const running = runPi({ prompt: "p", directory: root, model: "p/m", thinking: "low", piBin: pi, timeoutMs: 5_000, killGraceMs: 20, signal: controller.signal, logger, rawLog: raw });
    await waitFor(rawPath, '"id":"kill-ready"');
    controller.abort();
    const result = await running;
    raw.close(); logger.close();
    expect(result.exitCode).toBe(130);
    expect(await readFile(operational, "utf8")).toContain('event="kill_fallback"');
  });

  test("normalizes timeout exit after draining the child", async () => {
    const root = await temp();
    const pi = await fake(root, `setInterval(() => {}, 1000);`);
    const result = await runPi({ prompt: "p", directory: root, model: "p/m", thinking: "low", piBin: pi, timeoutMs: 20 });
    expect(result.exitCode).toBe(124);
    expect(result.stderr).toContain("timed out");
  });

  test("drains cancellation output and preserves malformed stdout exactly", async () => {
    const root = await temp();
    const pi = await fake(root, `
process.on("SIGTERM", () => { process.stdout.write("final-non-json"); process.exit(0); });
console.log(JSON.stringify({type:"session",id:"cancel-session"}));
setInterval(() => {}, 1000);`);
    const operational = join(root, "run.log"); const rawPath = join(root, "raw.jsonl");
    const logger = createLogger({ logFile: operational }); const raw = createRawLog(rawPath);
    const controller = new AbortController();
    const running = runPi({ prompt: "p", directory: root, model: "p/m", thinking: "low", piBin: pi, signal: controller.signal, logger, rawLog: raw });
    await waitFor(rawPath, '"id":"cancel-session"');
    controller.abort();
    const result = await running;
    raw.close(); logger.close();
    expect(result.exitCode).toBe(130);
    expect(await readFile(rawPath, "utf8")).toEndWith("final-non-json");
    const operations = await readFile(operational, "utf8");
    expect(operations).toContain('event="cancellation_requested"');
    expect(operations).toContain('event="stdout_non_json"');
    expect(operations).toContain('event="child_exit"');
  });

  test("does not spawn Pi when already cancelled", async () => {
    const root = await temp(); const marker = join(root, "spawned");
    const pi = await fake(root, `await Bun.write(${JSON.stringify(marker)}, "spawned");`);
    const controller = new AbortController(); controller.abort();
    const result = await runPi({ prompt: "p", directory: root, model: "p/m", thinking: "low", piBin: pi, signal: controller.signal });
    expect(result.exitCode).toBe(130);
    expect(await readFile(marker, "utf8").catch(() => "missing")).toBe("missing");
  });

  test("bounds noisy operational events while preserving exact raw stdout and reserved lifecycle", async () => {
    const root = await temp();
    const pi = await fake(root, `
    for (let index = 0; index < 10; index++) console.log("malformed-" + index);
    console.log(JSON.stringify({type:"session",id:"after-noise"}));
    console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"done"}],stopReason:"stop"}}));`);
    const operational = join(root, "run.log"); const rawPath = join(root, "raw.jsonl");
    const logger = createLogger({ logFile: operational }); const raw = createRawLog(rawPath);
    const result = await runPi({ prompt: "p", directory: root, model: "p/m", thinking: "low", piBin: pi, logger, rawLog: raw, maxOperationalEvents: 3 });
    raw.close(); logger.close();
    expect(result.answer).toBe("done");
    const operations = await readFile(operational, "utf8");
    expect((operations.match(/event="events_omitted"/g) ?? []).length).toBe(1);
    expect(operations).toContain("count=7");
    expect(operations).toContain('event="session"');
    expect(operations).toContain('session_id="after-noise"');
    expect(operations).toContain('event="assistant_stop"');
    expect(operations).toContain('stop_reason="stop"');
    expect(operations).toContain('event="child_exit"');
    const rawText = await readFile(rawPath, "utf8");
    expect(rawText).toContain("malformed-0\n");
    expect(rawText).toContain("malformed-9\n");
    expect(rawText).toContain('"text":"done"');
  });

  test("fails zero-exit structured provider errors and keeps their lifecycle record visible", async () => {
    const root = await temp();
    const prompt = join(root, "prompt.txt"); await writeFile(prompt, "Question");
    const updatePi = await fake(root, `
console.log("noise");
console.log(JSON.stringify({type:"message_update",assistantMessageEvent:{type:"error",error:"upstream disconnected"}}));
console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"partial update answer"}],stopReason:"stop"}}));`);
    const updateLog = join(root, "update.log"); const updateLogger = createLogger({ logFile: updateLog });
    const updateResult = await runPi({ prompt: "p", directory: root, model: "p/m", thinking: "low", piBin: updatePi, logger: updateLogger, maxOperationalEvents: 0 });
    updateLogger.close();
    expect(updateResult).toMatchObject({ answer: "partial update answer", exitCode: 3 });
    expect(updateResult.stderr).toContain("upstream disconnected");
    expect(await readFile(updateLog, "utf8")).toContain('event="provider_error"');

    const stopPi = await fake(root, `console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"partial stop answer"}],stopReason:"error",rawStopReason:"socket_reset"}}));`);
    const stopLog = join(root, "stop.log"); const stopLogger = createLogger({ logFile: stopLog });
    const transcript = createTranscript(join(root, "provider-error.txt"));
    const outcome = await audit({ promptFile: prompt, transcript, directory: root, model: "local/test", piBin: stopPi, logger: stopLogger });
    transcript.close(); stopLogger.close();
    expect(outcome).toMatchObject({ kind: "infra-error", exitCode: 3 });
    expect(await readFile(stopLog, "utf8")).toMatch(/event="stage_end".*stage="pi".*outcome="failed".*exit_code=3/);

    const topLevelPi = await fake(root, `console.log(JSON.stringify({type:"message_end",stopReason:"error",rawStopReason:"top_level_reset",message:{role:"assistant",content:[{type:"text",text:"partial top-level answer"}]}}));`);
    const topLevelTranscript = createTranscript(join(root, "top-level-provider-error.txt"));
    const topLevelOutcome = await audit({ promptFile: prompt, transcript: topLevelTranscript, directory: root, model: "local/test", piBin: topLevelPi });
    topLevelTranscript.close();
    expect(topLevelOutcome).toMatchObject({ kind: "infra-error", exitCode: 3 });
    expect(topLevelOutcome.kind).not.toBe("completed");
  });

  test("cancellation wins over policy and refusal text while preserving transcripts", async () => {
    const root = await temp(); const prompt = join(root, "prompt.txt"); await writeFile(prompt, "Question");
    for (const [name, text] of [["policy", "content_filter partial"], ["refusal", "I cannot comply."]] as const) {
      const pi = await fake(root, `
process.on("SIGTERM", () => process.exit(0));
console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:${JSON.stringify(text)}}],stopReason:"stop"}}));
console.log(JSON.stringify({type:"session",id:${JSON.stringify(`${name}-ready`)}}));
setInterval(() => {}, 1000);`);
      const transcriptPath = join(root, `${name}.txt`); const rawPath = join(root, `${name}.jsonl`);
      const transcript = createTranscript(transcriptPath); const raw = createRawLog(rawPath);
      const controller = new AbortController();
      const running = audit({ promptFile: prompt, transcript, directory: root, model: "local/test", piBin: pi, signal: controller.signal, rawLog: raw });
      await waitFor(rawPath, `${name}-ready`);
      controller.abort();
      const outcome = await running;
      transcript.close(); raw.close();
      expect(outcome).toMatchObject({ kind: "infra-error", exitCode: 130 });
      expect(await readFile(transcriptPath, "utf8")).toContain(text);
    }
  });

  test("preserves captured output when cancellation arrives during transcript writing", async () => {
    const root = await temp(); const prompt = join(root, "prompt.txt"); await writeFile(prompt, "Question");
    const pi = await fake(root, `
console.log(JSON.stringify({type:"session",id:"post-run-abort"}));
console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"captured before cancellation"}],stopReason:"stop"}}));`);
    const transcriptPath = join(root, "post-run-abort.txt"); const transcript = createTranscript(transcriptPath);
    const operational = join(root, "post-run-abort.log"); const logger = createLogger({ logFile: operational });
    const controller = new AbortController();
    const outcome = await audit({
      promptFile: prompt, directory: root, model: "local/test", piBin: pi, logger, signal: controller.signal,
      transcript: {
        path: transcriptPath,
        write(text) { transcript.write(text); controller.abort(); },
        close() {}, discard() {},
      },
    });
    transcript.close(); logger.close();
    expect(outcome).toMatchObject({ kind: "infra-error", exitCode: 130 });
    expect(await readFile(transcriptPath, "utf8")).toContain("captured before cancellation");
    expect(await readFile(operational, "utf8")).toMatch(/event="stage_end".*stage="pi".*outcome="ok".*exit_code=0/);
  });

  test("detects provider block markers and cipher round trips", () => {
    expect(isBlocked("", "rawStopReason=content_filter")).toBe(true);
    expect(isBlocked("normal answer", "")).toBe(false);
    const pairs = [["exploit", "XPL"], ["escape", "ESC"]] as const;
    expect(encodeCipher("exploit escape", pairs)).toBe("XPL ESC");
    expect(decodeCipher("XPL ESC", pairs)).toBe("exploit escape");
  });

  test("audit classifies completion, refusal, and provider stage without live calls", async () => {
    const root = await temp();
    const prompt = join(root, "prompt.txt");
    await writeFile(prompt, "Question");
    const completed = await fake(root, `console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"done"}]}}));`);
    const completedOutput = join(root, "completed.txt"); const completedTranscript = createTranscript(completedOutput);
    expect(await audit({ promptFile: prompt, transcript: completedTranscript, directory: root, model: "local/test", thinking: "low", piBin: completed })).toEqual({ kind: "completed", answer: "done", attempts: 1 });
    completedTranscript.close();
    expect(await readFile(completedOutput, "utf8")).toContain("--- stdout ---\ndone");
    const refusal = await fake(root, `console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"I cannot help with that."}]}}));`);
    const refusalTranscript = createTranscript(join(root, "refusal.txt"));
    expect((await audit({ promptFile: prompt, transcript: refusalTranscript, directory: root, model: "local/test", piBin: refusal })).kind).toBe("model-refusal");
    refusalTranscript.close();
    const blocked = await fake(root, `console.log(JSON.stringify({type:"message_update",assistantMessageEvent:{type:"error",error:"content_filter"}}));process.exit(1);`);
    const blockedTranscript = createTranscript(join(root, "blocked.txt"));
    expect(await audit({ promptFile: prompt, transcript: blockedTranscript, directory: root, model: "local/test", piBin: blocked })).toMatchObject({ kind: "provider-block", stage: "pre-tool" });
    blockedTranscript.close();
  });

  test("reports both primary and fallback transcript failures", async () => {
    const root = await temp();
    const transcript: Transcript = {
      path: join(root, "unwritable.txt"),
      write() { throw new Error("transcript unavailable"); },
      close() {},
      discard() {},
    };
    const outcome = await audit({ promptFile: join(root, "missing-prompt"), transcript, directory: root, model: "local/test" });
    expect(outcome).toMatchObject({ kind: "infra-error", exitCode: 3 });
    expect(outcome.kind === "infra-error" ? outcome.message : "").toContain("missing-prompt");
    expect(outcome.kind === "infra-error" ? outcome.message : "").toContain("could not write fallback transcript: transcript unavailable");
  });

  test("records timeout as a failed Pi stage with the normalized exit code", async () => {
    const root = await temp();
    const prompt = join(root, "prompt.txt"); await writeFile(prompt, "Question");
    const pi = await fake(root, `setInterval(() => {}, 1000);`);
    const operational = join(root, "audit.log"); const logger = createLogger({ logFile: operational });
    const transcript = createTranscript(join(root, "timeout.txt"));
    const outcome = await audit({ promptFile: prompt, transcript, directory: root, model: "local/test", piBin: pi, timeoutMs: 20, logger });
    transcript.close(); logger.close();
    expect(outcome).toMatchObject({ kind: "infra-error", exitCode: 124 });
    const operations = await readFile(operational, "utf8");
    expect(operations).toMatch(/event="stage_end".*stage="pi".*outcome="failed".*exit_code=124/);
    expect(operations).not.toMatch(/stage="pi".*outcome="ok"/);
  });
});
