import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ApiMakerError } from "./error.ts";
import { appendJsonl, atomicWriteJson, readJsonObject } from "./json.ts";
import {
  ACTOR_BUDGETS,
  EXTERNAL_CURL_ORIGINS,
  FINAL_MATRIX_STATES,
  HANDOFF_SCHEMA,
  MATRIX_AREAS,
  PER_ORIGIN_BUDGET,
  RESULT_SCHEMA,
  SCHEMA_VERSION,
  TOTAL_BUDGET,
  VERSION_ARGUMENTS,
  normalizeOrigin,
  normalizeScopeRootDomain,
  originDetails,
  type OriginDetails,
} from "./scope.ts";
import { assertManagedExecutable, captureOutput, runManagedCommand } from "./process.ts";

export type Doc = Record<string, any>;

export interface SelectedOrigin extends OriginDetails {
  targetUrl: string;
  authMode: string;
  sessionSlug: string;
}

export interface TargetPlan {
  maximumRequests: number;
}

export interface ExecuteOptions {
  name: string;
  timeoutSeconds: number;
  actor?: string | null;
  origin?: string | null;
  requests?: number | null;
  external: boolean;
  artifacts?: string[];
  stdoutPath?: string | null;
  stderrPath?: string | null;
  stdinPath?: string | null;
  unsetEnvironment?: string[];
  candidateId?: string | null;
  at?: Date;
}

export function nowUtc(): Date {
  return new Date();
}

export function isoTime(value: Date): string {
  return value.toISOString();
}

export function parseTime(value: string): Date {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new ApiMakerError(`invalid timestamp: ${value}`);
  }
  return parsed;
}

function shlexJoin(argv: string[]): string {
  return argv
    .map((arg) =>
      /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`,
    )
    .join(" ");
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function isRelativeTo(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function which(tool: string): string | null {
  const pathEnv = process.env["PATH"] ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, tool);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not executable here
    }
  }
  return null;
}

function nonEmptyLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim() !== "");
}

function fileLineCount(inputPath: string): number {
  return nonEmptyLines(fs.readFileSync(inputPath, "utf-8")).length;
}

function processEnvironment(unset: string[] = []): Record<string, string> {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  for (const key of unset) delete environment[key];
  return environment;
}

function walkFiles(root: string): string[] {
  const out: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else out.push(full);
    }
  }
  return out;
}

function secureDirectory(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // best effort
  }
}

function secureFile(filePath: string, contents = ""): void {
  fs.writeFileSync(filePath, contents, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // best effort
  }
}

function newId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

function enforce(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ApiMakerError(message);
}

function optionUsed(argv: string[], options: string[]): boolean {
  return argv.slice(1).some((argument) =>
    options.some((option) => argument === option || argument.startsWith(`${option}=`)),
  );
}

interface FlagScan { values: string[]; present: boolean; missing: boolean; positional: string[] }

function scanFlags(argv: string[], flags: Set<string>, compact?: Set<string>, consumeValues = true): FlagScan {
  const result: FlagScan = { values: [], present: false, missing: false, positional: [] };
  for (let index = 1; index < argv.length; index++) {
    const argument = argv[index] as string;
    if (flags.has(argument)) {
      result.present = true;
      if (consumeValues) {
        const value = argv[index + 1];
        if (value !== undefined && !value.startsWith("-")) {
          result.values.push(value);
          index++;
        } else result.missing = true;
      }
      continue;
    }
    for (const flag of flags) {
      if (argument.startsWith(`${flag}=`)) {
        result.present = true;
        result.values.push(argument.slice(flag.length + 1));
        break;
      }
      if (compact?.has(flag) && argument.startsWith(flag) && argument.length > flag.length) {
        result.present = true;
        result.values.push(argument.slice(flag.length).replace(/^=/, ""));
        break;
      }
    }
    if (!result.present || ![...flags].some((flag) => argument.startsWith(`${flag}=`) || (compact?.has(flag) && argument.startsWith(flag)))) {
      result.positional.push(argument);
    }
  }
  return result;
}

function confinedRealPath(
  root: string,
  value: string,
  missingMessage: string,
  escapeMessage = missingMessage,
  requireFile = false,
): { root: string; resolved: string } {
  const resolvedRoot = fs.realpathSync(root);
  const requested = expandHome(value);
  const joined = path.isAbsolute(requested) ? requested : path.join(resolvedRoot, requested);
  let resolved: string;
  try {
    resolved = fs.realpathSync(joined);
    if (requireFile && !fs.statSync(resolved).isFile()) throw new Error("not a file");
  } catch {
    throw new ApiMakerError(missingMessage);
  }
  if (!isRelativeTo(resolved, resolvedRoot)) throw new ApiMakerError(escapeMessage);
  return { root: resolvedRoot, resolved };
}

function rejectDefaultScannerConfig(executable: string, realHome: string): void {
  for (const candidate of [
    path.join(realHome, ".config", executable, "config.yaml"),
    path.join(realHome, `.${executable}.yaml`),
  ]) {
    try {
      if (fs.statSync(candidate).isFile()) {
        throw new ApiMakerError(
          `bounded ${executable} refuses default configuration at ${candidate}; remove it to keep requests bounded`,
        );
      }
    } catch (err) {
      if (err instanceof ApiMakerError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw new ApiMakerError(`bounded ${executable} cannot inspect default configuration: ${String(err)}`);
      }
    }
  }
}

function mirrorNucleiCatalog(realTemplates: string, isolation: string): void {
  let realRoot: string;
  try {
    if (!fs.statSync(realTemplates).isDirectory()) throw new Error("not a directory");
    realRoot = fs.realpathSync(realTemplates);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || (err as Error).message === "not a directory") {
      throw new ApiMakerError("reviewed nuclei template catalog is unavailable");
    }
    throw new ApiMakerError(`bounded nuclei cannot inspect reviewed template catalog: ${String(err)}`);
  }
  const link = path.join(isolation, "nuclei-templates");
  try {
    try {
      if (fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link);
      else if (!fs.statSync(link).isDirectory()) throw new ApiMakerError("scanner isolation template path is blocked");
    } catch (err) {
      if (err instanceof ApiMakerError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    secureDirectory(link);
    const stack = [realTemplates];
    while (stack.length > 0) {
      const dirpath = stack.pop() as string;
      const relative = path.relative(realTemplates, dirpath);
      const targetDir = relative ? path.join(link, relative) : link;
      fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirpath, { withFileTypes: true });
      } catch (err) {
        throw new ApiMakerError(`bounded nuclei cannot inspect reviewed template catalog: ${String(err)}`);
      }
      for (const entry of entries) {
        const source = path.join(dirpath, entry.name);
        if (entry.isDirectory()) {
          stack.push(source);
          continue;
        }
        const destination = path.join(targetDir, entry.name);
        let isLink = false;
        try { isLink = fs.lstatSync(destination).isSymbolicLink(); } catch { /* absent */ }
        if (isLink) {
          try {
            const expected = path.join(realRoot, relative, entry.name);
            if (fs.realpathSync(destination) === fs.realpathSync(expected)) continue;
          } catch { /* stale link; replace below */ }
          fs.unlinkSync(destination);
        } else {
          let exists = false;
          try { exists = Boolean(fs.statSync(destination)); } catch { /* absent */ }
          if (exists) throw new ApiMakerError("scanner isolation template path is blocked");
        }
        fs.symlinkSync(source, destination);
      }
    }
    for (const entryPath of walkFiles(link)) {
      let isLink = false;
      try { isLink = fs.lstatSync(entryPath).isSymbolicLink(); } catch { continue; }
      if (!isLink) continue;
      let resolved: string;
      try { resolved = fs.realpathSync(entryPath); }
      catch {
        try { fs.unlinkSync(entryPath); } catch { /* already gone */ }
        continue;
      }
      if (!isRelativeTo(resolved, realRoot)) fs.unlinkSync(entryPath);
    }
  } catch (err) {
    if (err instanceof ApiMakerError) throw err;
    throw new ApiMakerError(`bounded nuclei cannot link reviewed template catalog: ${String(err)}`);
  }
}

interface NumericBound { flags: string[]; label: string; min?: number; max: number; message: string }
interface RedirectBound { required?: string; zeroValue?: string[]; forbidden?: string[]; message: string }
interface ToolBounds { numbers: NumericBound[]; redirect?: RedirectBound; wrapper?: [number, string] }

const TOOL_BOUNDS: Record<string, ToolBounds> = {
  curl: {
    numbers: [{ flags: ["--max-time", "-m"], label: "curl max-time", max: 30, message: "target curl max-time must not exceed 30 seconds" }],
    redirect: { zeroValue: ["--max-redirs"], message: "target curl must set --max-redirs 0" },
    wrapper: [35, "target curl wrapper timeout must be at most 35 seconds"],
  },
  httpx: {
    numbers: [
      { flags: ["-rate-limit", "-rl"], label: "httpx rate", min: 0, max: 2, message: "httpx rate must be between 1 and 2 requests per second" },
      { flags: ["-threads", "-t"], label: "httpx threads", min: 0, max: 2, message: "httpx concurrency must be at most 2" },
      { flags: ["-timeout"], label: "httpx timeout", max: 10, message: "httpx per-request timeout must not exceed 10 seconds" },
    ],
    redirect: {
      forbidden: ["-fr", "-fhr", "-follow-redirects", "-follow-host-redirects"],
      message: "bounded httpx must not follow redirects",
    },
    wrapper: [30, "httpx wrapper timeout must be at most 30 seconds"],
  },
  katana: {
    numbers: [
      { flags: ["-rl", "-rate-limit"], label: "Katana rate", min: 0, max: 2, message: "Katana rate, concurrency, and parallelism must each be at most 2" },
      { flags: ["-c", "-concurrency"], label: "Katana concurrency", min: 0, max: 2, message: "Katana rate, concurrency, and parallelism must each be at most 2" },
      { flags: ["-p", "-parallelism"], label: "Katana parallelism", min: 0, max: 2, message: "Katana rate, concurrency, and parallelism must each be at most 2" },
    ],
    redirect: { required: "-dr", message: "bounded Katana requires disabled redirects and exact-origin crawl scope" },
    wrapper: [45, "Katana wrapper timeout must be at most 45 seconds"],
  },
  nuclei: {
    numbers: [
      { flags: ["-rl", "-rate-limit"], label: "Nuclei rate", min: 0, max: 2, message: "Nuclei rate, concurrency, and bulk size must each be at most 2" },
      { flags: ["-c", "-concurrency"], label: "Nuclei concurrency", min: 0, max: 2, message: "Nuclei rate, concurrency, and bulk size must each be at most 2" },
      { flags: ["-bs", "-bulk-size"], label: "Nuclei bulk size", min: 0, max: 2, message: "Nuclei rate, concurrency, and bulk size must each be at most 2" },
    ],
    redirect: { required: "-dr", message: "bounded Nuclei must disable redirects" },
    wrapper: [65, "Nuclei wrapper timeout must cover max-time and remain at most 65 seconds"],
  },
  ffuf: {
    numbers: [
      { flags: ["-rate"], label: "ffuf rate", min: 0, max: 2, message: "ffuf rate must not exceed 2" },
      { flags: ["-t"], label: "ffuf threads", min: 0, max: 2, message: "ffuf threads must not exceed 2" },
      { flags: ["-maxtime"], label: "ffuf max-time", max: 60, message: "ffuf max-time must not exceed 60 seconds" },
    ],
    redirect: {
      forbidden: ["-r", "-recursion"],
      message: "bounded ffuf must not redirect, recurse, expand words, auto-calibrate, replay, or use generated/raw inputs",
    },
    wrapper: [65, "ffuf wrapper timeout must be at most 65 seconds"],
  },
};

const SCANNER_CONFIG_FLAGS: Record<string, string[]> = {
  ffuf: ["-config", "--config"],
  nuclei: ["-config", "--config", "-profile", "--profile", "-profile-list", "--profile-list", "-pl"],
  katana: ["-config", "--config"],
  httpx: ["-config", "--config"],
  subfinder: ["-config", "--config", "-pc", "--provider-config", "-provider-config"],
};
const MINUTE_RATE_FLAGS = new Set(["-rlm", "-rate-limit-minute", "--rate-limit-minute"]);

export function chooseRunPath(target: string, root?: string | null, at?: Date): string {
  const details = originDetails(target);
  const when = at ?? nowUtc();
  const rootPath = path.resolve(expandHome(root || "~/.local/state/api-maker/runs"));
  const pad = (n: number, w = 2): string => String(n).padStart(w, "0");
  const base =
    `${pad(when.getUTCFullYear(), 4)}${pad(when.getUTCMonth() + 1)}${pad(when.getUTCDate())}` +
    `T${pad(when.getUTCHours())}${pad(when.getUTCMinutes())}${pad(when.getUTCSeconds())}` +
    `.${pad(when.getUTCMilliseconds(), 3)}000Z`;
  return path.join(rootPath, `${details.profileSlug}-${base}`);
}

export class RunState {
  readonly run: string;
  readonly manifestPath: string;
  readonly originsPath: string;
  readonly candidatesPath: string;
  readonly commandsPath: string;
  readonly checkpointsPath: string;

  constructor(run: string) {
    this.run = path.resolve(expandHome(run));
    this.manifestPath = path.join(this.run, "manifest.json");
    this.originsPath = path.join(this.run, "origins.json");
    this.candidatesPath = path.join(this.run, "candidates.json");
    this.commandsPath = path.join(this.run, "commands.jsonl");
    this.checkpointsPath = path.join(this.run, "checkpoints.jsonl");
  }

  private locked<T>(fn: (db: Database) => T): T {
    secureDirectory(this.run);
    const db = new Database(path.join(this.run, "state.sqlite"));
    try {
      db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
      db.exec("CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      db.exec("BEGIN IMMEDIATE");
      try {
        const out = fn(db);
        try {
          db.exec("COMMIT");
        } catch {
          try { db.exec("ROLLBACK"); } catch { /* projection only */ }
        }
        return out;
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
        throw err;
      }
    } finally {
      try { db.close(); } catch { /* projection only */ }
    }
  }

  private mirror(db: Database, key: string, value: unknown): void {
    db.run("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [
      key,
      JSON.stringify(value),
    ]);
  }

  private mirrorBestEffort(db: Database, key: string, value: unknown): void {
    try { this.mirror(db, key, value); } catch { /* repaired from authoritative JSON later */ }
  }

  private appendProjection(filePath: string, value: unknown): void {
    try { appendJsonl(filePath, value); } catch { /* authoritative JSON is already committed */ }
  }

  private readDoc(db: Database, key: string, filePath: string): Doc {
    if (!fs.existsSync(filePath)) {
      throw new ApiMakerError(`missing or invalid state file: ${filePath}`);
    }
    const value = readJsonObject(filePath);
    this.mirrorBestEffort(db, key, value);
    return value;
  }

  private persist(db: Database, manifest: Doc, origins?: Doc, candidates?: Doc): void {
    atomicWriteJson(this.manifestPath, manifest);
    this.mirrorBestEffort(db, "manifest", manifest);
    if (origins !== undefined) {
      atomicWriteJson(this.originsPath, origins);
      this.mirrorBestEffort(db, "origins", origins);
    }
    if (candidates !== undefined) {
      atomicWriteJson(this.candidatesPath, candidates);
      this.mirrorBestEffort(db, "candidates", candidates);
    }
  }

  private writeLedger(db: Database, key: string, filePath: string, value: Doc): void {
    atomicWriteJson(filePath, value);
    this.mirrorBestEffort(db, key, value);
  }

  private manifest(db: Database): Doc {
    const manifest = this.readDoc(db, "manifest", this.manifestPath);
    if (manifest["schemaVersion"] !== SCHEMA_VERSION) {
      throw new ApiMakerError("unsupported run-state schema version");
    }
    return manifest;
  }

  private origins(db: Database): Doc {
    return this.readDoc(db, "origins", this.originsPath);
  }

  private candidates(db: Database): Doc {
    return this.readDoc(db, "candidates", this.candidatesPath);
  }

  private validateInitializedState(db: Database, manifest: Doc): void {
    const required = new Set([
      "target", "scopeRootDomain", "status", "stage", "deadlineAt",
      "budget", "usage", "reservations", "externalCommands", "browserSessions",
    ]);
    const keys = new Set(Object.keys(manifest));
    if (manifest["schemaVersion"] !== SCHEMA_VERSION || ![...required].every((k) => keys.has(k))) {
      throw new ApiMakerError("initialized manifest is incomplete");
    }
    for (const dirname of ["baselines", "browser", "candidates", "evidence", "responses", "schemas"]) {
      try {
        if (fs.statSync(path.join(this.run, dirname)).isDirectory()) continue;
      } catch { /* reported below */ }
        throw new ApiMakerError(`initialized evidence directory is missing: ${dirname}`);
    }
    const origins = this.origins(db);
    const candidatesDoc = this.candidates(db);
    if (origins["schemaVersion"] !== SCHEMA_VERSION || !Array.isArray(origins["origins"])) {
      throw new ApiMakerError("origin ledger is missing or incompatible");
    }
    if (candidatesDoc["schemaVersion"] !== SCHEMA_VERSION || !Array.isArray(candidatesDoc["candidates"])) {
      throw new ApiMakerError("candidate ledger is missing or incompatible");
    }
    for (const name of ["handoff", "result"]) {
      const schema = readJsonObject(path.join(this.run, "schemas", `${name}.schema.json`));
      const version = (schema["properties"] as Doc)?.["schemaVersion"]?.["const"];
      if (version !== SCHEMA_VERSION) {
        throw new ApiMakerError(`${name} schema is missing or incompatible`);
      }
    }
    for (const logPath of [this.commandsPath, this.checkpointsPath]) {
      try {
        if (fs.statSync(logPath).isFile()) continue;
      } catch { /* reported below */ }
        throw new ApiMakerError(`initialized log is missing: ${logPath}`);
    }
  }

  private static findOrigin(origins: Doc, origin: string): Doc | null {
    for (const entry of origins["origins"] as Doc[]) {
      if (entry["origin"] === origin) return entry;
    }
    return null;
  }

  private static allowedOrigin(origins: Doc, origin: string): Doc {
    const entry = RunState.findOrigin(origins, origin);
    enforce(entry !== null && entry["scope"] === "allowed", `origin is not allowed: ${origin}`);
    return entry;
  }

  private static assertNoActive(ids: unknown[], message: string): void {
    if (ids.length > 0) throw new ApiMakerError(`${message}: ${ids.join(", ")}`);
  }

  private static assertActive(manifest: Doc, at: Date): void {
    if (manifest["status"] !== "active") {
      throw new ApiMakerError(`run is not active: ${manifest["status"]}`);
    }
    if (at.getTime() >= parseTime(manifest["deadlineAt"] as string).getTime()) {
      throw new ApiMakerError("run deadline is exhausted");
    }
  }

  private static assertActor(actor: string): void {
    enforce(actor in ACTOR_BUDGETS, "actor must be primary or worker");
  }

  private static availableFrom(manifest: Doc, actor: string, origin: string): number {
    const actorLimit = (manifest["budget"] as Doc)["actors"][actor] as number;
    const actorUsed = ((manifest["usage"] as Doc)["actors"] as Doc)[actor] as number;
    const totalUsed = Object.values((manifest["usage"] as Doc)["actors"] as Doc).reduce(
      (sum: number, v) => sum + (v as number),
      0,
    );
    const originUsed = (((manifest["usage"] as Doc)["origins"] as Doc)[origin] as number) ?? 0;
    return Math.max(
      0,
      Math.min(
        actorLimit - actorUsed,
        (manifest["budget"] as Doc)["total"] - totalUsed,
        (manifest["budget"] as Doc)["perOrigin"] - originUsed,
      ),
    );
  }

  initialize(
    target: string,
    opts?: { minutes?: number; at?: Date; scopeRootDomain?: string | null },
  ): { run: string; resumed: boolean; manifest: Doc } {
    const minutes = opts?.minutes ?? 15;
    const at = opts?.at ?? nowUtc();
    enforce(minutes > 0 && minutes <= 15, "run duration must be between 1 and 15 minutes");
    const targetOrigin = normalizeOrigin(target);
    const normalizedScopeRoot = normalizeScopeRootDomain(opts?.scopeRootDomain ?? null);
    const targetHost = new URL(targetOrigin).hostname;
    const bareHost = targetHost.startsWith("[") && targetHost.endsWith("]")
      ? targetHost.slice(1, -1)
      : targetHost;
    enforce(!(
      normalizedScopeRoot !== null &&
      !(bareHost === normalizedScopeRoot || bareHost.endsWith(`.${normalizedScopeRoot}`))
    ), "scope root domain must contain the supplied target hostname");
    return this.locked((db) => {
      if (fs.existsSync(this.manifestPath)) {
        const manifest = this.manifest(db);
        if ((manifest["target"] as Doc)["url"] !== target) {
          throw new ApiMakerError("explicit RUN belongs to a different target URL");
        }
        if (manifest["scopeRootDomain"] !== normalizedScopeRoot) {
          throw new ApiMakerError("explicit RUN belongs to a different domain-scope boundary");
        }
        this.validateInitializedState(db, manifest);
        return { run: this.run, resumed: true, manifest };
      }
      for (const name of ["baselines", "browser", "candidates", "evidence", "responses", "schemas"]) {
        secureDirectory(path.join(this.run, name));
      }
      const manifest: Doc = {
        schemaVersion: SCHEMA_VERSION,
        target: { url: target, origin: targetOrigin },
        scopeRootDomain: normalizedScopeRoot,
        status: "active",
        stage: "initial-browser",
        startedAt: isoTime(at),
        deadlineAt: isoTime(new Date(at.getTime() + minutes * 60_000)),
        budget: {
          total: TOTAL_BUDGET,
          actors: { ...ACTOR_BUDGETS },
          perOrigin: PER_ORIGIN_BUDGET,
        },
        usage: { actors: { primary: 0, worker: 0 }, origins: {} },
        reservations: {},
        externalCommands: {},
        browserSessions: {},
      };
      const origins: Doc = {
        schemaVersion: SCHEMA_VERSION,
        origins: [
          {
            origin: targetOrigin,
            scope: "allowed",
            sources: ["supplied-target"],
            originalValues: [target],
            authMode: "unknown",
            discoveredAt: isoTime(at),
          },
        ],
      };
      const candidatesDoc: Doc = { schemaVersion: SCHEMA_VERSION, candidates: [] };
      atomicWriteJson(this.originsPath, origins);
      atomicWriteJson(this.candidatesPath, candidatesDoc);
      atomicWriteJson(path.join(this.run, "schemas", "handoff.schema.json"), HANDOFF_SCHEMA);
      atomicWriteJson(path.join(this.run, "schemas", "result.schema.json"), RESULT_SCHEMA);
      for (const logPath of [this.commandsPath, this.checkpointsPath]) {
        secureFile(logPath);
      }
      this.appendProjection(this.checkpointsPath, {
        at: isoTime(at),
        stage: "initial-browser",
        status: "started",
      });
      this.persist(db, manifest, origins, candidatesDoc);
      return { run: this.run, resumed: false, manifest };
    });
  }

  state(): { run: string; manifest: Doc; origins: Doc; candidates: Doc } {
    return this.locked((db) => {
      const manifest = this.manifest(db);
      this.validateInitializedState(db, manifest);
      return {
        run: this.run,
        manifest,
        origins: this.origins(db),
        candidates: this.candidates(db),
      };
    });
  }

  addOrigin(
    value: string,
    scope: string,
    source: string,
    opts?: { authMode?: string; relation?: string | null; evidence?: string | null; at?: Date },
  ): Doc {
    enforce(scope === "allowed" || scope === "candidate", "origin scope must be allowed or candidate");
    const at = opts?.at ?? nowUtc();
    const authMode = opts?.authMode ?? "unknown";
    const normalized = normalizeOrigin(value);
    return this.locked((db) => {
      const manifest = this.manifest(db);
      RunState.assertActive(manifest, at);
      const origins = this.origins(db);
      let entry = RunState.findOrigin(origins, normalized);
      if (entry === null) {
        if ((origins["origins"] as Doc[]).length >= 5) {
          throw new ApiMakerError("five-origin ledger cap is exhausted");
        }
        entry = {
          origin: normalized,
          scope,
          sources: [source],
          originalValues: [value],
          authMode,
          relations: opts?.relation ? [opts.relation] : [],
          evidencePaths: opts?.evidence ? [opts.evidence] : [],
          discoveredAt: isoTime(at),
        };
        (origins["origins"] as Doc[]).push(entry);
      } else {
        const merge = (key: string, item: string): void => {
          entry![key] = [...new Set([...(entry![key] ?? []), item])].sort();
        };
        merge("sources", source);
        merge("originalValues", value);
        if (scope === "allowed") entry["scope"] = "allowed";
        if (authMode !== "unknown") entry["authMode"] = authMode;
        if (opts?.relation) merge("relations", opts.relation);
        if (opts?.evidence) merge("evidencePaths", opts.evidence);
      }
      this.writeLedger(db, "origins", this.originsPath, origins);
      this.appendProjection(this.checkpointsPath, {
        at: isoTime(at),
        stage: "origin-ledger",
        status: "updated",
        origin: normalized,
        scope: entry["scope"],
        source,
      });
      return entry;
    });
  }

  selectOrigin(value: string): SelectedOrigin {
    const normalized = normalizeOrigin(value);
    return this.locked((db) => {
      const manifest = this.manifest(db);
      const entry = RunState.allowedOrigin(this.origins(db), normalized);
      const details = originDetails(normalized);
      return {
        ...details,
        targetUrl:
          (manifest["target"] as Doc)["origin"] === normalized
            ? (manifest["target"] as Doc)["url"]
            : `${normalized}/`,
        authMode: entry["authMode"] ?? "unknown",
        sessionSlug: `${details.profileSlug}-${path.basename(this.run)}-primary`,
      };
    });
  }

  available(
    actor: string,
    value: string,
    at?: Date,
  ): { actor: string; origin: string; available: number; deadlineAt: string } {
    RunState.assertActor(actor);
    const when = at ?? nowUtc();
    const normalized = normalizeOrigin(value);
    return this.locked((db) => {
      const manifest = this.manifest(db);
      RunState.assertActive(manifest, when);
      RunState.allowedOrigin(this.origins(db), normalized);
      return {
        actor,
        origin: normalized,
        available: RunState.availableFrom(manifest, actor, normalized),
        deadlineAt: manifest["deadlineAt"],
      };
    });
  }

  reserve(
    actor: string,
    value: string,
    requests: number,
    command: string,
    opts?: {
      artifacts?: string[];
      timeoutSeconds?: number | null;
      candidateId?: string | null;
      name?: string | null;
      at?: Date;
    },
  ): Doc {
    RunState.assertActor(actor);
    enforce(Number.isInteger(requests) && requests > 0, "request reservation must be positive");
    const at = opts?.at ?? nowUtc();
    const normalized = normalizeOrigin(value);
    return this.locked((db) => {
      const manifest = this.manifest(db);
      RunState.assertActive(manifest, at);
      const deadline = parseTime(manifest["deadlineAt"] as string);
      enforce(opts?.timeoutSeconds == null || at.getTime() + opts.timeoutSeconds * 1000 <= deadline.getTime(), "command timeout exceeds the remaining run deadline");
      RunState.allowedOrigin(this.origins(db), normalized);
      const candidatesDoc = this.candidates(db);
      const leased = (candidatesDoc["candidates"] as Doc[]).find(
        (item) => item["state"] === "leased" && item["origin"] === normalized,
      );
      if (actor === "primary" && leased !== undefined) {
        throw new ApiMakerError(`origin is leased to background candidate ${leased["id"]}`);
      }
      if (actor === "worker") {
        enforce(opts?.candidateId, "worker reservations require a candidate ID");
        const candidate = (candidatesDoc["candidates"] as Doc[]).find(
          (item) => item["id"] === opts.candidateId,
        );
        enforce(candidate && candidate["state"] === "leased", "worker candidate is not leased");
        const handoff = readJsonObject(candidate["handoff"] as string);
        enforce(candidate["origin"] === normalized, "worker reservation origin differs from its authoritative lease");
        enforce(handoff["origin"] === candidate["origin"], "worker handoff origin differs from its authoritative lease");
        const workerDeadline = parseTime(candidate["deadlineAt"] as string);
        enforce(at.getTime() < workerDeadline.getTime(), "worker deadline is exhausted");
        enforce(!(
          opts?.timeoutSeconds != null &&
          at.getTime() + opts.timeoutSeconds * 1000 > workerDeadline.getTime()
        ), "command timeout exceeds the worker deadline");
        const candidateUsed = Object.values(manifest["reservations"] as Doc).reduce(
          (sum: number, item) => {
            const rec = item as Doc;
            if (rec["actor"] === "worker" && rec["candidateId"] === opts.candidateId) {
              return sum + (rec["status"] === "reserved" ? (rec["reserved"] as number) : (rec["actual"] as number));
            }
            return sum;
          },
          0,
        );
        const candidateAvailable = (candidate["maxRequests"] as number) - candidateUsed;
        if (requests > candidateAvailable) {
          throw new ApiMakerError(
            `worker reservation ${requests} exceeds candidate budget ${Math.max(0, candidateAvailable)}`,
          );
        }
      }
      const available = RunState.availableFrom(manifest, actor, normalized);
      enforce(requests <= available, `request reservation ${requests} exceeds available budget ${available}`);
      const reservationId = newId();
      (manifest["usage"] as Doc)["actors"][actor] += requests;
      const originsUsage = (manifest["usage"] as Doc)["origins"] as Doc;
      originsUsage[normalized] = (originsUsage[normalized] ?? 0) + requests;
      const reservation: Doc = {
        id: reservationId,
        actor,
        origin: normalized,
        reserved: requests,
        actual: null,
        name: opts?.name ?? command,
        command,
        artifacts: opts?.artifacts ?? [],
        candidateId: opts?.candidateId ?? null,
        timeoutSeconds: opts?.timeoutSeconds ?? null,
        status: "reserved",
        reservedAt: isoTime(at),
      };
      (manifest["reservations"] as Doc)[reservationId] = reservation;
      this.persist(db, manifest);
      this.appendProjection(this.commandsPath, { event: "reserved", ...reservation });
      return reservation;
    });
  }

  settle(
    reservationId: string,
    exitStatus: number,
    opts?: {
      actual?: number | null;
      checkpointStage?: string | null;
      checkpointStatus?: string;
      at?: Date;
    },
  ): Doc {
    const at = opts?.at ?? nowUtc();
    return this.locked((db) => {
      const manifest = this.manifest(db);
      const reservation = (manifest["reservations"] as Doc)[reservationId] as Doc | undefined;
      enforce(reservation, `unknown reservation: ${reservationId}`);
      enforce(reservation["status"] === "reserved", `reservation is already settled: ${reservationId}`);
      const charged = opts?.actual ?? reservation["reserved"];
      enforce(Number.isInteger(charged) && charged >= 0 && charged <= (reservation["reserved"] as number), "actual requests must be between zero and the reservation");
      const refund = (reservation["reserved"] as number) - (charged as number);
      const actor = reservation["actor"] as string;
      const origin = reservation["origin"] as string;
      (manifest["usage"] as Doc)["actors"][actor] -= refund;
      ((manifest["usage"] as Doc)["origins"] as Doc)[origin] -= refund;
      Object.assign(reservation, {
        actual: charged,
        exitStatus,
        status: "settled",
        settledAt: isoTime(at),
      });
      if (opts?.checkpointStage) {
        manifest["stage"] = opts.checkpointStage;
      }
      this.persist(db, manifest);
      this.appendProjection(this.commandsPath, { event: "settled", ...reservation });
      if (opts?.checkpointStage) {
        this.appendProjection(this.checkpointsPath, {
          at: isoTime(at),
          stage: opts.checkpointStage,
          status: opts?.checkpointStatus ?? "completed",
          reservationId,
          exitStatus,
        });
      }
      return reservation;
    });
  }

  checkpoint(stage: string, status: string, note?: string | null, at?: Date): Doc {
    const when = at ?? nowUtc();
    return this.locked((db) => {
      const manifest = this.manifest(db);
      RunState.assertActive(manifest, when);
      manifest["stage"] = stage;
      this.persist(db, manifest);
      const event: Doc = { at: isoTime(when), stage, status };
      if (note) event["note"] = note;
      this.appendProjection(this.checkpointsPath, event);
      return event;
    });
  }

  finalize(status: string, reason?: string | null, at?: Date): Doc {
    enforce(["completed", "stopped", "failed"].includes(status), "final status must be completed, stopped, or failed");
    const when = at ?? nowUtc();
    return this.locked((db) => {
      const manifest = this.manifest(db);
      if (manifest["status"] !== "active") {
        throw new ApiMakerError(`run is already finalized: ${manifest["status"]}`);
      }
      RunState.assertNoActive(Object.values(manifest["reservations"] as Doc)
        .filter((item) => (item as Doc)["status"] === "reserved")
        .map((item) => (item as Doc)["id"]), "cannot finalize with outstanding reservations");
      RunState.assertNoActive((this.candidates(db)["candidates"] as Doc[])
        .filter((item) => item["state"] === "leased")
        .map((item) => item["id"]), "cannot finalize with leased candidates");
      RunState.assertNoActive(Object.values(manifest["externalCommands"] as Doc)
        .filter((item) => (item as Doc)["status"] === "active")
        .map((item) => (item as Doc)["id"]), "cannot finalize with active external commands");
      RunState.assertNoActive(Object.entries(manifest["browserSessions"] as Doc)
        .filter(([, item]) => (item as Doc)["status"] === "active")
        .map(([session]) => session), "cannot finalize with active browser sessions");
      Object.assign(manifest, { status, endedAt: isoTime(when), reason: reason ?? null });
      this.persist(db, manifest);
      this.appendProjection(this.checkpointsPath, {
        at: isoTime(when),
        stage: manifest["stage"],
        status,
        reason: reason ?? null,
      });
      return manifest;
    });
  }

  validateUrls(value: string, inputPath: string, outputPath: string, maximum: number): Doc {
    const selected = this.selectOrigin(value);
    const lines = nonEmptyLines(fs.readFileSync(inputPath, "utf-8")).map((line) => line.trim());
    if (lines.length > maximum) {
      throw new ApiMakerError(`URL list has ${lines.length} entries; maximum is ${maximum}`);
    }
    for (const line of lines) {
      if (normalizeOrigin(line) !== selected.origin) {
        throw new ApiMakerError(`URL is outside selected exact origin: ${line}`);
      }
    }
    const output = path.resolve(outputPath);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const tmp = path.join(
      path.dirname(output),
      `.${path.basename(output)}.${newId()}`,
    );
    fs.writeFileSync(tmp, lines.map((line) => `${line}\n`).join(""), { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // best effort
    }
    fs.renameSync(tmp, output);
    return { origin: selected.origin, count: lines.length, output };
  }

  static checkList(listPath: string, maximum: number, kind = "generic"): Doc {
    const lines = nonEmptyLines(fs.readFileSync(listPath, "utf-8"));
    enforce(lines.length <= maximum, `list has ${lines.length} entries; maximum is ${maximum}`);
    if (kind === "nuclei-id") {
      const invalid = lines.filter((line) => !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(line.trim()));
      enforce(invalid.length === 0, "Nuclei IDs must be one exact ID per line without commas, paths, or wildcards");
    }
    return { path: listPath, count: lines.length, maximum, kind };
  }

  createHandoff(
    candidateId: string,
    value: string,
    requested: number,
    scopeBasis: string,
    authMode: string,
    baseline: string | null,
    requestContract: string | null,
    discoveryEvidence: string | null,
    allowedMethods: string[],
    expectedEvidence: string[],
    stopConditions: string[],
    opts?: { at?: Date },
  ): { candidateDir: string; workerBudget: number; handoff: Doc } {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,78}[A-Za-z0-9])?$/.test(candidateId)) {
      throw new ApiMakerError(
        "candidate ID must be 1-80 characters, start and end alphanumeric, and use only dot, underscore, or hyphen internally",
      );
    }
    enforce(Number.isInteger(requested) && requested > 0, "requested worker budget must be positive");
    const at = opts?.at ?? nowUtc();
    const normalized = normalizeOrigin(value);
    return this.locked((db) => {
      const manifest = this.manifest(db);
      RunState.assertActive(manifest, at);
      RunState.allowedOrigin(this.origins(db), normalized);
      const granted = Math.min(requested, RunState.availableFrom(manifest, "worker", normalized));
      enforce(granted > 0, "no worker budget remains for this origin");
      const runDeadline = parseTime(manifest["deadlineAt"] as string).getTime();
      const workerCap = at.getTime() + 10 * 60_000;
      const deadline = new Date(Math.min(runDeadline, workerCap));
      const candidateRoot = path.resolve(this.run, "candidates");
      if (path.dirname(candidateRoot) !== this.run) throw new ApiMakerError("candidate root escapes the run directory");
      const candidateDir = path.resolve(candidateRoot, candidateId);
      if (path.dirname(candidateDir) !== candidateRoot) {
        throw new ApiMakerError("candidate directory escapes the run candidate root");
      }
      const candidatesDoc = this.candidates(db);
      enforce(!(candidatesDoc["candidates"] as Doc[]).some((item) => item["id"] === candidateId), `candidate already exists: ${candidateId}`);
      enforce(!(candidatesDoc["candidates"] as Doc[]).some((item) => item["state"] === "leased"), "only one background candidate may be leased at a time");
      const workerSlug = `${originDetails(normalized).profileSlug}-${path.basename(this.run)}-${candidateId}-worker`;
      const handoff: Doc = {
        schemaVersion: SCHEMA_VERSION,
        candidateId,
        origin: normalized,
        scopeBasis,
        authMode,
        requestContract,
        baseline,
        discoveryEvidence,
        allowedMethods,
        budget: { actor: "worker", maxRequests: granted, deadlineAt: isoTime(deadline) },
        workerSession: workerSlug,
        workerProfile: path.join(candidateDir, "browser-profile"),
        authStateSnapshot: authMode !== "public" ? path.join(candidateDir, "auth-state.json") : null,
        expectedEvidence,
        stopConditions,
      };
      const result: Doc = {
        schemaVersion: SCHEMA_VERSION,
        candidateId,
        status: "in-progress",
        disposition: "pending",
        requestsUsed: 0,
        matrix: Object.fromEntries(MATRIX_AREAS.map((area) => [area, "pending"])),
        confirmedContracts: [],
        blockers: [],
        evidencePaths: [],
      };
      secureDirectory(candidateDir);
      atomicWriteJson(path.join(candidateDir, "handoff.json"), handoff);
      atomicWriteJson(path.join(candidateDir, "result.json"), result);
      (candidatesDoc["candidates"] as Doc[]).push({
        id: candidateId,
        origin: normalized,
        state: "leased",
        maxRequests: granted,
        deadlineAt: isoTime(deadline),
        handoff: path.join(candidateDir, "handoff.json"),
        result: path.join(candidateDir, "result.json"),
        leasedAt: isoTime(at),
      });
      this.writeLedger(db, "candidates", this.candidatesPath, candidatesDoc);
      this.appendProjection(this.checkpointsPath, {
        at: isoTime(at),
        stage: "background-review",
        status: "leased",
        candidateId,
        workerBudget: granted,
      });
      return { candidateDir, workerBudget: granted, handoff };
    });
  }

  private static validateResult(result: Doc, candidateId: string, candidateDir: string): void {
    const required = new Set([
      "schemaVersion", "candidateId", "status", "disposition", "requestsUsed",
      "matrix", "confirmedContracts", "blockers", "evidencePaths",
    ]);
    enforce([...required].every((k) => k in result), "candidate result is missing required schema fields");
    enforce(result["schemaVersion"] === SCHEMA_VERSION && result["candidateId"] === candidateId, "candidate result has an incompatible schema or wrong ID");
    enforce(result["status"] === "complete" && ["confirmed", "rejected", "blocked"].includes(result["disposition"]), "candidate result is not complete or has no final disposition");
    enforce(Number.isInteger(result["requestsUsed"]) && result["requestsUsed"] >= 0, "candidate result requestsUsed must be a non-negative integer");
    const matrix = result["matrix"] as Doc;
    enforce(typeof matrix === "object" && matrix !== null, "candidate result matrix is incomplete");
    const matrixKeys = new Set(Object.keys(matrix));
    enforce(matrixKeys.size === MATRIX_AREAS.length && MATRIX_AREAS.every((a) => matrixKeys.has(a)), "candidate result matrix is incomplete");
    enforce(!Object.values(matrix).some((v) => !FINAL_MATRIX_STATES.has(v as string)), "candidate result matrix contains a non-final state");
    for (const field of ["confirmedContracts", "blockers", "evidencePaths"]) {
      if (!Array.isArray(result[field])) {
        throw new ApiMakerError(`candidate result ${field} must be an array`);
      }
    }
    enforce(!(result["evidencePaths"] as unknown[]).some((p) => typeof p !== "string" || !(p as string)), "candidate evidence paths must be non-empty strings");
    const resolvedRoot = fs.realpathSync(candidateDir);
    let independentEvidence = false;
    for (const value of result["evidencePaths"] as string[]) {
      const { resolved } = confinedRealPath(
        resolvedRoot,
        value,
        `candidate evidence path is missing or outside its directory: ${value}`,
      );
      if (
        resolved === resolvedRoot ||
        (path.dirname(resolved) === resolvedRoot &&
          ["handoff.json", "result.json"].includes(path.basename(resolved)))
      ) {
        throw new ApiMakerError("candidate control state is not independent evidence");
      }
      const stat = fs.statSync(resolved);
      if (stat.isFile()) {
        independentEvidence = true;
      } else if (stat.isDirectory()) {
        if (walkFiles(resolved).some((child) => {
          try {
            return fs.statSync(child).isFile() && isRelativeTo(fs.realpathSync(child), resolvedRoot);
          } catch {
            return false;
          }
        })) {
          independentEvidence = true;
        }
      }
    }
    enforce(result["disposition"] !== "confirmed" || independentEvidence, "confirmed candidate results require independent durable evidence");
  }

  finishCandidate(candidateId: string, at?: Date): Doc {
    const when = at ?? nowUtc();
    return this.locked((db) => {
      const manifest = this.manifest(db);
      if (manifest["status"] !== "active") {
        throw new ApiMakerError("candidate completion requires an active run");
      }
      const candidatesDoc = this.candidates(db);
      const candidate = (candidatesDoc["candidates"] as Doc[]).find((item) => item["id"] === candidateId);
      enforce(candidate, `unknown candidate: ${candidateId}`);
      enforce(candidate["state"] === "leased", "candidate is not currently leased");
      RunState.assertNoActive(Object.entries(manifest["browserSessions"] as Doc)
        .filter(([, item]) => (item as Doc)["status"] === "active" && (item as Doc)["candidateId"] === candidateId)
        .map(([session]) => session), "candidate has active browser sessions");
      const result = readJsonObject(candidate["result"] as string);
      const candidateDir = path.dirname(path.resolve(candidate["result"] as string));
      RunState.validateResult(result, candidateId, candidateDir);
      const workerReservations = Object.values(manifest["reservations"] as Doc).filter(
        (item) => (item as Doc)["actor"] === "worker" && (item as Doc)["candidateId"] === candidateId,
      );
      enforce(!workerReservations.some((item) => (item as Doc)["status"] !== "settled"), "candidate has unsettled worker reservations");
      const charged = workerReservations.reduce((sum: number, item) => sum + ((item as Doc)["actual"] as number), 0);
      enforce(charged <= (candidate["maxRequests"] as number), "candidate result request count exceeds its grant");
      result["requestsUsed"] = charged;
      atomicWriteJson(candidate["result"] as string, result);
      Object.assign(candidate, { state: result["disposition"], completedAt: isoTime(when) });
      this.writeLedger(db, "candidates", this.candidatesPath, candidatesDoc);
      this.appendProjection(this.checkpointsPath, {
        at: isoTime(when),
        stage: "background-review",
        status: result["disposition"],
        candidateId,
      });
      return candidate;
    });
  }

  beginExternal(
    command: string,
    name: string,
    artifacts: string[],
    timeoutSeconds: number,
    at?: Date,
  ): string {
    const when = at ?? nowUtc();
    return this.locked((db) => {
      const manifest = this.manifest(db);
      RunState.assertActive(manifest, when);
      enforce(when.getTime() + timeoutSeconds * 1000 <= parseTime(manifest["deadlineAt"] as string).getTime(), "command timeout exceeds the remaining run deadline");
      const commandId = newId();
      const record: Doc = {
        id: commandId,
        name,
        command,
        artifacts,
        timeoutSeconds,
        status: "active",
        startedAt: isoTime(when),
      };
      (manifest["externalCommands"] as Doc)[commandId] = record;
      this.persist(db, manifest);
      this.appendProjection(this.commandsPath, { event: "external-started", ...record });
      return commandId;
    });
  }

  finishExternal(commandId: string, exitStatus: number, at?: Date): Doc {
    const when = at ?? nowUtc();
    return this.locked((db) => {
      const manifest = this.manifest(db);
      const record = (manifest["externalCommands"] as Doc)[commandId] as Doc | undefined;
      enforce(record, `unknown external command: ${commandId}`);
      enforce(record["status"] === "active", `external command is already settled: ${commandId}`);
      Object.assign(record, { status: "finished", finishedAt: isoTime(when), exitStatus });
      this.persist(db, manifest);
      this.appendProjection(this.commandsPath, { event: "external-finished", ...record });
      return record;
    });
  }

  beginBrowser(
    session: string,
    actor: string,
    origin: string,
    reservationId: string,
    at?: Date,
  ): Doc {
    if (!session || session.length > 240) {
      throw new ApiMakerError("browser session name is empty or too long");
    }
    const when = at ?? nowUtc();
    return this.locked((db) => {
      const manifest = this.manifest(db);
      RunState.assertActive(manifest, when);
      if (session in (manifest["browserSessions"] as Doc)) {
        throw new ApiMakerError(`browser session is already tracked: ${session}`);
      }
      const reservation = (manifest["reservations"] as Doc)[reservationId] as Doc | undefined;
      const normalized = normalizeOrigin(origin);
      if (!reservation || reservation["status"] !== "reserved") {
        throw new ApiMakerError("browser activation requires an active reservation");
      }
      if (reservation["actor"] !== actor || reservation["origin"] !== normalized) {
        throw new ApiMakerError("browser activation differs from its reservation");
      }
      const record: Doc = {
        session,
        actor,
        origin: normalized,
        reservationId,
        candidateId: reservation["candidateId"] ?? null,
        status: "active",
        startedAt: isoTime(when),
      };
      (manifest["browserSessions"] as Doc)[session] = record;
      this.persist(db, manifest);
      this.appendProjection(this.commandsPath, { event: "browser-active", ...record });
      return record;
    });
  }

  finishBrowser(session: string, reason: string, evidence?: string | null, at?: Date): Doc {
    const when = at ?? nowUtc();
    if (!evidence) {
      throw new ApiMakerError(
        "browser shutdown requires --evidence PATH with contextClosed:true and remainingPages:0",
      );
    }
    return this.locked((db) => {
      const manifest = this.manifest(db);
      if (manifest["status"] !== "active") {
        throw new ApiMakerError("browser closure requires an active run");
      }
      const record = (manifest["browserSessions"] as Doc)[session] as Doc | undefined;
      if (!record || record["status"] !== "active") {
        throw new ApiMakerError(`browser session is not active: ${session}`);
      }
      const { root: runResolved, resolved } = confinedRealPath(
        this.run,
        evidence,
        `browser shutdown evidence is missing: ${evidence}`,
        "browser shutdown evidence escapes the run directory",
        true,
      );
      let payload: unknown;
      try {
        payload = JSON.parse(fs.readFileSync(resolved, "utf-8"));
      } catch {
        throw new ApiMakerError(`browser shutdown evidence is malformed: ${evidence}`);
      }
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
        throw new ApiMakerError(`browser shutdown evidence is malformed: ${evidence}`);
      }
      const doc = payload as Doc;
      if (doc["session"] !== session) {
        throw new ApiMakerError("browser shutdown evidence session mismatch");
      }
      if (doc["contextClosed"] !== true) {
        throw new ApiMakerError("browser shutdown evidence requires contextClosed:true");
      }
      if (!Number.isInteger(doc["remainingPages"]) || doc["remainingPages"] !== 0) {
        throw new ApiMakerError("browser shutdown evidence requires remainingPages:0");
      }
      const relative = path.relative(runResolved, resolved).split(path.sep).join(path.posix.sep);
      Object.assign(record, { status: "closed", closedAt: isoTime(when), reason, evidence: relative });
      this.persist(db, manifest);
      this.appendProjection(this.commandsPath, { event: "browser-closed", ...record });
      return record;
    });
  }

  private readManifestFile(): Doc {
    const manifest = readJsonObject(this.manifestPath);
    if (manifest["schemaVersion"] !== SCHEMA_VERSION) {
      throw new ApiMakerError("unsupported run-state schema version");
    }
    return manifest;
  }

  validateExternalCommand(argv: string[], timeoutSeconds?: number | null): void {
    enforce(argv?.length > 0 && argv[0], "external execution requires a command");
    const executable = path.basename(argv[0] as string);
    if (executable === "subfinder") {
      RunState.rejectScannerConfig(argv, "subfinder");
      const forbidden = new Set(["-active", "--active", "-nW", "-no-wildcard", "--no-wildcard", "-dL", "-list", "--list"]);
      enforce(!RunState.hasFlag(argv, forbidden), "external Subfinder must remain passive");
      enforce(!RunState.hasFlag(argv, new Set(["-rls", "-rate-limits", "--rate-limits", "-rlm", "-rate-limit-minute"])), "external Subfinder rejects alternate and provider-specific rate controls");
      const scopeRootDomain = this.readManifestFile()["scopeRootDomain"];
      const domains = RunState.valuesAfter(argv, new Set(["-d", "-domain"]));
      enforce(scopeRootDomain != null && domains.length === 1 && domains[0] === scopeRootDomain, "Subfinder domain must equal the explicitly supplied scope root domain");
      enforce(RunState.requiredNumber(argv, new Set(["-rl", "-rate-limit"]), "Subfinder rate") <= 2, "Subfinder rate must not exceed 2 requests per second");
      enforce(RunState.requiredNumber(argv, new Set(["-max-time"]), "Subfinder max-time") <= 1, "Subfinder max-time must not exceed one minute");
      enforce(timeoutSeconds == null || (timeoutSeconds > 0 && timeoutSeconds <= 65), "Subfinder wrapper timeout must be at most 65 seconds");
      return;
    }
    if (executable !== "curl") {
      throw new ApiMakerError("external execution is limited to passive Subfinder and archive curl");
    }
    RunState.validateCurlReadOnly(argv);
    enforce(!optionUsed(argv, ["-L", "--location", "--location-trusted", "-K", "--config", "--connect-to", "--resolve", "-x", "--proxy"]), "external archive curl must be a non-redirecting GET");
    const urls = RunState.commandUrls(argv, new Set(["--url"]));
    enforce(urls.length === 1, "external archive curl requires exactly one absolute provider URL");
    const origins = new Set(urls.map((u) => normalizeOrigin(u)));
    enforce([...origins].every((o) => EXTERNAL_CURL_ORIGINS.has(o)), "external archive curl uses an unapproved provider origin");
    enforce(RunState.hasFlag(argv, new Set(["-g", "--globoff"])), "external archive curl must disable URL globbing");
    enforce(RunState.requiredNumber(argv, new Set(["--max-time", "-m"]), "archive curl max-time") <= 20, "external archive curl max-time must not exceed 20 seconds");
    enforce(timeoutSeconds == null || (timeoutSeconds > 0 && timeoutSeconds <= 25), "external archive curl wrapper timeout must be at most 25 seconds");
  }

  static valuesAfter(argv: string[], flags: Set<string>): string[] {
    return scanFlags(argv, flags).values;
  }

  private static validateCurlReadOnly(argv: string[]): void {
    const dangerousCompact = new Set(["X", "d", "F", "T", "L", "K", "x"]);
    const compactValueOptions = new Set(["A", "b", "c", "D", "e", "E", "H", "m", "o", "Q", "u", "U", "w", "y", "Y", "z"]);
    const compactPrefix = "[046aBfgGIijkJlLMnNOpRsvVSZ]*";
    const compactMethods = argv.slice(1).flatMap((argument) => {
      if (argument === "-X") return [];
      const match = new RegExp(`^-${compactPrefix}X(.*)$`).exec(argument);
      return match ? [match[1] ?? ""] : [];
    });
    const requestFlags = new Set(["-X", "--request"]);
    const requestMethods = [...RunState.valuesAfter(argv, requestFlags), ...compactMethods].map((method) => method.toUpperCase());
    if (
      (RunState.hasFlag(argv, requestFlags) && requestMethods.length !== 1) ||
      requestMethods.length > 1 || requestMethods.some((method) => method !== "GET" && method !== "HEAD")
    ) {
      throw new ApiMakerError("bounded curl allows only GET or HEAD requests");
    }
    if (argv.slice(1).some((argument) => new RegExp(`^-${compactPrefix}[LKx]`).test(argument))) {
      throw new ApiMakerError("bounded curl rejects redirect, config, and proxy escape routes");
    }
    const bodyOptions = ["--json", "--get", "--upload-file", "--form", "--form-string", "--data", "--data-ascii", "--data-binary", "--data-raw", "--data-urlencode"];
    enforce(!optionUsed(argv, bodyOptions) && !argv.slice(1).some((argument) => new RegExp(`^-${compactPrefix}[dFT]`).test(argument)), "bounded curl rejects request bodies, forms, and uploads");
    if (argv.slice(1).some((argument) =>
      argument.startsWith("-") && !argument.startsWith("--") && argument.length > 2 &&
      !dangerousCompact.has(argument[1] as string) && !compactValueOptions.has(argument[1] as string) &&
      [...argument.slice(2)].some((character) => dangerousCompact.has(character))
    )) {
      throw new ApiMakerError("bounded curl rejects ambiguous compact short-option bundles");
    }
  }

  static hasFlag(argv: string[], flags: Set<string>): boolean {
    return scanFlags(argv, flags, undefined, false).present;
  }

  static rejectScannerConfig(argv: string[], executable: string): void {
    const configured = SCANNER_CONFIG_FLAGS[executable];
    const flags = configured && new Set(configured);
    if (!flags) return;
    if (RunState.hasFlag(argv, flags) || RunState.valuesAfter(argv, flags).length > 0) {
      throw new ApiMakerError(`bounded ${executable} rejects explicit config/profile arguments`);
    }
  }

  static requiredValue(argv: string[], flags: Set<string>, label: string): string {
    const values = RunState.valuesAfter(argv, flags);
    enforce(values.length === 1 && values[0], `${label} requires exactly one value`);
    return values[0] as string;
  }

  static requiredNumber(argv: string[], flags: Set<string>, label: string): number {
    const value = RunState.requiredValue(argv, flags, label);
    const number = Number(value);
    enforce(value.trim() !== "" && Number.isFinite(number) && number >= 0, `${label} must be a finite non-negative number`);
    return number;
  }

  private static validateBounds(
    executable: string,
    argv: string[],
    timeoutSeconds?: number | null,
  ): Record<string, number> {
    const spec = TOOL_BOUNDS[executable];
    const values: Record<string, number> = {};
    for (const bound of spec?.numbers ?? []) {
      const number = RunState.requiredNumber(argv, new Set(bound.flags), bound.label);
      values[bound.label] = number;
      if ((bound.min !== undefined && number <= bound.min) || number > bound.max) {
        throw new ApiMakerError(bound.message);
      }
    }
    if (timeoutSeconds != null && spec?.wrapper) {
      const [maximum, message] = spec.wrapper;
      if (!(timeoutSeconds > 0 && timeoutSeconds <= maximum)) throw new ApiMakerError(message);
    }
    return values;
  }

  private static validateRedirect(executable: string, argv: string[]): void {
    const spec = TOOL_BOUNDS[executable]?.redirect;
    if (!spec) return;
    const invalid = (spec.required && !argv.includes(spec.required)) ||
      (spec.zeroValue && RunState.requiredValue(argv, new Set(spec.zeroValue), "curl max-redirs") !== "0") ||
      (spec.forbidden && RunState.hasFlag(argv, new Set(spec.forbidden)));
    if (invalid) throw new ApiMakerError(spec.message);
  }

  static durationSeconds(value: string, label: string): number {
    const match = /^([0-9]+(?:\.[0-9]+)?)(ms|s|m)?$/.exec(value);
    if (!match) {
      throw new ApiMakerError(`${label} has an invalid duration`);
    }
    const multipliers: Record<string, number> = { ms: 0.001, s: 1.0, m: 60.0 };
    const unit = match[2] as string | undefined;
    return Number(match[1]) * (unit === undefined ? 1.0 : (multipliers[unit] as number));
  }

  static commandUrls(argv: string[], urlFlags: Set<string>): string[] {
    const parsed = scanFlags(argv, urlFlags);
    if (parsed.missing) throw new ApiMakerError("URL option is missing its value");
    return [
      ...parsed.values,
      ...parsed.positional.filter((argument) => argument.startsWith("http://") || argument.startsWith("https://")),
    ];
  }

  private static headerValues(argv: string[]): string[] {
    const parsed = scanFlags(
      argv,
      new Set(["-H", "--header", "-header"]),
      new Set(["-H"]),
    );
    if (parsed.missing) throw new ApiMakerError("header option is missing its value");
    return parsed.values;
  }

  private static validateAuthorityHeaders(argv: string[], selectedAuthority: string): void {
    for (const header of RunState.headerValues(argv)) {
      if (header.startsWith("@")) {
        throw new ApiMakerError("bounded target commands reject header files");
      }
      const match = /^\s*(host|:authority)\s*:\s*(.*?)\s*$/i.exec(header);
      if (match && (match[2] as string).toLowerCase() !== selectedAuthority.toLowerCase()) {
        throw new ApiMakerError("Host and :authority headers must equal the selected exact authority");
      }
    }
  }

  validateTargetCommand(
    argv: string[],
    selected: SelectedOrigin,
    stdinPath?: string | null,
    declaredRequests?: number | null,
    timeoutSeconds?: number | null,
    name?: string | null,
  ): TargetPlan {
    enforce(argv?.length > 0 && argv[0], "target execution requires a command");
    const executable = path.basename(argv[0] as string);
    const urlFlags = executable === "curl" ? new Set(["--url"]) : new Set(["-u", "--url", "-target"]);
    const urls = RunState.commandUrls(argv, urlFlags);
    for (const argument of urls) {
      if (
        (argument.startsWith("http://") || argument.startsWith("https://")) &&
        normalizeOrigin(argument) !== selected.origin
      ) {
        throw new ApiMakerError(`command URL is outside selected exact origin: ${argument}`);
      }
    }
    if (["curl", "httpx", "katana", "nuclei", "ffuf"].includes(executable)) {
      RunState.validateAuthorityHeaders(argv, selected.authority);
    }

    let listCount = 0;
    if (executable === "httpx" || executable === "nuclei") {
      const inputPaths = RunState.valuesAfter(argv, new Set(["-l", "-list"]));
      enforce(inputPaths.length <= 1, `bounded ${executable} accepts at most one URL list`);
      for (const inputPath of inputPaths) {
        for (const line of fs.readFileSync(inputPath, "utf-8").split("\n")) {
          if (line.trim() && normalizeOrigin(line.trim()) !== selected.origin) {
            throw new ApiMakerError(`command URL list is outside selected exact origin: ${line.trim()}`);
          }
        }
        listCount += fileLineCount(inputPath);
      }
      enforce((urls.length > 0) !== (inputPaths.length > 0), `bounded ${executable} requires exactly one direct URL or URL list`);
    }

    const plan: TargetPlan = { maximumRequests: 0 };
    if (executable === "curl") {
      enforce(urls.length === 1 && !optionUsed(argv, ["-L", "--location", "--location-trusted", "-K", "--config", "--connect-to", "--resolve", "-x", "--proxy"]), "target curl requires exactly one exact URL without redirects, config, proxy, or address overrides");
      enforce(!RunState.hasFlag(argv, new Set(["--anyauth", "--digest", "--negotiate", "--ntlm", "--ntlm-wb"])), "bounded curl rejects challenge authentication that can replay a request");
      RunState.validateCurlReadOnly(argv);
      enforce(RunState.hasFlag(argv, new Set(["-g", "--globoff"])), "target curl must disable URL globbing");
      RunState.validateRedirect("curl", argv);
      const retries = RunState.valuesAfter(argv, new Set(["--retry"]));
      if (retries.length > 0 && !(retries.length === 1 && retries[0] === "0")) {
        throw new ApiMakerError("target curl retries must be zero");
      }
      RunState.validateBounds("curl", argv, timeoutSeconds);
      plan.maximumRequests = 1;
    } else if (executable === "httpx") {
      RunState.rejectScannerConfig(argv, "httpx");
      enforce(!RunState.hasFlag(argv, MINUTE_RATE_FLAGS), "bounded httpx rejects alternate minute rate controls");
      RunState.validateRedirect("httpx", argv);
      enforce(RunState.hasFlag(argv, new Set(["-nfs", "-no-fallback-scheme"])), "bounded httpx must disable scheme fallback");
      enforce(RunState.requiredNumber(argv, new Set(["-retries"]), "httpx retries") === 0, "httpx retries must be zero");
      RunState.validateBounds("httpx", argv, timeoutSeconds);
      if (
        RunState.hasFlag(
          argv,
          new Set(["-path", "-ports", "-pa", "-probe-all-ips", "-screenshot", "-ss", "-favicon", "-pipeline", "-jarm", "-tls-probe", "-http2-probe"]),
        )
      ) {
        throw new ApiMakerError("bounded httpx rejects request-amplifying options");
      }
      const inputCount = urls.length + listCount;
      enforce(inputCount <= 20, "bounded httpx accepts at most 20 selected-origin URLs");
      const trafficPerInput = RunState.hasFlag(argv, new Set(["-tls-grab"])) ? 2 : 1;
      plan.maximumRequests = inputCount * trafficPerInput;
    } else if (executable === "katana") {
      RunState.rejectScannerConfig(argv, "katana");
      enforce(!RunState.hasFlag(argv, MINUTE_RATE_FLAGS), "bounded Katana rejects alternate minute rate controls");
      RunState.validateRedirect("katana", argv);
      const scopes = RunState.valuesAfter(argv, new Set(["-cs", "-crawl-scope"]));
      enforce(scopes.length === 1 && scopes[0] === selected.scopeRegex, "bounded Katana requires disabled redirects and exact-origin crawl scope");
      enforce(urls.length === 1, "bounded Katana requires one selected-origin URL");
      const bounds = RunState.validateBounds("katana", argv, timeoutSeconds);
      const rate = bounds["Katana rate"] as number;
      const retries = RunState.requiredNumber(argv, new Set(["-retry"]), "Katana retries");
      const depth = RunState.requiredNumber(argv, new Set(["-d", "-depth"]), "Katana depth");
      const pages = RunState.requiredNumber(argv, new Set(["-mdp", "-max-depth-pages"]), "Katana page cap");
      const duration = RunState.durationSeconds(
        RunState.requiredValue(argv, new Set(["-ct", "-crawl-duration"]), "Katana crawl duration"),
        "Katana crawl duration",
      );
      enforce(retries === 0 && depth <= 3 && pages <= 80 && duration <= 38, "Katana exceeds the retry, depth, page, or duration bound");
      if (
        RunState.hasFlag(
          argv,
          new Set(["-hl", "-headless", "-aff", "-automatic-form-fill", "-fx", "-form-extraction"]),
        )
      ) {
        throw new ApiMakerError("bounded Katana rejects headless and form-interaction modes");
      }
      plan.maximumRequests = Math.min(Math.floor(pages), Math.ceil(rate * duration));
    } else if (executable === "nuclei") {
      RunState.rejectScannerConfig(argv, "nuclei");
      enforce(!RunState.hasFlag(argv, new Set(["-profile-list", "--profile-list", "-pl"])), "bounded Nuclei rejects profile-list selection");
      enforce(!RunState.hasFlag(argv, MINUTE_RATE_FLAGS), "bounded Nuclei rejects alternate minute rate controls");
      RunState.validateRedirect("nuclei", argv);
      enforce(argv.includes("-disable-update-check"), "bounded Nuclei requires -disable-update-check to protect the isolated template catalog");
      enforce(RunState.requiredNumber(argv, new Set(["-retries"]), "Nuclei retries") === 0, "Nuclei retries must be zero");
      const bounds = RunState.validateBounds("nuclei", argv, timeoutSeconds);
      const rate = bounds["Nuclei rate"] as number;
      const duration = RunState.durationSeconds(
        RunState.requiredValue(argv, new Set(["-mt", "-max-time"]), "Nuclei max-time"),
        "Nuclei max-time",
      );
      enforce(duration <= 60, "Nuclei max-time must not exceed 60 seconds");
      const types = RunState.valuesAfter(argv, new Set(["-pt", "-type"]));
      enforce(types.length === 1 && types[0] === "http", "bounded Nuclei is restricted to HTTP templates");
      const templatePaths = RunState.valuesAfter(argv, new Set(["-id", "-template-id"]));
      enforce(templatePaths.length === 1, "bounded Nuclei requires one reviewed template-ID file");
      const templateCount = RunState.checkList(templatePaths[0] as string, 20, "nuclei-id")["count"] as number;
      enforce(templateCount > 0, "bounded Nuclei requires at least one reviewed template ID");
      if (
        RunState.hasFlag(
          argv,
          new Set(["-as", "-automatic-scan", "-tags", "-t", "-templates", "-w", "-workflows"]),
        )
      ) {
        throw new ApiMakerError("bounded Nuclei rejects additional automatic template selectors");
      }
      enforce(urls.length + listCount <= 20, "bounded Nuclei accepts at most 20 selected-origin URLs");
      enforce(timeoutSeconds == null || duration <= timeoutSeconds, "Nuclei wrapper timeout must cover max-time and remain at most 65 seconds");
      plan.maximumRequests = Math.min(120, Math.ceil(rate * duration));
      enforce(declaredRequests == null || declaredRequests <= 120, "Nuclei reservations must not exceed 120 requests");
    } else if (executable === "ffuf") {
      RunState.rejectScannerConfig(argv, "ffuf");
      RunState.validateRedirect("ffuf", argv);
      if (
        RunState.hasFlag(
          argv,
          new Set(["-ac", "-ach", "-input-cmd", "-input-num", "-request", "-e", "-extensions", "-replay-proxy", "-mode"]),
        )
      ) {
        throw new ApiMakerError(
          "bounded ffuf must not redirect, recurse, expand words, auto-calibrate, replay, or use generated/raw inputs",
        );
      }
      const wordlist = RunState.requiredValue(argv, new Set(["-w"]), "ffuf wordlist");
      enforce(!wordlist.includes(":") && RunState.valuesAfter(argv, new Set(["-w"])).length === 1, "bounded ffuf requires one plain wordlist");
      const words = fileLineCount(wordlist);
      enforce(words > 0 && words <= 25, "bounded ffuf wordlist must contain 1-25 entries");
      enforce(urls.length === 1 && (urls[0] as string).includes("FUZZ"), "bounded ffuf requires one selected-origin FUZZ URL");
      RunState.validateBounds("ffuf", argv, timeoutSeconds);
      plan.maximumRequests = words;
    }

    if (executable === "nmap") {
      if (
        argv.slice(1).some(
          (argument) =>
            argument === "-sC" ||
            argument.startsWith("--script") ||
            argument.startsWith("-iL") ||
            argument.startsWith("-iR") ||
            argument.startsWith("--resume"),
        )
      ) {
        throw new ApiMakerError("bounded Nmap rejects scripts, extra host inputs, and resumed scans");
      }
      const ports = RunState.valuesAfter(argv, new Set(["-p"]));
      enforce(ports.length === 1 && ports[0] === String(selected.port), "Nmap must select exactly the validated origin port");
      const positional = scanFlags(argv, new Set([
        "--version-intensity", "--max-retries", "--scan-delay", "--max-rate",
        "--host-timeout", "-p", "-oX",
      ])).positional.filter((argument) => !argument.startsWith("-"));
      enforce(positional.length === 1 && positional[0] === selected.host, "Nmap must scan only the validated origin host");
      enforce(argv.includes("-Pn") && argv.includes("-sV") && argv.includes("--version-light"), "bounded Nmap requires -Pn -sV --version-light");
      enforce(RunState.requiredNumber(argv, new Set(["--max-retries"]), "Nmap retries") === 0, "Nmap retries must be zero");
      const rate = RunState.requiredNumber(argv, new Set(["--max-rate"]), "Nmap rate");
      const delay = RunState.durationSeconds(
        RunState.requiredValue(argv, new Set(["--scan-delay"]), "Nmap scan delay"),
        "Nmap scan delay",
      );
      const hostTime = RunState.durationSeconds(
        RunState.requiredValue(argv, new Set(["--host-timeout"]), "Nmap host timeout"),
        "Nmap host timeout",
      );
      if (!(rate > 0 && rate <= 1) || !(delay >= 1) || !(hostTime <= 20)) {
        throw new ApiMakerError(
          "Nmap must use rate 1, at least one-second delay, and at most 20-second host timeout",
        );
      }
      enforce(timeoutSeconds == null || (hostTime <= timeoutSeconds && timeoutSeconds <= 25), "Nmap wrapper timeout must cover host-timeout and remain at most 25 seconds");
      plan.maximumRequests = Math.min(20, Math.ceil(rate * hostTime));
    }

    if (executable === "subfinder") {
      throw new ApiMakerError("Subfinder is passive external discovery only");
    }
    if (!["curl", "httpx", "katana", "nuclei", "ffuf", "nmap", "subfinder"].includes(executable)) {
      throw new ApiMakerError(`target request maximum cannot be derived for executable: ${executable}`);
    }
    if (plan.maximumRequests <= 0) {
      throw new ApiMakerError(`target request maximum is zero or unknown for executable: ${executable}`);
    }
    if (declaredRequests != null && declaredRequests < plan.maximumRequests) {
      throw new ApiMakerError(
        `declared reservation ${declaredRequests} is below derived maximum ${plan.maximumRequests}`,
      );
    }
    return plan;
  }

  async saveVersions(
    tools: string[],
    requireAll = false,
  ): Promise<{ capturedAt: string; tools: Record<string, Doc> }> {
    this.locked((db) => {
      this.validateInitializedState(db, this.manifest(db));
    });
    const environment = processEnvironment();
    for (const name of ["CENSYS_API_TOKEN", "CENSYS_API_KEY", "CENSYS_ORGANIZATION_ID"]) {
      delete environment[name];
    }
    const versions: Record<string, Doc> = {};
    for (const tool of tools) {
      const toolPath = which(tool);
      const record: Doc = { path: toolPath, available: toolPath !== null };
      if (toolPath) {
        const args = VERSION_ARGUMENTS[tool] ?? ["--version"];
        const captured = await captureOutput([toolPath, ...args], environment, 10_000);
        record["exitStatus"] = captured.exitStatus;
        record["output"] = captured.timedOut ? "version check timed out" : captured.output;
      }
      versions[tool] = record;
    }
    const payload = { capturedAt: isoTime(nowUtc()), tools: versions };
    this.locked((db) => {
      atomicWriteJson(path.join(this.run, "tool-versions.json"), payload);
      this.mirrorBestEffort(db, "tool-versions", payload);
    });
    const unavailable = Object.entries(versions)
      .filter(([, record]) => !record["available"] || record["exitStatus"] !== 0)
      .map(([tool]) => tool);
    if (requireAll && unavailable.length > 0) {
      throw new ApiMakerError(`required tools unavailable: ${unavailable.join(", ")}`);
    }
    return payload;
  }

  private prepareScannerIsolation(executable: string, baseEnvironment: Record<string, string>): Record<string, string> {
    if (!["ffuf", "nuclei", "katana", "httpx", "subfinder"].includes(executable)) {
      return {};
    }
    const realHome = expandHome(baseEnvironment["HOME"] ?? os.homedir());
    if (executable === "httpx" || executable === "katana") {
      rejectDefaultScannerConfig(executable, realHome);
    }
    const isolation = path.join(this.run, ".scanner-config-isolation");
    try {
      secureDirectory(isolation);
    } catch (err) {
      throw new ApiMakerError(`bounded ${executable} cannot prepare scanner isolation: ${String(err)}`);
    }
    if (executable === "nuclei") {
      mirrorNucleiCatalog(path.join(realHome, "nuclei-templates"), isolation);
    }
    return { XDG_CONFIG_HOME: isolation, HOME: isolation };
  }

  async execute(argv: string[], opts: ExecuteOptions): Promise<number> {
    const executable = assertManagedExecutable(argv);
    const commandText = shlexJoin(argv);
    const artifactList = [...(opts.artifacts ?? [])];
    for (const extra of [opts.stdoutPath, opts.stderrPath]) {
      if (extra) artifactList.push(extra);
    }
    const environment = processEnvironment(opts.unsetEnvironment);
    const scannerIsolation = this.prepareScannerIsolation(executable, environment);
    Object.assign(environment, scannerIsolation);
    const when = opts.at ?? nowUtc();

    let reservationId: string | null = null;
    let commandId: string | null = null;
    let selected: SelectedOrigin | null = null;
    let manifest: Doc | null = null;
    let effectiveDeadline = "";
    let exitStatus = 127;
    try {
      if (opts.external) {
        this.locked(() => this.validateExternalCommand(argv, opts.timeoutSeconds));
        commandId = this.beginExternal(commandText, opts.name, artifactList, opts.timeoutSeconds, when);
      } else {
        if (opts.actor == null || opts.origin == null || opts.requests == null) {
          throw new ApiMakerError("target execution requires actor, origin, and requests");
        }
        if (executable === "subfinder") throw new ApiMakerError("Subfinder is passive external discovery only");
        selected = this.selectOrigin(opts.origin);
        this.validateTargetCommand(argv, selected, opts.stdinPath ?? null, opts.requests, opts.timeoutSeconds, opts.name);
        manifest = this.state().manifest;
        const reservation = this.reserve(opts.actor, opts.origin, opts.requests, commandText, {
          artifacts: artifactList,
          timeoutSeconds: opts.timeoutSeconds,
          candidateId: opts.candidateId ?? null,
          name: opts.name,
          at: when,
        });
        reservationId = reservation["id"] as string;
        commandId = reservationId;
        effectiveDeadline = manifest["deadlineAt"] as string;
        if (opts.actor === "worker") {
          const candidatesDoc = readJsonObject(this.candidatesPath);
          const candidate = (candidatesDoc["candidates"] as Doc[]).find((item) => item["id"] === opts.candidateId);
          if (!candidate) throw new ApiMakerError(`unknown candidate: ${opts.candidateId}`);
          effectiveDeadline = candidate["deadlineAt"] as string;
        }
        environment["RUN_STATE_RUN"] = this.run;
        environment["RUN_STATE_TARGET_URL"] = (manifest["target"] as Doc)["url"] as string;
        environment["RUN_STATE_SELECTED_ORIGIN"] = selected.origin;
        environment["RUN_STATE_REQUEST_CAP"] = String(opts.requests);
        environment["RUN_STATE_DEADLINE_AT"] = effectiveDeadline;
        environment["RUN_STATE_STDIN_PATH"] = opts.stdinPath ?? "";
      }
      exitStatus = await runManagedCommand(argv, {
        env: environment,
        timeoutSeconds: opts.timeoutSeconds,
        stdoutPath: opts.stdoutPath ?? null,
        stderrPath: opts.stderrPath ?? null,
        stdinPath: opts.stdinPath ?? null,
      });
    } finally {
      if (reservationId !== null) {
        this.settle(reservationId, exitStatus, { at: when });
      } else if (commandId !== null) {
        this.finishExternal(commandId, exitStatus, when);
      }
    }
    return exitStatus;
  }
}
