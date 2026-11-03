import { stripVTControlCharacters } from "node:util";

export type Tone = "normal" | "heading" | "accent" | "success" | "warning" | "error" | "muted";
export interface Output {
  write(text: string): unknown;
  isTTY?: boolean;
  columns?: number;
}
export interface HelpSpec {
  description: string;
  usage: string;
  sections?: { title: string; rows: { label: string; description: string }[] }[];
}
export interface ReportRow { label: string; value: string; tone?: Tone }
export interface Column { label: string; tone?: Tone }

export interface ReasoningOutput {
  start(): void;
  delta(text: string): void;
  end(durationMs: number | null): void;
}

export function formatThoughtDuration(durationMs: number): string {
  const seconds = durationMs / 1000;
  if (seconds < 10) return `${Math.max(0.1, seconds).toFixed(1)}s`;
  return `${Math.round(seconds)}s`;
}

const codes: Record<Tone, number> = {
  normal: 0, heading: 1, accent: 36, success: 32, warning: 33, error: 31, muted: 2,
};

/** Strip terminal commands, not just color. Newlines and tabs remain data. */
export function plain(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f\x80-\x9f]/g, "");
}

export function resolveStyle(isTTY: boolean, env: NodeJS.ProcessEnv = process.env) {
  const force = env.FORCE_COLOR ?? env.CLICOLOR_FORCE;
  const color = env.NO_COLOR !== undefined || env.TERM === "dumb"
    ? false
    : force !== undefined && force !== ""
      ? force !== "0" && force.toLowerCase() !== "false"
      : isTTY;
  return { layout: isTTY, color };
}

function paint(text: string, tone: Tone, color: boolean): string {
  return color && tone !== "normal" ? `\x1b[${codes[tone]}m${text}\x1b[0m` : text;
}

function wrap(text: string, width: number): string[] {
  return Bun.wrapAnsi(plain(text), Math.max(1, width), { hard: true }).split("\n");
}

function alignedRows(
  rows: { label: string; value: string; tone?: Tone }[], width: number, color: boolean, help: boolean,
): string[] {
  if (!rows.length) return [];
  const labels = rows.map(row => plain(row.label));
  const labelWidth = Math.max(...labels.map(label => Bun.stringWidth(label)));
  const inline = labelWidth + 4 <= Math.floor(width * 0.6);
  return rows.flatMap((row, index) => {
    const label = labels[index]!;
    if (!inline) return [
      ...wrap(label, width - 2).map(line => `  ${paint(line, help ? "accent" : "normal", color)}`),
      ...wrap(row.value, width - 4).map(line => `    ${paint(line, row.tone ?? "normal", color)}`),
    ];
    const indent = labelWidth + 4;
    const values = wrap(row.value, width - indent);
    const padded = label + " ".repeat(labelWidth - Bun.stringWidth(label));
    return values.map((line, lineIndex) =>
      (lineIndex === 0 ? `  ${paint(padded, help ? "accent" : "normal", color)}  ` : " ".repeat(indent))
      + paint(line, row.tone ?? "normal", color));
  });
}

/** Help is data, not a string reverse-engineered from a parser's renderer. */
export function formatHelp(spec: HelpSpec, width = 80, color = false): string {
  const sections = [wrap(spec.description, width).join("\n"), [
    paint("USAGE", "heading", color),
    ...wrap(spec.usage, width - 2).map(line => `  ${paint(line, "accent", color)}`),
  ].join("\n")];
  for (const section of spec.sections ?? []) {
    if (!section.rows.length) continue;
    sections.push([
      paint(plain(section.title), "heading", color),
      ...alignedRows(section.rows.map(row => ({ label: row.label, value: row.description })), width, color, true),
    ].join("\n"));
  }
  return sections.filter(Boolean).join("\n\n");
}

export function formatReport(title: string, rows: ReportRow[], width = 80, color = false): string {
  return [
    ...(title ? wrap(title, width).map(line => paint(line, "heading", color)) : []),
    ...alignedRows(rows, width, color, false),
  ].join("\n");
}

function tsv(value: string): string {
  const text = stripVTControlCharacters(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g, "");
  return text.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

export function formatTable(columns: Column[], rows: string[][], width = 80, color = false, plainOutput = false): string {
  if (!columns.length || rows.some(row => row.length !== columns.length)) {
    throw new Error("Table rows must match the columns.");
  }
  if (plainOutput) return [columns.map(column => column.label), ...rows].map(row => row.map(tsv).join("\t")).join("\n");
  const data = rows.map(row => row.map(plain));
  const labels = columns.map(column => plain(column.label));
  const widths = labels.map((label, index) => Math.max(Bun.stringWidth(label), ...data.map(row => Bun.stringWidth(row[index]!))));
  if (widths.reduce((sum, value) => sum + value, 0) + 2 * (columns.length - 1) > width
    || [...labels, ...data.flat()].some(value => /[\n\t]/.test(value))) {
    return data.map(row => formatReport("", columns.map((column, index) => ({
      label: column.label, value: row[index]!, tone: column.tone,
    })), width, color)).join("\n\n");
  }
  return [labels, ...data].map((row, rowIndex) => row.map((cell, index) => {
    const padded = index === columns.length - 1 ? cell : cell + " ".repeat(widths[index]! - Bun.stringWidth(cell));
    return paint(padded, rowIndex === 0 ? "heading" : columns[index]!.tone ?? "normal", color);
  }).join("  ")).join("\n");
}

export function createTerminal(options: {
  stdout?: Output; stderr?: Output; stdin?: { isTTY?: boolean }; env?: NodeJS.ProcessEnv; width?: number;
} = {}) {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const stdin = options.stdin ?? process.stdin;
  const env = options.env ?? process.env;
  const outStyle = resolveStyle(Boolean(stdout.isTTY), env);
  const errStyle = resolveStyle(Boolean(stderr.isTTY), env);
  const detected = options.width ?? (stdout.isTTY ? stdout.columns ?? Number(env.COLUMNS) : 80);
  const width = Number.isFinite(detected) && detected > 0 ? Math.floor(detected) : 80;
  let reasoningActive = false;
  let reasoningVisible = false;
  let reasoningAtLineStart = true;
  let reasoningWhitespace = "";
  const reasoningPaint = (text: string) => errStyle.color ? `\x1b[2;3;90m${text}\x1b[0m` : text;
  const write = (stream: Output, message: string, tone: Tone, color: boolean) => {
    stream.write(`${paint(plain(message), tone, color).replace(/\n+$/, "")}\n`);
  };
  const result = (message: string, tone: Tone = "normal") => write(stdout, message, tone, outStyle.color);
  const status = (message: string, tone: Tone = "normal") => {
    if (reasoningActive && reasoningWhitespace) {
      stderr.write(reasoningPaint(reasoningWhitespace));
      reasoningAtLineStart = reasoningWhitespace.endsWith("\n");
      reasoningWhitespace = "";
    }
    if (reasoningActive && reasoningVisible && !reasoningAtLineStart) {
      stderr.write("\n");
      reasoningAtLineStart = true;
    }
    write(stderr, message, tone, errStyle.color);
  };
  const reasoning: ReasoningOutput = {
    start() {
      reasoningActive = true;
      reasoningVisible = false;
      reasoningAtLineStart = true;
      reasoningWhitespace = "";
    },
    delta(text: string) {
      const clean = plain(text);
      if (!clean) return;
      if (!reasoningActive) this.start();
      const combined = reasoningWhitespace + clean;
      const trailing = combined.match(/\s+$/)?.[0] ?? "";
      const visible = trailing ? combined.slice(0, -trailing.length) : combined;
      reasoningWhitespace = trailing;
      if (!visible) return;
      if (!reasoningVisible) {
        stderr.write(reasoningPaint("Thinking: "));
        reasoningVisible = true;
        reasoningAtLineStart = false;
      }
      stderr.write(reasoningPaint(visible));
      reasoningAtLineStart = visible.endsWith("\n");
    },
    end(durationMs: number | null) {
      if (reasoningVisible) {
        if (durationMs !== null) stderr.write(reasoningPaint(` · ${formatThoughtDuration(durationMs)}`));
        stderr.write("\n");
      } else if (durationMs !== null) {
        status(`Thinking · ${formatThoughtDuration(durationMs)}`, "muted");
      }
      reasoningActive = false;
      reasoningVisible = false;
      reasoningAtLineStart = true;
      reasoningWhitespace = "";
    },
  };
  return {
    width,
    canPrompt: Boolean(stdin.isTTY && stdout.isTTY && stderr.isTTY),
    requireInteractive() {
      if (!(stdin.isTTY && stdout.isTTY && stderr.isTTY)) throw new Error("Interactive input is unavailable. Supply the required flags.");
    },
    result,
    json(value: unknown) {
      const encoded = JSON.stringify(value, (_key, item: unknown) => {
        if (typeof item === "number" && !Number.isFinite(item)) throw new TypeError("JSON numbers must be finite.");
        return item;
      });
      if (encoded === undefined) throw new TypeError("Result must be JSON-serializable.");
      stdout.write(`${encoded}\n`);
    },
    status,
    reasoning,
    warning(message: string) { status(`Warning: ${message}`, "warning"); },
    error(message: string) { status(`Error: ${message}`, "error"); },
    help(spec: HelpSpec) { stdout.write(`${formatHelp(spec, width, outStyle.color)}\n`); },
    report(title: string, rows: ReportRow[]) { stdout.write(`${formatReport(title, rows, width, outStyle.color)}\n`); },
    table(columns: Column[], rows: string[][]) { stdout.write(`${formatTable(columns, rows, width, outStyle.color, !outStyle.layout)}\n`); },
  };
}
