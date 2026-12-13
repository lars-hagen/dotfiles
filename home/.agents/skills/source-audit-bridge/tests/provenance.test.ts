import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { link, mkdtemp, mkdir, readFile, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mirrorSource } from "../src/mirror/mirror.ts";
import { provenanceRelativePath, verifyMirrorProvenance } from "../src/provenance.ts";

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function temp() { const path = await mkdtemp(join(tmpdir(), "source-audit-provenance-test-")); temporary.push(path); return path; }

describe("provenance receipts", () => {
  test("automatically binds declared source and runtime identity to mirrored hashes", async () => {
    const root = await temp(); const source = join(root, "source"); const output = join(root, "mirror");
    const sourceEvidence = join(root, "source-record.md"); const runtimeEvidence = join(root, "runtime-record.md");
    await mkdir(source); await writeFile(join(source, "unit.c"), "int value;\n");
    await writeFile(sourceEvidence, "source"); await writeFile(runtimeEvidence, "runtime");
    await writeFile(`${source}.source-audit.json`, JSON.stringify({
      schema: 1,
      source: { id: "example-kernel@1.2.3", evidence: "source-record.md" },
      runtime: { release: "1.2.3-test", buildId: "abcd", btfSha256: "a".repeat(64), evidence: "runtime-record.md" },
    }));
    await mirrorSource(source, output, { profile: "standard" });
    const receipt = await verifyMirrorProvenance(output);
    expect(receipt.status).toBe("verified");
    if (receipt.status !== "verified") throw new Error("expected verified provenance");
    expect(receipt.manifest.source.id).toBe("example-kernel@1.2.3");
    expect(receipt.manifest.runtime?.buildId).toBe("abcd");
    expect(receipt.manifest.mirror.files).toHaveLength(1);
    expect(receipt.manifest.mirror.files[0]?.sourcePath).toBe("unit.c");
    expect(receipt.transcriptHeader).toContain("runtime-btf-sha256");
    expect((await stat(join(output, provenanceRelativePath))).mode & 0o777).toBe(0o600);
  });

  test("detects Debian package identity without a descriptor", async () => {
    const root = await temp(); const source = join(root, "source"); const output = join(root, "mirror");
    await mkdir(join(source, "debian.hwe-test"), { recursive: true });
    await writeFile(join(source, "debian.hwe-test", "changelog"), "linux-hwe-test (9.1-2) noble; urgency=medium\n");
    await writeFile(join(source, "unit.c"), "int value;\n");
    await mirrorSource(source, output, { only: ["unit.c"] });
    const receipt = await verifyMirrorProvenance(output);
    expect(receipt.status).toBe("verified");
    if (receipt.status === "verified") {
      expect(receipt.manifest.source.id).toBe("linux-hwe-test@9.1-2");
      expect(receipt.manifest.source.identity).toBe("detected");
    }
  });

  test("labels old mirrors unbound and rejects changed mirror bytes", async () => {
    const root = await temp(); const old = join(root, "old");
    await mkdir(old); await writeFile(join(old, "unit.c"), "old\n");
    expect((await verifyMirrorProvenance(old)).status).toBe("unbound");
    const source = join(root, "source"); const output = join(root, "mirror");
    await mkdir(source); await writeFile(join(source, "unit.c"), "original\n");
    await mirrorSource(source, output);
    await writeFile(join(output, "unit.c"), "changed\n");
    expect(verifyMirrorProvenance(output)).rejects.toThrow("Mirror provenance mismatch for unit.c");
    expect(await readFile(join(source, "unit.c"), "utf8")).toBe("original\n");
  });

  test("verifies the complete mirror inventory and reports mirror-only verification", async () => {
    const root = await temp(); const source = join(root, "source"); const output = join(root, "mirror");
    await mkdir(source); await mkdir(join(source, "debian"));
    await writeFile(join(source, "unit.c"), "original\n");
    await writeFile(join(source, "debian", "changelog"), "linux (1.2.3-4) unstable; urgency=medium\n");
    await mirrorSource(source, output);
    await writeFile(join(output, "extra.c"), "extra\n");
    await expect(verifyMirrorProvenance(output)).rejects.toThrow("Mirror inventory mismatch");
    await unlink(join(output, "extra.c"));
    await rm(source, { recursive: true });
    const receipt = await verifyMirrorProvenance(output);
    expect(receipt.status === "verified" && receipt.verification).toBe("mirror-only");
    expect(receipt.transcriptHeader).toContain("verification: mirror-only");
  });

  test("rejects duplicate records, source ancestor symlinks, and mirror hardlinks", async () => {
    const root = await temp(); const source = join(root, "source"); const output = join(root, "mirror");
    await mkdir(source); await writeFile(join(source, "unit.c"), "original\n");
    await mirrorSource(source, output);
    const manifestPath = join(output, provenanceRelativePath);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.mirror.files.push({ ...manifest.mirror.files[0] });
    await writeFile(manifestPath, JSON.stringify(manifest));
    await expect(verifyMirrorProvenance(output)).rejects.toThrow("Duplicate mirror path");

    await rm(output, { recursive: true });
    await mirrorSource(source, output);
    const moved = join(root, "moved-source");
    await rename(source, moved); await symlink(moved, source, "dir");
    await expect(verifyMirrorProvenance(output)).rejects.toThrow("Symbolic-link path components");

    await unlink(source); await rename(moved, source);
    const alias = join(root, "hardlink.c");
    await link(join(output, "unit.c"), alias);
    await expect(verifyMirrorProvenance(output)).rejects.toThrow("hard links");
  });

  test("strictly rejects malformed manifests", async () => {
    const root = await temp(); const source = join(root, "source"); const output = join(root, "mirror");
    await mkdir(source); await writeFile(join(source, "unit.c"), "original\n");
    await mirrorSource(source, output);
    const manifestPath = join(output, provenanceRelativePath);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.source.id = "bad\nheader";
    manifest.mirror.files[0].sourceSha256 = undefined;
    await writeFile(manifestPath, JSON.stringify(manifest));
    await expect(verifyMirrorProvenance(output)).rejects.toThrow("single-line string");
  });

  test("hashes the manifest bytes read from one stable descriptor", async () => {
    const root = await temp(); const source = join(root, "source"); const output = join(root, "mirror");
    await mkdir(source); await writeFile(join(source, "unit.c"), "original\n");
    await mirrorSource(source, output);
    const manifestPath = join(output, provenanceRelativePath);
    const original = await readFile(manifestPath);
    const replacement = `${original.toString("utf8").trimEnd()}  \n`;
    const next = join(root, "replacement.json");
    await writeFile(next, replacement);
    await expect(verifyMirrorProvenance(output, { afterManifestRead: () => rename(next, manifestPath) })).rejects.toThrow("changed while it was being read");
    const receipt = await verifyMirrorProvenance(output);
    expect(receipt.status).toBe("verified");
    if (receipt.status === "verified") expect(receipt.manifestSha256).toBe(createHash("sha256").update(replacement).digest("hex"));
  });

  test("rejects Unicode line separators and C1 controls in manifest headers", async () => {
    const root = await temp(); const source = join(root, "source"); const output = join(root, "mirror");
    await mkdir(source); await writeFile(join(source, "unit.c"), "original\n");
    await mirrorSource(source, output);
    const manifestPath = join(output, provenanceRelativePath);
    for (const separator of ["\u0085", "\u2028", "\u2029", "\u009f"]) {
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      manifest.source.id = `trusted${separator}status: forged`;
      await writeFile(manifestPath, JSON.stringify(manifest));
      await expect(verifyMirrorProvenance(output)).rejects.toThrow("single-line string");
    }
  });
});
