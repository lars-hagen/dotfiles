import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ApiMakerError } from "../src/core/error.ts";
import { assertManagedExecutable, captureOutput, runManagedCommand } from "../src/core/process.ts";

const ECHO = "/bin/echo";
const SLEEP = "/bin/sleep";
const CAT = "/bin/cat";

let scratch: string;
beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "apimaker-proc-"));
});
afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

function needsBinary(binary: string): boolean {
  try {
    fs.accessSync(binary, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

describe("managed executable enforcement", () => {
  const managed = ["curl", "ffuf", "httpx", "katana", "nmap", "nuclei", "subfinder"];
  for (const tool of managed) {
    it(`allows ${tool}`, () => {
      expect(assertManagedExecutable([tool, "--flag"])).toBe(tool);
      expect(assertManagedExecutable([`/usr/bin/${tool}`])).toBe(tool);
    });
  }

  const unmanaged = ["python3", "bash", "sh", "node", "page-fetch.sh", "playwright-cli", "curl-evil", ""];
  for (const tool of unmanaged) {
    it(`rejects ${JSON.stringify(tool)}`, () => {
      expect(() => assertManagedExecutable([tool])).toThrow(ApiMakerError);
    });
  }

  it("rejects empty argv", () => {
    expect(() => assertManagedExecutable([])).toThrow(ApiMakerError);
  });
});

describe("runManagedCommand", () => {
  it("captures stdout to a 0600 file", async () => {
    if (!needsBinary(ECHO)) return;
    const out = path.join(scratch, "nested", "out.txt");
    const status = await runManagedCommand([ECHO, "hello"], {
      env: { ...process.env as Record<string, string> },
      timeoutSeconds: 10,
      stdoutPath: out,
    });
    expect(status).toBe(0);
    expect(fs.readFileSync(out, "utf-8")).toBe("hello\n");
    expect(fs.statSync(out).mode & 0o777).toBe(0o600);
  });

  it("feeds stdin files without shell concatenation", async () => {
    if (!needsBinary(CAT)) return;
    const input = path.join(scratch, "in.json");
    const out = path.join(scratch, "out.txt");
    fs.writeFileSync(input, '{"url":"/x; rm -rf /"}\n');
    const status = await runManagedCommand([CAT], {
      env: {},
      timeoutSeconds: 10,
      stdoutPath: out,
      stdinPath: input,
    });
    expect(status).toBe(0);
    expect(fs.readFileSync(out, "utf-8")).toContain("rm -rf /");
  });

  it("kills over-deadline commands with 124", async () => {
    if (!needsBinary(SLEEP)) return;
    const started = Date.now();
    const status = await runManagedCommand([SLEEP, "30"], { env: {}, timeoutSeconds: 1 });
    expect(status).toBe(124);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("maps spawn failures to 127 and records stderr", async () => {
    const err = path.join(scratch, "err.txt");
    const status = await runManagedCommand(["/nonexistent-tool-xyz", "--version"], {
      env: {},
      timeoutSeconds: 5,
      stderrPath: err,
    });
    expect(status).toBe(127);
    expect(fs.readFileSync(err, "utf-8").length).toBeGreaterThan(0);
  });

  it("passes argv verbatim so metacharacters are inert", async () => {
    if (!needsBinary(ECHO)) return;
    const out = path.join(scratch, "out.txt");
    const evil = "$(touch pwned)";
    const status = await runManagedCommand([ECHO, evil], {
      env: {},
      timeoutSeconds: 10,
      stdoutPath: out,
    });
    expect(status).toBe(0);
    expect(fs.readFileSync(out, "utf-8").trim()).toBe(evil);
    expect(fs.existsSync(path.join(process.cwd(), "pwned"))).toBe(false);
  });
});

describe("captureOutput", () => {
  it("returns combined output with exit status", async () => {
    if (!needsBinary(ECHO)) return;
    const captured = await captureOutput([ECHO, "hello"], {}, 5_000);
    expect(captured.exitStatus).toBe(0);
    expect(captured.timedOut).toBe(false);
    expect(captured.output).toBe("hello");
  });

  it("reports timeouts deterministically", async () => {
    if (!needsBinary(SLEEP)) return;
    const captured = await captureOutput([SLEEP, "30"], {}, 500);
    expect(captured.exitStatus).toBe(124);
    expect(captured.timedOut).toBe(true);
  });

  it("reports missing binaries as 127", async () => {
    const captured = await captureOutput(["/nonexistent-tool-xyz"], {}, 5_000);
    expect(captured.exitStatus).toBe(127);
    expect(captured.timedOut).toBe(false);
  });
});
