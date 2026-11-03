import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { audit } from "../src/audit/audit.ts";
import { main } from "../src/cli.ts";
import { mirrorSource } from "../src/mirror/mirror.ts";
import { createRunFiles } from "../src/output/logger.ts";
import { createTerminal } from "../src/output/terminal.ts";
import { provenanceRelativePath } from "../src/provenance.ts";

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function temp() { const path = await mkdtemp(join(tmpdir(), "source-audit-cli-test-")); temporary.push(path); return path; }
const cli = join(import.meta.dir, "../src/cli.ts");
async function fakePi(root: string) {
  const path = join(root, "pi");
  await writeFile(path, `#!/usr/bin/env bun\nconsole.log(JSON.stringify({type:"session",id:"cli-session"}));\nconsole.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"answer only"}],stopReason:"stop"}}));\n`);
  await chmod(path, 0o755);
  return path;
}

describe("Signal CLI", () => {
  test("prints aligned help to stdout", () => {
    const result = Bun.spawnSync(["bun", cli, "mirror", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("USAGE\n  source-audit mirror SOURCE OUTPUT");
    expect(result.stderr.toString()).toBe("");
  });

  test("run help documents persistent logs and backend selection", () => {
    const result = Bun.spawnSync(["bun", cli, "run", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("--log-file <path>");
    expect(result.stdout.toString()).toContain("--raw-log-file <path>");
    expect(result.stdout.toString()).toContain("--backend <backend>");
    expect(result.stdout.toString()).toContain("low, medium, high, or xhigh");
    expect(result.stdout.toString()).toContain("--timeout <seconds>");
    expect(result.stderr.toString()).toBe("");
  });

  test("mirror prints only its result on stdout", async () => {
    const root = await temp(); const source = join(root, "source"); const output = join(root, "output");
    await mkdir(source); await writeFile(join(source, "poc.c"), "poc exploit\n");
    const result = Bun.spawnSync(["bun", cli, "mirror", source, output]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe("output");
    expect(result.stderr.toString()).toContain(`Mirror       ${output}\nSource       source\nProvenance   recorded (1 file)\nManifest     ${join(output, provenanceRelativePath)}\n`);

    const prompt = join(root, "prompt.txt"); const transcript = join(root, "answer.txt");
    await writeFile(prompt, "Question"); await fakePi(root);
    const run = Bun.spawnSync(["bun", cli, "run", prompt, transcript, "--dir", output, "--model", "local/test"], {
      env: { ...process.env, PATH: `${root}:${process.env.PATH ?? ""}` },
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString().trim()).toBe("answer only");
    expect(run.stderr.toString()).toContain(`Source       source\nProvenance   verified (1 file)\nManifest     ${join(output, provenanceRelativePath)}\n`);
  });

  test("invalid input uses stderr and exit code 2", () => {
    const result = Bun.spawnSync(["bun", cli, "mirror", "only-one"]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain("Error:");
  });

  test("run announces and preserves transcript, operational log, and raw JSONL", async () => {
    const root = await temp(); const mirror = join(root, "mirror");
    const prompt = join(root, "prompt.txt"); const output = join(root, "answer.txt");
    await mkdir(mirror); await writeFile(prompt, "Question"); await fakePi(root);
    const result = Bun.spawnSync(["bun", cli, "run", prompt, output, "--dir", mirror, "--model", "local/test"], {
      env: { ...process.env, PATH: `${root}:${process.env.PATH ?? ""}` },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe("answer only");
    const stderr = result.stderr.toString();
    expect(stderr).toContain(`Transcript   ${output}`);
    expect(stderr).toContain(`Live log     ${output}.live.log`);
    expect(stderr).toContain(`Operations   ${output}.run.log`);
    expect(stderr).toContain(`Raw events   ${output}.pi.jsonl`);
    expect(stderr).toContain("Source       unknown\nProvenance   unbound");
    expect(stderr).toContain("> build · test\nsession · cli-session\n\n");
    expect(stderr.trimEnd()).not.toEndWith("answer.txt");
    expect(await readFile(output, "utf8")).toContain("--- stdout ---\nanswer only");
    expect(await readFile(output, "utf8")).toStartWith("=== provenance ===\nstatus: unbound\n");
    expect(await readFile(`${output}.run.log`, "utf8")).toContain('event="run_end"');
    expect(await readFile(`${output}.live.log`, "utf8")).toContain(`Live log     ${output}.live.log`);
    expect(await readFile(`${output}.pi.jsonl`, "utf8")).toContain('"id":"cli-session"');
    expect((await stat(output)).mode & 0o777).toBe(0o600);
    expect((await stat(`${output}.run.log`)).mode & 0o777).toBe(0o600);
    expect((await stat(`${output}.live.log`)).mode & 0o777).toBe(0o600);
    expect((await stat(`${output}.pi.jsonl`)).mode & 0o777).toBe(0o600);
  });

  test("run validates and applies a timeout in seconds", async () => {
    const root = await temp(); const mirror = join(root, "mirror");
    const prompt = join(root, "prompt.txt"); const output = join(root, "answer.txt");
    await mkdir(mirror); await writeFile(prompt, "Question");
    for (const value of ["0", "1.5", "2147484"]) {
      const invalid = Bun.spawnSync(["bun", cli, "run", prompt, output, "--dir", mirror, "--timeout", value]);
      expect(invalid.exitCode).toBe(2);
      expect(invalid.stderr.toString()).toContain("--timeout must be an integer");
      expect(await stat(output).catch(() => undefined)).toBeUndefined();
    }
    const pi = join(root, "pi");
    await writeFile(pi, "#!/usr/bin/env bun\nsetInterval(() => {}, 1000);\n");
    await chmod(pi, 0o755);
    const timed = Bun.spawnSync(["bun", cli, "run", prompt, output, "--dir", mirror, "--model", "local/test", "--timeout", "1"], {
      env: { ...process.env, PATH: `${root}:${process.env.PATH ?? ""}` },
    });
    expect(timed.exitCode).toBe(3);
    expect(timed.stderr.toString()).toContain("pi timed out after 1 seconds");
    expect(await readFile(`${output}.run.log`, "utf8")).toContain("timeout_ms=1000");
  });

  test("GPT-6.1 Sol defaults to native Codex while an explicit Pi override remains available", async () => {
    const root = await temp(); const mirror = join(root, "mirror"); const home = join(root, "codex-home");
    const prompt = join(root, "prompt.txt"); const output = join(root, "answer.txt");
    await mkdir(mirror); await mkdir(home); await writeFile(prompt, "Question");
    await writeFile(join(root, "codex"), `#!/usr/bin/env bun\nawait Bun.stdin.text();\nconsole.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"native answer"}}));\n`);
    await chmod(join(root, "codex"), 0o755);
    await fakePi(root);
    const env = { ...process.env, PATH: `${root}:${process.env.PATH ?? ""}`, SOURCE_AUDIT_CODEX_HOME: home };
    const native = Bun.spawnSync(["bun", cli, "run", prompt, output, "--dir", mirror, "--model", "cliproxy/gpt-6.1-sol", "--thinking", "xhigh"], { env });
    expect(native.exitCode).toBe(0);
    expect(native.stdout.toString().trim()).toBe("native answer");
    expect(native.stderr.toString()).toContain("Backend      Codex (Sleev)");
    expect(await readFile(`${output}.codex.jsonl`, "utf8")).toContain("native answer");
    const piOutput = join(root, "pi-answer.txt");
    const pi = Bun.spawnSync(["bun", cli, "run", prompt, piOutput, "--dir", mirror, "--model", "cliproxy/gpt-6.1-sol", "--backend", "pi", "--thinking", "xhigh"], { env });
    expect(pi.exitCode).toBe(0);
    expect(pi.stdout.toString().trim()).toBe("answer only");
    expect(pi.stderr.toString()).toContain("Backend      Pi");
  });

  test("run refuses path collisions and preexisting artifacts before spawning", async () => {
    const root = await temp(); const mirror = join(root, "mirror");
    const prompt = join(root, "prompt.txt"); const output = join(root, "answer.txt");
    await mkdir(mirror); await writeFile(prompt, "Question"); await writeFile(`${output}.pi.jsonl`, "keep");
    const existing = Bun.spawnSync(["bun", cli, "run", prompt, output, "--dir", mirror, "--model", "local/test"]);
    expect(existing.exitCode).toBe(2);
    expect(existing.stdout.toString()).toBe("");
    expect(existing.stderr.toString()).toContain("Refusing to overwrite existing raw file");
    expect(await readFile(`${output}.pi.jsonl`, "utf8")).toBe("keep");
    expect(await stat(output).catch(() => undefined)).toBeUndefined();
    expect(await stat(`${output}.run.log`).catch(() => undefined)).toBeUndefined();
    await rm(`${output}.pi.jsonl`);
    await writeFile(`${output}.live.log`, "keep live");
    const liveExisting = Bun.spawnSync(["bun", cli, "run", prompt, output, "--dir", mirror, "--model", "local/test"]);
    expect(liveExisting.exitCode).toBe(2);
    expect(liveExisting.stderr.toString()).toContain("Refusing to overwrite existing live file");
    expect(await readFile(`${output}.live.log`, "utf8")).toBe("keep live");
    expect(await stat(output).catch(() => undefined)).toBeUndefined();
    const collision = Bun.spawnSync(["bun", cli, "run", prompt, prompt, "--dir", mirror, "--model", "local/test"]);
    expect(collision.exitCode).toBe(2);
    expect(collision.stderr.toString()).toContain("prompt and transcript resolve to the same path");
  });

  test("rejects dangling destinations and canonical parent aliases before spawning", async () => {
    const root = await temp(); const mirror = join(root, "mirror"); const real = join(root, "real"); const alias = join(root, "alias");
    const prompt = join(root, "prompt.txt"); const target = join(root, "escaped.txt"); const dangling = join(root, "dangling.txt");
    await mkdir(mirror); await mkdir(real); await writeFile(prompt, "Question"); await symlink(target, dangling); await symlink(real, alias, "dir");
    const danglingResult = Bun.spawnSync(["bun", cli, "run", prompt, dangling, "--dir", mirror, "--model", "local/test"]);
    expect(danglingResult.exitCode).toBe(2);
    expect(danglingResult.stderr.toString()).toContain("Refusing to overwrite existing transcript file");
    expect(await stat(target).catch(() => undefined)).toBeUndefined();
    expect((await lstat(dangling)).isSymbolicLink()).toBe(true);
    const output = join(real, "answer.txt");
    const aliasResult = Bun.spawnSync(["bun", cli, "run", prompt, output, "--dir", mirror, "--model", "local/test", "--log-file", join(alias, "answer.txt"), "--raw-log-file", join(root, "raw.jsonl")]);
    expect(aliasResult.exitCode).toBe(2);
    expect(aliasResult.stderr.toString()).toContain("transcript and operational resolve to the same path");
    expect(await stat(output).catch(() => undefined)).toBeUndefined();
  });

  test("turns log close failures into infrastructure failure before stdout", async () => {
    const root = await temp(); const mirror = join(root, "mirror");
    const prompt = join(root, "prompt.txt"); const output = join(root, "answer.txt");
    await mkdir(mirror); await writeFile(prompt, "Question"); await fakePi(root);
    const stdout: string[] = []; const stderr: string[] = [];
    const terminal = createTerminal({
      stdout: { write: text => stdout.push(String(text)) },
      stderr: { write: text => stderr.push(String(text)) },
    });
    const factory: typeof createRunFiles = options => {
      const files = createRunFiles(options);
      const close = files.rawLog.close;
      files.rawLog.close = () => { close(); throw new Error("forced raw close failure"); };
      return files;
    };
    const previousPath = process.env.PATH;
    process.env.PATH = `${root}:${previousPath ?? ""}`;
    try {
      expect(await main(["run", prompt, output, "--dir", mirror, "--model", "local/test"], terminal, undefined, factory)).toBe(3);
    } finally { process.env.PATH = previousPath; }
    expect(stdout.join("")).toBe("");
    expect(stderr.join("")).toContain("forced raw close failure");
    expect(await readFile(`${output}.run.log`, "utf8")).toContain('outcome="infra_error"');
  });

  test("streams reasoning append-only in grey italics without cursor rewriting", () => {
    const stderr: string[] = [];
    const terminal = createTerminal({
      stdout: { write() {} },
      stderr: { write: text => stderr.push(String(text)), isTTY: true },
      env: { FORCE_COLOR: "1" },
    });
    terminal.reasoning.start();
    terminal.reasoning.delta("checking ");
    terminal.reasoning.delta("the graph\nnext line");
    terminal.reasoning.end(3_700);
    const output = stderr.join("");
    const visible = stripVTControlCharacters(output);
    expect(output).toContain("\x1b[2;3;90mThinking: \x1b[0m");
    expect(output).toContain("\x1b[2;3;90mchecking\x1b[0m");
    expect(visible).toBe("Thinking: checking the graph\nnext line · 3.7s\n");
    expect(visible).not.toContain("Thought");
    expect(output).not.toContain("\r");
    expect(output).not.toContain("\x1b[K");
  });

  test("rejects receipt prompts and canonical aliases before artifacts, packing, or Pi", async () => {
    const root = await temp(); const source = join(root, "source"); const mirror = join(root, "mirror");
    await mkdir(join(source, "nested"), { recursive: true }); await writeFile(join(source, "unit.c"), "one\n");
    await mirrorSource(source, mirror);
    const receipt = join(mirror, provenanceRelativePath); const fileAlias = join(root, "receipt-link"); const rootAlias = join(root, "mirror-link");
    await symlink(receipt, fileAlias); await symlink(mirror, rootAlias, "dir");
    const piMarker = join(root, "pi-spawned"); const packMarker = join(root, "pack-spawned");
    const pi = join(root, "pi"); const bunx = join(root, "bunx");
    await writeFile(pi, `#!/usr/bin/env bun\nawait Bun.write(${JSON.stringify(piMarker)}, "spawned");\n`);
    await writeFile(bunx, `#!/usr/bin/env bun\nawait Bun.write(${JSON.stringify(packMarker)}, "spawned");\n`);
    await chmod(pi, 0o755); await chmod(bunx, 0o755);
    const prompts = [
      [receipt, "local/test"],
      [fileAlias, "cliproxy/claude-opus-test"],
      [join(rootAlias, provenanceRelativePath), "cliproxy/claude-opus-test"],
      [join(mirror, "nested", "..", provenanceRelativePath), "local/test"],
    ] as const;
    for (const [index, [prompt, model]] of prompts.entries()) {
      const output = join(root, `answer-${index}.txt`);
      const result = Bun.spawnSync(["bun", cli, "run", prompt, output, "--dir", mirror, "--model", model], {
        env: { ...process.env, PATH: `${root}:${process.env.PATH ?? ""}` },
      });
      expect(result.exitCode).toBe(2);
      expect(result.stderr.toString()).toContain("reserved provenance directory");
      expect(await stat(output).catch(() => undefined)).toBeUndefined();
      expect(await stat(`${output}.run.log`).catch(() => undefined)).toBeUndefined();
      expect(await stat(`${output}.pi.jsonl`).catch(() => undefined)).toBeUndefined();
    }
    expect(await stat(piMarker).catch(() => undefined)).toBeUndefined();
    expect(await stat(packMarker).catch(() => undefined)).toBeUndefined();
  });

  test("audit rejects receipt prompts before direct Opus or non-Opus execution", async () => {
    const root = await temp(); const source = join(root, "source"); const mirror = join(root, "mirror");
    await mkdir(source); await writeFile(join(source, "unit.c"), "one\n"); await mirrorSource(source, mirror);
    const receipt = join(mirror, provenanceRelativePath); const marker = join(root, "spawned"); const pi = join(root, "pi");
    await writeFile(pi, `#!/usr/bin/env bun\nawait Bun.write(${JSON.stringify(marker)}, "spawned");\n`); await chmod(pi, 0o755);
    for (const model of ["local/test", "cliproxy/claude-opus-test"]) {
      const written: string[] = [];
      const outcome = await audit({
        promptFile: receipt,
        transcript: { path: join(root, "unused"), write: text => written.push(text), close() {}, discard() {} },
        directory: mirror,
        model,
        piBin: pi,
      });
      expect(outcome).toMatchObject({ kind: "infra-error" });
      expect(outcome.kind === "infra-error" && outcome.message).toContain("reserved provenance directory");
      expect(written.join("")).not.toContain('"mirrorSha256"');
    }
    expect(await stat(marker).catch(() => undefined)).toBeUndefined();
  });

  test("rejects every run destination inside the canonical mirror before creating artifacts", async () => {
    const root = await temp(); const mirror = join(root, "mirror"); const alias = join(root, "mirror-alias"); const prompt = join(root, "prompt.txt");
    await mkdir(mirror); await symlink(mirror, alias, "dir"); await writeFile(prompt, "Question");
    const cases = [
      [join(mirror, "answer.txt"), join(root, "ops-a.log"), join(root, "raw-a.jsonl")],
      [join(root, "answer-b.txt"), join(alias, "ops-b.log"), join(root, "raw-b.jsonl")],
      [join(root, "answer-c.txt"), join(root, "ops-c.log"), join(mirror, "raw-c.jsonl")],
    ] as const;
    for (const [output, operational, raw] of cases) {
      const result = Bun.spawnSync(["bun", cli, "run", prompt, output, "--dir", mirror, "--model", "local/test", "--log-file", operational, "--raw-log-file", raw]);
      expect(result.exitCode).toBe(2);
      expect(result.stderr.toString()).toContain("must be outside the audited mirror");
      expect(await stat(output).catch(() => undefined)).toBeUndefined();
      expect(await stat(operational).catch(() => undefined)).toBeUndefined();
      expect(await stat(raw).catch(() => undefined)).toBeUndefined();
    }
  });
});
