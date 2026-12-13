import { ApiMakerError } from "./error.ts";

export const SCHEMA_VERSION = 3;
export const TOTAL_BUDGET = 400;
export const ACTOR_BUDGETS: Record<string, number> = { primary: 200, worker: 200 };
export const PER_ORIGIN_BUDGET = 400;
export const MATRIX_AREAS = [
  "surface",
  "authentication",
  "access-boundaries",
  "inputs",
  "browser-trust",
  "information-exposure",
  "routing",
  "asynchronous-transports",
  "operations",
  "abuse-controls",
] as const;
export const FINAL_MATRIX_STATES = new Set(["checked", "finding", "not-applicable", "blocked"]);
export const MANAGED_EXECUTABLES = new Set([
  "curl",
  "ffuf",
  "httpx",
  "katana",
  "nmap",
  "nuclei",
  "subfinder",
]);
export const EXTERNAL_CURL_ORIGINS = new Set(["https://web.archive.org:443"]);
export const VERSION_ARGUMENTS: Record<string, string[]> = {
  bun: ["--version"],
  curl: ["--version"],
  httpx: ["-version"],
  katana: ["-version"],
  nuclei: ["-version"],
  ffuf: ["-V"],
  nmap: ["--version"],
  subfinder: ["-version"],
};

export const HANDOFF_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  required: [
    "schemaVersion", "candidateId", "origin", "scopeBasis", "authMode",
    "budget", "workerSession", "workerProfile", "authStateSnapshot",
    "expectedEvidence", "stopConditions",
  ],
  properties: {
    schemaVersion: { const: SCHEMA_VERSION },
    candidateId: { type: "string" },
    origin: { type: "string" },
    scopeBasis: { type: "string" },
    authMode: { type: "string" },
    requestContract: { type: ["string", "null"] },
    baseline: { type: ["string", "null"] },
    discoveryEvidence: { type: ["string", "null"] },
    allowedMethods: { type: "array", items: { type: "string" } },
    budget: {
      type: "object",
      required: ["actor", "maxRequests", "deadlineAt"],
    },
    workerSession: { type: "string" },
    workerProfile: { type: "string" },
    authStateSnapshot: { type: ["string", "null"] },
    expectedEvidence: { type: "array", items: { type: "string" } },
    stopConditions: { type: "array", items: { type: "string" } },
  },
};

export const RESULT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  required: [
    "schemaVersion", "candidateId", "status", "disposition",
    "requestsUsed", "matrix", "confirmedContracts", "blockers",
    "evidencePaths",
  ],
  properties: {
    schemaVersion: { const: SCHEMA_VERSION },
    candidateId: { type: "string" },
    status: { enum: ["in-progress", "complete"] },
    disposition: { enum: ["pending", "confirmed", "rejected", "blocked"] },
    requestsUsed: { type: "integer", minimum: 0 },
    matrix: {
      type: "object",
      required: [...MATRIX_AREAS],
      properties: Object.fromEntries(
        MATRIX_AREAS.map((area) => [area, { enum: ["pending", ...[...FINAL_MATRIX_STATES].sort()] }]),
      ),
    },
    confirmedContracts: { type: "array" },
    blockers: { type: "array" },
    evidencePaths: { type: "array", items: { type: "string" } },
  },
};

export function normalizeOrigin(value: string): string {
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ApiMakerError(`invalid URL: ${JSON.stringify(value)}`);
  }
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  if ((scheme !== "http" && scheme !== "https") || !parsed.host || !parsed.hostname) {
    throw new ApiMakerError("origin must be an absolute HTTP or HTTPS URL");
  }
  const rawAuthority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(trimmed)?.[1] ?? "";
  if (!rawAuthority || !parsed.hostname) {
    throw new ApiMakerError("origin must be an absolute HTTP or HTTPS URL");
  }
  if (parsed.username || parsed.password) {
    throw new ApiMakerError("credentials are not allowed in an origin");
  }
  let host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (!host) {
    throw new ApiMakerError("origin hostname is empty");
  }
  let port: number;
  if (parsed.port) {
    port = Number(parsed.port);
    if (!Number.isInteger(port)) {
      throw new ApiMakerError(`invalid URL: ${JSON.stringify(value)}`);
    }
  } else {
    port = scheme === "https" ? 443 : 80;
  }
  if (!(port >= 1 && port <= 65535)) {
    throw new ApiMakerError("origin port must be between 1 and 65535");
  }
  const authority = host.includes(":") ? `[${host}]` : host;
  return `${scheme}://${authority}:${port}`;
}

export function normalizeScopeRootDomain(value: string | null | undefined): string | null {
  if (value === null || value === undefined || !value.trim()) {
    return null;
  }
  let candidate = value.trim().toLowerCase().replace(/\.+$/, "");
  if (/[:/@[\]]/.test(candidate)) {
    throw new ApiMakerError("scope root domain must be a bare DNS name");
  }
  if (/[^\x00-\x7F]/.test(candidate)) {
    try {
      candidate = new URL(`http://${candidate}/`).hostname.replace(/\.+$/, "");
    } catch {
      throw new ApiMakerError("scope root domain is invalid");
    }
  }
  if (candidate.length > 253 || !candidate.includes(".")) {
    throw new ApiMakerError("scope root domain must be a valid dotted DNS name");
  }
  const labels = candidate.split(".");
  if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new ApiMakerError("scope root domain contains an invalid DNS label");
  }
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(candidate)) {
    throw new ApiMakerError("scope root domain must not be an IP address");
  }
  return candidate;
}

export interface OriginDetails {
  origin: string;
  scheme: string;
  host: string;
  port: number;
  authority: string;
  archiveAuthority: string;
  scopeRegex: string;
  profileSlug: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function originDetails(value: string): OriginDetails {
  const origin = normalizeOrigin(value);
  const parsed = new URL(origin);
  let host = parsed.hostname;
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  const defaultPort = parsed.protocol === "https:" ? 443 : 80;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  const authorityHost = host.includes(":") ? `[${host}]` : host;
  const scopeBase =
    port === defaultPort
      ? escapeRegExp(`${parsed.protocol.replace(/:$/, "")}://${authorityHost}`) + `(?::${port})?`
      : escapeRegExp(origin);
  const slug = `${parsed.protocol.replace(/:$/, "")}-${host}-${port}`
    .replace(/[^a-zA-Z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return {
    origin,
    scheme: parsed.protocol.replace(/:$/, ""),
    host,
    port,
    authority: `${authorityHost}:${port}`,
    archiveAuthority: port === defaultPort ? authorityHost : `${authorityHost}:${port}`,
    scopeRegex: `^${scopeBase}(?:/|$)`,
    profileSlug: slug,
  };
}
