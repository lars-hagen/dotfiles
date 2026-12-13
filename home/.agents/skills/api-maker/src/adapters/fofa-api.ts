import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ApiMakerError } from "../core/error.ts";
import type { AdapterDefinition, Json } from "../types.ts";
import { asJson, textArg } from "./helpers.ts";

export const FOFA_API_ORIGIN = "https://fofa.info";
export const FOFA_API_DEFAULT_FIELDS = ["host", "ip", "port"];
export const FOFA_API_MAX_BODY = 20_000_000;
export const FOFA_API_MAX_SIZE = 10_000;
export const FOFA_API_MAX_PAGES = 100;
export const FOFA_API_MAX_PAGE = 1_000_000;
export const FOFA_API_TIMEOUT_MS = 30_000;
export const FOFA_API_QUERY_MAX_BYTES = 4000;

const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ACCOUNT_FIELDS = new Set([
  "account_type", "api_data", "api_query", "coin", "credits", "fcoin", "fofa_point",
  "isvip", "level", "plan", "remain_api_data", "remain_api_query",
  "remain_free_point", "vip_expire", "vip_level",
]);

function fail(name: string, message: string): never {
  const error = new ApiMakerError(`${name}: ${message}`);
  error.name = name;
  throw error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveEnvPath(): string {
  const override = process.env["API_MAKER_ENV"]?.trim();
  const raw =
    override && override.length > 0
      ? override
      : path.join(os.homedir(), "repos/free-models-api/research/community-models/.env");
  if (raw === "~") return os.homedir();
  if (raw.startsWith(`~${path.sep}`)) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

export function loadEnvFile(filePath: string): void {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf-8");
  } catch {
    return;
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const separator = trimmed.indexOf("=");
    const name = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === "'" || value[0] === '"')) {
      value = value.slice(1, -1);
    }
    if (ENV_NAME_RE.test(name) && process.env[name] === undefined) {
      process.env[name] = value;
    }
  }
}

export function readApiKey(): string {
  const envPath = resolveEnvPath();
  loadEnvFile(envPath);
  const value = (process.env["FOFA_API_KEY"] ?? "").trim();
  if (!value) {
    fail("MissingCredentialError", `FOFA_API_KEY is missing from ${envPath} and the process environment`);
  }
  return value;
}

export function parseApiQuery(raw: unknown): string {
  const value = String(raw ?? "").trim();
  if (!value) fail("InputError", "query is required");
  if (Buffer.byteLength(value, "utf8") > FOFA_API_QUERY_MAX_BYTES) {
    fail("InputError", `query exceeds ${FOFA_API_QUERY_MAX_BYTES} UTF-8 bytes`);
  }
  return value;
}

export function parseBoundedInt(raw: unknown, name: string, low: number, high: number): number {
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(value) || value < low || value > high) {
    fail("InputError", `${name} must be an integer between ${low} and ${high}`);
  }
  return value;
}

export function parseFieldsInput(raw: unknown): string[] {
  const fields =
    raw === undefined || raw === null || String(raw).trim() === ""
      ? [...FOFA_API_DEFAULT_FIELDS]
      : String(raw)
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
  if (fields.length === 0 || fields.length > 50) {
    fail("InputError", "fields must contain between 1 and 50 names");
  }
  if (fields.some((item) => !FIELD_RE.test(item))) {
    fail("InputError", "fields contains an invalid name");
  }
  return fields;
}

export function encodeApiQuery(query: string): string {
  return Buffer.from(query, "utf-8").toString("base64");
}

export function sanitizeAccount(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (ACCOUNT_FIELDS.has(key.toLowerCase()) && (value === null || ["string", "number", "boolean"].includes(typeof value))) {
      out[key] = value;
    }
  }
  return out;
}

export type FofaApiFailureKind = "insufficient-balance" | "upstream";

export interface FofaApiFailure {
  kind: FofaApiFailureKind;
  message: string;
  code: number | null;
}

export function classifyApiFailure(payload: Record<string, unknown>): FofaApiFailure | null {
  if (!payload["error"]) return null;
  const message = String(payload["errmsg"] ?? payload["message"] ?? "FOFA API error");
  const bracket = message.match(/\[(\d+)\]/);
  const rawCode = bracket?.[1] ?? payload["code"] ?? null;
  const code = typeof rawCode === "number" && Number.isSafeInteger(rawCode)
    ? rawCode
    : typeof rawCode === "string" && /^\d{1,12}$/.test(rawCode)
      ? Number(rawCode)
      : null;
  const kind: FofaApiFailureKind =
    String(code ?? "") === "820031" || message.includes("余额不足") ? "insufficient-balance" : "upstream";
  return {
    kind,
    message: kind === "insufficient-balance" ? "FOFA API reported insufficient balance" : "FOFA API reported an upstream error",
    code,
  };
}

export interface FofaFetchOptions {
  fetchImpl?: typeof fetch;
  apiKey?: string;
  email?: string;
}

export async function fofaRequest(
  apiPath: string,
  params: Record<string, string | number>,
  opts: FofaFetchOptions = {},
): Promise<Record<string, unknown>> {
  const key = opts.apiKey ?? readApiKey();
  const email = opts.email ?? (process.env["FOFA_EMAIL"] ?? "").trim();
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) query.set(name, String(value));
  query.set("KEY", key);
  if (email && !query.has("email")) query.set("email", email);
  const url = `${FOFA_API_ORIGIN}${apiPath}?${query.toString()}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("FOFA request timed out")), FOFA_API_TIMEOUT_MS);
  let response: Response;
  try {
    const impl = opts.fetchImpl ?? fetch;
    response = await impl(url, {
      headers: { Accept: "application/json", "User-Agent": "api-maker-fofa/1" },
      signal: controller.signal,
    });
  } catch {
    if (controller.signal.aborted) fail("TimeoutError", "FOFA request timed out");
    fail("FetchError", "FOFA request failed");
  } finally {
    clearTimeout(timer);
  }
  const status = response.status;
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > FOFA_API_MAX_BODY) {
    fail("ResponseTooLargeError", `FOFA response exceeded ${FOFA_API_MAX_BODY} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail("SchemaError", "FOFA response was not JSON");
  }
  if (!isRecord(parsed)) fail("SchemaError", "FOFA response root was not an object");
  const payload = parsed as Record<string, unknown>;
  const failure = classifyApiFailure(payload);
  if (failure) {
    fail(
      failure.kind === "insufficient-balance" ? "InsufficientBalanceError" : "UpstreamAPIError",
      failure.message,
    );
  }
  if (status < 200 || status >= 300) fail("HTTPError", `FOFA returned HTTP ${status}`);
  return payload;
}

export interface FofaApiSearchResult {
  query: string;
  page: number;
  size: number;
  fields: string[];
  resultCount: number;
  mode: unknown;
  querySize: unknown;
  rows: Record<string, unknown>[];
}

export function normalizeSearchPayload(
  query: string,
  page: number,
  size: number,
  fields: string[],
  payload: unknown,
): FofaApiSearchResult {
  if (!isRecord(payload)) fail("SchemaError", "FOFA search response root was not an object");
  const body = payload as Record<string, unknown>;
  const rawRows = body["results"];
  if (!Array.isArray(rawRows)) fail("SchemaError", "FOFA search response omitted results array");
  const rows = (rawRows as unknown[]).map((raw, index) => {
    if (!Array.isArray(raw) || raw.length !== fields.length) {
      fail(
        "SchemaError",
        `FOFA result width did not match requested fields (row ${index}: expected ${fields.length}, got ${Array.isArray(raw) ? raw.length : "non-array"})`,
      );
    }
    const entry: Record<string, unknown> = {};
    for (const [offset, name] of fields.entries()) entry[name] = (raw as unknown[])[offset];
    return entry;
  });
  return {
    query,
    page,
    size,
    fields: [...fields],
    resultCount: rows.length,
    mode: body["mode"] ?? null,
    querySize: body["size"] ?? null,
    rows,
  };
}

export function rowIdentity(row: Record<string, unknown>): string {
  const host = typeof row["host"] === "string" && row["host"] ? row["host"] : null;
  if (host) return host;
  return `${String(row["ip"] ?? "")}:${String(row["port"] ?? "")}`;
}

export type FofaPagesStop = "requested_pages_complete" | "short_page";

export async function collectSearchPages(
  start: number,
  count: number,
  fetchPage: (page: number) => Promise<{ resultCount: number; rows: Record<string, unknown>[] }>,
): Promise<{ fetchedPages: number[]; rows: Record<string, unknown>[]; stopReason: FofaPagesStop }> {
  const rows: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  const fetchedPages: number[] = [];
  let stopReason: FofaPagesStop = "requested_pages_complete";
  for (let page = start; page < start + count; page += 1) {
    const result = await fetchPage(page);
    fetchedPages.push(page);
    for (const row of result.rows) {
      const identity = rowIdentity(row);
      if (!seen.has(identity)) {
        seen.add(identity);
        rows.push(row);
      }
    }
    if (result.resultCount <= 0) {
      stopReason = "short_page";
      break;
    }
  }
  return { fetchedPages, rows, stopReason };
}

async function runApiSearch(query: string, page: number, size: number, fields: string[]): Promise<FofaApiSearchResult> {
  const payload = await fofaRequest("/api/v1/search/all", {
    qbase64: encodeApiQuery(query),
    page,
    size,
    fields: fields.join(","),
  });
  return normalizeSearchPayload(query, page, size, fields, payload);
}

export const fofaApiAdapter: AdapterDefinition = {
  id: "fofa-api",
  version: 1,
  description: "FOFA asset search through its official API using credentials loaded from a local .env file",
  hosts: ["fofa.info"],
  capabilities: ["internet-search", "host-search", "asset-search", "account-info"],
  actions: {
    env: {
      description: "Report the env file path and credential names required by the FOFA official API.",
      risk: "read",
      browser: "none",
      args: {},
      examples: ["env"],
      run: async () => asJson({ path: resolveEnvPath(), required: ["FOFA_API_KEY"], optional: ["FOFA_EMAIL"] }),
    },
    account: {
      description: "Read FOFA account info through the official API with sanitized credentials.",
      risk: "read",
      browser: "none",
      args: {},
      examples: ["account"],
      run: async () => {
        const payload = await fofaRequest("/api/v1/info/my", {});
        return asJson({ account: sanitizeAccount(payload) });
      },
    },
    search: {
      description: "Search FOFA assets through the official API (single page).",
      risk: "read",
      browser: "none",
      args: {
        query: { type: "string", description: "Plain FOFA query text.", required: true, valueHint: "query" },
        page: { type: "string", description: "Result page; integer 1-1000000.", default: "1", valueHint: "page" },
        size: { type: "string", description: "Results per page; integer 1-10000.", default: "100", valueHint: "size" },
        fields: {
          type: "string",
          description: "Comma-separated field names; defaults to host,ip,port.",
          valueHint: "fields",
        },
      },
      examples: ["search --query 'app=\"Apache\"' --page 1 --size 100", "search --query 'port=\"443\"' --fields host,ip,port,title"],
      run: async (args) => {
        const query = textArg(args, "query", FOFA_API_QUERY_MAX_BYTES);
        const page = parseBoundedInt(args["page"] ?? 1, "page", 1, FOFA_API_MAX_PAGE);
        const size = parseBoundedInt(args["size"] ?? 100, "size", 1, FOFA_API_MAX_SIZE);
        const fields = parseFieldsInput(args["fields"]);
        return asJson(await runApiSearch(query, page, size, fields));
      },
    },
    "search-pages": {
      description: "Search FOFA assets across consecutive pages with dedupe and short-page stop.",
      risk: "read",
      browser: "none",
      args: {
        query: { type: "string", description: "Plain FOFA query text.", required: true, valueHint: "query" },
        "start-page": { type: "string", description: "First page; integer 1-1000000.", required: true, valueHint: "page" },
        "page-count": { type: "string", description: "Pages to fetch; integer 1-100.", required: true, valueHint: "count" },
        size: { type: "string", description: "Results per page; integer 1-10000.", default: "100", valueHint: "size" },
        fields: {
          type: "string",
          description: "Comma-separated field names; defaults to host,ip,port.",
          valueHint: "fields",
        },
      },
      examples: ["search-pages --query 'app=\"Apache\"' --start-page 1 --page-count 3 --size 100"],
      run: async (args) => {
        const query = textArg(args, "query", FOFA_API_QUERY_MAX_BYTES);
        const start = parseBoundedInt(args["start-page"] ?? args["startPage"], "start-page", 1, FOFA_API_MAX_PAGE);
        const count = parseBoundedInt(args["page-count"] ?? args["pageCount"], "page-count", 1, FOFA_API_MAX_PAGES);
        const size = parseBoundedInt(args["size"] ?? 100, "size", 1, FOFA_API_MAX_SIZE);
        const fields = parseFieldsInput(args["fields"]);
        const collected = await collectSearchPages(start, count, async (page) => runApiSearch(query, page, size, fields));
        return asJson({
          query,
          startPage: start,
          requestedPageCount: count,
          fetchedPages: collected.fetchedPages,
          size,
          fields,
          uniqueResultCount: collected.rows.length,
          stopReason: collected.stopReason,
          rows: collected.rows,
        });
      },
    },
  },
};

export type FofaApiAdapterPayload = Json;
