export class GuardBlockedError extends Error {
  override name = "GuardBlockedError";
}

export type GuardMode = "exact-origin" | "adapter";

export interface GuardOptions {
  mode?: GuardMode;
  hosts?: readonly string[];
  origins?: readonly string[];
  allowWebSocket?: boolean;
  allowEventStream?: boolean;
  maxRequests?: number;
  maxEvidence?: number;
  maxUrlChars?: number;
}

export interface GuardEvidence {
  url: string;
  method: string;
  resourceType: string;
  decision: "allow" | "block";
  reason: string;
}

export interface GuardStats {
  allowed: number;
  blocked: number;
}

export interface GuardHandle {
  stats: GuardStats;
  evidence: GuardEvidence[];
  cleanup: () => Promise<void>;
}

interface Routable {
  route: (pattern: string, handler: (route: RouteLike) => void | Promise<void>) => Promise<void> | void;
  unroute?: (pattern: string) => Promise<void> | void;
  routeWebSocket?: (pattern: string, handler: (ws: WebSocketRouteLike) => void | Promise<void>) => Promise<void> | void;
}

interface RequestLike {
  url(): string;
  method(): string;
  resourceType(): string;
  headerValue(name: string): Promise<string | null>;
}

interface RouteLike {
  request: RequestLike | (() => RequestLike);
  abort(): Promise<void> | void;
  continue(): Promise<void> | void;
}

const MAX_EVIDENCE_DEFAULT = 50;
const MAX_URL_CHARS_DEFAULT = 500;

export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.+$/, "");
}

export function allowedOrigins(hosts: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const h of hosts) {
    if (h.includes("://")) {
      for (const origin of allowedExactOrigins([h])) out.add(origin);
      continue;
    }
    const host = normalizeHost(h);
    if (!host || host.includes("/") || host.includes(":") || host.includes(" ")) continue;
    out.add(`https://${host}`);
    out.add(`http://${host}`);
  }
  return out;
}

/** Exact scheme+host+port origins (e.g. from RunState.selectOrigin). */
export function allowedExactOrigins(origins: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const entry of origins) {
    const parts = splitUrl(entry.trim());
    if (!parts) continue;
    if (parts.scheme !== "http" && parts.scheme !== "https") continue;
    out.add(parts.origin);
  }
  return out;
}

/** Combine adapter hosts with explicit exact origins into one allowlist. */
export function resolveAllowed(opts: { hosts?: readonly string[]; origins?: readonly string[] }): Set<string> {
  const out = new Set<string>();
  for (const origin of allowedOrigins(opts.hosts ?? [])) out.add(origin);
  for (const origin of allowedExactOrigins(opts.origins ?? [])) out.add(origin);
  return out;
}

function splitUrl(raw: string): { scheme: string; origin: string } | null {
  try {
    const u = new URL(raw);
    return { scheme: u.protocol.replace(/:$/, "").toLowerCase(), origin: u.origin.toLowerCase() };
  } catch {
    return null;
  }
}

export function isAllowedUrl(raw: string, allowed: ReadonlySet<string>): boolean {
  const parts = splitUrl(raw);
  if (!parts) return false;
  if (parts.scheme !== "http" && parts.scheme !== "https") return false;
  return allowed.has(parts.origin);
}

export function assertAllowedUrl(raw: string, allowed: ReadonlySet<string>): void {
  if (!isAllowedUrl(raw, allowed)) {
    throw new GuardBlockedError(`navigation to outside origin blocked: ${raw.slice(0, 300)}`);
  }
}

function isSocketUrl(raw: string): boolean {
  const parts = splitUrl(raw);
  return parts?.scheme === "ws" || parts?.scheme === "wss";
}

/** Map a ws/wss URL to its corresponding http/https origin for exact-origin checks. */
function socketHttpOrigin(raw: string): string | null {
  try {
    const u = new URL(raw);
    const proto = u.protocol.toLowerCase();
    if (proto !== "ws:" && proto !== "wss:") return null;
    return `${proto === "ws:" ? "http" : "https"}://${u.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

export async function classifyRequest(
  req: { url(): string; method(): string; resourceType(): string; headerValue(name: string): Promise<string | null> },
  opts: GuardOptions,
  allowed: ReadonlySet<string>,
): Promise<{ decision: "allow" | "block"; reason: string }> {
  const url = req.url();
  if (isSocketUrl(url)) {
    if (!opts.allowWebSocket) return { decision: "block", reason: "websocket-disabled" };
    if (opts.mode === "adapter") return { decision: "allow", reason: "adapter-websocket-origin" };
    const mapped = socketHttpOrigin(url);
    if (!mapped || !allowed.has(mapped)) return { decision: "block", reason: "outside-origin" };
    return { decision: "allow", reason: "websocket-origin" };
  }
  const parts = splitUrl(url);
  if (!parts) return { decision: "block", reason: "unparseable-url" };
  if (parts.scheme !== "http" && parts.scheme !== "https") {
    return { decision: "block", reason: `unsupported-scheme:${parts.scheme}` };
  }
  const adapterMode = opts.mode === "adapter";
  if (!adapterMode && !allowed.has(parts.origin)) return { decision: "block", reason: "outside-origin" };
  const rtype = req.resourceType().toLowerCase();
  if (!opts.allowEventStream) {
    if (rtype === "eventsource") return { decision: "block", reason: "sse-disabled" };
    try {
      const accept = (await req.headerValue("accept")) ?? "";
      if (accept.includes("text/event-stream")) return { decision: "block", reason: "sse-disabled" };
    } catch {
      /* ignore header lookup failures */
    }
  }
  return { decision: "allow", reason: adapterMode ? "adapter-http-origin" : "exact-origin" };
}

interface WebSocketRouteLike {
  url(): string;
  close(): Promise<void> | void;
  connectToServer(): Promise<void> | void;
}

function pushEvidence(
  evidence: GuardEvidence[],
  entry: GuardEvidence,
  opts: GuardOptions,
): void {
  const max = opts.maxEvidence ?? MAX_EVIDENCE_DEFAULT;
  const urlChars = opts.maxUrlChars ?? MAX_URL_CHARS_DEFAULT;
  if (evidence.length >= max) return;
  evidence.push({
    url: entry.url.length > urlChars ? `${entry.url.slice(0, urlChars)}...` : entry.url,
    method: entry.method.slice(0, 16),
    resourceType: entry.resourceType.slice(0, 32),
    decision: entry.decision,
    reason: entry.reason.slice(0, 120),
  });
}

/** Enforce origin routing on a Playwright context or page. Exact-origin mode (the default, used by capture) restricts traffic to hosts/origins; adapter mode permits any valid HTTP/HTTPS origin and, when WebSockets are opted in, any ws/wss origin. */
export async function installGuard(target: Routable, opts: GuardOptions): Promise<GuardHandle> {
  const allowed = resolveAllowed(opts);
  const stats: GuardStats = { allowed: 0, blocked: 0 };
  const evidence: GuardEvidence[] = [];
  const maxRequests = opts.maxRequests ?? 200;

  const handler = async (route: RouteLike): Promise<void> => {
    const req = typeof route.request === "function" ? route.request() : route.request;
    let verdict: { decision: "allow" | "block"; reason: string };
    try {
      verdict = await classifyRequest(
        {
          url: () => req.url(),
          method: () => req.method(),
          resourceType: () => req.resourceType(),
          headerValue: (n: string) => req.headerValue(n),
        },
        opts,
        allowed,
      );
    } catch {
      verdict = { decision: "block", reason: "classifier-error" };
    }
    if (verdict.decision === "allow" && stats.allowed >= maxRequests) {
      verdict = { decision: "block", reason: "request-cap" };
    }
    if (verdict.decision === "allow") {
      stats.allowed += 1;
      pushEvidence(evidence, {
        url: req.url(),
        method: req.method(),
        resourceType: req.resourceType(),
        decision: "allow",
        reason: verdict.reason,
      }, opts);
      await route.continue();
    } else {
      stats.blocked += 1;
      pushEvidence(evidence, {
        url: req.url(),
        method: req.method(),
        resourceType: req.resourceType(),
        decision: "block",
        reason: verdict.reason,
      }, opts);
      await route.abort();
    }
  };

  await target.route("**/*", handler);

  const wsHandler = async (ws: WebSocketRouteLike): Promise<void> => {
    const url = ws.url();
    let verdict: { decision: "allow" | "block"; reason: string };
    if (!opts.allowWebSocket) {
      verdict = { decision: "block", reason: "websocket-disabled" };
    } else if (opts.mode === "adapter") {
      verdict = { decision: "allow", reason: "adapter-websocket-origin" };
    } else {
      const mapped = socketHttpOrigin(url);
      verdict = mapped && allowed.has(mapped)
        ? { decision: "allow", reason: "websocket-origin" }
        : { decision: "block", reason: "outside-origin" };
    }
    if (verdict.decision === "allow" && stats.allowed >= maxRequests) {
      verdict = { decision: "block", reason: "request-cap" };
    }
    if (verdict.decision === "allow") {
      stats.allowed += 1;
      pushEvidence(evidence, {
        url,
        method: "CONNECT",
        resourceType: "websocket",
        decision: "allow",
        reason: verdict.reason,
      }, opts);
      await ws.connectToServer();
    } else {
      stats.blocked += 1;
      pushEvidence(evidence, {
        url,
        method: "CONNECT",
        resourceType: "websocket",
        decision: "block",
        reason: verdict.reason,
      }, opts);
      await ws.close();
    }
  };

  if (typeof target.routeWebSocket === "function") {
    try {
      await target.routeWebSocket("**/*", wsHandler);
    } catch {
      /* route-level socket classification still applies */
    }
  }
  return {
    stats,
    evidence,
    cleanup: async () => {
      try {
        await target.unroute?.("**/*");
      } catch {
        /* best effort */
      }
    },
  };
}

/** Check a navigation URL before goto, sharing the exact-origin rule. */
export function checkNavigation(raw: string, hosts: readonly string[], origins?: readonly string[]): void {
  assertAllowedUrl(raw, resolveAllowed({ hosts, origins }));
}

export async function withDeadline<T>(task: Promise<T>, deadlineMs: number, label: string): Promise<T> {
  if (!(deadlineMs > 0)) return task;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded deadline of ${deadlineMs}ms`)), deadlineMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
