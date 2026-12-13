import type { Page } from "playwright-core";
import path from "node:path";
import { readFile, rm, stat } from "node:fs/promises";
import { ApiMakerError } from "../core/error.ts";
import {
  adapterRoot,
  atomicWriteState,
  containStorageState,
  decodeState,
  domainAllowed,
  ensureDirMode,
  profileDir,
  stateFile,
  validateProfile,
  type StorageStateShape,
  type StoredCookie,
} from "./runtime.ts";

export type NativeBrowser = "chrome" | "brave" | "edge";
export type HeadedBrowser = "chrome" | "brave" | "msedge";

/** Deterministic target-auth namespace for one selected origin and user profile. */
export function targetAuthNamespace(profileSlug: string, profile: string): { adapter: string; profile: string } {
  const slug = profileSlug.trim();
  if (!slug || slug === "." || slug === ".." || slug.includes("/") || slug.includes("\\")) {
    throw new ApiMakerError("InputError", `invalid profile slug for target auth namespace: ${JSON.stringify(profileSlug)}`, 64);
  }
  const problem = validateProfile(profile);
  if (problem) throw new ApiMakerError("InputError", problem, 64);
  return { adapter: `target-${slug}`, profile };
}

export interface NativeImportOptions {
  adapter: string;
  profile: string;
  allowedDomains: readonly string[];
  validateNativeCookies?: (cookieNames: readonly string[]) => readonly string[];
  source?: NativeBrowser | string;
  sourceProfile?: string;
}

export interface NativeImportResult {
  cookies: number;
  origins: number;
  warnings: string[];
}

export type SweetCookieRow = Record<string, unknown>;

export interface SweetCookieDeps {
  getCookies?: (args: Record<string, unknown>) => Promise<{ cookies?: unknown; warnings?: unknown }>;
}

function normDomain(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase().replace(/^\.+/, "");
}

export function cookieDomainMatchesHost(host: unknown, cookieDomain: unknown): boolean {
  const selected = normDomain(host);
  const cookie = normDomain(cookieDomain);
  return Boolean(selected && cookie && (selected === cookie || selected.endsWith(`.${cookie}`)));
}

function sameSiteOf(raw: unknown): StoredCookie["sameSite"] {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (v === "strict") return "Strict";
  if (v === "none" || v === "no_restriction") return "None";
  return "Lax";
}

function numOr(raw: unknown, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))) return Number(raw);
  return fallback;
}

function boolOr(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === "boolean") return raw;
  return fallback;
}

/** Convert raw sweet-cookie rows to complete Playwright storage-state cookies. */
export function toStorageCookies(rows: readonly unknown[]): StoredCookie[] {
  const out: StoredCookie[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as SweetCookieRow;
    const name = typeof r.name === "string" ? r.name : "";
    const value = typeof r.value === "string" ? r.value : "";
    const domainRaw =
      typeof r.domain === "string" && r.domain ? r.domain
      : typeof r.host === "string" && r.host ? r.host
      : typeof r.hostname === "string" && r.hostname ? r.hostname
      : "";
    if (!name || !domainRaw) continue;
    const bareDomain = String(domainRaw).trim();
    const domain = r.hostOnly === false && !bareDomain.startsWith(".") ? `.${bareDomain}` : bareDomain;
    if (!domain) continue;
    const expires =
      numOr(r.expires, numOr(r.expirationDate, numOr(r.expiry, -1))) === 0
        ? -1
        : numOr(r.expires, numOr(r.expirationDate, numOr(r.expiry, -1)));
    const partitionKey = typeof r.partitionKey === "string" && r.partitionKey.trim() ? r.partitionKey.trim() : undefined;
    out.push({
      name,
      value,
      domain,
      path: typeof r.path === "string" && r.path ? r.path : "/",
      expires,
      httpOnly: boolOr(r.httpOnly, boolOr(r.httponly, false)),
      secure: boolOr(r.secure, false),
      sameSite: sameSiteOf(r.sameSite ?? r.samesite),
      ...(partitionKey ? { partitionKey } : {}),
    });
  }
  return out;
}

export function sourcePlan(source: string | undefined): { browsers: string[]; chromiumBrowser?: string } {
  const s = (source ?? "chrome").trim().toLowerCase();
  if (s === "chrome") return { browsers: ["chrome"] };
  if (s === "brave") return { browsers: ["chrome"], chromiumBrowser: "brave" };
  if (s === "edge" || s === "msedge") return { browsers: ["edge"] };
  throw new Error(`unsupported native browser source: ${JSON.stringify(source)} (expected "chrome", "brave", or "edge")`);
}

async function defaultGetCookies(
  args: Record<string, unknown>,
): Promise<{ cookies?: unknown; warnings?: unknown }> {
  const mod = (await import("@steipete/sweet-cookie")) as unknown as {
    getCookies: (a: Record<string, unknown>) => Promise<{ cookies?: unknown; warnings?: unknown }>;
  };
  return mod.getCookies(args);
}

/**
 * Import adapter-allowlisted cookies from a local Chrome-family profile via
 * sweet-cookie, then atomically persist filtered storage state. Headed login
 * remains the fallback when nothing allowlisted is found.
 */
export async function importNativeAuth(
  opts: NativeImportOptions,
  deps?: SweetCookieDeps,
): Promise<NativeImportResult> {
  const problem = validateProfile(opts.profile);
  if (problem) throw new Error(problem);
  if (!opts.adapter) throw new Error("importNativeAuth requires an adapter id");
  if (!opts.allowedDomains || opts.allowedDomains.length === 0) {
    throw new Error("importNativeAuth requires at least one allowed domain");
  }
  const allowed = opts.allowedDomains.map((d) => normDomain(d)).filter(Boolean);
  if (allowed.length === 0) throw new Error("importNativeAuth requires at least one allowed domain");

  const plan = sourcePlan(opts.source);
  const dir = profileDir(opts.adapter, opts.profile);
  const file = stateFile(opts.adapter, opts.profile);
  await ensureDirMode(dir);

  const getCookies = deps?.getCookies ?? defaultGetCookies;
  const profileArg = opts.sourceProfile?.trim() ? opts.sourceProfile.trim() : undefined;

  const seen = new Map<string, SweetCookieRow>();
  const warnings: string[] = [];
  for (const domain of allowed) {
    const args: Record<string, unknown> = {
      url: `https://${domain}/`,
      browsers: plan.browsers,
    };
    if (plan.chromiumBrowser) args.chromiumBrowser = plan.chromiumBrowser;
    if (profileArg) {
      args.profile = profileArg;
      if (plan.browsers.includes("edge")) args.edgeProfile = profileArg;
      else args.chromeProfile = profileArg;
    }
    const res = await getCookies(args);
    for (const w of Array.isArray(res.warnings) ? res.warnings : []) {
      if (typeof w === "string" && w && warnings.length < 20) warnings.push(w.slice(0, 300));
    }
    const rows = Array.isArray(res.cookies) ? res.cookies : [];
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      const r = row as SweetCookieRow;
      const key = `${String(r.name ?? "")}\u0000${normDomain(r.domain ?? r.host ?? "")}\u0000${String(r.path ?? "/")}`;
      if (!seen.has(key)) seen.set(key, r);
    }
  }

  const converted = toStorageCookies([...seen.values()]).filter((c) =>
    allowed.some((host) => cookieDomainMatchesHost(host, c.domain)),
  );
  const missingAuth = opts.validateNativeCookies?.(converted.map((cookie) => cookie.name)) ?? [];
  if (missingAuth.length > 0) {
    throw new ApiMakerError(
      "NativeAuthIncompleteError",
      `native browser import is missing required authentication state: ${missingAuth.join(", ")}; wait for the browser to finish saving the login, then import again`,
      4,
    );
  }

  let origins: StorageStateShape["origins"] = [];
  try {
    const st = await stat(file);
    if (st.size > 0) {
      const raw = await readFile(file, "utf-8");
      const prev = decodeState(raw);
      origins = prev.origins.filter(
        (o) => typeof o?.origin === "string" && domainAllowedHostOf(o.origin, allowed),
      );
    }
  } catch {
    origins = [];
  }

  const state: StorageStateShape = { cookies: converted, origins };
  // A native import replaces the authoritative authentication state. Remove
  // persistent browser copies so the next launch seeds them from this import
  // instead of silently continuing with stale cookies.
  await rm(path.join(dir, "browser-profile"), { recursive: true, force: true });
  await atomicWriteState(file, state);
  return { cookies: converted.length, origins: origins.length, warnings };
}

function domainAllowedHostOf(origin: string, allowed: readonly string[]): boolean {
  try {
    return domainAllowed(new URL(origin).hostname, allowed);
  } catch {
    return false;
  }
}

export interface HeadedLoginOptions {
  adapter: string;
  profile: string;
  loginUrl: string;
  allowedDomains: readonly string[];
  browser?: HeadedBrowser;
  timeoutMs?: number;
  signal?: AbortSignal;
  isAuthenticated?: (page: Page) => Promise<boolean>;
}

export interface HeadedLoginDeps {
  launch?: (opts: {
    profileDir: string;
    loginUrl: string;
    browser?: HeadedBrowser;
    timeoutMs?: number;
    signal?: AbortSignal;
    isAuthenticated?: (page: Page) => Promise<boolean>;
    manualConfirm?: ManualConfirmDeps;
  }) => Promise<unknown>;
  manualConfirm?: ManualConfirmDeps;
}

export interface ManualConfirmDeps {
  isTTY?: boolean;
  stderrWrite?: (text: string) => void;
  waitForEnter?: (opts: { timeoutMs?: number; signal?: AbortSignal }) => Promise<void>;
}

function defaultWaitForEnter(opts: { timeoutMs?: number; signal?: AbortSignal }): Promise<void> {
  const stdin = process.stdin;
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      try {
        stdin.removeListener("data", onData);
      } catch {
        /* ignore */
      }
      try {
        (stdin as unknown as { pause?: () => void }).pause?.();
      } catch {
        /* ignore */
      }
    };
    const onAbort = (): void => {
      cleanup();
      reject(new Error("headed login aborted"));
    };
    const onData = (): void => {
      cleanup();
      resolve();
    };
    if (opts.signal?.aborted) {
      reject(new Error("headed login aborted"));
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        cleanup();
        reject(new Error("headed login timed out waiting for authentication"));
      }, opts.timeoutMs);
    }
    try {
      (stdin as unknown as { resume?: () => void }).resume?.();
      stdin.once("data", onData);
    } catch (err) {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * TTY confirmation for headed login when no isAuthenticated callback exists.
 * Prompts on stderr only; non-TTY callers must use native import instead.
 */
export async function awaitManualLoginConfirmation(
  opts: { timeoutMs?: number; signal?: AbortSignal },
  deps?: ManualConfirmDeps,
): Promise<void> {
  const isTTY = deps?.isTTY ?? (process.stdin as unknown as { isTTY?: boolean }).isTTY ?? false;
  if (!isTTY) {
    throw new Error(
      "headed login requires interaction; rerun with --from chrome|brave|edge to import existing browser cookies",
    );
  }
  const write = deps?.stderrWrite ?? ((text: string): void => void process.stderr.write(text));
  write("Finish login in the opened browser, then press Enter to save.\n");
  await (deps?.waitForEnter ?? defaultWaitForEnter)({ timeoutMs: opts.timeoutMs, signal: opts.signal });
}

/**
 * Pages eligible for headed-login authentication polling: the dedicated login
 * page plus pages created by that login flow after startup. Restored tabs from
 * a persistent profile are excluded so a stale authenticated tab cannot report
 * success while the freshly opened login page is still unauthenticated.
 */
export function headedLoginCandidates<T>(pages: readonly T[], restored: ReadonlySet<T>, loginPage: T): T[] {
  const out: T[] = [];
  for (const page of pages) {
    if (page === loginPage || !restored.has(page)) out.push(page);
  }
  if (!out.includes(loginPage)) out.unshift(loginPage);
  return out;
}

async function defaultHeadedLaunch(opts: {
  profileDir: string;
  loginUrl: string;
  browser?: HeadedBrowser;
  timeoutMs?: number;
  signal?: AbortSignal;
  isAuthenticated?: (page: Page) => Promise<boolean>;
  manualConfirm?: ManualConfirmDeps;
}): Promise<unknown> {
  const { chromium } = await import("playwright-core");
  const { browserProfileDir, launchArgs, VIEWPORT } = await import("./runtime.ts");
  const browser = opts.browser ?? "chrome";
  const executablePath = browser === "brave"
    ? process.env.BRAVE_EXECUTABLE_PATH?.trim() || (
      process.platform === "darwin"
        ? "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
        : process.platform === "win32"
          ? `${process.env.PROGRAMFILES ?? "C:\\Program Files"}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`
          : "/usr/bin/brave-browser"
    )
    : undefined;
  const context = await chromium.launchPersistentContext(browserProfileDir(opts.profileDir, browser), {
    ...(executablePath ? { executablePath } : { channel: browser }),
    headless: false,
    viewport: { ...VIEWPORT },
    args: launchArgs(false),
    timeout: opts.timeoutMs ?? 60_000,
  });
  const onAbort = (): void => {
    void context.close().catch(() => undefined);
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const restored = new Set(context.pages());
    const page = await context.newPage();
    await page.goto(opts.loginUrl, { timeout: opts.timeoutMs ?? 60_000 });
    if (!opts.isAuthenticated) {
      await awaitManualLoginConfirmation(
        { timeoutMs: opts.timeoutMs ?? 300_000, signal: opts.signal },
        opts.manualConfirm,
      );
    } else {
      const deadline = Date.now() + (opts.timeoutMs ?? 300_000);
      for (;;) {
        if (opts.signal?.aborted) throw new Error("headed login aborted");
        let done = false;
        for (const candidate of headedLoginCandidates(context.pages(), restored, page)) {
          try {
            if (await opts.isAuthenticated(candidate)) {
              done = true;
              break;
            }
          } catch {
            // Login flows may replace or close pages while they are inspected.
          }
        }
        if (done) break;
        if (Date.now() >= deadline) throw new Error("headed login timed out waiting for authentication");
        await new Promise<void>((resolve) => setTimeout(resolve, 1000));
      }
    }
    return await context.storageState().catch(() => null) as unknown;
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    await context.close().catch(() => undefined);
  }
}

/** Headed login fallback: open the login page in a visible browser profile. */
export async function headedLogin(opts: HeadedLoginOptions, deps?: HeadedLoginDeps): Promise<string> {
  const problem = validateProfile(opts.profile);
  if (problem) throw new Error(problem);
  if (!opts.loginUrl) throw new Error("headedLogin requires a loginUrl");
  if (!opts.allowedDomains?.length) throw new Error("headedLogin requires at least one allowed domain");
  const isTTY = deps?.manualConfirm?.isTTY ?? (process.stdin as unknown as { isTTY?: boolean }).isTTY ?? false;
  if (!opts.isAuthenticated && !isTTY) {
    throw new Error(
      "headed login requires interaction in a real terminal; rerun with --from chrome|brave|edge to import existing browser cookies",
    );
  }
  const dir = profileDir(opts.adapter, opts.profile);
  await ensureDirMode(dir);
  const launch = deps?.launch ?? defaultHeadedLaunch;
  const raw = await launch({
    profileDir: dir,
    loginUrl: opts.loginUrl,
    browser: opts.browser,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    isAuthenticated: opts.isAuthenticated,
    manualConfirm: deps?.manualConfirm,
  });
  if (raw !== undefined && raw !== null) {
    await atomicWriteState(stateFile(opts.adapter, opts.profile), containStorageState(raw, opts.allowedDomains));
  }
  return dir;
}

export function adapterProfilePath(adapter: string): string {
  return adapterRoot(adapter);
}
