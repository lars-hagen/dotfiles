import { checkNavigation, installGuard, withDeadline } from "./guard.ts";

export const CAPTURE_EVENT = "browser.page.capture" as const;

const LIMITS = {
  htmlChars: 2_000_000,
  inlineCount: 20,
  inlineChars: 50_000,
  scriptUrls: 500,
  links: 1000,
  forms: 200,
  hydrationKeys: 50,
  sourceMaps: 20,
  redirects: 20,
  headers: 100,
  headerChars: 4000,
  titleChars: 500,
  urlChars: 2000,
  evidence: 200,
} as const;

export type CaptureStage =
  | "guard.install"
  | "page.navigate"
  | "page.settle"
  | "response.read"
  | "snapshot.read"
  | "complete";

export interface CaptureOptions {
  url: string;
  hosts?: readonly string[];
  origins?: readonly string[];
  waitUntil?: "commit" | "domcontentloaded" | "load" | "networkidle";
  navigationTimeoutMs?: number;
  settleMs?: number;
  deadlineMs?: number;
  maxRequests?: number;
  maxEvidence?: number;
}

export interface CaptureLink {
  rel: string;
  href: string;
}

export interface CaptureForm {
  action: string;
  method: string;
}

export interface CaptureRequest {
  url: string;
  method: string;
  resourceType: string;
}

export interface CaptureBlocked extends CaptureRequest {
  reason: string;
}

export interface PageCapture {
  event: typeof CAPTURE_EVENT;
  stage: CaptureStage;
  ok: boolean;
  targetUrl: string;
  url: string;
  title: string;
  status: number | null;
  headers: Record<string, string>;
  redirectChain: string[];
  requests: CaptureRequest[];
  blocked: CaptureBlocked[];
  allowedRequestCount: number;
  blockedRequestCount: number;
  html: string;
  htmlTruncated: boolean;
  inlineScripts: string[];
  scripts: string[];
  links: CaptureLink[];
  forms: CaptureForm[];
  hydrationKeys: string[];
  sourceMapDeclarations: string[];
  serviceWorkers: [];
  serviceWorkerPolicy: "block";
  durationMs: number;
  error?: { name: string; message: string };
}

interface ResponseLike {
  status(): number;
  allHeaders(): Promise<Record<string, string>>;
  request(): RequestChainLike;
}

interface RequestChainLike {
  url(): string;
  redirectedFrom(): RequestChainLike | null;
}

export interface RoutableLike {
  route(pattern: string, handler: (route: never) => void | Promise<void>): Promise<void> | void;
  unroute?(pattern: string): Promise<void> | void;
}

export interface CapturePageLike {
  context?: () => RoutableLike;
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<ResponseLike | null>;
  evaluate<T>(fn: () => T | Promise<T>): Promise<T>;
  url(): string;
  waitForTimeout?(ms: number): Promise<void>;
}

interface SnapshotRaw {
  url?: unknown;
  title?: unknown;
  html?: unknown;
  inlineScripts?: unknown;
  scripts?: unknown;
  links?: unknown;
  forms?: unknown;
  hydrationKeys?: unknown;
  sourceMapDeclarations?: unknown;
}

function str(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  return text.length > max ? text.slice(0, max) : text;
}

function strList(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    out.push(item.length > maxChars ? item.slice(0, maxChars) : item);
    if (out.length >= maxItems) break;
  }
  return out;
}

function snapshotFn(): SnapshotRaw {
  const doc = (globalThis as unknown as { document?: Document }).document;
  const win = globalThis as unknown as Record<string, unknown>;
  if (!doc) return {};
  const scriptEls = Array.from(doc.scripts ?? []);
  const inlineTexts = scriptEls
    .filter((el) => !el.src)
    .slice(0, 20)
    .map((el) => (el.textContent ?? "").slice(0, 50000));
  const inlineJoined = inlineTexts.join("\n");
  const declarations: string[] = [];
  const re = /sourceMappingURL\s*=\s*([^\s*'"]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(inlineJoined)) !== null && declarations.length < 20) {
    const value = match[1];
    if (value) declarations.push(value.slice(0, 500));
  }
  const hydration = Object.keys(win)
    .filter((key) => /NEXT|NUXT|REMIX|INITIAL|STATE/i.test(key))
    .slice(0, 50);
  return {
    url: win.location ? String((win.location as Location).href) : "",
    title: doc.title ?? "",
    html: doc.documentElement?.outerHTML ?? "",
    inlineScripts: inlineTexts,
    scripts: scriptEls.map((el) => el.src).filter(Boolean),
    links: Array.from(doc.querySelectorAll("link[href]")).map((el) => ({
      rel: (el as HTMLLinkElement).rel ?? "",
      href: (el as HTMLLinkElement).href ?? "",
    })),
    forms: Array.from(doc.forms ?? []).map((el) => ({
      action: (el as HTMLFormElement).action ?? "",
      method: (el as HTMLFormElement).method ?? "",
    })),
    hydrationKeys: hydration,
    sourceMapDeclarations: declarations,
  };
}

function toLinks(value: unknown): CaptureLink[] {
  if (!Array.isArray(value)) return [];
  const out: CaptureLink[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    out.push({ rel: str(rec.rel, 64), href: str(rec.href, LIMITS.urlChars) });
    if (out.length >= LIMITS.links) break;
  }
  return out;
}

function toForms(value: unknown): CaptureForm[] {
  if (!Array.isArray(value)) return [];
  const out: CaptureForm[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    out.push({ action: str(rec.action, LIMITS.urlChars), method: str(rec.method, 16) });
    if (out.length >= LIMITS.forms) break;
  }
  return out;
}

function toHeaders(raw: Record<string, string>): Record<string, string> {
  const entries = Object.entries(raw).slice(0, LIMITS.headers);
  const out: Record<string, string> = {};
  for (const [name, value] of entries) {
    out[str(name, 128)] = str(value, LIMITS.headerChars);
  }
  return out;
}

function toRedirects(start: RequestChainLike | null): string[] {
  const chain: string[] = [];
  let current = start?.redirectedFrom() ?? null;
  const seen = new Set<string>();
  while (current && chain.length < LIMITS.redirects) {
    const url = str(current.url(), LIMITS.urlChars);
    if (seen.has(url)) break;
    seen.add(url);
    chain.unshift(url);
    current = current.redirectedFrom();
  }
  if (start) chain.push(str(start.url(), LIMITS.urlChars));
  return chain;
}

function toError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) return { name: error.name || "Error", message: error.message || String(error) };
  return { name: "Error", message: String(error) };
}

function routable(page: CapturePageLike): RoutableLike {
  const context = page.context?.();
  if (context && typeof context.route === "function") return context;
  const direct = page as unknown as { route?: RoutableLike["route"] };
  if (typeof direct.route === "function") {
    return { route: direct.route.bind(page) as RoutableLike["route"] };
  }
  throw new Error("page context does not support routing");
}

/** Capture a same-origin page snapshot. Never writes files or closes contexts. */
export async function capturePage(page: CapturePageLike, options: CaptureOptions): Promise<PageCapture> {
  const startedAt = Date.now();
  const maxRequests = options.maxRequests ?? 100;
  const maxEvidence = Math.min(options.maxEvidence ?? LIMITS.evidence, LIMITS.evidence);
  let stage: CaptureStage = "guard.install";
  const done = (partial: Partial<PageCapture> & { ok: boolean }): PageCapture => ({
    event: CAPTURE_EVENT,
    stage,
    targetUrl: options.url,
    url: "",
    title: "",
    status: null,
    headers: {},
    redirectChain: [],
    requests: [],
    blocked: [],
    allowedRequestCount: 0,
    blockedRequestCount: 0,
    html: "",
    htmlTruncated: false,
    inlineScripts: [],
    scripts: [],
    links: [],
    forms: [],
    hydrationKeys: [],
    sourceMapDeclarations: [],
    serviceWorkers: [],
    serviceWorkerPolicy: "block",
    durationMs: Math.max(0, Date.now() - startedAt),
    ...partial,
  });
  try {
    if (!options.url || typeof options.url !== "string") throw new Error("url is required");
    const waitUntil = options.waitUntil ?? "domcontentloaded";
    if (!["commit", "domcontentloaded", "load", "networkidle"].includes(waitUntil)) {
      throw new Error(`invalid waitUntil: ${waitUntil}`);
    }
    checkNavigation(options.url, options.hosts ?? [], options.origins);
    const guard = await installGuard(routable(page), {
      hosts: options.hosts ?? [],
      origins: options.origins,
      maxRequests,
      maxEvidence,
      maxUrlChars: LIMITS.urlChars,
    });
    const deadlineMs = options.deadlineMs ?? 0;
    const remaining = (): number => (deadlineMs > 0 ? Math.max(0, deadlineMs - (Date.now() - startedAt)) : 0);
    const work = async (): Promise<PageCapture> => {
      stage = "page.navigate";
      const response = await page.goto(options.url, {
        waitUntil,
        timeout: options.navigationTimeoutMs ?? 30000,
      });
      const settleMs = Math.max(0, options.settleMs ?? 0);
      if (settleMs > 0 && page.waitForTimeout) {
        stage = "page.settle";
        await page.waitForTimeout(settleMs);
      }
      stage = "response.read";
      const headers = response ? toHeaders(await response.allHeaders()) : {};
      const status = response ? response.status() : null;
      const redirectChain = response ? toRedirects(response.request()) : [];
      stage = "snapshot.read";
      const raw = (await page.evaluate(snapshotFn)) as SnapshotRaw;
      const htmlFull = typeof raw.html === "string" ? raw.html : "";
      const html = htmlFull.slice(0, LIMITS.htmlChars);
      const requests: CaptureRequest[] = [];
      const blocked: CaptureBlocked[] = [];
      for (const entry of guard.evidence) {
        if (entry.decision === "allow") {
          if (requests.length < maxEvidence) {
            requests.push({ url: entry.url, method: entry.method, resourceType: entry.resourceType });
          }
        } else if (blocked.length < maxEvidence) {
          blocked.push({ url: entry.url, method: entry.method, resourceType: entry.resourceType, reason: entry.reason });
        }
      }
      stage = "complete";
      return done({
        ok: true,
        url: str(typeof raw.url === "string" && raw.url ? raw.url : page.url(), LIMITS.urlChars),
        title: str(raw.title, LIMITS.titleChars),
        status,
        headers,
        redirectChain,
        requests,
        blocked,
        allowedRequestCount: guard.stats.allowed,
        blockedRequestCount: guard.stats.blocked,
        html,
        htmlTruncated: htmlFull.length > html.length,
        inlineScripts: strList(raw.inlineScripts, LIMITS.inlineCount, LIMITS.inlineChars),
        scripts: strList(raw.scripts, LIMITS.scriptUrls, LIMITS.urlChars),
        links: toLinks(raw.links),
        forms: toForms(raw.forms),
        hydrationKeys: strList(raw.hydrationKeys, LIMITS.hydrationKeys, 128),
        sourceMapDeclarations: strList(raw.sourceMapDeclarations, LIMITS.sourceMaps, 500),
      });
    };
    if (deadlineMs > 0) return await withDeadline(work(), remaining(), "capturePage");
    return await work();
  } catch (error) {
    if ((stage as string) === "complete") stage = "snapshot.read";
    return done({ ok: false, error: toError(error) });
  }
}
