import type { AdapterAction, AdapterDefinition, Json } from "../types.ts";

const ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const ARG_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const HOST_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const RISKS = new Set(["read", "write", "destructive"]);
const ARG_TYPES = new Set(["string", "boolean", "positional"]);
const RESERVED_ARGS = new Set(["profile", "approve"]);

const store = new Map<string, AdapterDefinition>();

export function normalizeHost(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase().replace(/\s+/g, "").replace(/\.+$/, "");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function hostOk(host: string): boolean {
  return host.length > 0 && host.length <= 253 && HOST_RE.test(host) && !host.includes("..");
}

function normDomainLower(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
}

function domainCoveredByHosts(domain: string, hosts: string[]): boolean {
  const d = normDomainLower(domain);
  return hosts.some((h) => d === h || d.endsWith(`.${h}`));
}

function originHost(origin: string): string | null {
  try {
    const u = new URL(origin);
    if (
      (u.protocol !== "https:" && u.protocol !== "http:") ||
      u.username || u.password || u.pathname !== "/" || u.search || u.hash || origin !== u.origin
    ) return null;
    return u.hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function validateAdapter(def: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(def)) return ["adapter definition must be an object"];
  const d = def as Record<string, unknown>;

  if (typeof d.id !== "string" || !ID_RE.test(d.id)) {
    errors.push("id must be a portable unique id ([a-z0-9], dash, underscore; start alnum)");
  }
  if (typeof d.version !== "number" || !Number.isInteger(d.version) || (d.version as number) <= 0) {
    errors.push("version must be a positive integer");
  }
  if (typeof d.description !== "string" || !d.description.trim()) {
    errors.push("description must be a nonempty string");
  }

  let hosts: string[] = [];
  if (!Array.isArray(d.hosts) || d.hosts.length === 0) {
    errors.push("hosts must be a nonempty array");
  } else {
    for (const h of d.hosts) {
      const n = normalizeHost(h);
      if (typeof h !== "string" || h !== n || !hostOk(n)) {
        errors.push(`host must be an exact lowercase hostname without scheme, port, or path: ${JSON.stringify(h)}`);
      } else {
        hosts.push(n);
      }
    }
    if (new Set(hosts).size !== hosts.length) errors.push("hosts must be unique");
  }

  if (!Array.isArray(d.capabilities) || d.capabilities.length === 0) {
    errors.push("capabilities must be a nonempty array");
  } else {
    for (const c of d.capabilities) {
      if (typeof c !== "string" || !c.trim()) errors.push("capabilities must be nonempty strings");
    }
  }

  if (d.auth !== undefined) {
    if (!isRecord(d.auth)) {
      errors.push("auth must be an object");
    } else {
      const a = d.auth as Record<string, unknown>;
      let loginOrigin: string | null = null;
      if (typeof a.loginUrl !== "string" || !a.loginUrl) {
        errors.push("auth.loginUrl must be a nonempty URL");
      } else {
        try {
          const u = new URL(a.loginUrl as string);
          if (u.protocol !== "https:" && u.protocol !== "http:") errors.push("auth.loginUrl must be http(s)");
          else loginOrigin = u.origin;
        } catch {
          errors.push("auth.loginUrl must be a valid URL");
        }
      }
      if (!Array.isArray(a.domains) || a.domains.length === 0) {
        errors.push("auth.domains must be a nonempty array when auth is declared");
      } else {
        for (const dom of a.domains) {
          const n = typeof dom === "string" ? normDomainLower(dom) : "";
          if (!n || !hostOk(n)) {
            errors.push(`auth.domains must be exact hostnames: ${JSON.stringify(dom)}`);
          } else if (hosts.length > 0 && !domainCoveredByHosts(n, hosts)) {
            errors.push(`auth domain ${n} is not covered by hosts`);
          }
        }
      }
      if (a.browserOrigins !== undefined) {
        if (!Array.isArray(a.browserOrigins)) {
          errors.push("auth.browserOrigins must be an array of http(s) origins");
        } else {
          for (const o of a.browserOrigins) {
            const host = typeof o === "string" ? originHost(o) : null;
            if (!host) {
              errors.push(`auth.browserOrigins must be exact http(s) origins: ${JSON.stringify(o)}`);
            } else if (hosts.length > 0 && !domainCoveredByHosts(host, hosts)) {
              errors.push(`auth.browserOrigins host ${host} is not covered by hosts`);
            }
          }
          if (new Set(a.browserOrigins).size !== a.browserOrigins.length) {
            errors.push("auth.browserOrigins must be unique");
          }
        }
      }
      if (
        loginOrigin !== null &&
        (!Array.isArray(a.browserOrigins) || !a.browserOrigins.includes(loginOrigin))
      ) {
        errors.push(`auth.loginUrl origin ${loginOrigin} must appear exactly in auth.browserOrigins`);
      }
    }
  }

  let needsBrowserAuth = false;
  if (!isRecord(d.actions) || Object.keys(d.actions).length === 0) {
    errors.push("actions must be a nonempty record");
  } else {
    for (const [name, raw] of Object.entries(d.actions)) {
      if (!ID_RE.test(name)) errors.push(`action name must be portable: ${JSON.stringify(name)}`);
      if (!isRecord(raw)) {
        errors.push(`action ${name} must be an object`);
        continue;
      }
      const a = raw as Record<string, unknown> & Partial<AdapterAction>;
      if (typeof a.description !== "string" || !a.description.trim()) {
        errors.push(`action ${name} needs a nonempty description`);
      }
      if (typeof a.risk !== "string" || !RISKS.has(a.risk)) {
        errors.push(`action ${name} risk must be read, write, or destructive`);
      }
      if (a.browser !== "none" && a.browser !== "required") {
        errors.push(`action ${name} browser must be none or required`);
      }
      if (a.allowWebSocket !== undefined && typeof a.allowWebSocket !== "boolean") {
        errors.push(`action ${name} allowWebSocket must be boolean`);
      }
      if (a.allowEventStream !== undefined && typeof a.allowEventStream !== "boolean") {
        errors.push(`action ${name} allowEventStream must be boolean`);
      }
      if (
        a.maxRequests !== undefined &&
        (typeof a.maxRequests !== "number" || !Number.isInteger(a.maxRequests) || a.maxRequests < 1 || a.maxRequests > 1_000)
      ) {
        errors.push(`action ${name} maxRequests must be an integer between 1 and 1000`);
      }
      if (a.browser === "required") needsBrowserAuth = true;
      if (a.args !== undefined) {
        if (!isRecord(a.args)) {
          errors.push(`action ${name} args must be a record`);
        } else {
          const argNames = new Set(Object.keys(a.args));
          const aliases = new Set<string>();
          for (const [arg, spec] of Object.entries(a.args)) {
            if (!ARG_NAME_RE.test(arg) || RESERVED_ARGS.has(arg)) {
              errors.push(`action ${name} arg name is invalid or reserved: ${JSON.stringify(arg)}`);
            }
            if (!isRecord(spec)) {
              errors.push(`action ${name} arg ${arg} must be an object`);
              continue;
            }
            const s = spec as Record<string, unknown>;
            if (typeof s.type !== "string" || !ARG_TYPES.has(s.type)) {
              errors.push(`action ${name} arg ${arg} type must be string, boolean, or positional`);
            }
            if (typeof s.description !== "string" || !(s.description as string).trim()) {
              errors.push(`action ${name} arg ${arg} needs a nonempty description`);
            }
            if (s.required !== undefined && typeof s.required !== "boolean") {
              errors.push(`action ${name} arg ${arg} required must be boolean`);
            }
            if (s.valueHint !== undefined && (typeof s.valueHint !== "string" || !s.valueHint.trim())) {
              errors.push(`action ${name} arg ${arg} valueHint must be a nonempty string`);
            }
            if (s.default !== undefined) {
              const validDefault = s.type === "boolean" ? typeof s.default === "boolean" : typeof s.default === "string";
              if (!validDefault) errors.push(`action ${name} arg ${arg} default does not match its type`);
            }
            if (s.alias !== undefined) {
              if (
                typeof s.alias !== "string" || !ARG_NAME_RE.test(s.alias) || RESERVED_ARGS.has(s.alias) ||
                argNames.has(s.alias) || aliases.has(s.alias)
              ) {
                errors.push(`action ${name} arg ${arg} alias is invalid, reserved, or colliding`);
              } else {
                aliases.add(s.alias);
              }
            }
          }
        }
      }
      if (a.examples !== undefined && (!Array.isArray(a.examples) || a.examples.some((example) => typeof example !== "string" || !example.trim()))) {
        errors.push(`action ${name} examples must be an array of nonempty strings`);
      }
      if (typeof a.run !== "function") errors.push(`action ${name} needs a run function`);
    }
  }
  if (needsBrowserAuth) {
    if (!isRecord(d.auth)) {
      errors.push("browser-required actions require auth");
    } else if (!Array.isArray(d.auth.browserOrigins) || d.auth.browserOrigins.length === 0) {
      errors.push("browser-required actions require auth.browserOrigins");
    }
  }
  return errors;
}

export function register(def: AdapterDefinition): void {
  const errors = validateAdapter(def);
  if (errors.length > 0) throw new Error(`invalid adapter ${JSON.stringify((def as { id?: unknown }).id)}: ${errors.join("; ")}`);
  if (store.has(def.id)) throw new Error(`duplicate adapter id: ${def.id}`);
  store.set(def.id, def);
}

export function get(id: string): AdapterDefinition | undefined {
  return store.get(id);
}

export function list(): AdapterDefinition[] {
  return [...store.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function clearRegistry(): void {
  store.clear();
}

export interface AdapterDescription {
  id: string;
  version: number;
  description: string;
  hosts: string[];
  capabilities: string[];
  auth?: { loginUrl: string; domains: string[]; browserOrigins?: string[] };
  actions: Record<
    string,
    {
      description: string;
      risk: string;
      browser: string;
      args: Record<string, { type: string; description: string; required?: boolean; default?: string | boolean; alias?: string; valueHint?: string }>;
      examples: string[];
    }
  >;
}

/** AI-readable description with function bodies excluded. */
export function describe(def: AdapterDefinition): AdapterDescription {
  const actions: AdapterDescription["actions"] = {};
  const names = Object.keys(def.actions).sort();
  for (const name of names) {
    const a = def.actions[name] as AdapterAction;
    const args: AdapterDescription["actions"][string]["args"] = {};
    for (const key of Object.keys(a.args ?? {}).sort()) {
      const s = (a.args as Record<string, NonNullable<AdapterAction["args"]>[string]>)[key] as {
        type: string;
        description: string;
        required?: boolean;
        default?: string | boolean;
        alias?: string;
        valueHint?: string;
      };
      const entry: AdapterDescription["actions"][string]["args"][string] = {
        type: s.type,
        description: s.description,
      };
      if (s.required !== undefined) entry.required = s.required;
      if (s.default !== undefined) entry.default = s.default;
      if (s.alias !== undefined) entry.alias = s.alias;
      if (s.valueHint !== undefined) entry.valueHint = s.valueHint;
      args[key] = entry;
    }
    actions[name] = {
      description: a.description,
      risk: a.risk,
      browser: a.browser,
      args,
      examples: [...(a.examples ?? [])],
    };
  }
  const out: AdapterDescription = {
    id: def.id,
    version: def.version,
    description: def.description,
    hosts: [...def.hosts],
    capabilities: [...def.capabilities],
    actions,
  };
  if (def.auth) {
    out.auth = {
      loginUrl: def.auth.loginUrl,
      domains: [...def.auth.domains],
      ...(def.auth.browserOrigins ? { browserOrigins: [...def.auth.browserOrigins] } : {}),
    };
  }
  return out;
}

export function describeAll(): AdapterDescription[] {
  return list().map(describe);
}

export function stableStringify(value: Json | unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortDeep(value[key]);
    return out;
  }
  return value;
}
