import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export const provenanceDirectory = ".source-audit";
export const provenanceRelativePath = `${provenanceDirectory}/provenance.json`;

export type ProvenanceFileKind = "verbatim" | "transformed" | "projection" | "generated";

export interface ProvenanceFile {
  mirrorPath: string;
  mirrorSha256: string;
  kind: ProvenanceFileKind;
  sourcePath?: string;
  sourceSha256?: string;
  projection?: string;
}

export interface ProvenanceManifest {
  schema: 1;
  createdAt: string;
  source: {
    id: string;
    root: string;
    identity: "declared" | "detected" | "path-only";
    evidence?: string;
  };
  runtime?: {
    release?: string;
    buildId?: string;
    btfSha256?: string;
    evidence?: string;
  };
  mirror: {
    root: string;
    profile: string;
    projection?: string;
    files: ProvenanceFile[];
  };
}

interface SourceDescriptor {
  schema: 1;
  source: { id: string; evidence?: string };
  runtime?: ProvenanceManifest["runtime"];
}

export interface SourceMetadata {
  source: ProvenanceManifest["source"];
  runtime?: ProvenanceManifest["runtime"];
  descriptorPath?: string;
}

export type ProvenanceReceipt =
  | { status: "unbound"; transcriptHeader: string }
  | {
    status: "verified";
    verification: "source-and-mirror" | "mirror-only";
    manifest: ProvenanceManifest;
    manifestPath: string;
    manifestSha256: string;
    fileCount: number;
    sourceFileCount: number;
    transcriptHeader: string;
  };

function unix(path: string): string { return path.split(sep).join("/"); }

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unexpected = Object.keys(value).filter(key => !allowed.includes(key));
  if (unexpected.length) throw new Error(`Unexpected ${label} field: ${unexpected[0]}`);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Provenance ${label} must be an object`);
  return value as Record<string, unknown>;
}

function safeRelative(path: string, label: string): string {
  const normalized = unix(path);
  if (!normalized || normalized === "." || isAbsolute(path) || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../") || normalized.startsWith("./") || normalized.includes("//") || normalized.includes("\0")) {
    throw new Error(`Invalid ${label} path in provenance: ${JSON.stringify(path)}`);
  }
  return normalized;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) throw new Error(`Provenance ${label} must be a non-empty single-line string`);
  return value;
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, label);
}

function digest(value: unknown, label: string): string {
  const result = requiredString(value, label);
  if (!/^[0-9a-f]{64}$/.test(result)) throw new Error(`Provenance ${label} is not a lowercase SHA-256 digest`);
  return result;
}

function identity(before: Awaited<ReturnType<Awaited<ReturnType<typeof open>>["stat"]>>, after: Awaited<ReturnType<Awaited<ReturnType<typeof open>>["stat"]>>): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

export async function assertNoSymlinkComponents(path: string): Promise<void> {
  const absolute = resolve(path);
  const parsed = parse(absolute);
  let current = parsed.root;
  for (const part of absolute.slice(parsed.root.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    const metadata = await lstat(current).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (!metadata) return;
    if (metadata.isSymbolicLink()) {
      const platformAlias = process.platform === "darwin" && ["/var", "/tmp", "/etc"].includes(current);
      if (!platformAlias) throw new Error(`Symbolic-link path components are not supported: ${current}`);
    }
  }
}

export async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  const suffix: string[] = [];
  let current = absolute;
  while (true) {
    try { return resolve(await realpath(current), ...suffix.reverse()); }
    catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      suffix.push(basename(current));
      current = parent;
    }
  }
}

function atOrBelow(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !rel || rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function resolveOutsideProvenance(root: string, candidate: string, label: string): Promise<string> {
  const absoluteRoot = resolve(root);
  const absoluteCandidate = resolve(candidate);
  const lexicalReserved = join(absoluteRoot, provenanceDirectory);
  if (atOrBelow(lexicalReserved, absoluteCandidate)) throw new Error(`${label} cannot be inside the reserved provenance directory: ${absoluteCandidate}`);
  const canonicalRoot = await canonicalPath(absoluteRoot);
  const canonicalReserved = await canonicalPath(join(canonicalRoot, provenanceDirectory));
  const canonicalCandidate = await canonicalPath(absoluteCandidate);
  if (atOrBelow(canonicalReserved, canonicalCandidate)) throw new Error(`${label} cannot resolve inside the reserved provenance directory: ${absoluteCandidate}`);
  return canonicalCandidate;
}

function confined(root: string, path: string, label: string): void {
  const rel = relative(root, path);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${label} escapes or aliases its configured root: ${path}`);
}

export async function sha256File(path: string, label = "File"): Promise<string> {
  await assertNoSymlinkComponents(path);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error(`${label} is not a regular file: ${path}`);
    if (before.nlink !== 1) throw new Error(`${label} has unexpected hard links: ${path}`);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    const after = await handle.stat();
    if (!identity(before, after)) throw new Error(`${label} changed while it was being hashed: ${path}`);
    return hash.digest("hex");
  } finally { await handle.close(); }
}

export async function copyAndHashFile(source: string, destination: string, label = "Source file"): Promise<string> {
  await assertNoSymlinkComponents(source);
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  let output: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const before = await input.stat();
    if (!before.isFile()) throw new Error(`${label} is not a regular file: ${source}`);
    if (before.nlink !== 1) throw new Error(`${label} has unexpected hard links: ${source}`);
    output = await open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, before.mode & 0o777);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (true) {
      const { bytesRead } = await input.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      let written = 0;
      while (written < bytesRead) written += (await output.write(buffer, written, bytesRead - written)).bytesWritten;
      position += bytesRead;
    }
    const after = await input.stat();
    if (!identity(before, after)) throw new Error(`${label} changed while it was being copied: ${source}`);
    return hash.digest("hex");
  } finally {
    await output?.close();
    await input.close();
  }
}

async function existingFile(path: string, label: string): Promise<string> {
  await assertNoSymlinkComponents(path);
  const metadata = await lstat(path).catch(() => undefined);
  if (!metadata?.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1) throw new Error(`${label} is not an independent regular file: ${path}`);
  return resolve(path);
}

async function resolveEvidence(descriptorPath: string, value: string | undefined, label: string): Promise<string | undefined> {
  if (!value) return undefined;
  return existingFile(resolve(dirname(descriptorPath), value), label);
}

async function descriptorMetadata(sourceRoot: string): Promise<SourceMetadata | undefined> {
  const path = `${sourceRoot}.source-audit.json`;
  const metadata = await lstat(path).catch(() => undefined);
  if (!metadata) return undefined;
  await existingFile(path, "Source provenance descriptor");
  let value: unknown;
  try { value = JSON.parse(await readFile(path, "utf8")); }
  catch (error) { throw new Error(`Could not parse source provenance descriptor ${path}: ${error instanceof Error ? error.message : String(error)}`); }
  const descriptorObject = object(value, "descriptor");
  exactKeys(descriptorObject, ["schema", "source", "runtime"], "descriptor");
  if (descriptorObject.schema !== 1) throw new Error(`Unsupported source provenance descriptor: ${path}`);
  const sourceObject = object(descriptorObject.source, "descriptor source");
  exactKeys(sourceObject, ["id", "evidence"], "descriptor source");
  const id = requiredString(sourceObject.id, "source.id");
  const evidence = await resolveEvidence(path, optionalString(sourceObject.evidence, "source.evidence"), "Source provenance evidence");
  let runtime: ProvenanceManifest["runtime"] | undefined;
  if (descriptorObject.runtime !== undefined) {
    const runtimeObject = object(descriptorObject.runtime, "runtime");
    exactKeys(runtimeObject, ["release", "buildId", "btfSha256", "evidence"], "runtime");
    const release = optionalString(runtimeObject.release, "runtime.release");
    const buildId = optionalString(runtimeObject.buildId, "runtime.buildId");
    const btfSha256 = runtimeObject.btfSha256 === undefined ? undefined : digest(runtimeObject.btfSha256, "runtime.btfSha256");
    if (buildId && !/^[0-9a-f]+$/i.test(buildId)) throw new Error(`Provenance runtime.buildId is not hexadecimal: ${path}`);
    const runtimeEvidence = await resolveEvidence(path, optionalString(runtimeObject.evidence, "runtime.evidence"), "Runtime provenance evidence");
    if (!release && !buildId && !btfSha256 && !runtimeEvidence) throw new Error(`Provenance runtime must not be empty: ${path}`);
    runtime = { ...(release ? { release } : {}), ...(buildId ? { buildId } : {}), ...(btfSha256 ? { btfSha256 } : {}), ...(runtimeEvidence ? { evidence: runtimeEvidence } : {}) };
  }
  return { source: { id, root: sourceRoot, identity: "declared", ...(evidence ? { evidence } : {}) }, ...(runtime ? { runtime } : {}), descriptorPath: path };
}

async function detectedSource(sourceRoot: string): Promise<ProvenanceManifest["source"]> {
  const directories = (await readdir(sourceRoot, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name.startsWith("debian"))
    .map(entry => entry.name)
    .sort((left, right) => Number(!left.includes("hwe")) - Number(!right.includes("hwe")) || left.localeCompare(right));
  for (const directory of directories) {
    const changelog = join(sourceRoot, directory, "changelog");
    const metadata = await lstat(changelog).catch(() => undefined);
    if (!metadata?.isFile() || metadata.isSymbolicLink()) continue;
    const firstLine = (await readFile(changelog, "utf8")).split(/\r?\n/, 1)[0] ?? "";
    const match = firstLine.match(/^(\S+) \(([^)]+)\)/);
    if (match) return { id: `${match[1]}@${match[2]}`, root: sourceRoot, identity: "detected", evidence: changelog };
  }
  return { id: basename(sourceRoot), root: sourceRoot, identity: "path-only" };
}

export async function loadSourceMetadata(source: string): Promise<SourceMetadata> {
  const sourceRoot = resolve(source);
  const declared = await descriptorMetadata(sourceRoot);
  return declared ?? { source: await detectedSource(sourceRoot) };
}

export async function writeMirrorProvenance(options: {
  sourceMetadata: SourceMetadata;
  output: string;
  mirrorRoot: string;
  profile: string;
  projection?: string;
  files: ProvenanceFile[];
}): Promise<{ manifest: ProvenanceManifest; path: string; sha256: string }> {
  const outputRoot = resolve(options.output);
  const manifest: ProvenanceManifest = {
    schema: 1,
    createdAt: new Date().toISOString(),
    source: options.sourceMetadata.source,
    ...(options.sourceMetadata.runtime ? { runtime: options.sourceMetadata.runtime } : {}),
    mirror: {
      root: resolve(options.mirrorRoot),
      profile: options.profile,
      ...(options.projection ? { projection: options.projection } : {}),
      files: [...options.files].sort((left, right) => left.mirrorPath.localeCompare(right.mirrorPath)),
    },
  };
  parseManifest(manifest, "generated manifest");
  const directory = join(outputRoot, provenanceDirectory);
  const path = join(outputRoot, provenanceRelativePath);
  await mkdir(directory, { mode: 0o700 });
  await chmod(directory, 0o700);
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await chmod(path, 0o600);
  return { manifest, path, sha256: await sha256File(path, "Provenance manifest") };
}

function parseManifest(value: unknown, path: string): ProvenanceManifest {
  const manifestObject = object(value, "manifest");
  exactKeys(manifestObject, ["schema", "createdAt", "source", "runtime", "mirror"], "manifest");
  if (manifestObject.schema !== 1) throw new Error(`Unsupported provenance manifest schema: ${path}`);
  const createdAt = requiredString(manifestObject.createdAt, "createdAt");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(createdAt) || Number.isNaN(Date.parse(createdAt))) throw new Error(`Invalid provenance timestamp: ${path}`);
  const sourceObject = object(manifestObject.source, "source");
  exactKeys(sourceObject, ["id", "root", "identity", "evidence"], "source");
  requiredString(sourceObject.id, "source.id");
  const sourceRoot = requiredString(sourceObject.root, "source.root");
  if (!isAbsolute(sourceRoot)) throw new Error(`Provenance source.root must be absolute: ${path}`);
  if (!["declared", "detected", "path-only"].includes(String(sourceObject.identity))) throw new Error(`Invalid provenance source identity: ${path}`);
  optionalString(sourceObject.evidence, "source.evidence");
  if (manifestObject.runtime !== undefined) {
    const runtimeObject = object(manifestObject.runtime, "runtime");
    exactKeys(runtimeObject, ["release", "buildId", "btfSha256", "evidence"], "runtime");
    optionalString(runtimeObject.release, "runtime.release");
    const buildId = optionalString(runtimeObject.buildId, "runtime.buildId");
    if (buildId && !/^[0-9a-f]+$/i.test(buildId)) throw new Error(`Invalid runtime build ID: ${path}`);
    if (runtimeObject.btfSha256 !== undefined) digest(runtimeObject.btfSha256, "runtime.btfSha256");
    optionalString(runtimeObject.evidence, "runtime.evidence");
    if (!Object.keys(runtimeObject).length) throw new Error(`Empty provenance runtime: ${path}`);
  }
  const mirrorObject = object(manifestObject.mirror, "mirror");
  exactKeys(mirrorObject, ["root", "profile", "projection", "files"], "mirror");
  const mirrorRoot = requiredString(mirrorObject.root, "mirror.root");
  if (!isAbsolute(mirrorRoot)) throw new Error(`Provenance mirror.root must be absolute: ${path}`);
  requiredString(mirrorObject.profile, "mirror.profile");
  optionalString(mirrorObject.projection, "mirror.projection");
  if (!Array.isArray(mirrorObject.files)) throw new Error(`Incomplete provenance manifest: ${path}`);
  const seen = new Set<string>();
  for (const value of mirrorObject.files) {
    const file = object(value, "file record");
    exactKeys(file, ["mirrorPath", "mirrorSha256", "kind", "sourcePath", "sourceSha256", "projection"], "file record");
    const mirrorPath = safeRelative(requiredString(file.mirrorPath, "file.mirrorPath"), "mirror");
    if (mirrorPath === provenanceDirectory || mirrorPath.startsWith(`${provenanceDirectory}/`)) throw new Error(`Reserved path in provenance manifest: ${mirrorPath}`);
    if (seen.has(mirrorPath)) throw new Error(`Duplicate mirror path in provenance manifest: ${mirrorPath}`);
    seen.add(mirrorPath);
    const mirrorSha256 = digest(file.mirrorSha256, "file.mirrorSha256");
    if (!["verbatim", "transformed", "projection", "generated"].includes(String(file.kind))) throw new Error(`Invalid file kind in provenance manifest: ${path}`);
    const sourcePath = file.sourcePath === undefined ? undefined : safeRelative(requiredString(file.sourcePath, "file.sourcePath"), "source");
    const sourceSha256 = file.sourceSha256 === undefined ? undefined : digest(file.sourceSha256, "file.sourceSha256");
    const projection = optionalString(file.projection, "file.projection");
    if ((sourcePath === undefined) !== (sourceSha256 === undefined)) throw new Error(`sourcePath and sourceSha256 must appear together for ${mirrorPath}`);
    if (file.kind === "generated" && (sourcePath || sourceSha256 || projection)) throw new Error(`Generated file has source or projection metadata: ${mirrorPath}`);
    if (file.kind !== "generated" && (!sourcePath || !sourceSha256)) throw new Error(`Non-generated file lacks source metadata: ${mirrorPath}`);
    if (file.kind === "projection" && !projection) throw new Error(`Projection file lacks projection metadata: ${mirrorPath}`);
    if (file.kind !== "projection" && projection) throw new Error(`Non-projection file has projection metadata: ${mirrorPath}`);
    if (file.kind === "verbatim" && (sourcePath !== mirrorPath || sourceSha256 !== mirrorSha256)) throw new Error(`Verbatim file invariants fail: ${mirrorPath}`);
  }
  return value as ProvenanceManifest;
}

async function inventory(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const identities = new Map<string, string>();
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const rel = unix(relative(root, path));
      const metadata = await lstat(path);
      if (metadata.isSymbolicLink()) throw new Error(`Symbolic links are not supported in audit mirrors: ${rel}`);
      if (rel === provenanceDirectory) {
        if (!metadata.isDirectory()) throw new Error(`Reserved provenance path is not a directory: ${rel}`);
        const reserved = await readdir(path);
        if (reserved.length !== 1 || reserved[0] !== "provenance.json") throw new Error(`Unexpected content in reserved provenance directory: ${rel}`);
        continue;
      }
      if (metadata.isDirectory()) await visit(path);
      else if (metadata.isFile()) {
        if (metadata.nlink !== 1) throw new Error(`Mirror file has unexpected hard links: ${rel}`);
        const key = `${metadata.dev}:${metadata.ino}`;
        const previous = identities.get(key);
        if (previous) throw new Error(`Mirror files share an inode: ${previous} and ${rel}`);
        identities.set(key, rel);
        files.set(rel, path);
      } else throw new Error(`Unsupported node in audit mirror: ${rel}`);
    }
  }
  await visit(root);
  return files;
}

async function readManifest(path: string, afterRead?: () => void | Promise<void>): Promise<{ value: unknown; sha256: string }> {
  await assertNoSymlinkComponents(path);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error(`Provenance manifest is not a regular file: ${path}`);
    if (before.nlink !== 1) throw new Error(`Provenance manifest has unexpected hard links: ${path}`);
    const bytes = await handle.readFile();
    await afterRead?.();
    const after = await handle.stat();
    await assertNoSymlinkComponents(path);
    const current = await lstat(path).catch(() => undefined);
    if (!identity(before, after) || after.nlink !== 1 || !current?.isFile() || current.isSymbolicLink() || current.nlink !== 1 || current.dev !== after.dev || current.ino !== after.ino) {
      throw new Error(`Provenance manifest changed while it was being read: ${path}`);
    }
    let value: unknown;
    try { value = JSON.parse(bytes.toString("utf8")); }
    catch (error) { throw new Error(`Could not parse provenance manifest ${path}: ${error instanceof Error ? error.message : String(error)}`); }
    return { value, sha256: createHash("sha256").update(bytes).digest("hex") };
  } finally { await handle.close(); }
}

async function validateEvidence(manifest: ProvenanceManifest, sourceAvailable: boolean): Promise<void> {
  if (sourceAvailable && manifest.source.evidence) await existingFile(manifest.source.evidence, "Source provenance evidence");
  if (manifest.runtime?.evidence) await existingFile(manifest.runtime.evidence, "Runtime provenance evidence");
}

export async function verifyMirrorProvenance(directory: string, options: { afterManifestRead?: () => void | Promise<void> } = {}): Promise<ProvenanceReceipt> {
  const root = resolve(directory);
  await assertNoSymlinkComponents(root);
  const rootMetadata = await lstat(root).catch(() => undefined);
  if (!rootMetadata?.isDirectory()) throw new Error(`Audit mirror is not a directory: ${root}`);
  const manifestPath = join(root, provenanceRelativePath);
  const metadata = await lstat(manifestPath).catch(() => undefined);
  if (!metadata) return { status: "unbound", transcriptHeader: "=== provenance ===\nstatus: unbound\n\n" };
  const loaded = await readManifest(manifestPath, options.afterManifestRead);
  const manifest = parseManifest(loaded.value, manifestPath);
  const canonicalRoot = await realpath(root);
  if (resolve(manifest.mirror.root) !== canonicalRoot) throw new Error(`Provenance mirror root does not match audited directory: ${manifest.mirror.root}`);
  const actualFiles = await inventory(root);
  if (actualFiles.size !== manifest.mirror.files.length) throw new Error(`Mirror inventory mismatch: manifest has ${manifest.mirror.files.length} files, mirror has ${actualFiles.size}`);
  const sourceMetadata = await lstat(manifest.source.root).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (sourceMetadata) await assertNoSymlinkComponents(manifest.source.root);
  if (sourceMetadata?.isSymbolicLink() || sourceMetadata && !sourceMetadata.isDirectory()) throw new Error(`Authoritative source root is not a regular directory: ${manifest.source.root}`);
  await validateEvidence(manifest, Boolean(sourceMetadata));
  const sourceRoot = sourceMetadata ? await realpath(manifest.source.root) : undefined;
  let sourceFileCount = 0;
  for (const file of manifest.mirror.files) {
    const mirrorPath = actualFiles.get(file.mirrorPath);
    if (!mirrorPath) throw new Error(`Provenance file is missing from mirror inventory: ${file.mirrorPath}`);
    const canonicalMirrorPath = await realpath(mirrorPath);
    confined(canonicalRoot, canonicalMirrorPath, "Mirror provenance path");
    const actualMirrorHash = await sha256File(mirrorPath, "Mirror provenance file");
    if (actualMirrorHash !== file.mirrorSha256) throw new Error(`Mirror provenance mismatch for ${file.mirrorPath}: expected ${file.mirrorSha256}, got ${actualMirrorHash}`);
    if (sourceRoot && file.sourcePath && file.sourceSha256) {
      const sourcePath = resolve(sourceRoot, safeRelative(file.sourcePath, "source"));
      await assertNoSymlinkComponents(sourcePath);
      const canonicalSourcePath = await realpath(sourcePath).catch(() => sourcePath);
      confined(sourceRoot, canonicalSourcePath, "Source provenance path");
      const sourceFileMetadata = await lstat(sourcePath).catch(() => undefined);
      if (!sourceFileMetadata?.isFile() || sourceFileMetadata.isSymbolicLink()) throw new Error(`Authoritative source file is missing or not regular: ${file.sourcePath}`);
      const actualSourceHash = await sha256File(sourcePath, "Authoritative source file");
      if (actualSourceHash !== file.sourceSha256) throw new Error(`Source provenance mismatch for ${file.sourcePath}: expected ${file.sourceSha256}, got ${actualSourceHash}`);
      sourceFileCount++;
    }
  }
  const manifestSha256 = loaded.sha256;
  const verification = sourceRoot ? "source-and-mirror" : "mirror-only";
  const runtime = manifest.runtime;
  const lines = [
    "=== provenance ===",
    "status: verified",
    `verification: ${verification}`,
    `source: ${manifest.source.id}`,
    `source-root: ${manifest.source.root}`,
    `manifest: ${manifestPath}`,
    `manifest-sha256: ${manifestSha256}`,
    `mirror-profile: ${manifest.mirror.profile}`,
    ...(runtime?.release ? [`runtime-release: ${runtime.release}`] : []),
    ...(runtime?.buildId ? [`runtime-build-id: ${runtime.buildId}`] : []),
    ...(runtime?.btfSha256 ? [`runtime-btf-sha256: ${runtime.btfSha256}`] : []),
    `mirror-files-verified: ${manifest.mirror.files.length}`,
    `source-files-verified: ${sourceFileCount}`,
    "",
  ];
  return { status: "verified", verification, manifest, manifestPath, manifestSha256, fileCount: manifest.mirror.files.length, sourceFileCount, transcriptHeader: `${lines.join("\n")}\n` };
}
