import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mirrorSource, replaceFixpoint, shardSource } from "../src/mirror/mirror.ts";
import { loadTokenProfile } from "../src/mirror/profiles.ts";
import { auditProjection } from "../src/mirror/projections.ts";

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function temp() { const path = await mkdtemp(join(tmpdir(), "source-audit-mirror-test-")); temporary.push(path); return path; }

describe("mirror fixtures", () => {
  test("token replacement is longest-first and reaches a fixpoint", async () => {
    const tokens = await loadTokenProfile("opus");
    const input = "escape_succeeded kaslr kernel-address";
    const result = replaceFixpoint(input, tokens);
    expect(result).toBe("target_reached base_value base_value");
    const python = Bun.spawnSync(["python3", "-c", `import sys;sys.path.insert(0,"/Users/lars/.config/opencode/skills/gpt61-source-audit");import shim;print(shim._replace_fixpoint(${JSON.stringify(input)},shim.load_tokens(shim.OPUS_TOKENS_FILE)))`]);
    expect(python.exitCode).toBe(0);
    expect(result).toBe(python.stdout.toString().trim());
  });

  test("name renames are deepest-first and suffix collisions", async () => {
    const root = await temp();
    const source = join(root, "source");
    const output = join(root, "output");
    await mkdir(join(source, "nested"), { recursive: true });
    await writeFile(join(source, "poc.c"), "workload.c poc.c\n");
    await writeFile(join(source, "workload.c"), "poc.c\n");
    await writeFile(join(source, "nested", "README.md"), "README.md\n");
    await mirrorSource(source, output, { names: true });
    expect((await readdir(output)).sort()).toEqual([".source-audit", "1_caller.c", "caller.c", "nested"]);
    expect(await readFile(join(output, "nested", "notes.md"), "utf8")).toBe("notes.md\n");
  });

  test("token renames process children before renamed parent directories", async () => {
    const root = await temp();
    const source = join(root, "source");
    const output = join(root, "output");
    await mkdir(join(source, "exploit"), { recursive: true });
    await writeFile(join(source, "exploit", "poc.c"), "exploit poc\n");
    await mirrorSource(source, output);
    const tokens = await loadTokenProfile("standard");
    expect(await readFile(join(output, replaceFixpoint("exploit", tokens), replaceFixpoint("poc.c", tokens)), "utf8"))
      .toBe(replaceFixpoint("exploit poc\n", tokens));
  });

  test("hardening rewrites constants, assembly, helpers, and decision files", async () => {
    const root = await temp();
    const source = join(root, "source");
    const output = join(root, "output");
    await mkdir(source);
    await writeFile(join(source, "xdk_ptr.c"), `/* old */\nstatic volatile unsigned char sampler_sink;\nstatic inline __attribute__((always_inline)) uint64_t rdtsc_begin(void) {\n asm("rdtsc");\n}\nstatic uint64_t scan_region_once(void) {\n\tint sample;\n choose_window_start(); choose_wide_start(); return 0xffffffff81000000ULL;\n}\n`);
    await writeFile(join(source, "xdk_ptr.h"), "uint64_t sample_score_median(int x);\nint configure_sampler(int x);\nint choose_window_start(void);\n");
    await mirrorSource(source, output, { profile: "opus-hardened", names: true, projection: "window-scoring" });
    const sourceText = await readFile(join(output, "region.c"), "utf8");
    const headerText = await readFile(join(output, "region.h"), "utf8");
    expect(sourceText).toContain("Window scoring decision logic");
    expect(sourceText).toContain("0x4000ULL");
    expect(sourceText).not.toContain("rdtsc");
    expect(headerText).not.toContain("sample_score_median");
    expect(headerText).not.toContain("configure_sampler");
  });

  test("linked-list projection verifies identity markers", () => {
    const text = "UNIX_VERTEX_ENTRY_OFFSET UNIX_VERTEX_SCC_OFFSET store_u64";
    const projected = auditProjection("/tmp/caller.c", text, "linked-list", "poc.c");
    expect(projected.text).toContain('#line 3330 "poc.c"');
    expect(() => auditProjection("/tmp/caller.c", "store_u64", "linked-list", "poc.c")).toThrow("missing source markers");
    expect(() => auditProjection("/tmp/wrong.c", text, "linked-list", "poc.c")).toThrow("expected");
  });

  test("sharding preserves source bytes in parts and helper", async () => {
    const root = await temp();
    const path = join(root, "caller.c");
    const source = "one\r\ntwo\nthree";
    const include = await shardSource(path, source, 2);
    const parts = (await readdir(join(root, "caller_parts"))).sort();
    const reconstructed = (await Promise.all(parts.map(name => readFile(join(root, "caller_parts", name), "utf8")))).join("");
    expect(reconstructed).toBe(source);
    expect(await readFile(join(root, "caller_helper.h"), "utf8")).toBe(`#line 1 "caller.c"\n${source}`);
    expect(include).toBe('#include "caller_helper.h"\n');
  });

  test("text-only, only, story, no-docs, and no-prose filters", async () => {
    const root = await temp();
    const source = join(root, "source");
    const output = join(root, "output");
    await mkdir(source);
    await writeFile(join(source, "README.md"), "old");
    await writeFile(join(source, "keep.c"), "ok");
    await writeFile(join(source, "drop.txt"), "prose");
    await writeFile(join(source, "binary.bin"), new Uint8Array([1, 0, 2]));
    await mirrorSource(source, output, { textOnly: true, only: ["README.md", "keep.c", "drop.txt"], story: true, noProse: true });
    expect((await readdir(output)).sort()).toEqual([".source-audit", "keep.c"]);
  });

  test("only copies selected regular files without validating unrelated symlinks", async () => {
    const root = await temp(); const source = join(root, "source"); const output = join(root, "output");
    await mkdir(join(source, "net", "unix"), { recursive: true }); await mkdir(join(source, "Documentation"));
    await writeFile(join(source, "net", "unix", "garbage.c"), "selected\n");
    await writeFile(join(source, "other.c"), "other\n");
    await symlink(join(source, "other.c"), join(source, "Documentation", "Changes"));
    await mirrorSource(source, output, { only: ["net/unix/garbage.c"] });
    expect(await readFile(join(output, "net", "unix", "garbage.c"), "utf8")).toBe("selected\n");
    expect(await readdir(output)).toEqual(expect.arrayContaining([".source-audit", "net"]));
    expect(await readFile(join(output, ".source-audit", "provenance.json"), "utf8")).toContain('"sourcePath": "net/unix/garbage.c"');
    await expect(mirrorSource(source, join(root, "bad"), { only: ["Documentation/Changes"] })).rejects.toThrow("Symbolic links");
  });

  test("rejects equal, ancestor, descendant, and symlink-aliased destinations", async () => {
    const root = await temp(); const source = join(root, "source");
    await mkdir(source); await writeFile(join(source, "unit.c"), "one\n");
    await expect(mirrorSource(source, source)).rejects.toThrow("must not be equal or ancestors");
    await expect(mirrorSource(source, join(source, "mirror"))).rejects.toThrow("must not be equal or ancestors");
    await expect(mirrorSource(source, root)).rejects.toThrow("must not be equal or ancestors");
    const alias = join(root, "alias");
    await symlink(source, alias, "dir");
    await expect(mirrorSource(source, join(alias, "mirror"))).rejects.toThrow("must not be equal or ancestors");
  });

  test("rejects source symlinks and reserved receipt collisions before replacing output", async () => {
    const root = await temp(); const source = join(root, "source"); const output = join(root, "output");
    await mkdir(source); await writeFile(join(source, "unit.c"), "one\n");
    await mkdir(output); await writeFile(join(output, "keep.txt"), "keep\n");
    await symlink(join(source, "unit.c"), join(source, "alias.c"));
    await expect(mirrorSource(source, output)).rejects.toThrow("Symbolic links");
    expect(await readFile(join(output, "keep.txt"), "utf8")).toBe("keep\n");
    await rm(join(source, "alias.c"));
    await mkdir(join(source, ".source-audit"));
    await expect(mirrorSource(source, output)).rejects.toThrow("reserved receipt path");
    expect(await readFile(join(output, "keep.txt"), "utf8")).toBe("keep\n");
  });

  test("preserves prior output on build failure and hashes copied pre-transform bytes", async () => {
    const root = await temp(); const source = join(root, "source"); const output = join(root, "output");
    await mkdir(source); await writeFile(join(source, "poc.c"), "poc original\n");
    await mkdir(output); await writeFile(join(output, "keep.txt"), "keep\n");
    await expect(mirrorSource(source, output, { afterCopy: () => { throw new Error("forced build failure"); } })).rejects.toThrow("forced build failure");
    expect(await readFile(join(output, "keep.txt"), "utf8")).toBe("keep\n");
    await mirrorSource(source, output, { names: true, afterCopy: () => writeFile(join(source, "poc.c"), "mutated\n") });
    const manifest = JSON.parse(await readFile(join(output, ".source-audit", "provenance.json"), "utf8"));
    expect(manifest.mirror.files[0].sourcePath).toBe("poc.c");
    expect(manifest.mirror.files[0].sourceSha256).toBe(createHash("sha256").update("poc original\n").digest("hex"));
    expect(await readFile(join(output, "caller.c"), "utf8")).toContain("original");
  });

  test("validates descriptors before creating output parents", async () => {
    const root = await temp(); const source = join(root, "source"); const output = join(root, "missing", "output");
    await mkdir(source); await writeFile(join(source, "unit.c"), "one\n");
    await writeFile(`${source}.source-audit.json`, JSON.stringify({ schema: 1, source: { id: "bad\nvalue" } }));
    await expect(mirrorSource(source, output)).rejects.toThrow("single-line string");
    await expect(readdir(join(root, "missing"))).rejects.toThrow();
  });

  test("rejects descriptor and evidence output overlap without changing provenance inputs", async () => {
    const root = await temp(); const workspace = join(root, "workspace"); const source = join(workspace, "source");
    const records = join(root, "records"); const nested = join(records, "nested");
    const descriptor = `${source}.source-audit.json`; const sourceEvidence = join(records, "source.md"); const runtimeEvidence = join(nested, "runtime.md");
    await mkdir(source, { recursive: true }); await mkdir(nested, { recursive: true });
    await writeFile(join(source, "unit.c"), "one\n");
    await writeFile(sourceEvidence, "source evidence\n"); await writeFile(runtimeEvidence, "runtime evidence\n");
    const descriptorText = JSON.stringify({
      schema: 1,
      source: { id: "kernel@1", evidence: sourceEvidence },
      runtime: { release: "test", evidence: runtimeEvidence },
    });
    await writeFile(descriptor, descriptorText);
    await expect(mirrorSource(source, descriptor)).rejects.toThrow("must not overlap source provenance descriptor");
    expect(await readFile(descriptor, "utf8")).toBe(descriptorText);
    await expect(mirrorSource(source, join(descriptor, "child"))).rejects.toThrow("must not overlap source provenance descriptor");
    expect(await readFile(descriptor, "utf8")).toBe(descriptorText);
    await expect(mirrorSource(source, sourceEvidence)).rejects.toThrow("must not overlap source provenance evidence");
    expect(await readFile(sourceEvidence, "utf8")).toBe("source evidence\n");
    const alias = join(root, "records-alias"); await symlink(records, alias, "dir");
    await expect(mirrorSource(source, join(alias, "nested"))).rejects.toThrow("must not overlap runtime provenance evidence");
    expect(await readFile(runtimeEvidence, "utf8")).toBe("runtime evidence\n");
    await mirrorSource(source, join(root, "records-nearby"));
  });

  test("rejects descriptor header separators while preserving legitimate Unicode", async () => {
    const root = await temp(); const source = join(root, "source");
    await mkdir(source); await writeFile(join(source, "unit.c"), "one\n");
    for (const [index, separator] of ["\u0085", "\u2028", "\u2029", "\u007f"].entries()) {
      await writeFile(`${source}.source-audit.json`, JSON.stringify({ schema: 1, source: { id: `trusted${separator}forged` } }));
      await expect(mirrorSource(source, join(root, `bad-${index}`))).rejects.toThrow("single-line string");
    }
    await writeFile(`${source}.source-audit.json`, JSON.stringify({ schema: 1, source: { id: "kérnel@版本" } }));
    const result = await mirrorSource(source, join(root, "unicode"));
    expect(result.provenance.manifest.source.id).toBe("kérnel@版本");
  });
});
