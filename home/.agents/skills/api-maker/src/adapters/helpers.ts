import type { Page } from "playwright-core";
import { ApiMakerError } from "../core/error.ts";
import type { AdapterContext, Json } from "../types.ts";

export function pageFor(context: AdapterContext): Page {
  if (!context.page) throw new ApiMakerError("BrowserRequiredError", "This action requires a browser");
  return context.page;
}

export function textArg(args: Record<string, unknown>, name: string, maxBytes = 4_000): string {
  const value = String(args[name] ?? "").trim();
  if (!value) throw new ApiMakerError("InputError", `${name} is required`, 64);
  if (Buffer.byteLength(value) > maxBytes) {
    throw new ApiMakerError("InputError", `${name} exceeds ${maxBytes} UTF-8 bytes`, 64);
  }
  return value;
}

export function intArg(
  args: Record<string, unknown>,
  name: string,
  minimum: number,
  maximum: number,
  fallback?: number,
): number {
  const raw = args[name] ?? fallback;
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new ApiMakerError("InputError", `${name} must be an integer between ${minimum} and ${maximum}`, 64);
  }
  return value;
}

export function choiceArg<const T extends readonly string[]>(
  args: Record<string, unknown>,
  name: string,
  choices: T,
  fallback?: T[number],
): T[number] {
  const value = String(args[name] ?? fallback ?? "");
  if (!choices.includes(value)) {
    throw new ApiMakerError("InputError", `${name} must be one of: ${choices.join(", ")}`, 64);
  }
  return value as T[number];
}

export function cap(value: unknown, maximum: number): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.length > maximum ? `${text.slice(0, maximum)}... [truncated]` : text;
}

export function asJson(value: unknown, message = "Value is not JSON-compatible"): Json {
  try {
    return JSON.parse(JSON.stringify(value)) as Json;
  } catch {
    throw new ApiMakerError("SchemaError", message);
  }
}

export function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) return Math.max(0, Math.round(Number(value) * 1_000));
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : null;
}

export async function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw signal.reason;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}
