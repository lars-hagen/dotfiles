import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ApiMakerError } from "./error.ts";

export function atomicWriteJson(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // best effort; rename preserves the temp mode on supported platforms
    }
    fs.renameSync(tmp, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // best effort
    }
    try {
      const fd = fs.openSync(dir, "r");
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // directory fsync is best effort
    }
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // temp already renamed away
    }
  }
}

export function appendJsonl(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, "a", 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(value) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // best effort
  }
}

export function readJson<T>(filePath: string): T {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    throw new ApiMakerError(`missing or invalid state file: ${filePath}`);
  }
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new ApiMakerError(`missing or invalid state file: ${filePath}`);
  }
}

export function readJsonObject(filePath: string): Record<string, any> {
  const value = readJson<unknown>(filePath);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ApiMakerError(`state file is not an object: ${filePath}`);
  }
  return value as Record<string, any>;
}
