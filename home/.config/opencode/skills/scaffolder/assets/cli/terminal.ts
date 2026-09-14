import {
  cancel as clackCancel,
  intro as clackIntro,
  isCancel,
  log as clackLog,
  outro as clackOutro,
  password as clackPassword,
  spinner as clackSpinner,
} from "@clack/prompts";
import { relative, sep } from "node:path";
import pc from "picocolors";

export interface StyleDecision {
  layout: boolean;
  color: boolean;
}

export function resolveStyle(stdoutIsTTY: boolean, env: NodeJS.ProcessEnv = process.env): StyleDecision {
  const force = env.FORCE_COLOR ?? env.CLICOLOR_FORCE;
  if (force !== undefined && force !== "") {
    const on = force !== "0" && force.toLowerCase() !== "false";
    return { layout: stdoutIsTTY || on, color: on };
  }
  return { layout: stdoutIsTTY, color: stdoutIsTTY && !env.NO_COLOR };
}

function style(): StyleDecision {
  return resolveStyle(Boolean(process.stdout.isTTY));
}

export function isStyled(): boolean {
  return style().layout;
}

export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function colors() {
  return pc.createColors(style().color);
}

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

export function stripAnsi(value: string): string {
  return value.replace(ANSI_PATTERN, "");
}

export function getTerminalWidth(fallback = 80): number {
  const columns = typeof process.stdout?.columns === "number" ? process.stdout.columns : Number.NaN;
  const fromEnv = Number(process.env.COLUMNS);
  const detected = Number.isFinite(columns) && columns > 0
    ? Math.floor(columns)
    : Number.isFinite(fromEnv) && fromEnv > 0
      ? Math.floor(fromEnv)
      : fallback;
  return Math.max(48, Math.min(120, detected));
}

export function printLine(message: string): void {
  process.stdout.write(`${message}\n`);
}

export function printErrorLine(message: string): void {
  process.stderr.write(`${message}\n`);
}

export function displayPath(path: string, home: string): string {
  const rel = relative(home, path);
  if (rel === "") return "~";
  if (rel !== ".." && !rel.startsWith(`..${sep}`)) return `~/${rel.split(sep).join("/")}`;
  return path;
}

export function validateRequiredSecret(value: string | undefined): string | undefined {
  return value?.trim() ? undefined : "A value is required.";
}

export function credentialRejectionMessage(
  error: unknown,
  isCredentialRejection: (error: unknown) => boolean,
  message = "This credential was rejected",
): string | undefined {
  return isCredentialRejection(error) ? message : undefined;
}

function highlight(message: string, color = colors()): string {
  return message.replace(/`([^`\n]+)`/g, (_match, value: string) => color.cyan(value));
}

function compactClackOutput(output: NodeJS.WriteStream): NodeJS.WriteStream {
  return {
    write(chunk: string | Uint8Array): boolean {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      return output.write(text.endsWith("\n\n") ? text.slice(0, -1) : text);
    },
  } as NodeJS.WriteStream;
}

export function formatHelp(usage: string): string {
  const color = colors();
  const lines = stripAnsi(usage)
    .split("\n")
    .filter((line, index, all) => !(line === "" && /^[A-Z]+$/.test(all[index - 1] ?? "")));
  const heading = (lines[0] ?? "").match(/^(.*) \(([^()]*)\)$/);
  if (heading) lines[0] = heading[1];
  const rows = lines.map((line) => line.match(/^\s+(\S.*?)\s{2,}(.*)$/));
  const labels = rows.map((row) => row?.[1].replace(/=<[^>]+>/, " <value>") ?? "");
  const labelWidth = Math.max(0, ...labels.map((label) => label.length));
  return lines.map((line, index) => {
    if (index === 0) return line;
    if (line.startsWith("USAGE ")) return `${color.bold("USAGE")}\n  ${color.cyan(line.slice(6).trimEnd())}`;
    if (/^[A-Z]+$/.test(line)) return color.bold(line);
    const row = rows[index];
    if (row) return `  ${color.cyan(labels[index].padEnd(labelWidth))}  ${row[2].trimEnd()}`;
    const hint = line.match(/^Use (.+?) for more information/);
    if (hint) return line.replace(hint[1], color.cyan(hint[1]));
    return line;
  }).join("\n");
}

export function showHelp(usage: string): void {
  printLine(formatHelp(usage).trimEnd());
}

function styleState(value: string, section: string, color: ReturnType<typeof colors>): string {
  if (section === "Files") return color.dim(value);
  if (/^(configured|present|enabled|ready|healthy)$/.test(value)) return color.green(value);
  if (/^(not configured|absent|empty|disabled|stale)$/.test(value)) return color.yellow(value);
  if (/^(malformed|unreadable|failed|invalid)$/.test(value)) return color.red(value);
  return value;
}

export function showDocument(body: string): void {
  if (!isStyled()) {
    printLine(body);
    return;
  }
  const color = colors();
  let section = "";
  const lines = body.split("\n").map((line) => {
    if (!line) return line;
    if (!line.startsWith(" ")) {
      section = line;
      return color.bold(line);
    }
    const match = line.match(/^(\s+)(\S.*?)(\s{2,})(.*)$/);
    if (!match) return line;
    const [, indent, label, gap, value] = match;
    return `${indent}${label}${gap}${styleState(value, section, color)}`;
  });
  printLine(lines.join("\n").trimEnd());
}

export interface TableDocument {
  summary: string;
  warn?: boolean;
  table: string;
}

export function showTable(doc: TableDocument): void {
  if (!isStyled()) {
    printLine(doc.table);
    return;
  }
  const color = colors();
  const [header = "", ...rows] = doc.table.split("\n");
  const styledRows = rows.map((line) => {
    const columnEnd = line.search(/\s{2,}/);
    if (columnEnd < 1) return line;
    return `${color.cyan(line.slice(0, columnEnd))}${line.slice(columnEnd)}`;
  });
  const summary = doc.warn ? color.yellow(doc.summary) : color.dim(doc.summary);
  printLine([summary, "", color.bold(header), ...styledRows].join("\n").trimEnd());
}

export function openFlow(title: string): void {
  if (isStyled()) clackIntro(colors().bold(colors().cyan(title)));
}

export function closeFlow(message: string): void {
  if (isStyled()) clackOutro(highlight(message), { output: compactClackOutput(process.stdout) });
}

export function cancelFlow(message: string): void {
  if (isStyled()) clackCancel(message, { output: compactClackOutput(process.stdout) });
  else printLine(message);
}

/** Styled failures need no prefix; plain failures use `<command>: <message>`. */
export function failFlow(commandName: string, message: string): void {
  if (isStyled()) clackCancel(message, { output: compactClackOutput(process.stderr) });
  else printErrorLine(`${commandName}: ${message}`);
}

export function showSuccess(message: string): void {
  if (isStyled()) clackLog.success(message);
  else printLine(message);
}

export function showWarning(message: string): void {
  if (isStyled()) clackLog.warn(message);
  else printLine(message);
}

export interface SpinnerHandle {
  start(message?: string): void;
  stop(message?: string): void;
  fail(message?: string): void;
  update(message?: string): void;
}

export function startSpinner(): SpinnerHandle {
  if (!isStyled()) {
    const noop = (): void => {};
    return { start: noop, stop: noop, fail: noop, update: noop };
  }
  const inner = clackSpinner();
  return {
    start: (message) => inner.start(message),
    stop: (message) => inner.stop(message),
    fail: (message) => inner.error(message),
    update: (message) => inner.message(message),
  };
}

export type SecretValidator = (value: string | undefined) => string | undefined;

export async function requestSecret(message: string, validate: SecretValidator): Promise<string | null> {
  const answer = await clackPassword({ message, validate });
  if (isCancel(answer) || typeof answer !== "string") return null;
  return answer;
}
