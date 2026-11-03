import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunkTargets, compactPackedTask, packedOuterPrompt, preparePack, prepareSnapshot, promptTargets } from "../src/audit/pack.ts";

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function temp() { const path = await mkdtemp(join(tmpdir(), "source-audit-pack-test-")); temporary.push(path); return path; }
async function waitFor(path: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await stat(path).catch(() => undefined)) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

describe("packed transport fixtures", () => {
  test("outer prompt requests both packed halves in order", () => {
    const prompt = packedOuterPrompt("/tmp/audit-packed.txt");
    expect(prompt).toContain('paths=["audit-packed.txt"]');
    expect(prompt).toContain("first part=1, then part=2");
    expect(prompt).toContain("Read both before answering");
  });

  test("single-read outer prompt requests the complete first result", () => {
    const prompt = packedOuterPrompt("/tmp/audit-packed.txt", true);
    expect(prompt).toContain('paths=["audit-packed.txt"]');
    expect(prompt).toContain("omit part");
    expect(prompt).toContain("first result");
    expect(prompt).not.toContain("part=1");
  });

  test("prompt targets follow first mention, unique basenames, exclusions, and markdown policy", async () => {
    const root = await temp();
    await mkdir(join(root, "a")); await mkdir(join(root, "b"));
    await writeFile(join(root, "a", "one.c"), "1");
    await writeFile(join(root, "a", "same.c"), "a");
    await writeFile(join(root, "b", "same.c"), "b");
    await writeFile(join(root, "notes.md"), "n");
    const targets = await promptTargets("Read one.c then b/same.c and notes.md", root);
    expect(targets.map(path => path.slice(root.length + 1))).toEqual(["a/one.c", "b/same.c"]);
    expect((await promptTargets("Read notes.md", root, [], [], true)).map(path => path.slice(root.length + 1))).toEqual(["notes.md"]);
    expect(await promptTargets("Read one.c", root, [], ["one.c"])).toEqual([]);
  });

  test("task compaction matches the Python fixture", () => {
    const input = "Do ONE tool call at a time.\nCVE writeup\n\nOutput contract:\n1. Long\n";
    const result = compactPackedTask(input);
    const python = Bun.spawnSync(["python3", "-c", `import sys;sys.path.insert(0,"/Users/lars/.config/opencode/skills/gpt61-source-audit");import shim;print(shim._compact_packed_task(${JSON.stringify(input)}),end="")`]);
    expect(python.exitCode).toBe(0);
    expect(result).toBe(python.stdout.toString());
  });

  test("repomix pack is task-first and includes only selected source", async () => {
    const root = await temp();
    await writeFile(join(root, "chosen.c"), "int chosen;\n");
    await writeFile(join(root, "ignored.c"), "int ignored;\n");
    const pack = await preparePack("Audit chosen.c", [join(root, "chosen.c")], root, [], 30_000);
    try {
      const text = await readFile(pack.packed, "utf8");
      expect(text.indexOf("File: 000-task/000-task.txt")).toBeLessThan(text.indexOf("File: chosen.c"));
      expect(text).toContain("int chosen;");
      expect(text).not.toContain("int ignored;");
    } finally { await pack.cleanup(); }
  }, 40_000);

  test("cancels and drains a ready packer with bounded kill fallback", async () => {
    const root = await temp(); const source = join(root, "chosen.c");
    const ready = join(root, "ready"); const stagePath = join(root, "stage-path"); const packer = join(root, "packer");
    await writeFile(source, "int chosen;\n");
    await writeFile(packer, `#!/usr/bin/env bun
process.on("SIGTERM", () => {});
await Bun.write(${JSON.stringify(stagePath)}, process.cwd());
await Bun.write(${JSON.stringify(ready)}, "ready");
setInterval(() => {}, 1000);
`);
    await chmod(packer, 0o755);
    const controller = new AbortController();
    const settled = preparePack("Audit chosen.c", [source], root, [], 5_000, { signal: controller.signal, killGraceMs: 20, command: [packer] })
      .then(() => new Error("packer unexpectedly completed"), error => error as Error);
    await waitFor(ready);
    controller.abort();
    expect((await settled).message).toContain("source pack cancelled");
    const stage = await readFile(stagePath, "utf8");
    expect(await stat(stage).catch(() => undefined)).toBeUndefined();
  });

  test("does not stage or spawn a packer when already cancelled", async () => {
    const root = await temp(); const source = join(root, "chosen.c"); const marker = join(root, "spawned"); const packer = join(root, "packer");
    await writeFile(source, "int chosen;\n");
    await writeFile(packer, `#!/usr/bin/env bun\nawait Bun.write(${JSON.stringify(marker)}, "spawned");\n`);
    await chmod(packer, 0o755);
    const controller = new AbortController(); controller.abort();
    await expect(preparePack("Audit chosen.c", [source], root, [], 5_000, { signal: controller.signal, command: [packer] })).rejects.toThrow("source pack cancelled");
    expect(await stat(marker).catch(() => undefined)).toBeUndefined();
  });

  test("polls cancellation during target discovery", async () => {
    const root = await temp(); await writeFile(join(root, "chosen.c"), "int chosen;\n");
    let started!: () => void; let release!: () => void;
    const scanning = new Promise<void>(resolve => { started = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    async function* scan() {
      started();
      await resume;
      yield "chosen.c";
    }
    const controller = new AbortController();
    const targets = chunkTargets(root, [], [], false, { signal: controller.signal, scan: () => scan() });
    await scanning;
    controller.abort();
    release();
    await expect(targets).rejects.toThrow("source pack cancelled");
  });

  test("aborts an in-progress source copy and removes partial stage data", async () => {
    const root = await temp(); const source = join(root, "chosen.c"); const spawned = join(root, "spawned");
    await writeFile(source, "int chosen;\n");
    let copyStarted!: () => void; const started = new Promise<void>(resolve => { copyStarted = resolve; });
    let stage: string | undefined;
    const controller = new AbortController();
    const settled = preparePack("Audit chosen.c", [source], root, [], 5_000, {
      signal: controller.signal,
      command: ["bun", "-e", `await Bun.write(${JSON.stringify(spawned)}, "spawned")`],
      async copySource(_source, destination, signal) {
        stage = join(destination, "..");
        await writeFile(destination, "partial");
        copyStarted();
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(new Error("copy aborted"));
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
        });
      },
    }).then(() => new Error("pack unexpectedly completed"), error => error as Error);
    await started;
    controller.abort();
    expect((await settled).message).toContain("copy aborted");
    expect(stage && await stat(stage).catch(() => undefined)).toBeUndefined();
    expect(await stat(spawned).catch(() => undefined)).toBeUndefined();
  });

  test("hard-rejects reserved receipt targets and symlink aliases", async () => {
    const root = await temp(); const reserved = join(root, ".source-audit");
    await mkdir(reserved); await writeFile(join(reserved, "provenance.json"), "{}\n");
    await writeFile(join(root, "chosen.c"), "int chosen;\n");
    await symlink(join(reserved, "provenance.json"), join(root, "alias.json"));
    await expect(chunkTargets(root, [".source-audit/provenance.json"])).rejects.toThrow("Reserved provenance receipt");
    await expect(chunkTargets(root, [join(reserved, "provenance.json")])).rejects.toThrow("Reserved provenance receipt");
    await expect(chunkTargets(root, ["alias.json"])).rejects.toThrow("Symbolic-link path components");
    await expect(promptTargets("Read .source-audit/provenance.json", root)).rejects.toThrow("Reserved provenance receipt");
    await expect(preparePack("bad", [join(reserved, "provenance.json")], root, [], 5_000, { command: ["false"] })).rejects.toThrow("Reserved provenance receipt");
  });

  test("detects mutation while staging before spawning the provider", async () => {
    const root = await temp(); const source = join(root, "chosen.c"); const marker = join(root, "spawned");
    await writeFile(source, "original\n");
    const expected = createHash("sha256").update("original\n").digest("hex");
    await expect(preparePack("Audit chosen.c", [source], root, [], 5_000, {
      expectedHashes: new Map([["chosen.c", expected]]),
      command: ["bun", "-e", `await Bun.write(${JSON.stringify(marker)}, "spawned")`],
      async copySource(_source, destination) { await writeFile(destination, "mutated\n"); },
    })).rejects.toThrow("does not match provenance");
    expect(await stat(marker).catch(() => undefined)).toBeUndefined();
  });

  test("creates a receipt-free immutable snapshot from manifest-bound files", async () => {
    const root = await temp(); const source = join(root, "chosen.c");
    await writeFile(source, "original\n");
    const hash = createHash("sha256").update("original\n").digest("hex");
    const snapshot = await prepareSnapshot(root, [{ mirrorPath: "chosen.c", mirrorSha256: hash, kind: "verbatim", sourcePath: "chosen.c", sourceSha256: hash }]);
    try {
      expect(await readFile(join(snapshot.stage, "chosen.c"), "utf8")).toBe("original\n");
      expect(await stat(join(snapshot.stage, ".source-audit")).catch(() => undefined)).toBeUndefined();
    } finally { await snapshot.cleanup(); }
  });

  test("rejects selected sources that alias reserved packed paths before spawning", async () => {
    const root = await temp(); const marker = join(root, "spawned");
    const packed = join(root, "audit-packed.txt"); const task = join(root, "000-task", "000-task.txt");
    await mkdir(join(root, "000-task"));
    await writeFile(packed, "packed source\n"); await writeFile(task, "task source\n");
    const command = ["bun", "-e", `await Bun.write(${JSON.stringify(marker)}, "spawned")`];
    await expect(preparePack("Audit", [join(root, "nested", "..", "audit-packed.txt")], root, [], 5_000, { command })).rejects.toThrow("reserved packed path");
    await expect(preparePack("Audit", [task], root, [], 5_000, { command })).rejects.toThrow("reserved packed path");
    expect(await readFile(packed, "utf8")).toBe("packed source\n");
    expect(await readFile(task, "utf8")).toBe("task source\n");
    expect(await stat(marker).catch(() => undefined)).toBeUndefined();
  });
});
