import type { BrowserContext, Page } from "playwright-core";
import { chmod, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

export const PROFILE_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/;
export const VIEWPORT = { width: 1720, height: 1290 } as const;
export const WINDOW_SIZE = { width: 1720, height: 1290 } as const;
export const AUTOMATION_FLAG = "--disable-blink-features=AutomationControlled";
export const LAUNCH_TIMEOUT_MS = 60_000;

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Lax" | "Strict" | "None";
  partitionKey?: string;
}

export interface StoredOrigin {
  origin: string;
  localStorage: { name: string; value: string }[];
}

export interface StorageStateShape {
  cookies: StoredCookie[];
  origins: StoredOrigin[];
}

export function validateProfile(name: string): string | null {
  if (!name || !PROFILE_RE.test(name)) {
    return (
      `Invalid profile name: "${name}". Profile names must be non-empty portable ` +
      `names (alphanumeric, underscore, dash; cannot start with dash or contain ` +
      `path traversal).`
    );
  }
  return null;
}

export function apiRoot(): string {
  const home = process.env.HOME ?? os.homedir();
  return path.join(home, ".config", "api-maker");
}

export function adapterRoot(adapter: string): string {
  return path.join(apiRoot(), "profiles", adapter);
}

export function profileDir(adapter: string, profile: string): string {
  return path.join(adapterRoot(adapter), profile);
}

export function browserProfileDir(dir: string, browser?: BrowserName): string {
  return path.join(dir, "browser-profile", browser ?? "chrome");
}

export async function isBrowserProfileInitialized(browserDir: string): Promise<boolean> {
  try {
    const entries = await readdir(browserDir);
    return entries.length > 0;
  } catch {
    return false;
  }
}

export function stateFile(adapter: string, profile: string): string {
  return path.join(profileDir(adapter, profile), "auth-state.json");
}

export async function ensureDirMode(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}

export function normalUserAgent(ua: string): string {
  return ua.replace(/HeadlessChrome/g, "Chrome");
}

export function launchArgs(headless: boolean): string[] {
  const args = [AUTOMATION_FLAG, `--window-size=${WINDOW_SIZE.width},${WINDOW_SIZE.height}`];
  if (headless) args.push("--hide-scrollbars");
  return args;
}

export type BrowserName = "chrome" | "brave" | "msedge";

export function selectReusablePage<T extends { url(): string }>(pages: readonly T[]): T | undefined {
  return [...pages].reverse().find((page) => page.url() !== "about:blank") ?? pages[0];
}

export function resolveBrowserName(raw: unknown): BrowserName {
  if (raw === undefined) return "chrome";
  if (raw === "chrome" || raw === "brave" || raw === "msedge") return raw;
  throw new Error(`unsupported browser: ${JSON.stringify(raw)} (expected "chrome", "brave", or "msedge")`);
}

function normDomain(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
}

export function domainAllowed(domain: unknown, allowed: readonly string[]): boolean {
  const host = normDomain(domain);
  if (!host) return false;
  for (const base of allowed) {
    const b = normDomain(base);
    if (!b) continue;
    if (host === b || host.endsWith(`.${b}`)) return true;
  }
  return false;
}

export function originAllowed(origin: unknown, allowed: readonly string[]): boolean {
  if (typeof origin !== "string" || !origin) return false;
  let host = "";
  try {
    host = (new URL(origin).hostname || "").toLowerCase();
  } catch {
    return false;
  }
  if (!host) return false;
  return domainAllowed(host, allowed);
}

export function decodeState(raw: unknown): StorageStateShape {
  let data: unknown = raw;
  if (typeof raw === "string" || Buffer.isBuffer(raw)) {
    const text = Buffer.isBuffer(raw) ? raw.toString("utf-8") : raw;
    if (!text.trim()) return { cookies: [], origins: [] };
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw new Error(`saved session state is not readable JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (raw instanceof Uint8Array) {
    const text = Buffer.from(raw).toString("utf-8");
    if (!text.trim()) return { cookies: [], origins: [] };
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw new Error(`saved session state is not readable JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("saved session state is not an object");
  }
  const rec = data as Record<string, unknown>;
  if (!Array.isArray(rec.cookies)) throw new Error("saved session state cookies are not an array");
  if (!Array.isArray(rec.origins)) throw new Error("saved session state origins are not an array");
  return { cookies: rec.cookies as StoredCookie[], origins: rec.origins as StoredOrigin[] };
}

function stateError(detail: string): Error {
  return new Error(`saved session state is invalid: ${detail}`);
}

/** Strict shape check; fails closed before state reaches Playwright. */
export function validateStorageState(raw: unknown): StorageStateShape {
  const data = decodeState(raw);
  for (const c of data.cookies) {
    if (typeof c !== "object" || c === null) throw stateError("cookie entry must be an object");
    const ck = c as unknown as Record<string, unknown>;
    if (typeof ck.name !== "string" || typeof ck.value !== "string") {
      throw stateError("cookie name/value must be strings");
    }
    if (typeof ck.domain !== "string" || !ck.domain) throw stateError("cookie domain must be a nonempty string");
    if (typeof ck.path !== "string") throw stateError("cookie path must be a string");
    if (typeof ck.expires !== "number" || !Number.isFinite(ck.expires)) {
      throw stateError("cookie expires must be a finite number");
    }
    if (typeof ck.httpOnly !== "boolean" || typeof ck.secure !== "boolean") {
      throw stateError("cookie httpOnly/secure must be booleans");
    }
    if (ck.sameSite !== "Lax" && ck.sameSite !== "Strict" && ck.sameSite !== "None") {
      throw stateError("cookie sameSite must be Lax, Strict, or None");
    }
    if (ck.partitionKey !== undefined && (typeof ck.partitionKey !== "string" || !ck.partitionKey)) {
      throw stateError("cookie partitionKey must be a nonempty string when present");
    }
  }
  for (const o of data.origins) {
    if (typeof o !== "object" || o === null) throw stateError("origin entry must be an object");
    const og = o as unknown as Record<string, unknown>;
    if (typeof og.origin !== "string" || !og.origin) throw stateError("origin must be a nonempty string");
    try {
      const u = new URL(og.origin);
      if (u.protocol !== "https:" && u.protocol !== "http:") {
        throw stateError(`origin must be http(s): ${og.origin.slice(0, 120)}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("saved session state is invalid")) throw err;
      throw stateError(`origin is not a valid URL: ${String(og.origin).slice(0, 120)}`);
    }
    if (!Array.isArray(og.localStorage)) throw stateError("origin localStorage must be an array");
    for (const item of og.localStorage) {
      if (typeof item !== "object" || item === null) throw stateError("localStorage entry must be an object");
      const li = item as Record<string, unknown>;
      if (typeof li.name !== "string" || typeof li.value !== "string") {
        throw stateError("localStorage name/value must be strings");
      }
    }
  }
  return data;
}

export function sanitizeState(
  raw: unknown,
  allowed: readonly string[],
): StorageStateShape {
  const data = decodeState(raw);
  const cookies = data.cookies.filter(
    (c): c is StoredCookie =>
      typeof c === "object" && c !== null && cookieDomainAllowed((c as StoredCookie).domain, allowed),
  );
  const origins = data.origins.filter(
    (o): o is StoredOrigin =>
      typeof o === "object" && o !== null && originAllowed((o as StoredOrigin).origin, allowed),
  );
  return { cookies, origins };
}

function cookieDomainAllowed(domain: unknown, allowed: readonly string[]): boolean {
  const cookie = normDomain(domain);
  return Boolean(cookie && allowed.some((host) => {
    const selected = normDomain(host);
    return selected && (domainAllowed(cookie, [selected]) || selected.endsWith(`.${cookie}`));
  }));
}

export function containStorageState(raw: unknown, allowed: readonly string[]): StorageStateShape {
  const validated = validateStorageState(raw);
  return validateStorageState(sanitizeState(validated, allowed));
}

export async function atomicWriteState(file: string, state: StorageStateShape): Promise<void> {
  await ensureDirMode(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  await writeFile(tmp, payload, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
  await chmod(file, 0o600);
}

export async function readStateFile(file: string): Promise<StorageStateShape | null> {
  try {
    const st = await stat(file);
    if (st.size === 0) return { cookies: [], origins: [] };
  } catch {
    return null;
  }
  const { readFile } = await import("node:fs/promises");
  const raw = await readFile(file, "utf-8");
  return decodeState(raw);
}

export interface ProfileEntry {
  profile: string;
  path: string;
  hasState: boolean;
  stateUpdatedAt: string | null;
}

export async function listProfiles(adapter: string): Promise<ProfileEntry[]> {
  const root = adapterRoot(adapter);
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return [];
  }
  const out: ProfileEntry[] = [];
  for (const name of names.sort()) {
    if (!PROFILE_RE.test(name)) continue;
    let isDir = false;
    try {
      isDir = (await stat(path.join(root, name))).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    const state = path.join(root, name, "auth-state.json");
    let hasState = false;
    let updated: string | null = null;
    try {
      const st = await stat(state);
      hasState = st.isFile();
      if (hasState) updated = new Date(st.mtimeMs).toISOString();
    } catch {
      hasState = false;
    }
    out.push({ profile: name, path: path.join(root, name), hasState, stateUpdatedAt: updated });
  }
  return out;
}

export class ExpiredLoginError extends Error {
  override name = "ExpiredLoginError";
}

const EXPIRED_RE = /(login expired|session expired|auth[^a-z0-9]{0,12}expired|login required|not (logged|authenticated)|unauthorized|http\s*401)\b/i;

export function isExpiredLoginError(err: unknown): boolean {
  if (err instanceof ExpiredLoginError) return true;
  if (typeof err === "object" && err !== null) {
    const name = (err as { name?: unknown }).name;
    if (name === "ExpiredLoginError" || name === "SessionExpiredError") return true;
  }
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? "");
  return EXPIRED_RE.test(msg);
}

export function expiredLoginError(detail = "stored login has expired; run headed login again"): ExpiredLoginError {
  return new ExpiredLoginError(detail);
}

export interface LaunchHandle {
  context: BrowserContext;
  page: Page;
  close: () => Promise<void>;
}

export async function seedPersistentContext(
  context: Pick<BrowserContext, "addCookies" | "addInitScript">,
  state?: StorageStateShape,
): Promise<void> {
  if (!state) return;
  if (state.cookies.length > 0) await context.addCookies(state.cookies);
  if (state.origins.length > 0) {
    await context.addInitScript(({ origins }) => {
      try {
        const saved = origins.find((entry) => entry.origin === location.origin);
        for (const item of saved?.localStorage ?? []) {
          if (localStorage.getItem(item.name) === null) localStorage.setItem(item.name, item.value);
        }
      } catch {
        // Storage can be unavailable on opaque or browser-owned documents.
      }
    }, { origins: state.origins });
  }
}

export type Launcher = (opts: {
  profileDir: string;
  headless: boolean;
  browser?: BrowserName;
  storageState?: string | StorageStateShape;
  allowServiceWorkers?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}) => Promise<LaunchHandle>;

export interface BrowserRunOptions {
  adapter: string;
  profile: string;
  headless?: boolean;
  browser?: BrowserName;
  allowServiceWorkers?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  allowedDomains?: readonly string[];
}

async function defaultLauncher(opts: {
  profileDir: string;
  headless: boolean;
  browser?: BrowserName;
  storageState?: string | StorageStateShape;
  allowServiceWorkers?: boolean;
  timeoutMs?: number;
}): Promise<LaunchHandle> {
  const browser = resolveBrowserName(opts.browser);
  const executablePath = browser === "brave"
    ? process.env.BRAVE_EXECUTABLE_PATH?.trim() || (
      process.platform === "darwin"
        ? "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
        : process.platform === "win32"
          ? `${process.env.PROGRAMFILES ?? "C:\\Program Files"}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`
          : "/usr/bin/brave-browser"
    )
    : undefined;
  const launchBrowser = executablePath ? { executablePath } : { channel: browser };
  const { chromium } = await import("playwright-core");
  const probeBrowser = await chromium.launch({
    ...launchBrowser,
    headless: opts.headless,
    args: launchArgs(opts.headless),
    timeout: opts.timeoutMs ?? LAUNCH_TIMEOUT_MS,
  });
  try {
    let userAgent: string | undefined;
    try {
      const probe = await probeBrowser.newContext();
      try {
        const page = await probe.newPage();
        try {
          const ua: unknown = await page.evaluate("navigator.userAgent").catch(() => "");
          if (typeof ua === "string" && ua) userAgent = normalUserAgent(ua);
        } finally {
          await page.close().catch(() => undefined);
        }
      } finally {
        await probe.close().catch(() => undefined);
      }
    } catch {
      userAgent = undefined;
    } finally {
      await probeBrowser.close().catch(() => undefined);
    }
    let state: StorageStateShape | undefined;
    if (opts.storageState !== undefined) {
      state = typeof opts.storageState === "string"
        ? validateStorageState(await readFile(opts.storageState, "utf-8"))
        : validateStorageState(opts.storageState);
    }
    const context = await chromium.launchPersistentContext(browserProfileDir(opts.profileDir, browser), {
      ...launchBrowser,
      headless: opts.headless,
      args: launchArgs(opts.headless),
      timeout: opts.timeoutMs ?? LAUNCH_TIMEOUT_MS,
      ...(userAgent ? { userAgent } : {}),
      viewport: { ...VIEWPORT },
      serviceWorkers: opts.allowServiceWorkers ? "allow" : "block",
    });
    await seedPersistentContext(context, state);
    const page = selectReusablePage(context.pages()) ?? await context.newPage();
    return {
      context,
      page,
      close: async () => {
        await context.close().catch(() => undefined);
      },
    };
  } catch (err) {
    await probeBrowser.close().catch(() => undefined);
    throw err;
  }
}

async function persistAfterRun(handle: LaunchHandle, file: string, allowed?: readonly string[]): Promise<void> {
  const raw = (await handle.context.storageState().catch(() => null)) as unknown;
  if (!raw || typeof raw !== "object") throw new Error("browser produced no storage state");
  const state = allowed === undefined
    ? validateStorageState(raw as Record<string, unknown>)
    : containStorageState(raw as Record<string, unknown>, allowed);
  await atomicWriteState(file, state);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const reason = signal.reason instanceof Error ? signal.reason : new Error("browser action aborted");
    throw reason;
  }
}

export async function withBrowser<T>(
  opts: BrowserRunOptions,
  fn: (handle: { context: BrowserContext; page: Page; stateFile: string }) => Promise<T>,
  deps?: { launcher?: Launcher },
): Promise<T> {
  const problem = validateProfile(opts.profile);
  if (problem) throw new Error(problem);
  const browser = resolveBrowserName(opts.browser);
  const dir = profileDir(opts.adapter, opts.profile);
  const file = stateFile(opts.adapter, opts.profile);
  const browserDir = browserProfileDir(dir, browser);
  await ensureDirMode(dir);
  const launcher = deps?.launcher ?? defaultLauncher;
  const timeoutMs = opts.timeoutMs ?? LAUNCH_TIMEOUT_MS;
  const signal = opts.signal;

  let storageState: StorageStateShape | undefined;
  try {
    if (!(await isBrowserProfileInitialized(browserDir))) {
      const st = await stat(file);
      if (st.size > 0) {
        const raw = await readFile(file, "utf-8");
        storageState = opts.allowedDomains === undefined
          ? validateStorageState(raw)
          : containStorageState(raw, opts.allowedDomains);
      }
    } else {
      storageState = undefined;
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("saved session state")) throw err;
    storageState = undefined;
  }

  let handle: LaunchHandle | null = null;
  let onAbort: (() => void) | null = null;
  try {
    throwIfAborted(signal);
    const opened = launcher({
      profileDir: dir,
      headless: opts.headless ?? true,
      browser,
      storageState,
      allowServiceWorkers: opts.allowServiceWorkers,
      timeoutMs,
      signal,
    });
    if (signal) {
      onAbort = () => {
        void opened.then((h) => h.close().catch(() => undefined));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    handle = await opened;
    throwIfAborted(signal);
    let result: T;
    if (timeoutMs > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        result = await Promise.race([
          fn({ context: handle.context, page: handle.page, stateFile: file }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`browser action timed out after ${timeoutMs}ms`)), timeoutMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } else {
      result = await fn({ context: handle.context, page: handle.page, stateFile: file });
    }
    throwIfAborted(signal);
    await persistAfterRun(handle, file, opts.allowedDomains);
    return result;
  } catch (err) {
    if (isExpiredLoginError(err)) {
      throw expiredLoginError(err instanceof Error ? err.message : undefined);
    }
    throw err;
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    if (handle) await handle.close().catch(() => undefined);
  }
}
