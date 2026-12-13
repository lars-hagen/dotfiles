import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audit } from "../src/audit/audit.ts";
import { runCodex } from "../src/audit/codex-runner.ts";
import { createRawLog } from "../src/output/logger.ts";

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function fixture(body: string) {
  const root = await mkdtemp(join(tmpdir(), "source-audit-codex-test-")); temporary.push(root);
  const home = join(root, "codex-home"); await mkdir(home);
  const codex = join(root, "codex");
  await writeFile(codex, `#!/usr/bin/env bun\n${body}\n`); await chmod(codex, 0o755);
  return { root, home, codex };
}

describe("native Codex runner fixtures", () => {
  test("rejects a missing dedicated home before spawn", async () => {
    const { root, codex } = await fixture(`throw new Error("should not run");`);
    await expect(runCodex({ prompt: "p", directory: root, model: "gpt-6.1-sol", thinking: "low", codexBin: codex, codexHome: join(root, "missing") })).rejects.toThrow("Dedicated Codex home");
  });

  test("sends prompt only on stdin, parses JSONL, and keeps exact raw events", async () => {
    const { root, home, codex } = await fixture(`
const prompt = await Bun.stdin.text();
await Bun.write(process.cwd() + "/observed.json", JSON.stringify({argv:process.argv, prompt, home:process.env.CODEX_HOME}));
console.log(JSON.stringify({type:"thread.started",thread_id:"codex-session"}));
console.log(JSON.stringify({type:"item.started",item:{type:"command_execution",command:"nl -ba unit.c"}}));
console.log(JSON.stringify({type:"item.completed",item:{type:"command_execution",exit_code:0,aggregated_output:"secret source"}}));
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"cited answer"}}));
console.log(JSON.stringify({type:"turn.completed"}));`);
    const rawPath = join(root, "events.jsonl"); const raw = createRawLog(rawPath);
    const statuses: string[] = [];
    const result = await runCodex({ prompt: "private source question", directory: root, model: "cliproxy/gpt-6.1-sol", thinking: "xhigh", codexBin: codex, codexHome: home, rawLog: raw, status: value => statuses.push(value) });
    raw.close();
    expect(result).toMatchObject({ answer: "cited answer", exitCode: 0, completedTool: true });
    const observed = JSON.parse(await readFile(join(root, "observed.json"), "utf8")) as { argv: string[]; prompt: string; home: string };
    expect(observed.prompt).toBe("private source question");
    expect(observed.argv).not.toContain("private source question");
    expect(observed.argv).toContain("--json");
    expect(observed.argv).toContain("read-only");
    expect(observed.argv).toContain('model_reasoning_effort="xhigh"');
    expect(observed.home).toBe(home);
    expect(statuses).toContain("session · codex-session");
    expect(statuses).toContain("$ nl -ba unit.c");
    expect(await readFile(rawPath, "utf8")).toContain("secret source");
  });

  test("normalizes timeout and distinguishes a structured provider error", async () => {
    const { root, home, codex } = await fixture(`
await Bun.stdin.text();
console.log(JSON.stringify({type:"error",message:"provider content_filter block"}));`);
    const blocked = await runCodex({ prompt: "p", directory: root, model: "gpt-6.1-sol", thinking: "low", codexBin: codex, codexHome: home });
    expect(blocked).toMatchObject({ exitCode: 3, completedTool: false });
    expect(blocked.stderr).toContain("content_filter");
    await writeFile(codex, "#!/usr/bin/env bun\nsetInterval(() => {}, 1000);\n"); await chmod(codex, 0o755);
    const timed = await runCodex({ prompt: "p", directory: root, model: "gpt-6.1-sol", thinking: "low", codexBin: codex, codexHome: home, timeoutMs: 20 });
    expect(timed.exitCode).toBe(124);
    expect(timed.stderr).toContain("timed out");
  });

  test("audit classifies a native Codex provider block after source delivery", async () => {
    const { root, home, codex } = await fixture(`
await Bun.stdin.text();
console.log(JSON.stringify({type:"item.completed",item:{type:"command_execution",exit_code:0}}));
console.log(JSON.stringify({type:"error",message:"provider content_filter block"}));`);
    const promptFile = join(root, "question.txt");
    await writeFile(join(root, "unit.c"), "int unit;\n");
    await writeFile(promptFile, "Read only unit.c and cite the declaration.");
    const written: string[] = [];
    const outcome = await audit({
      promptFile, directory: root, model: "gpt-6.1-sol", backend: "codex", codexBin: codex, codexHome: home,
      transcript: { path: join(root, "answer.txt"), write: text => written.push(text), close() {}, discard() {} },
    });
    expect(outcome).toMatchObject({ kind: "provider-block" });
    expect(written.join("")).toContain("provider content_filter block");
  });
});
