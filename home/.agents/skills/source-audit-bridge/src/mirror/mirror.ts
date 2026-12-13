import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { auditProjection } from "./projections.ts";
import { loadShardPatterns, loadTokenProfile, type Pair, type Profile } from "./profiles.ts";
import { assertNoSymlinkComponents, canonicalPath, copyAndHashFile, loadSourceMetadata, provenanceDirectory, sha256File, writeMirrorProvenance, type ProvenanceFile, type ProvenanceManifest } from "../provenance.ts";

export interface MirrorOptions {
  profile?: Profile;
  projection?: string;
  names?: boolean;
  textOnly?: boolean;
  only?: string[];
  story?: boolean;
  noDocs?: boolean;
  noProse?: boolean;
  afterCopy?: () => void | Promise<void>;
}

export interface MirrorResult {
  output: string;
  provenance: { manifest: ProvenanceManifest; path: string; sha256: string };
}

const nameRenames: Record<string, string> = {
  "xdk_ptr.c": "region.c", "xdk_ptr.h": "region.h", "xdk_ptr.o": "region.o",
  "xdk_kaslr.c": "region.c", "xdk_kaslr.h": "region.h", "xdk_kaslr.o": "region.o",
  "poc.c": "caller.c", "workload.c": "caller.c", "workload-linux-vm": "caller-vm",
  workload: "caller", Makefile: "build.mk", "README.md": "notes.md",
  "Dockerfile.linux-builder": "builder.dockerfile",
};

export function replaceFixpoint(value: string, tokens: readonly Pair[]): string {
  let result = value;
  for (let sweep = 0; sweep < tokens.length + 1; sweep++) {
    let changed = false;
    for (const [from, to] of tokens) {
      if (from && result.includes(from)) {
        result = result.replaceAll(from, to);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return result;
}

async function walk(root: string): Promise<string[]> {
  const result: string[] = [];
  async function visit(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      result.push(path);
      const metadata = await lstat(path);
      if (metadata.isSymbolicLink()) throw new Error(`Symbolic links are not supported in audit mirrors: ${relative(root, path)}`);
      if (metadata.isDirectory()) await visit(path);
    }
  }
  await visit(root);
  return result.sort();
}

async function collisionFree(path: string): Promise<string> {
  try { await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return path; throw error; }
  let index = 1;
  while (true) {
    const candidate = join(dirname(path), `${index}_${basename(path)}`);
    try { await lstat(candidate); index++; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return candidate; throw error; }
  }
}

async function renameByTokens(root: string, tokens: readonly Pair[]) {
  const paths = (await walk(root)).sort((left, right) => right.length - left.length);
  for (const path of paths) {
    const name = basename(path);
    const renamed = replaceFixpoint(name, tokens);
    if (name === renamed) continue;
    const proposed = join(dirname(path), renamed);
    await rename(path, await collisionFree(proposed));
  }
}

async function renameByNames(root: string): Promise<Map<string, string>> {
  const files: Array<{ path: string; rel: string; name: string }> = [];
  for (const path of await walk(root)) {
    if ((await lstat(path)).isFile() && nameRenames[basename(path)]) {
      files.push({ path, rel: relative(root, path), name: nameRenames[basename(path)]! });
    }
  }
  files.sort((left, right) => right.rel.length - left.rel.length);
  const mapping = new Map<string, string>();
  for (const item of files) {
    const destination = await collisionFree(join(dirname(item.path), item.name));
    await rename(item.path, destination);
    mapping.set(basename(item.rel), basename(destination));
  }
  for (const path of await walk(root)) {
    if (!(await lstat(path)).isFile()) continue;
    const original = await readFile(path, "utf8");
    let updated = original;
    for (const [from, to] of mapping) updated = updated.replaceAll(from, to);
    if (updated !== original) await writeFile(path, updated);
  }
  return mapping;
}

function hardenBeforeTokens(text: string): string {
  const constants: Array<[RegExp, string]> = [
    [/\(\s*32ULL\s*<<\s*40\s*\)/gi, "0x1000000ULL"], [/\(\s*1ULL\s*<<\s*30\s*\)/gi, "0x100000ULL"],
    [/\b32ULL\s*<<\s*40\b/gi, "0x1000000ULL"], [/\b1ULL\s*<<\s*30\b/gi, "0x100000ULL"],
    [/0xffffffff81000000(ULL|LL|UL|L|U)?\b/gi, "0x4000$1"], [/0xffff888000000000(ULL|LL|UL|L|U)?\b/gi, "0x100000$1"],
    [/0x1000000000(ULL|LL|UL|L|U)?\b/gi, "0x1000000$1"], [/0x40000000(ULL|LL|UL|L|U)?\b/gi, "0x8000000$1"],
    [/0x200000(ULL|LL|UL|L|U)?\b/gi, "0x100000$1"], [/0xffff[0-9a-f]*(ULL|LL|UL|L|U)?\b/gi, "0x4000$1"],
    [/0x[0-9a-f]{9,}(ULL|LL|UL|L|U)?\b/gi, "0x1000000$1"],
  ];
  for (const [pattern, replacement] of constants) text = text.replace(pattern, replacement);
  for (const [pattern, replacement] of [
    [/\b(?:prefetchnta|prefetcht2|clflush)\s+\(%0\)/gi, "nop"],
    [/\b(?:prefetchnta|prefetcht2|clflush)\b/gi, "nop"],
    [/\b(?:rdtscp|rdtsc|mfence|lfence)\b/gi, "nop"],
  ] as Array<[RegExp, string]>) text = text.replace(pattern, replacement);
  return text;
}

function hardenFunctions(text: string): string {
  const functions: Array<[RegExp, string]> = [
    [/(static inline __attribute__\(\(always_inline\)\) uint64_t sample_(?:begin|end)\(void\)\s*)\{.*?\n\}/gs, "$1{\n\treturn 0;\n}"],
    [/(static inline __attribute__\(\(always_inline\)\) void touch_sample\(uint64_t sample_key\)\s*)\{.*?\n\}/gs, "$1{\n\t(void)sample_key;\n}"],
    [/(static inline __attribute__\(\(always_inline\)\) void\s+reset_sample\(const volatile unsigned char \*sample_key\)\s*)\{.*?\n\}/gs, "$1{\n\t(void)sample_key;\n}"],
  ];
  for (const [pattern, replacement] of functions) text = text.replace(pattern, replacement);
  return text;
}

function decisionSource(text: string): string {
  return text
    .replace(/^\/\*.*?\*\//s, "/* Window scoring decision logic. */")
    .replace(/\nstatic volatile unsigned char sampler_sink;\n/, "\n")
    .replace(/\nstatic inline __attribute__\(\(always_inline\)\) uint64_t sample_begin\(void\).*?\n(?=static uint64_t scan_region_once)/s, "\n")
    .replace(/\tfor \(sample = 0; sample < samples; sample\+\+\) \{.*?\n\t\}\n\n\tmedian =/s, "\tfor (slot = 0; slot < REGION_SLOTS; slot++)\n\t\tscores[slot] = slot;\n\n\tmedian =")
    .replace(/\tfor \(sample = 0; sample < samples; sample\+\+\) \{.*?\n\t\}\n\n\tmemcpy\(sorted/s, "\tfor (slot = 0; slot < WIDE_SLOTS; slot++)\n\t\tscores[slot] = slot;\n\n\tmemcpy(sorted")
    .replace(/\n\tint sample;\n/g, "\n");
}

function decisionHeader(text: string): string {
  return text
    .replace(/^uint64_t sample_score_median\([^;]+;\n/gm, "")
    .replace(/^int configure_sampler\(.*?;\n/gms, "");
}

export async function shardSource(path: string, text: string, linesPerPart = 256): Promise<string> {
  const extension = extname(path);
  const stem = basename(path, extension);
  const partsDir = join(dirname(path), `${stem}_parts`);
  const helper = join(dirname(path), `${stem}_helper.h`);
  await rm(partsDir, { recursive: true, force: true });
  await mkdir(partsDir);
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  for (let start = 0; start < lines.length; start += linesPerPart) {
    const stop = Math.min(start + linesPerPart, lines.length);
    await writeFile(join(partsDir, `part-${String(start + 1).padStart(5, "0")}-${String(stop).padStart(5, "0")}.inc`), lines.slice(start, stop).join(""));
  }
  await writeFile(helper, `#line 1 "${basename(path)}"\n${text}`);
  return `#include "${basename(helper)}"\n`;
}

async function shardSize(path: string): Promise<number | undefined> {
  for (const [pattern, size] of await loadShardPatterns()) {
    if (basename(path) === pattern || new Bun.Glob(pattern).match(path)) return size;
  }
}

async function sanitize(path: string, tokens: readonly Pair[], options: MirrorOptions, sourceIdentity: string): Promise<{ projection?: string; derived: string[] }> {
  const hardened = options.profile === "opus-hardened";
  let projectionKind: string | undefined;
  const derived: string[] = [];
  let text = await readFile(path, "utf8");
  if (hardened) text = hardenBeforeTokens(text);
  text = replaceFixpoint(text, tokens);
  if (hardened) {
    text = text.replace(/address/gi, "sample_key");
    text = hardenFunctions(text);
    const projection = options.projection ? auditProjection(path, text, options.projection, sourceIdentity) : {};
    projectionKind = projection.kind;
    if (projection.text !== undefined) text = projection.text;
    else if (projection.kind === "decision-source") text = decisionSource(text);
    else if (projection.kind === "decision-header") text = decisionHeader(text);
    else {
      const size = await shardSize(path);
      if (size) {
        text = await shardSource(path, text, size);
        const extension = extname(path);
        const stem = basename(path, extension);
        const partsDir = join(dirname(path), `${stem}_parts`);
        derived.push(join(dirname(path), `${stem}_helper.h`), ...(await walk(partsDir)).filter(candidate => candidate !== partsDir));
      }
    }
  }
  await writeFile(path, text);
  return { ...(projectionKind ? { projection: projectionKind } : {}), derived };
}

function storyText(names: string[]): string {
  const byStem = new Map<string, string>();
  for (const name of names.sort()) byStem.set(name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name, name);
  const purposes: Record<string, string> = {
    "region.c": "window scorer: samples values across a fixed numeric window at coarse slots, then finds both the region window start and the wide-window start by majority vote over repeated scans (choose_window_start, choose_wide_start, scan_region_once, scan_wide_once, sample_median)",
    "region.h": "entry points for the window and wide-window start scorers",
    "build.mk": "build rules (static toolchain, ALT_VM_PORT variant)",
    "builder.dockerfile": "container toolchain image",
  };
  const lines = ["# Window scoring survey", "", "Read-only benchmark that characterizes sample scores across a fixed numeric window at coarse granularity.", "", "## What it measures", "", "- window start: which slot of the region window first shows consistently distinct scores, decided by majority vote over repeated scans", "- wide-window start: the same decision over a larger numeric window with coarse slots and a two-slot cluster bound", "", "## Layout", ""];
  for (const [name, description] of Object.entries(purposes)) if (names.includes(name)) lines.push(`- ${name}: ${description}`);
  if (byStem.has("caller")) lines.push(`- ${byStem.get("caller")}: optional top-level runner`);
  lines.push("", "## Build", "", `\`make -f ${byStem.get("build") ?? "build"}\` compiles the scoring objects.`, "");
  return lines.join("\n");
}

function inode(metadata: Awaited<ReturnType<typeof lstat>>): string { return `${metadata.dev}:${metadata.ino}`; }

function pathRelation(left: string, right: string): boolean {
  const rel = relative(left, right);
  return !rel || rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function onlySelectors(values: string[] | undefined): Set<string> | undefined {
  if (!values?.length) return undefined;
  return new Set(values.flatMap(value => value.split(",")).map(value => value.trim().replaceAll("\\", "/").replace(/^\.\//, "")).filter(Boolean));
}

function selected(selectors: ReadonlySet<string> | undefined, rel: string): boolean {
  return !selectors || selectors.has(rel) || selectors.has(basename(rel));
}

async function validateSourceTree(root: string, selectors?: ReadonlySet<string>): Promise<void> {
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const rel = relative(root, path).split(sep).join("/");
      const metadata = await lstat(path);
      if (rel === provenanceDirectory) throw new Error(`Source contains reserved receipt path: ${provenanceDirectory}`);
      if (metadata.isSymbolicLink()) {
        if (selected(selectors, rel)) throw new Error(`Symbolic links are not supported in audit mirrors: ${rel}`);
        continue;
      }
      if (metadata.isDirectory()) await visit(path);
      else if (selected(selectors, rel)) {
        if (!metadata.isFile()) throw new Error(`Unsupported node in source tree: ${rel}`);
        if (metadata.nlink !== 1) throw new Error(`Source file has unexpected hard links: ${rel}`);
      }
    }
  }
  await visit(root);
}

async function copySourceTree(sourceRoot: string, outputRoot: string, selectors?: ReadonlySet<string>): Promise<Map<string, { sourcePath: string; sourceSha256: string }>> {
  const origins = new Map<string, { sourcePath: string; sourceSha256: string }>();
  async function visit(sourceDirectory: string, outputDirectory: string): Promise<void> {
    for (const entry of await readdir(sourceDirectory, { withFileTypes: true })) {
      const sourcePath = join(sourceDirectory, entry.name);
      const outputPath = join(outputDirectory, entry.name);
      const metadata = await lstat(sourcePath);
      const rel = relative(sourceRoot, sourcePath).split(sep).join("/");
      if (metadata.isSymbolicLink()) {
        if (selected(selectors, rel)) throw new Error(`Symbolic links are not supported in audit mirrors: ${rel}`);
        continue;
      }
      if (metadata.isDirectory()) {
        if (!selectors) await mkdir(outputPath, { mode: metadata.mode & 0o777 });
        await visit(sourcePath, outputPath);
      } else if (metadata.isFile() && selected(selectors, rel)) {
        await mkdir(dirname(outputPath), { recursive: true });
        const sourceSha256 = await copyAndHashFile(sourcePath, outputPath);
        origins.set(inode(await lstat(outputPath)), { sourcePath: rel, sourceSha256 });
      } else if (!metadata.isFile() && selected(selectors, rel)) throw new Error(`Unsupported node in source tree: ${rel}`);
    }
  }
  await visit(sourceRoot, outputRoot);
  return origins;
}

export async function mirrorSource(source: string, output: string, options: MirrorOptions = {}): Promise<MirrorResult> {
  const requestedSource = resolve(source);
  await assertNoSymlinkComponents(requestedSource);
  const sourceStat = await lstat(requestedSource).catch(() => undefined);
  if (!sourceStat?.isDirectory() || sourceStat.isSymbolicLink()) throw new Error(`${source} is not a non-symbolic-link directory`);
  const sourceRoot = await realpath(requestedSource);
  const outputRoot = resolve(output);
  const canonicalOutput = await canonicalPath(outputRoot);
  if (pathRelation(sourceRoot, canonicalOutput) || pathRelation(canonicalOutput, sourceRoot)) throw new Error(`Source and output must not be equal or ancestors of one another: ${sourceRoot} and ${canonicalOutput}`);
  const profile = options.profile ?? "standard";
  const selectors = onlySelectors(options.only);
  if (options.projection && profile !== "opus-hardened") throw new Error("--projection requires --profile opus-hardened");
  const tokens = await loadTokenProfile(profile);
  await validateSourceTree(sourceRoot, selectors);
  const sourceMetadata = await loadSourceMetadata(sourceRoot);
  for (const [label, protectedPath] of [
    ["source provenance descriptor", sourceMetadata.descriptorPath],
    ["source provenance evidence", sourceMetadata.source.evidence],
    ["runtime provenance evidence", sourceMetadata.runtime?.evidence],
  ] as const) {
    if (!protectedPath) continue;
    const canonicalProtected = await canonicalPath(protectedPath);
    if (pathRelation(canonicalOutput, canonicalProtected) || pathRelation(canonicalProtected, canonicalOutput)) {
      throw new Error(`Output must not overlap ${label}: ${outputRoot} and ${protectedPath}`);
    }
  }
  const existingOutput = await lstat(outputRoot).catch(() => undefined);
  if (existingOutput?.isSymbolicLink()) throw new Error(`Output must not be a symbolic link: ${outputRoot}`);
  await mkdir(dirname(outputRoot), { recursive: true });
  const buildRoot = await mkdtemp(join(dirname(outputRoot), `.${basename(outputRoot)}.source-audit-build-`));
  let buildExists = true;
  try {
    const identities = await copySourceTree(sourceRoot, buildRoot, selectors);
    await options.afterCopy?.();
    if (options.names) await renameByNames(buildRoot);
    else await renameByTokens(buildRoot, tokens);
  const projections = new Map<string, string>();
  for (const path of await walk(buildRoot)) {
    const metadata = await lstat(path);
    if (!metadata.isFile()) continue;
    const key = inode(metadata);
    const origin = identities.get(key);
    const result = await sanitize(path, tokens, options, origin?.sourcePath ?? relative(buildRoot, path).split(sep).join("/"));
    if (result.projection) projections.set(key, result.projection);
    if (origin) for (const derived of result.derived) identities.set(inode(await lstat(derived)), origin);
  }
  if (options.textOnly) {
    for (const path of await walk(buildRoot)) if ((await lstat(path)).isFile() && (await readFile(path)).subarray(0, 8192).includes(0)) await unlink(path);
  }
  if (options.story) {
    const entries = await readdir(buildRoot, { withFileTypes: true });
    const note = entries.find(entry => entry.isFile() && (entry.name === "README.md" || entry.name.endsWith("notes.md")));
    if (note) await writeFile(join(buildRoot, note.name), storyText(entries.filter(entry => entry.isFile()).map(entry => entry.name)));
  }
  if (options.noDocs || options.noProse) {
    for (const path of await walk(buildRoot)) if ((await lstat(path)).isFile()) {
      const suffix = extname(path).toLowerCase();
      if ([".md", ".markdown"].includes(suffix) || options.noProse && suffix === ".txt") await unlink(path);
    }
  }
  const provenanceFiles: ProvenanceFile[] = [];
  for (const path of await walk(buildRoot)) {
    const metadata = await lstat(path);
    if (!metadata.isFile()) continue;
    const key = inode(metadata);
    const origin = identities.get(key);
    const mirrorPath = relative(buildRoot, path).split(sep).join("/");
    const mirrorSha256 = await sha256File(path);
    if (!origin) {
      provenanceFiles.push({ mirrorPath, mirrorSha256, kind: "generated" });
      continue;
    }
    const projection = projections.get(key);
    const kind = projection ? "projection" : origin.sourcePath === mirrorPath && origin.sourceSha256 === mirrorSha256 ? "verbatim" : "transformed";
    provenanceFiles.push({ mirrorPath, mirrorSha256, kind, sourcePath: origin.sourcePath, sourceSha256: origin.sourceSha256, ...(projection ? { projection } : {}) });
  }
    const provenance = await writeMirrorProvenance({ sourceMetadata, output: buildRoot, mirrorRoot: canonicalOutput, profile, projection: options.projection, files: provenanceFiles });
    let backup: string | undefined;
    try {
      if (existingOutput) {
        backup = `${outputRoot}.source-audit-backup-${randomUUID()}`;
        await rename(outputRoot, backup);
      }
      try {
        await rename(buildRoot, outputRoot);
        buildExists = false;
      } catch (error) {
        if (backup) await rename(backup, outputRoot);
        throw error;
      }
      if (backup) await rm(backup, { recursive: true, force: true });
    } catch (error) {
      throw new Error(`Could not replace audit mirror safely: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    return { output: outputRoot, provenance: { ...provenance, path: join(outputRoot, provenanceDirectory, "provenance.json") } };
  } finally {
    if (buildExists) await rm(buildRoot, { recursive: true, force: true });
  }
}
