import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { ApiMakerError } from "../src/core/error.ts";
import { MATRIX_AREAS } from "../src/core/scope.ts";
import { RunState, chooseRunPath } from "../src/core/run-state.ts";

const START = new Date("2026-09-05T12:00:00.000Z");
const at = (ms: number): Date => new Date(START.getTime() + ms);

let tmp: string;
let runPath: string;
let state: RunState;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apimaker-run-"));
  runPath = path.join(tmp, "run");
  state = new RunState(runPath);
  state.initialize("https://Example.COM/app?q=1", { at: START });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function expectError(fn: () => unknown, contains?: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ApiMakerError);
    if (contains !== undefined) expect((err as Error).message).toContain(contains);
    return;
  }
  throw new Error("expected ApiMakerError");
}

async function expectAsyncError(fn: () => Promise<unknown>, contains?: string): Promise<void> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ApiMakerError);
    if (contains !== undefined) expect((err as Error).message).toContain(contains);
    return;
  }
  throw new Error("expected ApiMakerError");
}

function manifest(): Record<string, any> {
  return JSON.parse(fs.readFileSync(path.join(runPath, "manifest.json"), "utf-8"));
}

function writeAction(file: string, action: unknown): string {
  const p = path.join(runPath, file);
  fs.writeFileSync(p, JSON.stringify(action));
  return p;
}

function completeResult(candidateDir: string, disposition: "confirmed" | "rejected" | "blocked", extra: Record<string, any> = {}): void {
  const resultPath = path.join(candidateDir, "result.json");
  const result = JSON.parse(fs.readFileSync(resultPath, "utf-8"));
  result.status = "complete";
  result.disposition = disposition;
  result.matrix = Object.fromEntries(MATRIX_AREAS.map((area) => [area, "checked"]));
  result.confirmedContracts = [];
  result.blockers = [];
  result.evidencePaths = [];
  Object.assign(result, extra);
  fs.writeFileSync(resultPath, JSON.stringify(result));
}

function handoffArgs(origin = "https://example.com"): [string, string, number, string, string, null, null, null, string[], string[], string[]] {
  return ["candidate-1", origin, 30, "supplied target", "public", null, null, null, ["GET"], ["raw exchange"], ["budget"]];
}

function shutdownEvidence(session: string, file = "shutdown-evidence.json", payload: unknown = null): string {
  const dir = path.join(runPath, "browser");
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, file);
  fs.writeFileSync(p, JSON.stringify(payload ?? { session, contextClosed: true, remainingPages: 0 }));
  return p;
}

describe("initialization", () => {
  it("normalizes the target and writes an authoritative store", () => {
    const m = manifest();
    expect(m.target).toEqual({ url: "https://Example.COM/app?q=1", origin: "https://example.com:443" });
    expect(m.budget).toEqual({ total: 400, actors: { primary: 200, worker: 200 }, perOrigin: 400 });
    expect(fs.existsSync(path.join(runPath, "state.sqlite"))).toBe(true);
    expect(fs.statSync(runPath).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(runPath, "manifest.json")).mode & 0o777).toBe(0o600);
  });

  it("resumes without moving usage or deadline", () => {
    state.reserve("primary", "https://example.com", 10, "probe", { at: START });
    const before = manifest();
    const resumed = new RunState(runPath).initialize("https://Example.COM/app?q=1", { at: at(5 * 60_000) });
    expect(resumed.resumed).toBe(true);
    const after = manifest();
    expect(after.startedAt).toBe(before.startedAt);
    expect(after.deadlineAt).toBe(before.deadlineAt);
    expect(after.usage).toEqual(before.usage);
  });

  it("uses the atomic JSON state when the SQLite mirror is stale", () => {
    const old = manifest();
    state.reserve("primary", "https://example.com", 10, "probe", { at: START });
    const latest = manifest();
    const db = new Database(path.join(runPath, "state.sqlite"));
    try {
      db.query("UPDATE kv SET value = ? WHERE key = 'manifest'").run(JSON.stringify(old));
    } finally {
      db.close();
    }
    const resumed = new RunState(runPath).state().manifest;
    expect(resumed.usage).toEqual(latest.usage);
    expect(resumed.reservations).toEqual(latest.reservations);
    const repaired = new Database(path.join(runPath, "state.sqlite"), { readonly: true });
    try {
      expect(JSON.parse((repaired.query("SELECT value FROM kv WHERE key = 'manifest'").get() as { value: string }).value).usage).toEqual(latest.usage);
    } finally {
      repaired.close();
    }
  });

  it("uses older JSON authority when SQLite contains newer crash-divergent state", () => {
    const authoritative = manifest();
    const reservation = state.reserve("primary", "https://example.com", 10, "probe", { at: START });
    const newer = manifest();
    fs.writeFileSync(path.join(runPath, "manifest.json"), JSON.stringify(authoritative));
    const resumed = new RunState(runPath).state().manifest;
    expect(resumed.usage).toEqual(authoritative.usage);
    expect(resumed.reservations[reservation.id]).toBeUndefined();
    expect(resumed.usage).not.toEqual(newer.usage);
  });

  it("keeps authoritative mutations successful when projections fail", () => {
    const internal = state as unknown as { mirror: (...args: unknown[]) => void };
    internal.mirror = () => { throw new Error("projection failed"); };
    const reservation = state.reserve("primary", "https://example.com", 10, "probe", { at: START });
    expect(manifest().reservations[reservation.id]).toMatchObject({ status: "reserved" });

    const resumed = new RunState(runPath).state().manifest;
    expect(resumed.reservations[reservation.id]).toMatchObject({ status: "reserved" });
    const repaired = new Database(path.join(runPath, "state.sqlite"), { readonly: true });
    try {
      const mirrored = JSON.parse((repaired.query("SELECT value FROM kv WHERE key = 'manifest'").get() as { value: string }).value);
      expect(mirrored.reservations[reservation.id]).toMatchObject({ status: "reserved" });
    } finally {
      repaired.close();
    }
  });

  it("rejects overlong runs, foreign targets, and scope drift", () => {
    expectError(() => new RunState(path.join(tmp, "long")).initialize("https://example.net", { minutes: 16, at: START }), "15 minutes");
    expectError(() => state.initialize("https://other.example/app", { at: START }), "different target URL");
    const scoped = new RunState(path.join(tmp, "scoped"));
    scoped.initialize("https://app.example.org/path", { scopeRootDomain: "Example.ORG.", at: START });
    expect(scoped.initialize("https://app.example.org/path", { scopeRootDomain: "example.org", at: START }).resumed).toBe(true);
    expectError(() => scoped.initialize("https://app.example.org/path", { at: START }), "domain-scope boundary");
    expectError(
      () => new RunState(path.join(tmp, "bad-scope")).initialize("https://app.example.org", { scopeRootDomain: "example.net", at: START }),
      "must contain",
    );
  });

  it("repairs partial initialization but rejects corrupt ledgers", async () => {
    const partial = path.join(tmp, "partial");
    fs.mkdirSync(partial);
    fs.writeFileSync(path.join(partial, "origins.json"), "stale");
    expect(new RunState(partial).initialize("https://partial.example", { at: START }).resumed).toBe(false);
    fs.rmSync(path.join(partial, "origins.json"));
    expectError(() => new RunState(partial).initialize("https://partial.example", { at: START }));
    await expectAsyncError(() => new RunState(path.join(tmp, "missing")).saveVersions(["true"]));
  });
});

describe("origin ledger", () => {
  it("selects allowed origins and promotes candidates", () => {
    const selected = state.selectOrigin("https://example.com/other");
    expect(selected.origin).toBe("https://example.com:443");
    expect(selected.targetUrl).toBe("https://Example.COM/app?q=1");
    expect(selected.archiveAuthority).toBe("example.com");
    expect(selected.profileSlug).toBe("https-example.com-443");
    state.addOrigin("https://api.example.com/v1", "candidate", "inline-script", { at: START });
    expectError(() => state.selectOrigin("https://api.example.com"), "not allowed");
    state.addOrigin("https://api.example.com", "allowed", "scope-rule", { at: START });
    expect(state.selectOrigin("https://api.example.com").origin).toBe("https://api.example.com:443");
  });

  it("caps the ledger at five origins", () => {
    for (const host of ["a.example.com", "b.example.com", "c.example.com", "d.example.com"]) {
      state.addOrigin(`https://${host}`, "candidate", "test", { at: START });
    }
    expectError(() => state.addOrigin("https://e.example.com", "candidate", "test", { at: START }), "five-origin");
  });

  it("rejects unknown scopes", () => {
    expectError(() => state.addOrigin("https://x.example.com", "denied", "test", { at: START }), "allowed or candidate");
  });
});

describe("budgets and reservations", () => {
  it("rejects exhausted deadlines and over-budget reservations", () => {
    expectError(() => state.reserve("primary", "https://example.com", 1, "late", { at: at(15 * 60_000) }), "deadline");
    expectError(() => state.reserve("primary", "https://example.com", 201, "too-large", { at: START }), "available budget");
    expectError(
      () => state.reserve("primary", "https://example.com", 1, "too-long", { timeoutSeconds: 901, at: START }),
      "remaining run deadline",
    );
    expectError(() => state.reserve("nobody", "https://example.com", 1, "x", { at: START }), "primary or worker");
    expectError(() => state.reserve("primary", "https://example.com", 0, "x", { at: START }), "positive");
  });

  it("serializes reservations through the transactional store", () => {
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      try {
        ids.push(state.reserve("primary", "https://example.com", 40, `command-${i}`, { at: START }).id);
      } catch (err) {
        expect(err).toBeInstanceOf(ApiMakerError);
      }
    }
    expect(ids).toHaveLength(5);
    expect(manifest().usage.actors.primary).toBe(200);
    expect(Object.keys(manifest().reservations)).toHaveLength(5);
  });

  it("refunds on settle and appends command plus checkpoint events", () => {
    const reservation = state.reserve("primary", "https://example.com", 100, "browser", { at: START });
    const settled = state.settle(reservation.id, 0, {
      actual: 37,
      checkpointStage: "initial-browser",
      checkpointStatus: "completed",
      at: at(30_000),
    });
    expect(settled.actual).toBe(37);
    expect(manifest().usage.actors.primary).toBe(37);
    const events = fs.readFileSync(path.join(runPath, "commands.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l).event);
    expect(events).toEqual(["reserved", "settled"]);
    const checkpoints = fs.readFileSync(path.join(runPath, "checkpoints.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(checkpoints[checkpoints.length - 1]).toMatchObject({ stage: "initial-browser", status: "completed" });
  });

  it("rejects double settle and out-of-range actuals", () => {
    const reservation = state.reserve("primary", "https://example.com", 10, "x", { at: START });
    state.settle(reservation.id, 0, { actual: 5, at: START });
    expectError(() => state.settle(reservation.id, 0, { at: START }), "already settled");
    const other = state.reserve("primary", "https://example.com", 10, "y", { at: START });
    expectError(() => state.settle(other.id, 0, { actual: 11, at: START }), "between zero and the reservation");
    expectError(() => state.settle("missing", 0, { at: START }), "unknown reservation");
  });

  it("tracks the per-origin cap across actors", async () => {
    state.reserve("primary", "https://example.com", 200, "primary", { at: START });
    state.createHandoff("candidate-1", "https://example.com", 200, "supplied target", "public", null, null, null, ["GET"], ["raw exchange"], ["budget"], { at: START });
    state.reserve("worker", "https://example.com", 200, "worker", { candidateId: "candidate-1", at: START });
    expect(manifest().usage.origins["https://example.com:443"]).toBe(400);
    expect(state.available("worker", "https://example.com", START).available).toBe(0);
    await expectAsyncError(async () => {
      state.reserve("worker", "https://example.com", 1, "overflow", { candidateId: "candidate-1", at: START });
    }, "budget");
  });
});

describe("background candidates", () => {
  it("enforces grants, leases, and worker deadlines", () => {
    const handoff = state.createHandoff(...handoffArgs(), { at: START });
    expect(handoff.workerBudget).toBe(30);
    expectError(() => state.reserve("primary", "https://example.com", 1, "leased origin", { at: START }), "leased to background");
    expectError(() => state.finalize("completed", undefined, START), "leased candidates");
    expectError(() => state.reserve("worker", "https://example.com", 1, "missing ID", { at: START }), "candidate ID");
    expectError(
      () => state.reserve("worker", "https://example.com", 31, "over grant", { candidateId: "candidate-1", at: START }),
      "candidate budget",
    );
    expectError(
      () => state.reserve("worker", "https://example.com", 1, "late", { candidateId: "candidate-1", at: at(10 * 60_000) }),
      "deadline",
    );
  });

  it("ignores tampered handoff copies in favor of the authoritative lease", () => {
    state.createHandoff(...handoffArgs(), { at: START });
    const handoffPath = path.join(runPath, "candidates", "candidate-1", "handoff.json");
    const handoff = JSON.parse(fs.readFileSync(handoffPath, "utf-8"));
    handoff.budget.maxRequests = 200;
    handoff.budget.deadlineAt = new Date(START.getTime() + 15 * 60_000).toISOString();
    fs.writeFileSync(handoffPath, JSON.stringify(handoff));
    expectError(
      () => state.reserve("worker", "https://example.com", 31, "tampered grant", { candidateId: "candidate-1", at: START }),
      "candidate budget",
    );
    expectError(
      () => state.reserve("worker", "https://example.com", 1, "tampered deadline", { candidateId: "candidate-1", at: at(10 * 60_000) }),
      "deadline",
    );
  });

  it("derives usage from settled worker reservations on finish", () => {
    state.createHandoff(...handoffArgs(), { at: START });
    const reservation = state.reserve("worker", "https://example.com", 20, "worker probe", { candidateId: "candidate-1", at: START });
    state.settle(reservation.id, 0, { actual: 12, at: START });
    completeResult(path.join(runPath, "candidates", "candidate-1"), "rejected");
    const finished = state.finishCandidate("candidate-1", START);
    expect(finished.state).toBe("rejected");
    expect(JSON.parse(fs.readFileSync(path.join(runPath, "candidates", "candidate-1", "result.json"), "utf-8")).requestsUsed).toBe(12);
    expectError(() => state.finishCandidate("candidate-1", START), "not currently leased");
  });

  it("requires settled worker reservations and closed browsers", () => {
    state.createHandoff(...handoffArgs(), { at: START });
    const reservation = state.reserve("worker", "https://example.com", 10, "worker browser", { candidateId: "candidate-1", at: START });
    state.beginBrowser("worker-session", "worker", "https://example.com", reservation.id, START);
    state.settle(reservation.id, 0, { at: START });
    completeResult(path.join(runPath, "candidates", "candidate-1"), "rejected");
    expectError(() => state.finishCandidate("candidate-1", START), "active browser sessions");
    const evidence = shutdownEvidence("worker-session");
    state.finishBrowser("worker-session", "pages closed", evidence, START);
    expect(state.finishCandidate("candidate-1", START).state).toBe("rejected");
  });

  it("requires independent contained evidence for confirmed results", () => {
    state.createHandoff(...handoffArgs(), { at: START });
    const dir = path.join(runPath, "candidates", "candidate-1");
    completeResult(dir, "confirmed");
    expectError(() => state.finishCandidate("candidate-1", START), "independent durable evidence");

    const outside = path.join(tmp, "outside.txt");
    fs.writeFileSync(outside, "not candidate evidence");
    fs.symlinkSync(outside, path.join(dir, "escaped-link.txt"));
    completeResult(dir, "confirmed", { evidencePaths: ["escaped-link.txt"] });
    expectError(() => state.finishCandidate("candidate-1", START), "outside its directory");
    completeResult(dir, "confirmed", { evidencePaths: [outside] });
    expectError(() => state.finishCandidate("candidate-1", START), "outside its directory");

    for (const control of [".", "handoff.json", "result.json"]) {
      completeResult(dir, "confirmed", { evidencePaths: [control] });
      expectError(() => state.finishCandidate("candidate-1", START), "not independent evidence");
    }

    fs.mkdirSync(path.join(dir, "empty-evidence"));
    completeResult(dir, "confirmed", { evidencePaths: ["empty-evidence"] });
    expectError(() => state.finishCandidate("candidate-1", START), "independent durable evidence");

    fs.writeFileSync(path.join(dir, "proof.json"), "{}");
    completeResult(dir, "confirmed", { evidencePaths: ["proof.json"], confirmedContracts: "wrong type" });
    expectError(() => state.finishCandidate("candidate-1", START), "must be an array");
    completeResult(dir, "confirmed", { evidencePaths: ["proof.json"] });
    expect(state.finishCandidate("candidate-1", START).state).toBe("confirmed");
  });

  it("validates candidate identity and single-lease invariants", () => {
    for (const bad of [".", "..", "-leading", "a".repeat(81)]) {
      expectError(() => state.createHandoff(bad, "https://example.com", 1, "scope", "public", null, null, null, ["GET"], ["raw"], ["budget"], { at: START }), "candidate ID");
    }
    expectError(() => state.createHandoff("c1", "https://example.com", 0, "s", "public", null, null, null, [], [], [], { at: START }), "positive");
    state.createHandoff(...handoffArgs(), { at: START });
    expectError(() => state.createHandoff("candidate-1", "https://example.com", 1, "s", "public", null, null, null, [], [], [], { at: START }), "already exists");
    expectError(() => state.createHandoff("candidate-2", "https://example.com", 1, "s", "public", null, null, null, [], [], [], { at: START }), "one background candidate");
    expectError(() => state.finishCandidate("missing", START), "unknown candidate");
  });
});

describe("external commands and finalization", () => {
  it("blocks finalization while external commands are active", () => {
    const id = state.beginExternal("subfinder -d example.com", "subfinder", [], 10, START);
    expectError(() => state.finalize("completed", undefined, START), "active external commands");
    state.finishExternal(id, 0, START);
    expect(state.finalize("completed", undefined, START).status).toBe("completed");
    expectError(() => state.finalize("failed", undefined, START), "already finalized");
  });

  it("blocks finalization with outstanding reservations", () => {
    const reservation = state.reserve("primary", "https://example.com", 5, "x", { at: START });
    expectError(() => state.finalize("completed", undefined, START), "outstanding reservations");
    state.settle(reservation.id, 0, { at: START });
    expect(state.finalize("stopped", "done", START).status).toBe("stopped");
  });

  it("rejects unknown external commands and bad final states", () => {
    expectError(() => state.finishExternal("missing", 0, START), "unknown external command");
    expectError(() => state.finalize("done", undefined, START), "completed, stopped, or failed");
  });
});

describe("browser lifecycle", () => {
  it("commits reservation and browser state even when event logging fails", () => {
    fs.chmodSync(state.commandsPath, 0o400);
    const reservation = state.reserve("primary", "https://example.com", 10, "browser", { at: START });
    const browser = state.beginBrowser("projection-session", "primary", "https://example.com", reservation.id, START);
    expect(browser.status).toBe("active");
    expect(manifest().reservations[reservation.id]).toMatchObject({ status: "reserved" });
    expect(manifest().browserSessions["projection-session"]).toMatchObject({ status: "active" });
    fs.chmodSync(state.commandsPath, 0o600);
    const resumed = new RunState(runPath).state().manifest;
    expect(resumed.reservations[reservation.id]).toMatchObject({ status: "reserved" });
    expect(resumed.browserSessions["projection-session"]).toMatchObject({ status: "active" });
  });

  it("requires an active reservation to begin", () => {
    expectError(() => state.beginBrowser("s", "primary", "https://example.com", "missing", START), "active reservation");
    const reservation = state.reserve("primary", "https://example.com", 10, "browser", { at: START });
    state.settle(reservation.id, 0, { at: START });
    expectError(() => state.beginBrowser("s", "primary", "https://example.com", reservation.id, START), "active reservation");
    expectError(() => state.beginBrowser("", "primary", "https://example.com", reservation.id, START), "empty or too long");
  });

  it("validates shutdown evidence before closing", () => {
    const reservation = state.reserve("primary", "https://example.com", 10, "browser", { at: START });
    state.beginBrowser("evidence-session", "primary", "https://example.com", reservation.id, START);
    state.settle(reservation.id, 0, { at: START });
    expectError(() => state.finishBrowser("evidence-session", "done", null, START), "--evidence");
    expectError(() => state.finishBrowser("evidence-session", "done", path.join(runPath, "browser", "absent.json"), START), "missing");
    const malformed = shutdownEvidence("evidence-session", "malformed.json", "{not-json");
    expectError(() => state.finishBrowser("evidence-session", "done", malformed, START), "malformed");
    const outside = path.join(tmp, "outside-evidence.json");
    fs.writeFileSync(outside, JSON.stringify({ session: "evidence-session", contextClosed: true, remainingPages: 0 }));
    const escapedLink = path.join(runPath, "browser", "escaped-link.json");
    fs.symlinkSync(outside, escapedLink);
    expectError(() => state.finishBrowser("evidence-session", "done", escapedLink, START), "escapes the run directory");
    expectError(() => state.finishBrowser("evidence-session", "done", outside, START), "escapes the run directory");
    const mismatched = shutdownEvidence("evidence-session", "mismatched.json", { session: "other", contextClosed: true, remainingPages: 0 });
    expectError(() => state.finishBrowser("evidence-session", "done", mismatched, START), "session mismatch");
    const open = shutdownEvidence("evidence-session", "open.json", { session: "evidence-session", contextClosed: true, remainingPages: 2 });
    expectError(() => state.finishBrowser("evidence-session", "done", open, START), "remainingPages:0");
    const notClosed = shutdownEvidence("evidence-session", "not-closed.json", { session: "evidence-session", contextClosed: false, remainingPages: 0 });
    expectError(() => state.finishBrowser("evidence-session", "done", notClosed, START), "contextClosed:true");
    const evidence = shutdownEvidence("evidence-session");
    const closed = state.finishBrowser("evidence-session", "pages closed", evidence, START);
    expect(closed.status).toBe("closed");
    expect(closed.evidence).toBe("browser/shutdown-evidence.json");
    expectError(() => state.finishBrowser("evidence-session", "again", evidence, START), "not active");
  });

  it("blocks finalization until browsers close", () => {
    const reservation = state.reserve("primary", "https://example.com", 10, "browser", { at: START });
    state.beginBrowser("bounded-session", "primary", "https://example.com", reservation.id, START);
    state.settle(reservation.id, 0, { at: START });
    expectError(() => state.finalize("completed", undefined, START), "active browser sessions");
    state.finishBrowser("bounded-session", "pages closed", shutdownEvidence("bounded-session"), START);
    expect(state.finalize("completed", undefined, START).status).toBe("completed");
  });
});

describe("lists and URL validation", () => {
  it("validates URL lists against the selected origin", () => {
    const input = path.join(runPath, "urls.txt");
    fs.writeFileSync(input, "https://example.com/a\nhttps://example.com/b\n");
    const output = path.join(runPath, "out", "urls.txt");
    const result = state.validateUrls("https://example.com", input, output, 10);
    expect(result).toMatchObject({ origin: "https://example.com:443", count: 2 });
    expect(fs.statSync(output).mode & 0o777).toBe(0o600);
    fs.writeFileSync(input, "https://example.com/a\nhttps://api.example.com/b\n");
    expectError(() => state.validateUrls("https://example.com", input, output, 10), "outside selected exact origin");
    fs.writeFileSync(input, "https://example.com/a\nhttps://example.com/b\n");
    expectError(() => state.validateUrls("https://example.com", input, output, 1), "maximum is 1");
  });

  it("rejects compound nuclei IDs", () => {
    const ids = path.join(runPath, "ids.txt");
    fs.writeFileSync(ids, "graphql-detect,swagger-api\n");
    expectError(() => RunState.checkList(ids, 20, "nuclei-id"), "without commas");
    fs.writeFileSync(ids, "swagger-api\n");
    expect(RunState.checkList(ids, 20, "nuclei-id").count).toBe(1);
    fs.writeFileSync(ids, "a\nb\n");
    expectError(() => RunState.checkList(ids, 1), "maximum is 1");
  });
});

describe("external command validation", () => {
  it("limits external curl to the archive provider", () => {
    expectError(() => state.validateExternalCommand(["curl", "https://example.com/status"]), "unapproved provider");
    expectError(() => state.validateExternalCommand(["subfinder", "-d", "example.com", "-silent"]), "scope root domain");
    state.validateExternalCommand(
      ["curl", "--globoff", "--max-time", "20", "https://web.archive.org/cdx/search/cdx?url=example.com"],
      25,
    );
    expectError(
      () =>
        state.validateExternalCommand(
          ["curl", "--globoff", "--max-time", "20", "https://web.archive.org/cdx/search/cdx?url=example.com"],
          26,
        ),
      "at most 25 seconds",
    );
  });

  it("scopes subfinder to the explicit root domain and passive flags", () => {
    const scoped = new RunState(path.join(tmp, "domain-scope"));
    scoped.initialize("https://app.example.org", { at: START, scopeRootDomain: "Example.ORG." });
    scoped.validateExternalCommand(["subfinder", "-d", "example.org", "-silent", "-rl", "2", "-max-time", "1"], 65);
    expectError(() => scoped.validateExternalCommand(["subfinder", "-d", "other.example.org", "-silent"]), "scope root domain");
    for (const forbidden of ["-active", "-nW", "-dL"]) {
      expectError(
        () => scoped.validateExternalCommand(["subfinder", "-d", "example.org", forbidden, "input.txt"]),
        "passive",
      );
    }
    expectError(
      () => scoped.validateExternalCommand(["subfinder", "-d", "example.org", "-rl", "3", "-max-time", "1"], 65),
      "must not exceed 2",
    );
    expectError(
      () => scoped.validateExternalCommand(["subfinder", "-d", "example.org", "-rl", "2", "-max-time", "2"], 65),
      "one minute",
    );
    expectError(
      () => scoped.validateExternalCommand(["subfinder", "-d", "example.org", "-rl", "2", "-max-time", "1"], 66),
      "65 seconds",
    );
  });
});

describe("target command validation", () => {
  it("pins curl to one exact non-redirecting URL", () => {
    const selected = state.selectOrigin("https://example.com");
    state.validateTargetCommand(
      ["curl", "--globoff", "-fsS", "--max-time", "15", "--max-redirs", "0", "https://example.com/status"],
      selected,
      null,
      1,
      20,
    );
    expectError(() => state.validateTargetCommand(["curl", "https://api.example.com/status"], selected, null), "outside selected exact origin");
    expectError(
      () => state.validateTargetCommand(["curl", "--url=https://api.example.com/status"], selected, null),
      "outside selected exact origin",
    );
    expectError(
      () => state.validateTargetCommand(["curl", "-L", "https://example.com/status"], selected, null),
      "without redirects",
    );
    expectError(
      () => state.validateTargetCommand(["curl", "--globoff", "--max-time", "15", "--max-redirs", "0", "https://example.com/status"], selected, null, 0, 20),
      "below derived maximum",
    );
  });

  it("parses compact and equals flags and rejects missing option values", () => {
    const selected = state.selectOrigin("https://example.com");
    const base = ["curl", "--globoff", "--max-time=30", "--max-redirs=0"];
    state.validateTargetCommand([...base, "-HHost: example.com:443", `--url=${selected.origin}/status`], selected, null, 1, 35);
    state.validateTargetCommand([...base, "-H=Host: example.com:443", selected.origin], selected, null, 1, 35);
    expectError(() => state.validateTargetCommand([...base, "--url"], selected, null, 1, 35), "missing its value");
    expectError(() => state.validateTargetCommand([...base, selected.origin, "-H"], selected, null, 1, 35), "missing its value");
  });

  it("enforces every uniform target tool boundary", () => {
    const selected = state.selectOrigin("https://example.com");
    const curl = ["curl", "--globoff", "--max-time", "30", "--max-redirs", "0", selected.origin];
    state.validateTargetCommand(curl, selected, null, 1, 35);
    expectError(() => state.validateTargetCommand(curl.with(3, "31"), selected, null, 1, 35), "30 seconds");
    expectError(() => state.validateTargetCommand(curl, selected, null, 1, 36), "35 seconds");
    expectError(() => state.validateTargetCommand(curl.with(5, "1"), selected, null, 1, 35), "max-redirs 0");

    const httpx = ["httpx", "-u", selected.origin, "-nfs", "-timeout", "10", "-retries", "0", "-rl", "2", "-t", "2"];
    state.validateTargetCommand(httpx, selected, null, 1, 30);
    for (const [index, value, message] of [[5, "11", "10 seconds"], [9, "3", "between 1 and 2"], [11, "3", "concurrency"]] as const) {
      expectError(() => state.validateTargetCommand(httpx.with(index, value), selected, null, 1, 30), message);
    }
    expectError(() => state.validateTargetCommand(httpx, selected, null, 1, 31), "30 seconds");

    const katana = ["katana", "-u", selected.origin, "-dr", "-cs", selected.scopeRegex, "-rl", "2", "-c", "2", "-p", "2", "-retry", "0", "-d", "3", "-mdp", "80", "-ct", "38s"];
    state.validateTargetCommand(katana, selected, null, 76, 45);
    for (const index of [7, 9, 11]) expectError(() => state.validateTargetCommand(katana.with(index, "3"), selected, null, 76, 45), "at most 2");
    expectError(() => state.validateTargetCommand(katana, selected, null, 76, 46), "45 seconds");

    const ids = path.join(runPath, "boundary-ids.txt");
    fs.writeFileSync(ids, "swagger-api\n");
    const nuclei = ["nuclei", "-u", selected.origin, "-id", ids, "-pt", "http", "-dr", "-disable-update-check", "-retries", "0", "-rl", "2", "-c", "2", "-bs", "2", "-mt", "60s"];
    state.validateTargetCommand(nuclei, selected, null, 120, 65);
    for (const index of [12, 14, 16]) expectError(() => state.validateTargetCommand(nuclei.with(index, "3"), selected, null, 120, 65), "at most 2");
    expectError(() => state.validateTargetCommand(nuclei, selected, null, 120, 59), "must cover max-time");
    expectError(() => state.validateTargetCommand(nuclei, selected, null, 120, 66), "at most 65 seconds");

    const words = path.join(runPath, "boundary-words.txt");
    fs.writeFileSync(words, Array.from({ length: 25 }, (_, index) => `word-${index}`).join("\n"));
    const ffuf = ["ffuf", "-w", words, "-u", `${selected.origin}/FUZZ`, "-rate", "2", "-t", "2", "-maxtime", "60"];
    state.validateTargetCommand(ffuf, selected, null, 25, 65);
    for (const [index, value, message] of [[6, "3", "rate"], [8, "3", "threads"], [10, "61", "60 seconds"]] as const) {
      expectError(() => state.validateTargetCommand(ffuf.with(index, value), selected, null, 25, 65), message);
    }
    expectError(() => state.validateTargetCommand(ffuf, selected, null, 25, 66), "65 seconds");
    fs.appendFileSync(words, "\nextra");
    expectError(() => state.validateTargetCommand(ffuf, selected, null, 26, 65), "1-25 entries");
  });

  it("requires -disable-update-check on every managed nuclei command", () => {
    const selected = state.selectOrigin("https://example.com");
    const ids = path.join(runPath, "disable-update-check-ids.txt");
    fs.writeFileSync(ids, "swagger-api\n");
    const withoutFlag = ["nuclei", "-u", selected.origin, "-id", ids, "-pt", "http", "-dr", "-retries", "0", "-rl", "2", "-c", "2", "-bs", "2", "-mt", "60s"];
    expectError(() => state.validateTargetCommand(withoutFlag, selected, null, 120, 65), "disable-update-check");
    const withFlag = ["nuclei", "-u", selected.origin, "-id", ids, "-pt", "http", "-dr", "-disable-update-check", "-retries", "0", "-rl", "2", "-c", "2", "-bs", "2", "-mt", "60s"];
    state.validateTargetCommand(withFlag, selected, null, 120, 65);
  });

  it("allows only bodyless GET and HEAD curl requests", () => {
    const selected = state.selectOrigin("https://example.com");
    const base = ["--globoff", "--max-time", "15", "--max-redirs", "0"];
    for (const method of [["-XPOST"], ["-sXPOST"], ["-X", "PUT"], ["--request=PATCH"], ["--request", "DELETE"]]) {
      expectError(() => state.validateTargetCommand(["curl", ...base, ...method, selected.origin], selected, null, 1, 20), "GET or HEAD");
    }
    for (const body of [["-dvalue"], ["-sdvalue"], ["--data", "value"], ["--json={}"], ["-Ffield=value"], ["--form-string", "field=value"], ["-Tfile"]]) {
      expectError(() => state.validateTargetCommand(["curl", ...base, ...body, selected.origin], selected, null, 1, 20), "request bodies");
    }
    state.validateTargetCommand(["curl", ...base, "-XHEAD", selected.origin], selected, null, 1, 20);
    state.validateTargetCommand(["curl", ...base, "-X", "GET", selected.origin], selected, null, 1, 20);
    for (const escape of ["-sL", "-sKconfig", "-sxproxy.example"]) {
      expectError(() => state.validateTargetCommand(["curl", ...base, escape, selected.origin], selected, null, 1, 20));
    }
    for (const bundled of ["-kXPOST", "-kdvalue"]) {
      expectError(() => state.validateTargetCommand(["curl", ...base, bundled, selected.origin], selected, null, 1, 20));
    }
  });

  it("applies the same read-only curl contract to external archive requests", () => {
    const base = ["curl", "--globoff", "--max-time", "20"];
    const url = "https://web.archive.org/cdx/search/cdx?url=example.com";
    for (const option of ["-XPOST", "-sXPOST", "-dvalue", "-sdvalue", "-kXPOST", "-kdvalue", "--json={}", "-sL", "-sKconfig", "-sxproxy.example"]) {
      expectError(() => state.validateExternalCommand([...base, option, url], 25));
    }
    state.validateExternalCommand([...base, "-XHEAD", url], 25);
  });

  it("pins nmap to the validated host and port", () => {
    const selected = state.selectOrigin("https://example.com");
    const argv = ["nmap", "-Pn", "-sV", "--version-light", "--max-retries", "0", "--scan-delay", "1s", "--max-rate", "1", "--host-timeout", "20s", "-p", "443", "example.com"];
    state.validateTargetCommand(argv, selected, null, 20, 25);
    for (const [index, value] of [[7, "0.9s"], [9, "2"], [11, "21s"]] as const) {
      expectError(() => state.validateTargetCommand(argv.with(index, value), selected, null, 20, 25), "rate 1");
    }
    expectError(() => state.validateTargetCommand(argv, selected, null, 20, 19), "must cover host-timeout");
    expectError(() => state.validateTargetCommand(argv, selected, null, 20, 26), "at most 25 seconds");
    expectError(
      () => state.validateTargetCommand(["nmap", "-p", "8443", "example.com"], selected, null),
      "validated origin port",
    );
    expectError(
      () => state.validateTargetCommand(["nmap", "-iL=hosts.txt", "-p", "443", "example.com"], selected, null),
      "extra host inputs",
    );
  });

  it("rejects the deleted page-fetch wrapper", () => {
    const selected = state.selectOrigin("https://example.com");
    const ok = writeAction("page-fetch.json", { url: "/api/status", redirect: "manual", reuseCurrentPage: true });
    expectError(() => state.validateTargetCommand(["page-fetch.sh"], selected, ok), "cannot be derived");
  });

  it("derives request maximums before launch", () => {
    const selected = state.selectOrigin("https://example.com");
    const urls = path.join(runPath, "urls.txt");
    fs.writeFileSync(urls, "https://example.com/a\nhttps://example.com/b\n");
    const argv = ["httpx", "-l", urls, "-nfs", "-timeout", "10", "-retries", "0", "-rate-limit", "2", "-threads", "2"];
    expectError(() => state.validateTargetCommand(argv, selected, null, 1, 30), "below derived maximum");
    expectError(
      () =>
        state.validateTargetCommand(
          ["katana", "-u", selected.origin, "-dr", "-cs", selected.scopeRegex, "-rl", "2", "-c", "2", "-p", "2", "-retry", "0", "-d", "3", "-mdp", "80", "-ct", "2s"],
          selected,
          null,
          3,
          10,
        ),
      "below derived maximum",
    );
    const words = path.join(runPath, "words.txt");
    fs.writeFileSync(words, "one\ntwo\nthree\n");
    expectError(
      () =>
        state.validateTargetCommand(
          ["ffuf", "-w", words, "-u", `${selected.origin}/FUZZ`, "-rate", "2", "-t", "2", "-maxtime", "60"],
          selected,
          null,
          2,
          65,
        ),
      "below derived maximum",
    );
  });

  it("rejects authority header overrides while allowing exact matches", () => {
    const selected = state.selectOrigin("https://example.com");
    const words = path.join(runPath, "header-words.txt");
    fs.writeFileSync(words, "one\n");
    const ids = path.join(runPath, "header-ids.txt");
    fs.writeFileSync(ids, "swagger-api\n");
    const commands: Array<[string[], number, number]> = [
      [["curl", "--globoff", "--max-time", "15", "--max-redirs", "0", "-H", "Host: sibling.example", selected.origin], 1, 20],
      [["httpx", "-u", selected.origin, "-nfs", "-timeout", "10", "-retries", "0", "-rl", "2", "-t", "2", "-H", "Host: sibling.example"], 1, 30],
      [["katana", "-u", selected.origin, "-dr", "-cs", selected.scopeRegex, "-rl", "2", "-c", "2", "-p", "2", "-retry", "0", "-d", "3", "-mdp", "80", "-ct", "38s", "-H", "Host: sibling.example"], 76, 45],
      [["nuclei", "-u", selected.origin, "-id", ids, "-pt", "http", "-dr", "-disable-update-check", "-retries", "0", "-rl", "2", "-c", "2", "-bs", "2", "-mt", "60s", "-H", "Host: sibling.example"], 120, 65],
      [["ffuf", "-w", words, "-u", `${selected.origin}/FUZZ`, "-rate", "2", "-t", "2", "-maxtime", "60", "-H", ":authority: sibling.example"], 1, 65],
    ];
    for (const [argv, requests, timeout] of commands) {
      expectError(() => state.validateTargetCommand(argv, selected, null, requests, timeout), "exact authority");
    }
    state.validateTargetCommand(
      ["curl", "--globoff", "--max-time", "15", "--max-redirs", "0", "-H", "Host: example.com:443", selected.origin],
      selected,
      null,
      1,
      20,
    );
  });

  it("rejects the deleted playwright wrapper", () => {
    const selected = state.selectOrigin("https://example.com");
    const action = writeAction("browser-action.json", { type: "none", waitAfterMs: 1000 });
    expectError(
      () => state.validateTargetCommand(["playwright-cli", "-s=bounded-session", "run-code", "x"], selected, action, 100, 60, "initial-browser"),
      "cannot be derived",
    );
  });

  it("rejects subfinder, unknown tools, and scanner configs", () => {
    const selected = state.selectOrigin("https://example.com");
    expectError(() => state.validateTargetCommand(["subfinder", "-d", "example.com"], selected, null), "passive external");
    expectError(() => state.validateTargetCommand(["masscan", selected.origin], selected, null), "cannot be derived");
    const ids = path.join(runPath, "config-ids.txt");
    fs.writeFileSync(ids, "swagger-api\n");
    expectError(
      () =>
        state.validateTargetCommand(
          ["nuclei", "-u", selected.origin, "-id", ids, "-pt", "http", "-dr", "-disable-update-check", "-retries", "0", "-rl", "2", "-c", "2", "-bs", "2", "-mt", "2s", "-config", "custom.yaml"],
          selected,
          null,
          120,
          65,
        ),
      "explicit config",
    );
  });
});

describe("execute", () => {
  it("fully settles a worker reservation when setup fails after reserve", async () => {
    state.createHandoff(...handoffArgs(), { at: START });
    const originalReserve = state.reserve.bind(state);
    (state as unknown as { reserve: RunState["reserve"] }).reserve = ((...args: Parameters<RunState["reserve"]>) => {
      const reservation = originalReserve(...args);
      fs.rmSync(state.candidatesPath);
      return reservation;
    }) as RunState["reserve"];
    const selected = state.selectOrigin("https://example.com");
    await expectAsyncError(() => state.execute(
      ["curl", "--globoff", "--max-time", "15", "--max-redirs", "0", selected.origin],
      {
        name: "worker-curl", timeoutSeconds: 20, actor: "worker", origin: selected.origin,
        requests: 1, external: false, candidateId: "candidate-1", at: START,
      },
    ), "missing or invalid state file");
    const reservations = Object.values(manifest().reservations) as Array<Record<string, unknown>>;
    expect(reservations).toHaveLength(1);
    expect(reservations[0]).toMatchObject({ status: "settled", actual: 1, exitStatus: 127 });
  });

  it("rejects unmanaged executables before touching state", async () => {
    await expectAsyncError(
      () => state.execute(["python3", "--version"], { name: "x", timeoutSeconds: 5, external: true }),
      "not managed",
    );
    expect(manifest().reservations).toEqual({});
    expect(manifest().externalCommands).toEqual({});
  });

  it("validates derived maximums before launching or reserving", async () => {
    const selected = state.selectOrigin("https://example.com");
    const urls = path.join(runPath, "execute-urls.txt");
    fs.writeFileSync(urls, "https://example.com/a\nhttps://example.com/b\n");
    await expectAsyncError(
      () =>
        state.execute(
          ["httpx", "-l", urls, "-nfs", "-timeout", "10", "-retries", "0", "-rate-limit", "2", "-threads", "2"],
          { name: "bounded-httpx", timeoutSeconds: 30, actor: "primary", origin: selected.origin, requests: 1, external: false },
        ),
      "below derived maximum",
    );
    expect(manifest().reservations).toEqual({});
    expect(manifest().usage.actors.primary).toBe(0);
  });

  it("rejects deleted browser wrappers as unmanaged without touching state", async () => {
    const selected = state.selectOrigin("https://example.com");
    const stdin = writeAction("fetch.json", { url: "/status", redirect: "manual", reuseCurrentPage: true });
    await expectAsyncError(
      () =>
        state.execute(["page-fetch.sh"], {
          name: "fetch",
          timeoutSeconds: 10,
          actor: "primary",
          origin: selected.origin,
          requests: 1,
          external: false,
          stdinPath: stdin,
          at: START,
        }),
      "not managed",
    );
    expect(manifest().reservations).toEqual({});
    expect(manifest().usage.actors.primary).toBe(0);
  });

  it("rejects playwright-cli execution as unmanaged without reserving", async () => {
    const selected = state.selectOrigin("https://example.com");
    const action = writeAction("browser-action-bound.json", { type: "none", waitAfterMs: 1000 });
    const before = manifest();
    const status = await state.execute(
      ["playwright-cli", "-s=bound-session", "run-code", "tampered"],
      {
        name: "initial-browser",
        timeoutSeconds: 10,
        actor: "primary",
        origin: selected.origin,
        requests: 100,
        external: false,
        stdinPath: action,
        at: START,
      },
    ).catch((err: unknown) => err);
    expect(status).toBeInstanceOf(ApiMakerError);
    expect(manifest().reservations).toEqual(before.reservations);
  });
});

describe("tool versions and scanner isolation", () => {
  it("records versions and enforces require-all", async () => {
    const payload = await state.saveVersions(["true", "missing-tool-xyz"]);
    expect(typeof payload.capturedAt).toBe("string");
    expect(payload.tools["missing-tool-xyz"]!.available).toBe(false);
    expect(fs.existsSync(path.join(runPath, "tool-versions.json"))).toBe(true);
    await expectAsyncError(() => state.saveVersions(["missing-tool-xyz"], true), "required tools unavailable");
  });

  it("isolates nuclei against a read-only catalog mirror", async () => {
    const fakeHome = path.join(tmp, "nuclei-home");
    const catalog = path.join(fakeHome, "nuclei-templates", "http");
    fs.mkdirSync(catalog, { recursive: true });
    fs.writeFileSync(path.join(catalog, "swagger-api.yaml"), "id: swagger-api\n");
    const selected = state.selectOrigin("https://example.com");
    const ids = path.join(runPath, "nuclei-catalog-ids.txt");
    fs.writeFileSync(ids, "swagger-api\n");
    const argv = ["nuclei", "-u", selected.origin, "-id", ids, "-pt", "http", "-dr", "-disable-update-check", "-retries", "0", "-rl", "2", "-c", "2", "-bs", "2", "-mt", "2s"];
    const previousHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      const status = await state.execute(argv, {
        name: "nuclei-focused",
        timeoutSeconds: 7,
        actor: "primary",
        origin: selected.origin,
        requests: 120,
        external: false,
        at: START,
      });
      expect(typeof status).toBe("number");
      const reservations = Object.values(manifest().reservations) as Array<Record<string, any>>;
      expect(reservations).toHaveLength(1);
      expect(reservations[0]).toMatchObject({ status: "settled", exitStatus: status });
      const link = path.join(runPath, ".scanner-config-isolation", "nuclei-templates");
      expect(fs.statSync(link).isDirectory()).toBe(true);
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(false);
      const mirrored = path.join(link, "http", "swagger-api.yaml");
      expect(fs.lstatSync(mirrored).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(mirrored)).toBe(fs.realpathSync(path.join(catalog, "swagger-api.yaml")));
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  }, 20000);

  it("fails closed without a nuclei catalog and leaves usage unchanged", async () => {
    const emptyHome = path.join(tmp, "nuclei-empty-home");
    fs.mkdirSync(emptyHome);
    const selected = state.selectOrigin("https://example.com");
    const ids = path.join(runPath, "nuclei-ids.txt");
    fs.writeFileSync(ids, "swagger-api\n");
    const argv = ["nuclei", "-u", selected.origin, "-id", ids, "-pt", "http", "-dr", "-disable-update-check", "-retries", "0", "-rl", "2", "-c", "2", "-bs", "2", "-mt", "2s"];
    const before = manifest();
    const previousHome = process.env.HOME;
    process.env.HOME = emptyHome;
    try {
      await expectAsyncError(
          () =>
            state.execute(argv, {
              name: "nuclei-focused",
              timeoutSeconds: 7,
              actor: "primary",
              origin: selected.origin,
              requests: 120,
              external: false,
              at: START,
            }),
        "catalog is unavailable",
      );
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
    expect(manifest().usage).toEqual(before.usage);
  });
});

describe("run paths", () => {
  it("derives slugged timestamped paths", () => {
    const p = chooseRunPath("https://Example.COM/app", tmp, START);
    expect(p.startsWith(tmp)).toBe(true);
    expect(path.basename(p)).toBe("https-example.com-443-20260905T120000.000000Z");
  });
});
