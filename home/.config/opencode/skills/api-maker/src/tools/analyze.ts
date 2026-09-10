export const JS_ANALYSIS_VERSION = 1 as const;
export const MAX_JS_BYTES_DEFAULT = 5_000_000;

const CAPS = {
  urls: 500,
  webSockets: 200,
  apiPaths: 500,
  routes: 500,
  sourceMaps: 100,
  endpoints: 1000,
  keywordHits: 200,
  hitChars: 300,
  textChars: 2_000_000,
} as const;

const PATTERNS = {
  absoluteUrls: /https?:\/\/[^\s'"`<>\\)\]]+/g,
  webSockets: /wss?:\/\/[^\s'"`<>\\)\]]+/g,
  apiPaths: /(?<![A-Za-z0-9_])\/(?:api|v\d+|graphql|rpc|oauth|auth|admin|internal)\/[A-Za-z0-9_./?&=%:{}$-]*/g,
  sourceMaps: /[A-Za-z0-9_./-]+\.map(?:\?[^\s'"`]*)?/g,
  sourceMapComment: /sourceMappingURL\s*=\s*([^\s*'"]+)/g,
  routes: /["'`](\/[A-Za-z0-9_.\-~/{}$:.-]*(?:\?[A-Za-z0-9_.\-~/%&=:{}$]*)?)["'`]/g,
} as const;

const HINTS: ReadonlyArray<{ term: string; category: "auth" | "header" | "storage" | "transport"; re: RegExp }> = [
  { term: "authorization", category: "auth", re: /authorization/i },
  { term: "bearer", category: "auth", re: /bearer/i },
  { term: "api-key", category: "auth", re: /api[_-]?key/i },
  { term: "access-token", category: "auth", re: /access[_-]?token/i },
  { term: "refresh-token", category: "auth", re: /refresh[_-]?token/i },
  { term: "csrf", category: "auth", re: /csrf/i },
  { term: "jwt", category: "auth", re: /eyJ[A-Za-z0-9_-]{8,}\./ },
  { term: "oauth", category: "auth", re: /oauth/i },
  { term: "signature", category: "auth", re: /signature/i },
  { term: "content-type", category: "header", re: /content-type/i },
  { term: "set-cookie", category: "header", re: /set-cookie/i },
  { term: "x-api-header", category: "header", re: /x-api-/i },
  { term: "x-auth-header", category: "header", re: /x-auth/i },
  { term: "localstorage", category: "storage", re: /localStorage/i },
  { term: "sessionstorage", category: "storage", re: /sessionStorage/i },
  { term: "indexeddb", category: "storage", re: /indexedDB/i },
  { term: "document.cookie", category: "storage", re: /document\.cookie/i },
  { term: "fetch", category: "transport", re: /\bfetch\s*\(/ },
  { term: "xmlhttprequest", category: "transport", re: /XMLHttpRequest/i },
  { term: "websocket", category: "transport", re: /websocket/i },
  { term: "graphql", category: "transport", re: /graphql/i },
  { term: "persisted-query", category: "transport", re: /persistedquery/i },
];

export interface JsKeywordHit {
  line: number;
  text: string;
}

export interface JsSignals {
  format: "minified" | "readable";
  module: boolean;
  hasSourceMapComment: boolean;
  usesFetch: boolean;
  usesXhr: boolean;
  usesWebSocket: boolean;
  usesGraphQL: boolean;
  hasJwtShape: boolean;
}

export interface JsAnalysis {
  schemaVersion: typeof JS_ANALYSIS_VERSION;
  sourceUrl: string | null;
  absoluteUrls: string[];
  webSockets: string[];
  apiPaths: string[];
  routeStrings: string[];
  sourceMaps: string[];
  endpoints: string[];
  authHints: string[];
  headerHints: string[];
  storageHints: string[];
  transportHints: string[];
  keywordHits: JsKeywordHit[];
  signals: JsSignals;
  counts: { lines: number; chars: number };
  truncated: boolean;
}

function collect(re: RegExp, text: string, cap: number, maxChars = 2000): string[] {
  const out = new Set<string>();
  re.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null && out.size < cap) {
    const value = (match[1] ?? match[0]).trim();
    if (!value) continue;
    out.add(value.length > maxChars ? value.slice(0, maxChars) : value);
    if (match[0].length === 0) re.lastIndex += 1;
  }
  return [...out].sort();
}

function keywordHits(text: string): JsKeywordHit[] {
  const hitRes = HINTS.map((h) => h.re);
  const out: JsKeywordHit[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length && out.length < CAPS.keywordHits; i += 1) {
    const line = lines[i] ?? "";
    if (!hitRes.some((re) => (re.lastIndex = 0, re.test(line)))) continue;
    const trimmed = line.trim();
    out.push({ line: i + 1, text: trimmed.length > CAPS.hitChars ? trimmed.slice(0, CAPS.hitChars) : trimmed });
  }
  return out;
}

function hintsFor(text: string, category: (typeof HINTS)[number]["category"]): string[] {
  return HINTS.filter((h) => h.category === category && (h.re.lastIndex = 0, h.re.test(text)))
    .map((h) => h.term)
    .sort();
}

function signalsFor(text: string, lines: string[]): JsSignals {
  const maxLine = lines.reduce((max, line) => Math.max(max, line.length), 0);
  const avg = lines.length > 0 ? text.length / lines.length : 0;
  const minified = text.length > 10_000 && (maxLine > 5000 || avg > 500 || lines.length < 5);
  PATTERNS.sourceMapComment.lastIndex = 0;
  return {
    format: minified ? "minified" : "readable",
    module: /(^\s*|\n\s*)(import\s+[^;]+from\s*["']|export\s+(default|const|function|class|\{))/m.test(text),
    hasSourceMapComment: PATTERNS.sourceMapComment.test(text),
    usesFetch: /\bfetch\s*\(/.test(text),
    usesXhr: /XMLHttpRequest/.test(text),
    usesWebSocket: /wss?:\/\//.test(text) || /websocket/i.test(text),
    usesGraphQL: /graphql|persistedquery/i.test(text),
    hasJwtShape: /eyJ[A-Za-z0-9_-]{8,}\./.test(text),
  };
}

/** Pure bounded analysis of one JavaScript bundle. No I/O, no subprocesses. */
export function analyzeJavaScript(text: string, sourceUrl?: string): JsAnalysis {
  const input = typeof text === "string" ? text : String(text ?? "");
  const truncated = input.length > CAPS.textChars;
  const bounded = truncated ? input.slice(0, CAPS.textChars) : input;
  const lines = bounded.split("\n");
  const absoluteUrls = collect(PATTERNS.absoluteUrls, bounded, CAPS.urls);
  const webSockets = collect(PATTERNS.webSockets, bounded, CAPS.webSockets);
  const apiPaths = collect(PATTERNS.apiPaths, bounded, CAPS.apiPaths, 500);
  const routeStrings = collect(PATTERNS.routes, bounded, CAPS.routes, 500);
  const fromComment = collect(PATTERNS.sourceMapComment, bounded, CAPS.sourceMaps);
  const fromText = collect(PATTERNS.sourceMaps, bounded, CAPS.sourceMaps);
  const sourceMaps = [...new Set([...fromComment, ...fromText])].sort().slice(0, CAPS.sourceMaps);
  const endpoints = [...new Set([...absoluteUrls, ...webSockets, ...apiPaths])].sort().slice(0, CAPS.endpoints);
  return {
    schemaVersion: JS_ANALYSIS_VERSION,
    sourceUrl: sourceUrl ?? null,
    absoluteUrls,
    webSockets,
    apiPaths,
    routeStrings,
    sourceMaps,
    endpoints,
    authHints: hintsFor(bounded, "auth"),
    headerHints: hintsFor(bounded, "header"),
    storageHints: hintsFor(bounded, "storage"),
    transportHints: hintsFor(bounded, "transport"),
    keywordHits: keywordHits(bounded),
    signals: signalsFor(bounded, lines),
    counts: { lines: lines.length, chars: bounded.length },
    truncated,
  };
}

/** Read one bundle file with a max-size guard, then analyze it. */
export async function analyzeJavaScriptFile(
  file: string,
  sourceUrl?: string,
  maxBytes = MAX_JS_BYTES_DEFAULT,
): Promise<JsAnalysis> {
  if (!file) throw new Error("file is required");
  const { stat, readFile } = await import("node:fs/promises");
  const size = (await stat(file)).size;
  if (size > maxBytes) throw new Error(`javascript file exceeds ${maxBytes} bytes: ${file}`);
  const text = await readFile(file, "utf-8");
  if (Buffer.byteLength(text) > maxBytes) throw new Error(`javascript file exceeds ${maxBytes} bytes: ${file}`);
  return analyzeJavaScript(text, sourceUrl ?? file);
}
