import { readFile } from "node:fs/promises";
import { join } from "node:path";

export type Profile = "standard" | "opus" | "opus-hardened";
export type Pair = readonly [string, string];

const configDir = join(import.meta.dir, "../../config");

export async function loadPairs(path: string): Promise<Pair[]> {
  const pairs: Pair[] = [];
  for (const raw of (await readFile(path, "utf8")).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator < 0) continue;
    pairs.push([line.slice(0, separator).trim(), line.slice(separator + 1).trim()]);
  }
  return pairs.sort((left, right) => right[0].length - left[0].length);
}

export async function loadTokenProfile(profile: Profile): Promise<Pair[]> {
  if (profile === "standard") return loadPairs(join(configDir, "tokens.txt"));
  const opus = await loadPairs(join(configDir, "tokens-opus.txt"));
  if (profile === "opus") return opus;
  return [...opus, ...await loadPairs(join(configDir, "tokens-harden.txt"))]
    .sort((left, right) => right[0].length - left[0].length);
}

export async function loadCipher(): Promise<Pair[]> {
  return loadPairs(join(configDir, "cipher.txt"));
}

export async function loadShardPatterns(): Promise<Array<readonly [string, number]>> {
  const entries: Array<readonly [string, number]> = [];
  for (const raw of (await readFile(join(configDir, "opus-patterns.txt"), "utf8")).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [pattern, size] = line.split("=", 2);
    entries.push([pattern!.trim(), size === undefined ? 256 : Number.parseInt(size, 10)]);
  }
  return entries;
}
