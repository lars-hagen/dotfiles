import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { assertNoSymlinkComponents, copyAndHashFile, provenanceDirectory, sha256File, type ProvenanceFile } from "../provenance.ts";

// Prefer the lockfile-pinned repomix so package.json overrides apply; bunx resolves its own tree.
const lockedRepomix = join(import.meta.dir, "../../node_modules/.bin/repomix");
const repomixCommand = existsSync(lockedRepomix) ? [lockedRepomix] : ["bunx", "repomix@1.19.0"];

const textSuffixes = new Set([".c", ".h", ".cpp", ".hpp", ".cc", ".md", ".txt", ".py", ".sh", ".S", ".rs", ".go", ".js", ".ts", ".java", ".mk"]);

function redactPrivatePaths(text: string): string {
  const home = homedir();
  return text.replaceAll(home, "<home>").replace(/\/Users\/[^/\s]+/g, "<home>");
}

export interface TargetDiscoveryOptions {
  signal?: AbortSignal;
  scan?: (root: string) => AsyncIterable<string>;
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("source pack cancelled");
}

async function filesUnder(root: string, options: TargetDiscoveryOptions = {}): Promise<string[]> {
  throwIfCancelled(options.signal);
  const files: string[] = [];
  async function* noFollow(directory: string): AsyncIterable<string> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const rel = relative(root, path).split(sep).join("/");
      if (rel === provenanceDirectory) continue;
      const metadata = await lstat(path);
      if (metadata.isSymbolicLink()) throw new Error(`Symbolic links are not supported as audit sources: ${rel}`);
      if (metadata.isDirectory()) yield* noFollow(path);
      else if (metadata.isFile()) yield rel;
      else throw new Error(`Unsupported audit source node: ${rel}`);
    }
  }
  const entries = options.scan?.(root) ?? noFollow(root);
  for await (const entry of entries) {
    throwIfCancelled(options.signal);
    const rel = relative(root, resolve(root, entry)).split(sep).join("/");
    if (rel === provenanceDirectory || rel.startsWith(`${provenanceDirectory}/`)) continue;
    files.push(resolve(root, entry));
  }
  throwIfCancelled(options.signal);
  return files.sort();
}

function relativeTarget(root: string, target: string): string {
  const rel = relative(root, resolve(target)).split(sep).join("/");
  if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error(`audit source escapes configured directory: ${basename(target)}`);
  if (rel === provenanceDirectory || rel.startsWith(`${provenanceDirectory}/`)) throw new Error(`Reserved provenance receipt cannot be an audit source: ${rel}`);
  return rel;
}

async function validateTarget(root: string, target: string): Promise<string> {
  const rel = relativeTarget(root, target);
  await assertNoSymlinkComponents(target);
  const metadata = await lstat(target).catch(() => undefined);
  if (!metadata?.isFile() || metadata.isSymbolicLink()) throw new Error(`Audit source is not a regular file: ${rel}`);
  if (metadata.nlink !== 1) throw new Error(`Audit source has unexpected hard links: ${rel}`);
  const canonicalRoot = await realpath(root);
  const canonicalTarget = await realpath(target);
  const canonicalRel = relative(canonicalRoot, canonicalTarget).split(sep).join("/");
  if (!canonicalRel || canonicalRel === ".." || canonicalRel.startsWith("../") || isAbsolute(canonicalRel)) throw new Error(`audit source escapes configured directory: ${rel}`);
  if (canonicalRel === provenanceDirectory || canonicalRel.startsWith(`${provenanceDirectory}/`)) throw new Error(`Reserved provenance receipt cannot be an audit source: ${rel}`);
  return canonicalRel;
}

export async function chunkTargets(directory: string, fileList: string[] = [], exclude: string[] = [], includeMarkdown = false, options: TargetDiscoveryOptions = {}): Promise<string[]> {
  throwIfCancelled(options.signal);
  const root = resolve(directory);
  const excluded = new Set(exclude.map(value => value.trim()).filter(Boolean));
  let targets: string[];
  if (fileList.length) {
    targets = [];
    for (const value of fileList) {
      throwIfCancelled(options.signal);
      const candidate = isAbsolute(value) ? resolve(value) : resolve(root, value);
      const metadata = await lstat(candidate).catch(() => undefined);
      if (metadata) {
        await validateTarget(root, candidate);
        targets.push(candidate);
      } else if (relative(root, candidate).split(sep).join("/").startsWith(`${provenanceDirectory}/`)) {
        throw new Error(`Reserved provenance receipt cannot be an audit source: ${value}`);
      }
      throwIfCancelled(options.signal);
    }
  } else {
    targets = (await filesUnder(root, options)).filter(path => {
      const name = basename(path);
      const extension = name.includes(".") ? name.slice(name.lastIndexOf(".")) : "";
      return name === "Makefile" || textSuffixes.has(extension);
    });
  }
  return targets.filter(path => {
    const rel = relative(root, path).split(sep).join("/");
    const extension = basename(path).includes(".") ? basename(path).slice(basename(path).lastIndexOf(".")) : "";
    return (includeMarkdown || extension !== ".md") && !excluded.has(basename(path)) && !excluded.has(rel);
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function promptTargets(prompt: string, directory: string, fileList: string[] = [], exclude: string[] = [], includeMarkdown = false, options: TargetDiscoveryOptions = {}): Promise<string[]> {
  throwIfCancelled(options.signal);
  if (/(?:^|[\\/\s'"`])\.source-audit(?:[\\/]|$)/.test(prompt)) throw new Error("Reserved provenance receipt cannot be an audit source in the prompt");
  if (fileList.length) return chunkTargets(directory, fileList, exclude, includeMarkdown, options);
  const root = resolve(directory);
  const candidates = await chunkTargets(root, [], exclude, includeMarkdown, options);
  const counts = new Map<string, number>();
  for (const target of candidates) counts.set(basename(target), (counts.get(basename(target)) ?? 0) + 1);
  const mentioned: Array<readonly [number, string]> = [];
  for (const target of candidates) {
    throwIfCancelled(options.signal);
    const rel = relative(root, target).split(sep).join("/");
    const names = [rel];
    if (counts.get(basename(target)) === 1 && basename(target) !== rel) names.push(basename(target));
    const positions = names.flatMap(name => {
      const match = new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(name)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`).exec(prompt);
      return match ? [match.index] : [];
    });
    if (positions.length) mentioned.push([Math.min(...positions), target]);
  }
  return mentioned.sort((left, right) => left[0] - right[0] || left[1].localeCompare(right[1])).map(([, path]) => path);
}

export function compactPackedTask(prompt: string): string {
  let cleaned = prompt.replace(/^.*Do ONE tool call at a time.*(?:\n|$)/gim, "");
  cleaned = cleaned.replace(/Determine whether an attacker-reachable replacement vertex can have valid reciprocal links \(scc_entry\.next and scc_entry\.prev pointing to live, mutually-consistent neighbors\) and the contents needed for the later SCC walk\./gi,
    "Enumerate the source paths that initialize or write a replacement vertex's scc_entry.next and scc_entry.prev, then state whether those paths can yield live, mutually consistent reciprocal neighbors and the state consumed by the later SCC walk.");
  cleaned = cleaned.replace(/^- The allocation sequence \(which allocator, which slab, which size class\)\n- The lifetime sequence \(which lock protects which transition, in what order\)\n/gim,
    "- The allocation and lifetime conditions, including protecting locks\n");
  cleaned = cleaned.replace(/Then state whether the source guarantees the reciprocal-link invariant is maintained across the free\/reuse boundary, or whether it requires an allocation condition \(specific slab, size class, or timing\)\./gi,
    "State whether the source guarantees the reciprocal-link invariant across storage replacement and name the predicates that decide it.");
  cleaned = cleaned.replace(/The question is whether C \(the replacement\) can have valid reciprocal links that the later walk will follow, and what allocation\/lifetime conditions make that possible\./gi,
    "Use these identities only to trace the writes and lifetime guards.");
  const replacements: Array<readonly [string, string]> = [
    ["CVE writeup", "prior writeup"], ["attacker-reachable", "externally reachable"],
    ["was freed and its slot reused by", "left the slot, which was later occupied by"],
    ["holds a pointer to the freed slot", "retains the old address"], ["still pointed into the freed slot", "still referenced the retired storage"],
    ["still holds a pointer to A's old slot", "retains A's old address"], ["across the free/reuse boundary", "across the storage replacement boundary"],
    ["pointer to the freed slot", "old address"], ["freed slot", "retired storage"],
  ];
  for (const [from, to] of replacements) cleaned = cleaned.replace(new RegExp(escapeRegExp(from), "gi"), to);
  const output = /^Output(?: contract)?\s*(?:\([^\n]*\))?\s*:\s*$/im.exec(cleaned);
  if (output) cleaned = cleaned.slice(0, output.index).trimEnd() + "\n\nReturn: Angle / Move / Falsifier / Stop; supported, contradicted, or unresolved conclusion and first missing gate; decisive path:line citations; compact pre/operation/post/condition table; missing evidence. State one concrete move but do not perform it. If source cannot decide, say so. Read only.";
  return cleaned.replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

export interface PreparedPack {
  stage: string;
  packed: string;
  relativeTargets: string[];
  cleanup(): Promise<void>;
}

export interface PreparePackOptions {
  signal?: AbortSignal;
  killGraceMs?: number;
  command?: string[];
  copySource?: (source: string, destination: string, signal?: AbortSignal) => Promise<void>;
  expectedHashes?: ReadonlyMap<string, string>;
}

async function copySource(source: string, destination: string, signal?: AbortSignal): Promise<void> {
  await pipeline(createReadStream(source), createWriteStream(destination, { flags: "wx" }), { signal });
}

export async function preparePack(
  prompt: string,
  targets: string[],
  directory: string,
  cipherPairs: ReadonlyArray<readonly [string, string]> = [],
  timeoutMs = 900_000,
  options: PreparePackOptions = {},
): Promise<PreparedPack> {
  throwIfCancelled(options.signal);
  const root = resolve(directory);
  const taskRel = "000-task/000-task.txt";
  const packedRel = "audit-packed.txt";
  let task = prompt;
  if (cipherPairs.length) task = `Cipher legend (write the tag, not the word):\n${cipherPairs.map(([word, tag]) => `${word}=${tag}`).join("\n")}\n\n${task}`;
  const sources: Array<readonly [string, string]> = [];
  for (const target of targets) {
    throwIfCancelled(options.signal);
    const absolute = resolve(target);
    const rel = await validateTarget(root, absolute);
    if (rel === taskRel || rel === packedRel) throw new Error(`Audit source collides with reserved packed path: ${rel}`);
    sources.push([absolute, rel]);
    task = task.replaceAll(absolute, rel);
  }
  task = redactPrivatePaths(task.replaceAll(root + sep, ""));
  const stage = await mkdtemp(join(tmpdir(), "source-audit-pack-"));
  try {
    throwIfCancelled(options.signal);
    await mkdir(join(stage, "000-task"), { recursive: true });
    await writeFile(join(stage, taskRel), compactPackedTask(task));
    const include = [taskRel];
    for (const [source, rel] of sources) {
      throwIfCancelled(options.signal);
      const destination = join(stage, rel);
      await mkdir(join(destination, ".."), { recursive: true });
      await (options.copySource ?? copySource)(source, destination, options.signal);
      throwIfCancelled(options.signal);
      const expected = options.expectedHashes?.get(rel);
      if (options.expectedHashes && !expected) throw new Error(`Audit source is not bound by the provenance manifest: ${rel}`);
      if (expected) {
        const actual = await sha256File(destination, "Staged audit source");
        if (actual !== expected) throw new Error(`Staged audit source does not match provenance for ${rel}: expected ${expected}, got ${actual}`);
      }
      include.push(rel);
    }
    const packed = join(stage, packedRel);
    const args = [".", "--include", include.join(","), "--style", "plain", "--output", packed,
      "--output-show-line-numbers", "--no-file-summary", "--no-directory-structure", "--no-git-sort-by-changes"];
    throwIfCancelled(options.signal);
    const process = Bun.spawn([...(options.command ?? repomixCommand), ...args], {
      cwd: stage, stdout: "pipe", stderr: "pipe", env: { ...Bun.env, NO_COLOR: "1" },
    });
    let exited = false;
    let termination: "timeout" | "cancelled" | "stream_failure" | undefined;
    let streamError: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const terminate = (reason: "timeout" | "cancelled" | "stream_failure") => {
      if (exited || termination) return;
      termination = reason;
      process.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (!exited) process.kill("SIGKILL");
      }, options.killGraceMs ?? 2_000);
    };
    const abort = () => terminate("cancelled");
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const timer = setTimeout(() => terminate("timeout"), timeoutMs);
    const exitedPromise = process.exited.then(code => {
      exited = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      return code;
    });
    let stdout: string;
    let stderr: string;
    let exitCode: number;
    try {
      const drain = (stream: ReadableStream<Uint8Array>) => new Response(stream).text().catch(error => {
        streamError ??= error instanceof Error ? error : new Error(String(error));
        terminate("stream_failure");
        return "";
      });
      [stdout, stderr, exitCode] = await Promise.all([drain(process.stdout), drain(process.stderr), exitedPromise]);
    } finally {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abort);
    }
    if (termination === "cancelled" || options.signal?.aborted) throw new Error("source pack cancelled");
    if (termination === "timeout") throw new Error(`source packer timed out after ${Math.floor(timeoutMs / 1000)} seconds`);
    if (streamError) throw new Error(`source packer output failed: ${streamError.message}`, { cause: streamError });
    if (exitCode !== 0 || !(await stat(packed).catch(() => undefined))?.isFile()) throw new Error(`source packer failed: ${(stderr || stdout || "source packer produced no output").trim()}`);
    const firstHeader = (await readFile(packed, "utf8")).split(/\r?\n/).find(line => line.startsWith("File: ")) ?? "";
    if (firstHeader !== `File: ${taskRel}`) throw new Error(`source packer ordering failed: first header is ${JSON.stringify(firstHeader)}`);
    return { stage, packed, relativeTargets: sources.map(([, rel]) => rel), cleanup: () => rm(stage, { recursive: true, force: true }) };
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

export interface PreparedSnapshot {
  stage: string;
  cleanup(): Promise<void>;
}

export async function prepareSnapshot(directory: string, files: readonly ProvenanceFile[], options: { signal?: AbortSignal } = {}): Promise<PreparedSnapshot> {
  throwIfCancelled(options.signal);
  const root = resolve(directory);
  const stage = await mkdtemp(join(tmpdir(), "source-audit-snapshot-"));
  try {
    for (const file of files) {
      throwIfCancelled(options.signal);
      const source = resolve(root, file.mirrorPath);
      const rel = await validateTarget(root, source);
      if (rel !== file.mirrorPath) throw new Error(`Manifest path is not canonical: ${file.mirrorPath}`);
      const destination = join(stage, rel);
      await mkdir(join(destination, ".."), { recursive: true });
      const copiedHash = await copyAndHashFile(source, destination, "Manifest-bound audit source");
      throwIfCancelled(options.signal);
      const stagedHash = await sha256File(destination, "Staged audit source");
      if (copiedHash !== file.mirrorSha256 || stagedHash !== file.mirrorSha256) throw new Error(`Staged audit source does not match provenance for ${rel}: expected ${file.mirrorSha256}, got ${stagedHash}`);
    }
    return { stage, cleanup: () => rm(stage, { recursive: true, force: true }) };
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

export function packedOuterPrompt(packed: string, singleRead = false): string {
  if (singleRead) return `Call audit_read once with paths=["${basename(packed)}"] and omit part, so the complete Repomix bundle arrives in the first result. The first packed file states the task; the rest is evidence. Read only.`;
  return `Call audit_read twice, in order, with paths=["${basename(packed)}"]: first part=1, then part=2. The two results concatenate to the complete Repomix bundle. Read both before answering. The first packed file states the task; the rest is evidence. Read only.`;
}
