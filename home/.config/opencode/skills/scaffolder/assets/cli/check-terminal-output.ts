#!/usr/bin/env bun
/**
 * Enforce the single terminal-facade boundary.
 *
 * Every user-facing write, Clack import, and ANSI sequence must live in
 * `src/terminal.ts`. Reads such as `process.stdout.columns` and
 * `process.stdout.isTTY` remain valid outside the facade.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const FACADE = "terminal.ts";
const ESC = String.fromCharCode(27);

const RULES: Array<{ name: string; pattern: RegExp }> = [
  { name: "Clack import (@clack/prompts)", pattern: /@clack\/prompts/ },
  { name: "console write", pattern: /console\s*\.\s*(log|error|warn|info|debug|table|trace)\b/ },
  { name: "direct process stream write", pattern: /process\s*\.\s*(stdout|stderr)\s*\.\s*write\b/ },
  { name: "indexed process stream write", pattern: /process\s*\[\s*['"](stdout|stderr)['"]\s*\]\s*\.\s*write\b/ },
  { name: "direct Bun stream write", pattern: /\bBun\s*\.\s*(stdout|stderr)\s*\.\s*write\b/ },
  {
    name: "destructured process stream import",
    pattern: /\bimport\s*\{[^}]*\b(stdout|stderr)\b[^}]*\}\s*from\s*['"](node:)?process['"]/,
  },
  {
    name: "destructured process stream alias",
    pattern: /(?:const|let|var)\s*\{[^}]*\b(stdout|stderr)\b[^}]*\}\s*=\s*(?:process|require\s*\(\s*['"](?:node:)?process['"]\s*\))/,
  },
  { name: "aliased stream write", pattern: /(?<![\w$.])(stdout|stderr)\s*\.\s*write\b/ },
  { name: "manual ANSI escape", pattern: /\\u001b|\\x1b|\\033/ },
];

function collect(dir: string, base: string, out: string[]): void {
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    const relative = base ? `${base}/${entry}` : entry;
    if (statSync(full).isDirectory()) collect(full, relative, out);
    else if (entry.endsWith(".ts")) out.push(relative);
  }
}

function stripForLint(source: string): string[] {
  const noBlocks = source.replace(/\/\*[\s\S]*?\*\//g, "");
  return noBlocks.split("\n").map((raw) => {
    let line = raw.replace(/"(?:[^"\\\n]|\\.)*"/g, `""`).replace(/'(?:[^'\\\n]|\\.)*'/g, `''`);
    line = line.replace(/`(?:[^`\\]|\\.)*`/g, "``");
    const commentAt = line.search(/\s\/\//);
    if (line.trimStart().startsWith("//")) return "";
    return commentAt === -1 ? line : line.slice(0, commentAt);
  });
}

const files: string[] = [];
collect(SRC_DIR, "", files);
const failures: string[] = [];
let checked = 0;

for (const file of files.sort()) {
  if (file === FACADE || file.endsWith(`/${FACADE}`)) continue;
  checked += 1;
  stripForLint(readFileSync(join(SRC_DIR, file), "utf8")).forEach((line, index) => {
    if (!line.trim()) return;
    for (const rule of RULES) {
      if (rule.pattern.test(line)) {
        failures.push(`${file}:${index + 1}: ${rule.name}: ${line.trim().slice(0, 120)}`);
      }
    }
    if (line.includes(ESC)) failures.push(`${file}:${index + 1}: raw ANSI escape: ${line.trim().slice(0, 120)}`);
  });
}

if (failures.length > 0) {
  process.stderr.write(`terminal-output lint failed: writes must live in src/${FACADE}\n`);
  for (const failure of failures) process.stderr.write(`  ${failure}\n`);
  process.exit(1);
}

process.stdout.write(`terminal-output: ok (${checked} files checked against ${RULES.length} rules)\n`);
