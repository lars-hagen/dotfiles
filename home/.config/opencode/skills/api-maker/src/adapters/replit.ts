import { expiredLoginError } from "../browser/runtime.ts";
import { ApiMakerError } from "../core/error.ts";
import type { Json } from "../types.ts";
import { asJson, intArg, pageFor, sleep, textArg } from "./helpers.ts";
import { defineAdapter } from "./define.ts";

const REPLIT_ORIGIN = "https://replit.com";
const NAVIGATION_TIMEOUT_MS = 20_000;
const MAX_SOCKET_OBSERVATIONS = 50;
const MAX_REQUEST_GROUPS = 500;
const MAX_RESOURCE_GROUPS = 100;

interface SocketObservation {
  url: string;
  openedAtMs: number;
  closedAtMs: number | null;
  sentFrames: number;
  receivedFrames: number;
  sentBytes: number;
  receivedBytes: number;
}

interface RequestObservation {
  method: string;
  type: string;
  url: string;
  count: number;
  statuses: Set<number>;
}

interface GraphqlOperationObservation {
  operationName: string;
  variableKeys: string[];
  count: number;
}

export function parseGraphqlOperations(body: string | null): Array<{ operationName: string; variableKeys: string[] }> {
  if (!body || Buffer.byteLength(body) > 1_000_000) return [];
  try {
    const parsed: unknown = JSON.parse(body);
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    return entries.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const request = entry as { operationName?: unknown; variables?: unknown };
      if (typeof request.operationName !== "string" || request.operationName.length === 0) return [];
      const variableKeys = request.variables && typeof request.variables === "object" && !Array.isArray(request.variables)
        ? Object.keys(request.variables).sort().slice(0, 50)
        : [];
      return [{ operationName: request.operationName.slice(0, 100), variableKeys }];
    });
  } catch {
    return [];
  }
}

export function sanitizeReplitUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.hostname !== "replit.com" && !url.hostname.endsWith(".replit.com")) {
      return `${url.origin}/<redacted>`;
    }
    const pathname = url.pathname
      .replace(/\/wsv2\/[^/]+(?:\/.*)?$/, "/wsv2/<token>")
      .replace(/^\/cdn-cgi\/challenge-platform\/.+$/, "/cdn-cgi/challenge-platform/<redacted>");
    return `${url.protocol}//${url.host}${pathname}`;
  } catch {
    return "invalid-url";
  }
}

function sanitizeText(text: string, maximumLength: number): string {
  return text
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>()[\]{}]+/gi, (url) => sanitizeReplitUrl(url))
    .slice(0, maximumLength);
}

function frameBytes(payload: string | Buffer): number {
  return typeof payload === "string" ? Buffer.byteLength(payload) : payload.byteLength;
}

function destinationFor(path: string): URL {
  const destination = new URL(path, REPLIT_ORIGIN);
  if (!path.startsWith("/") || destination.origin !== REPLIT_ORIGIN) {
    throw new ApiMakerError("InputError", "path must be an absolute replit.com path beginning with /", 64);
  }
  return destination;
}

async function observe(args: Record<string, unknown>, context: Parameters<typeof pageFor>[0]): Promise<Json> {
  const page = pageFor(context);
  const path = textArg(args, "path", 1_000);
  const seconds = intArg(args, "seconds", 5, 30, 20);
  const destination = destinationFor(path);
  const started = Date.now();
  const sockets: SocketObservation[] = [];
  const requests = new Map<string, RequestObservation>();
  const resourceCounts = new Map<string, number>();
  const graphqlOperations = new Map<string, GraphqlOperationObservation>();
  const failures: Array<{ type: string; url: string; error: string | null }> = [];
  const pageErrors: string[] = [];
  const consoleCounts: Record<string, number> = {};
  let droppedSockets = 0;
  let droppedRequestGroups = 0;
  let droppedResourceGroups = 0;

  page.on("websocket", (socket) => {
    if (sockets.length >= MAX_SOCKET_OBSERVATIONS) {
      droppedSockets += 1;
      return;
    }
    const observation: SocketObservation = {
      url: sanitizeReplitUrl(socket.url()),
      openedAtMs: Date.now() - started,
      closedAtMs: null,
      sentFrames: 0,
      receivedFrames: 0,
      sentBytes: 0,
      receivedBytes: 0,
    };
    sockets.push(observation);
    socket.on("framesent", ({ payload }) => {
      observation.sentFrames += 1;
      observation.sentBytes += frameBytes(payload);
    });
    socket.on("framereceived", ({ payload }) => {
      observation.receivedFrames += 1;
      observation.receivedBytes += frameBytes(payload);
    });
    socket.on("close", () => {
      observation.closedAtMs = Date.now() - started;
    });
  });

  page.on("request", (request) => {
    let origin = "invalid-origin";
    try {
      origin = new URL(request.url()).origin;
    } catch {
      // Keep the bounded invalid-origin bucket.
    }
    const resourceKey = `${request.resourceType()} ${origin}`;
    const resourceCount = resourceCounts.get(resourceKey);
    if (resourceCount !== undefined) resourceCounts.set(resourceKey, resourceCount + 1);
    else if (resourceCounts.size < MAX_RESOURCE_GROUPS) resourceCounts.set(resourceKey, 1);
    else droppedResourceGroups += 1;
    if (!["document", "xhr", "fetch", "eventsource"].includes(request.resourceType())) return;
    const url = sanitizeReplitUrl(request.url());
    if (request.method() === "POST" && url === "https://replit.com/graphql") {
      for (const operation of parseGraphqlOperations(request.postData())) {
        const key = `${operation.operationName}\0${operation.variableKeys.join("\0")}`;
        const existing = graphqlOperations.get(key);
        if (existing) existing.count += 1;
        else if (graphqlOperations.size < 100) graphqlOperations.set(key, { ...operation, count: 1 });
      }
    }
    const key = `${request.method()} ${request.resourceType()} ${url}`;
    const existing = requests.get(key);
    if (existing) existing.count += 1;
    else if (requests.size < MAX_REQUEST_GROUPS) requests.set(key, {
      method: request.method(),
      type: request.resourceType(),
      url,
      count: 1,
      statuses: new Set<number>(),
    });
    else droppedRequestGroups += 1;
  });

  page.on("requestfailed", (request) => {
    if (failures.length >= 50) return;
    failures.push({
      type: request.resourceType(),
      url: sanitizeReplitUrl(request.url()),
      error: request.failure()?.errorText.slice(0, 200) ?? null,
    });
  });

  page.on("pageerror", (error) => {
    if (pageErrors.length < 20) pageErrors.push(sanitizeText(`${error.name}: ${error.message}`, 500));
  });

  page.on("console", (message) => {
    consoleCounts[message.type()] = (consoleCounts[message.type()] ?? 0) + 1;
  });

  page.on("response", (response) => {
    const request = response.request();
    if (!["document", "xhr", "fetch", "eventsource"].includes(request.resourceType())) return;
    const key = `${request.method()} ${request.resourceType()} ${sanitizeReplitUrl(request.url())}`;
    requests.get(key)?.statuses.add(response.status());
  });

  context.emit("replit.observe.start", { path: destination.pathname, seconds });
  const response = await page.goto(destination.toString(), {
    waitUntil: "domcontentloaded",
    timeout: NAVIGATION_TIMEOUT_MS,
  });
  if (!response) throw new Error("Replit contract changed: navigation produced no response");
  if (response.status() === 401 || response.status() === 403) {
    throw expiredLoginError(`Replit returned HTTP ${response.status()}`);
  }
  if (response.status() !== 200) {
    const error = new Error(`Replit contract changed: HTTP ${response.status()}`);
    error.name = "ReplitContractError";
    throw error;
  }
  if (/\/(?:login|signup)(?:\/|$)/.test(new URL(page.url()).pathname)) {
    throw expiredLoginError("Replit redirected to an authentication wall");
  }

  await sleep(seconds * 1_000, context.signal);

  const pageState = await page.evaluate(() => ({
    visibility: document.visibilityState,
    hasFocus: document.hasFocus(),
    readyState: document.readyState,
    dialogCount: document.querySelectorAll('[role="dialog"]').length,
    scriptCount: document.scripts.length,
    bodyText: (document.body?.innerText ?? "").trim().slice(0, 200),
    buttons: Array.from(document.querySelectorAll("button"))
      .filter((button) => {
        const box = button.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
      })
      .slice(0, 100)
      .map((button) => ({
        label: (button.getAttribute("aria-label") || button.textContent || "").trim().slice(0, 100),
        dataCy: (button.getAttribute("data-cy") || "").slice(0, 100),
        disabled: (button as HTMLButtonElement).disabled,
      })),
  }));
  const socketSummary = sockets
    .map((socket) => ({ ...socket }))
    .sort((left, right) => left.url.localeCompare(right.url) || left.openedAtMs - right.openedAtMs);
  const requestSummary = [...requests.values()]
    .map((request) => ({
      method: request.method,
      type: request.type,
      url: request.url,
      count: request.count,
      statuses: [...request.statuses].sort((left, right) => left - right),
    }))
    .sort((left, right) => right.count - left.count || left.url.localeCompare(right.url))
    .slice(0, 100);

  context.emit("replit.observe.complete", {
    durationMs: Date.now() - started,
    websocketCount: socketSummary.length,
  });
  return asJson({
    url: sanitizeReplitUrl(page.url()),
    title: (await page.title()).slice(0, 500),
    durationMs: Date.now() - started,
    page: pageState,
    websocketCount: socketSummary.length,
    sockets: socketSummary,
    requests: requestSummary,
    graphqlOperations: [...graphqlOperations.values()]
      .sort((left, right) => right.count - left.count || left.operationName.localeCompare(right.operationName)),
    diagnostics: {
      resources: [...resourceCounts.entries()]
        .map(([key, count]) => ({ key, count }))
        .sort((left, right) => right.count - left.count || left.key.localeCompare(right.key)),
      failures,
      pageErrors,
      consoleCounts,
      droppedSockets,
      droppedRequestGroups,
      droppedResourceGroups,
    },
  });
}

async function wake(args: Record<string, unknown>, context: Parameters<typeof pageFor>[0]): Promise<Json> {
  const page = pageFor(context);
  const path = textArg(args, "path", 1_000);
  const destination = destinationFor(path);
  const started = Date.now();
  const response = await page.goto(destination.toString(), {
    waitUntil: "domcontentloaded",
    timeout: NAVIGATION_TIMEOUT_MS,
  });
  if (!response) throw new Error("Replit contract changed: navigation produced no response");
  if (response.status() === 401 || response.status() === 403) {
    throw expiredLoginError(`Replit returned HTTP ${response.status()}`);
  }
  await sleep(10_000, context.signal);
  const title = await page.title();
  if (/just a moment|attention required|security verification/i.test(title)) {
    throw expiredLoginError("Replit returned a browser verification challenge");
  }

  const terminals = page.locator("textarea.xterm-helper-textarea");
  if (await terminals.count() === 0) {
    await page.getByText("Shell", { exact: true }).last().click({ force: true, timeout: 15_000 });
  }
  const terminalIndex = await page.evaluate(() => {
    const terminals = Array.from(document.querySelectorAll<HTMLTextAreaElement>("textarea.xterm-helper-textarea"));
    let selected = -1;
    let largestArea = -1;
    terminals.forEach((terminal, index) => {
      const box = terminal.closest(".xterm")?.getBoundingClientRect();
      const area = box && box.width > 0 && box.height > 0 ? box.width * box.height : 0;
      if (area > largestArea) {
        selected = index;
        largestArea = area;
      }
    });
    return selected;
  });
  if (terminalIndex < 0) throw new Error("Replit Shell terminal was not found");
  const terminal = terminals.nth(terminalIndex);
  await terminal.waitFor({ state: "attached", timeout: 10_000 });
  await terminal.click({ force: true });
  await sleep(2_000, context.signal);
  await page.keyboard.type("cd /home/runner/workspace/verification-test && (pgrep -f '[o]ps/start-services.sh' >/dev/null || nohup bun run start >/tmp/replit-s3-services.log 2>&1 </dev/null &)");
  await terminal.press("Enter");

  let status: number | null = null;
  let healthy = false;
  for (let attempt = 0; attempt < 15; attempt += 1) {
    await sleep(2_000, context.signal);
    try {
      const health = await fetch("https://s3.vctx.io/healthz", { signal: AbortSignal.timeout(5_000) });
      status = health.status;
      healthy = health.status === 200 && await health.text() === '{"status":"ok"}';
      if (healthy) break;
    } catch {
      status = null;
    }
  }
  context.emit("replit.wake.complete", { healthy, status, durationMs: Date.now() - started });
  return asJson({ healthy, status, durationMs: Date.now() - started, url: sanitizeReplitUrl(page.url()) });
}

export const replitAdapter = defineAdapter({
  id: "replit-web",
  version: 1,
  description: "Replit page and connection observation through a bounded authenticated headless browser",
  hosts: [
    "replit.com",
    "cdn.replit.com",
    "loopman.kira.platform.replit.com",
    "chateau.kira.platform.replit.com",
    "taskman.kira.platform.replit.com",
    "eval.kira.platform.replit.com",
  ],
  capabilities: ["account-session", "connection-observation", "websocket-observation"],
  auth: {
    loginUrl: "https://replit.com/~",
    domains: ["replit.com"],
    browserOrigins: [
      "https://replit.com",
      "https://cdn.replit.com",
      "https://loopman.kira.platform.replit.com",
      "https://chateau.kira.platform.replit.com",
      "https://taskman.kira.platform.replit.com",
      "https://eval.kira.platform.replit.com",
    ],
  },
  actions: {
    observe: {
      description: "Observe one Replit page and summarize bounded HTTP and WebSocket activity",
      risk: "read",
      browser: "required",
      allowWebSocket: true,
      maxRequests: 500,
      args: {
        path: {
          type: "string",
          description: "Absolute replit.com page path beginning with /",
          required: true,
          valueHint: "PATH",
        },
        seconds: {
          type: "string",
          description: "Observation duration between 5 and 30 seconds",
          default: "20",
          valueHint: "SECONDS",
        },
      },
      examples: ["observe --path '/@user/project' --seconds 20"],
      run: observe,
    },
    wake: {
      description: "Open a Replit workspace and start its supervised S3 services through the Shell",
      risk: "write",
      browser: "required",
      allowWebSocket: true,
      maxRequests: 500,
      args: {
        path: {
          type: "string",
          description: "Absolute replit.com workspace path beginning with /",
          required: true,
          valueHint: "PATH",
        },
      },
      examples: ["wake --path '/@user/project'"],
      run: wake,
    },
  },
});
