import type { BrowserContext, Page } from "playwright-core";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type BrowserMode = "none" | "required";
export type Risk = "read" | "write" | "destructive";

export interface CliArg {
  type: "string" | "boolean" | "positional";
  description: string;
  alias?: string;
  default?: string | boolean;
  required?: boolean;
  valueHint?: string;
}

export interface AdapterAuth {
  loginUrl: string;
  domains: string[];
  browserOrigins?: string[];
  isAuthenticated?: (page: Page) => Promise<boolean>;
}

export interface AdapterContext {
  profile: string;
  signal: AbortSignal;
  page?: Page;
  browserContext?: BrowserContext;
  emit: (event: string, fields?: Record<string, Json>) => void;
}

export interface AdapterAction {
  description: string;
  args?: Record<string, CliArg>;
  browser: BrowserMode;
  risk: Risk;
  allowWebSocket?: boolean;
  allowEventStream?: boolean;
  maxRequests?: number;
  examples?: string[];
  run: (args: Record<string, unknown>, context: AdapterContext) => Promise<Json>;
}

export interface AdapterDefinition {
  id: string;
  version: number;
  description: string;
  hosts: string[];
  capabilities: string[];
  auth?: AdapterAuth;
  actions: Record<string, AdapterAction>;
}
