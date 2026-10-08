import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "./logger.ts";
import { main } from "./parseargs.ts";
import { createTerminal, formatHelp, formatReport, formatTable, plain, resolveStyle, type Output } from "./terminal.ts";

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true }); });
function temporary() {
  const dir = mkdtempSync(join(tmpdir(), "signal-"));
  directories.push(dir);
  return dir;
}
function stream(isTTY = false, columns = 80): Output & { text: string } {
  return { isTTY, columns, text: "", write(text) { this.text += text; } };
}
function terminal(env: NodeJS.ProcessEnv = {}, outTTY = false, errTTY = false, width = 80) {
  const stdout = stream(outTTY, width), stderr = stream(errTTY, width);
  return { stdout, stderr, term: createTerminal({ stdout, stderr, stdin: { isTTY: false }, env, width }) };
}
const help = {
  description: "Inspect a path.", usage: "inspect [options] <path>",
  sections: [{ title: "OPTIONS", rows: [
    { label: "-h, --help", description: "Show help" },
    { label: "--json", description: "Print structured results" },
  ] }],
};

test("layout and color are separate, with consistent explicit overrides", () => {
  expect(resolveStyle(true, {})).toEqual({ layout: true, color: true });
  expect(resolveStyle(false, {})).toEqual({ layout: false, color: false });
  expect(resolveStyle(true, { NO_COLOR: "", FORCE_COLOR: "1" })).toEqual({ layout: true, color: false });
  expect(resolveStyle(false, { FORCE_COLOR: "1" })).toEqual({ layout: false, color: true });
  for (const value of ["0", "false"]) expect(resolveStyle(true, { FORCE_COLOR: value }).color).toBe(false);
  expect(resolveStyle(true, { FORCE_COLOR: "" }).color).toBe(true);
  expect(resolveStyle(false, { CLICOLOR_FORCE: "1" }).color).toBe(true);
  expect(resolveStyle(true, { TERM: "dumb", FORCE_COLOR: "1" }).color).toBe(false);
});

test("results and status use different streams and preserve intentional grouping", () => {
  const { term, stdout, stderr } = terminal();
  term.result("Downloaded (24 files, 2 failed, 4.2s)");
  term.status("Retrying report.csv in 2s (attempt 2 of 3)");
  term.warning("Two files failed");
  term.error("Upload failed: permission denied");
  expect(stdout.text).toBe("Downloaded (24 files, 2 failed, 4.2s)\n");
  expect(stderr.text).toBe("Retrying report.csv in 2s (attempt 2 of 3)\nWarning: Two files failed\nError: Upload failed: permission denied\n");
});

test("stdout and stderr color follow their own streams", () => {
  const { term, stdout, stderr } = terminal({}, true, false);
  term.result("Ready", "success"); term.error("Failed");
  expect(stdout.text).toContain("\x1b[32m");
  expect(stderr.text).not.toContain("\x1b");
});

test("plain output strips OSC, CSI and controls while JSON preserves data", () => {
  expect(plain("\x1b]0;title\x07\x1b[31mhello\x1b[0m\x07")).toBe("hello");
  const { term, stdout } = terminal({ FORCE_COLOR: "1" });
  const value = { name: "æøå", nested: [1, "\x1b[31mraw data"] };
  term.json(value);
  expect(JSON.parse(stdout.text)).toEqual(value);
  expect(stdout.text).not.toContain("\x1b");
});

test("invalid JSON values fail before writing a partial result", () => {
  const { term, stdout } = terminal();
  expect(() => term.json(undefined)).toThrow("serializable");
  expect(() => term.json({ value: Number.NaN })).toThrow("finite");
  expect(stdout.text).toBe("");
});

test("C1 controls are stripped from human text and TSV cells", () => {
  expect(plain("a\x85b\x9cc")).toBe("abc");
  const { term, stdout } = terminal({ FORCE_COLOR: "1" });
  term.table([{ label: "Value" }], [["a\x85b"]]);
  expect(stdout.text).toBe("Value\nab\n");
});

test("help aligns labels without knowing the parser", () => {
  const text = formatHelp(help);
  const rows = text.split("\n").filter(line => line.includes("Show help") || line.includes("Print structured"));
  expect(rows[0]!.indexOf("Show help")).toBe(rows[1]!.indexOf("Print structured"));
  expect(text).toContain("USAGE\n  inspect [options] <path>");
});

test("narrow help wraps both long labels and descriptions", () => {
  const text = formatHelp({ ...help, sections: [{ title: "OPTIONS", rows: [
    { label: "--an-extremely-long-option-name", description: "A description that must remain readable" },
  ] }] }, 20);
  for (const line of text.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(20);
  expect(text.replace(/\s/g, "")).toContain("--an-extremely-long-option-name");
});

test("reports align values and preserve explicitly styled roles", () => {
  const text = formatReport("Cache", [
    { label: "Size", value: "124 MB" }, { label: "Entries", value: "318", tone: "accent" },
  ], 80, true);
  const rows = plain(text).split("\n");
  expect(rows[1]!.indexOf("124 MB")).toBe(rows[2]!.indexOf("318"));
  expect(text).toContain("\x1b[36m318");
});

test("wide Unicode and combining text stay aligned", () => {
  const text = formatReport("", [{ label: "あ", value: "one" }, { label: "é", value: "two" }]);
  const rows = text.split("\n");
  expect(Bun.stringWidth(rows[0]!.split("one")[0]!)).toBe(Bun.stringWidth(rows[1]!.split("two")[0]!));
});

test("wide and multiline tables become complete labelled records", () => {
  const columns = [{ label: "Name" }, { label: "Path" }];
  const text = formatTable(columns, [["alpha", "/some/long/path/that/cannot/fit"]], 24);
  for (const line of text.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(24);
  expect(text.replace(/\s/g, "")).toContain("/some/long/path/that/cannot/fit");
  expect(formatTable(columns, [["alpha", "one\ntwo"]])).toContain("Path");
  expect(() => formatTable(columns, [["missing cell"]])).toThrow("match");
});

test("piped tables escape tabs, newlines, CR and backslashes without color", () => {
  const { term, stdout } = terminal({ FORCE_COLOR: "1" });
  term.table([{ label: "Value", tone: "accent" }], [["a\\b\tc\nd\re"]]);
  expect(stdout.text).toBe("Value\na\\\\b\\tc\\nd\\re\n");
});

test("forcing color never enables prompting", () => {
  const { term } = terminal({ FORCE_COLOR: "1" }, true, true);
  expect(term.canPrompt).toBe(false);
  expect(() => term.requireInteractive()).toThrow("flags");
});

test("meaningful events are visible by default, debug is additional", () => {
  const { term, stdout, stderr } = terminal();
  const log = createLogger({ terminal: term });
  log.info("sync_started", { count: 107 }, "Syncing 107 files from remote");
  log.info("download_completed", { files: 24 });
  log.warning("retry", {}, "Retrying report.csv in 2s (attempt 2 of 3)");
  log.error("failed", {}, "Two files failed");
  log.debug("internal_step");
  expect(stdout.text).toBe("");
  expect(stderr.text).toContain("Syncing 107 files from remote\n");
  expect(stderr.text).toContain("download_completed (files=24)");
  expect(stderr.text).toContain("Warning: Retrying");
  expect(stderr.text).toContain("Error: Two files failed");
  expect(stderr.text).not.toContain("internal_step");
});

test("verbose adds details and scoped debug on stderr", () => {
  const { term, stderr } = terminal();
  createLogger({ terminal: term, verbose: true }).child("remote").debug("selected", { host: "example.com" }, "Remote selected");
  expect(stderr.text).toBe('Debug: [remote] Remote selected (host="example.com")\n');
});

test("quiet console still saves all diagnostic levels with shared correlation", () => {
  const path = join(temporary(), "sub", "run.jsonl");
  const { term, stderr } = terminal();
  const log = createLogger({ terminal: term, logFile: path, runId: "run-test" });
  log.debug("selected", { host: "example.com" });
  log.child("remote").child("download").info("completed", { files: 2 }, "Downloaded (2 files)");
  log.close();
  const records = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(records.map(record => record.level)).toEqual(["debug", "info"]);
  expect(records[1].scope).toBe("remote:download");
  expect(records.every(record => record.run_id === "run-test")).toBe(true);
  expect(records[0].timestamp).toMatch(/^\d{4}-/);
  expect(stderr.text).not.toContain("selected");
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test("file capture appends and rotates into one bounded backup", () => {
  const path = join(temporary(), "run.jsonl");
  const { term } = terminal();
  const log = createLogger({ terminal: term, logFile: path, maxBytes: 300, runId: "test" });
  for (let index = 0; index < 5; index++) log.debug("sample", { index });
  log.close();
  expect(statSync(path).size).toBeLessThanOrEqual(300);
  expect(statSync(`${path}.1`).size).toBeLessThanOrEqual(300);
  const previous = readFileSync(path, "utf8");
  const next = createLogger({ terminal: term, logFile: path, maxBytes: 1000 });
  next.debug("appended"); next.close();
  expect(readFileSync(path, "utf8")).toStartWith(previous);
});

test("oversized records and invalid context do not damage previous logs", () => {
  const path = join(temporary(), "run.jsonl");
  const { term } = terminal();
  const log = createLogger({ terminal: term, logFile: path, maxBytes: 300 });
  log.debug("before");
  const previous = readFileSync(path, "utf8");
  expect(() => log.debug("oversized", { detail: "x".repeat(400) })).toThrow("exceeds");
  expect(readFileSync(path, "utf8")).toBe(previous);
  expect(() => log.debug("bad", { value: Number.NaN })).toThrow("finite");
  expect(() => createLogger({ maxBytes: 0 })).toThrow("positive");
  log.close();
});

test("file setup failure is visible before any operation", () => {
  expect(() => createLogger({ logFile: temporary() })).toThrow();
});

test("child scopes must be non-empty and trimmed", () => {
  const path = join(temporary(), "scope.jsonl");
  const { term } = terminal();
  const log = createLogger({ terminal: term, logFile: path });
  expect(() => log.child("")).toThrow("non-empty");
  expect(() => log.child("   ")).toThrow("non-empty");
  log.child("  worker  ").child(" job ").info("done");
  log.close();
  const record = JSON.parse(readFileSync(path, "utf8").trim().split("\n").pop()!);
  expect(record.scope).toBe("worker:job");
});

test("closing any logger closes the shared sink, even without a file", () => {
  const { term } = terminal();
  const log = createLogger({ terminal: term });
  const child = log.child("worker");
  child.close(); log.close();
  expect(() => log.info("late")).toThrow("closed");
  expect(() => child.info("late")).toThrow("closed");
});

test("native parser entry returns help, clean JSON, and useful errors", () => {
  const { term, stdout, stderr } = terminal();
  expect(main([], term)).toBe(0);
  expect(stdout.text).toContain("USAGE");
  stdout.text = "";
  const path = join(temporary(), "data.txt"); writeFileSync(path, "hello");
  expect(main(["--json", path], term)).toBe(0);
  expect(JSON.parse(stdout.text)).toEqual({ path, type: "file", bytes: 5 });
  expect(stderr.text).toBe("");
  expect(main(["--unknown", path], term)).toBe(1);
  expect(stderr.text).toContain("Unknown option");
  expect(main(["--log-file"], term)).toBe(1);
});

test("explicit verbose survives parser rejection, separator values do not", () => {
  const path = join(temporary(), "data.txt"); writeFileSync(path, "x");
  const plainRejected = terminal();
  expect(main(["--unknown", path], plainRejected.term)).toBe(1);
  expect(plainRejected.stderr.text).toContain("Unknown option");
  expect(plainRejected.stderr.text).not.toContain("parseargs.ts");
  const verboseRejected = terminal();
  expect(main(["--verbose", "--unknown", path], verboseRejected.term)).toBe(1);
  expect(verboseRejected.stderr.text).toContain("Unknown option");
  expect(verboseRejected.stderr.text).toContain("parseargs.ts");
  const shortMissing = terminal();
  expect(main(["-v", "--log-file"], shortMissing.term)).toBe(1);
  expect(shortMissing.stderr.text).toContain("parseargs.ts");
  const separatorValue = terminal();
  expect(main(["--", "--verbose"], separatorValue.term)).toBe(1);
  expect(separatorValue.stderr.text).toContain("ENOENT");
  expect(separatorValue.stderr.text).not.toContain("parseargs.ts");
});

test("native parser failures persist in the requested diagnostic file", () => {
  const dir = temporary(), logFile = join(dir, "run.jsonl");
  const { term, stderr } = terminal();
  expect(main(["--log-file", logFile, join(dir, "missing")], term)).toBe(1);
  const records = readFileSync(logFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(records.some(record => record.level === "error" && record.event === "inspect_failed")).toBe(true);
  expect(records.some(record => record.event === "inspect_stack")).toBe(true);
  expect(stderr.text).toContain("Error:");
  expect(stderr.text).not.toContain("Debug:");
});

test("verbose stacks are readable on stderr and retained in the file", () => {
  const dir = temporary(), logFile = join(dir, "run.jsonl");
  const { term, stderr } = terminal();
  expect(main(["--verbose", "--log-file", logFile, join(dir, "missing")], term)).toBe(1);
  expect(stderr.text).toContain("Debug:");
  expect(stderr.text).toContain("parseargs.ts");
  const records = readFileSync(logFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const stackRecord = records.find(record => record.event === "inspect_stack");
  expect(stackRecord?.message).toContain("parseargs.ts");
});

test("operation failure survives a simultaneous log rotation failure without duplication", () => {
  const dir = temporary(), logFile = join(dir, "run.jsonl");
  writeFileSync(logFile, "x".repeat(5 * 1024 * 1024 - 400));
  mkdirSync(`${logFile}.1`);
  const { term, stderr } = terminal();
  expect(main(["--log-file", logFile, join(dir, "missing")], term)).toBe(1);
  expect(stderr.text).toContain("Could not save diagnostics");
  expect(stderr.text).toContain("ENOENT");
  expect(stderr.text.match(/ENOENT/g)?.length).toBe(1);
  expect(stderr.text.match(/EPERM|EISDIR|EEXIST/g)?.length).toBe(1);
});
