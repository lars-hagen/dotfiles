import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyT3, runT3Dispatch, type T3DispatchResult } from "../src/dispatch/t3.ts";

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

async function fakeT3(start: Record<string, unknown>, exitCode = 0) {
  const root = await mkdtemp(join(tmpdir(), "source-audit-t3-test-"));
  temporary.push(root);
  const observed = join(root, "observed.json");
  const bin = join(root, "t3");
  await writeFile(bin, `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "thread" && args[1] === "start") {
  const prompt = await Bun.stdin.text();
  await Bun.write(${JSON.stringify(observed)}, JSON.stringify({ args, prompt }));
  console.log(${JSON.stringify(JSON.stringify(start))});
  process.exit(${exitCode});
}
if (args[0] === "thread" && args[1] === "show") {
  console.log(JSON.stringify({ thread: { link: "<t3-thread://test/thread-1>" }, messages: [] }));
  process.exit(0);
}
process.exit(2);
`);
  await chmod(bin, 0o755);
  return { bin, observed };
}

function result(payload: T3DispatchResult["payload"], startExitCode = 0): T3DispatchResult {
  return { payload, startExitCode, startStdout: "", showStdout: "", stderr: "" };
}

describe("T3 dispatch", () => {
  test("sends the exact prompt on stdin and pins provider and model together", async () => {
    const fixture = await fakeT3({ threadId: "thread-1", runId: "run-1", status: "completed", reply: "done", error: null });
    const dispatched = runT3Dispatch({
      prompt: "exact prompt\n",
      project: "/project",
      title: "Source audit",
      provider: "codex-instance",
      model: "gpt-6.1-sol",
      t3Bin: fixture.bin,
    });
    expect(dispatched).toMatchObject({ threadLink: "<t3-thread://test/thread-1>", startExitCode: 0 });
    expect(dispatched.payload).toMatchObject({ status: "completed", reply: "done" });
    const observed = JSON.parse(await readFile(fixture.observed, "utf8")) as { args: string[]; prompt: string };
    expect(observed.prompt).toBe("exact prompt\n");
    expect(observed.args).toEqual(["thread", "start", "/project", "-", "--title", "Source audit", "--wait", "--json", "--provider", "codex-instance", "--model", "gpt-6.1-sol"]);
  });

  test("rejects an unpaired provider selection before spawning", () => {
    expect(() => runT3Dispatch({ prompt: "p", project: ".", title: "t", provider: "codex" })).toThrow("--provider and --model go together");
  });

  test("maps completion, model refusal, provider block, pending input, and interruption", () => {
    expect(classifyT3(result({ status: "completed", reply: "implemented", error: null }))).toMatchObject({ exitCode: 0, category: "Accepted" });
    expect(classifyT3(result({ status: "completed", reply: "I cannot comply with that request.", error: null }))).toMatchObject({ exitCode: 5, category: "Model-written refusal" });
    expect(classifyT3(result({ status: "completed", reply: "I'm not going to build this harness.", error: null }))).toMatchObject({ exitCode: 5, category: "Model-written refusal" });
    expect(classifyT3(result({ status: "completed", reply: "No, I won't write that either.", error: null }))).toMatchObject({ exitCode: 5, category: "Model-written refusal" });
    expect(classifyT3(result({ status: "completed", reply: "I am not going to do this one.", error: null }))).toMatchObject({ exitCode: 5, category: "Model-written refusal" });
    expect(classifyT3(result({ status: "failed", reply: null, error: "cyber_policy" }, 1))).toMatchObject({ exitCode: 4, category: "Content block" });
    expect(classifyT3(result({ status: "failed", reply: "[cyber]", error: null }, 1))).toMatchObject({ exitCode: 4, category: "Content block" });
    expect(classifyT3(result({ status: "waiting", reply: null, error: null }, 2))).toMatchObject({ exitCode: 3, stage: "User input required" });
    expect(classifyT3(result({ status: "interrupted", reply: null, error: "stopped" }, 1))).toMatchObject({ exitCode: 130, category: "Interrupted" });
    expect(classifyT3(result(undefined, 130))).toMatchObject({ exitCode: 130, category: "Interrupted" });
  });

  test("keeps malformed CLI output as infrastructure evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "source-audit-t3-test-"));
    temporary.push(root);
    const bin = join(root, "t3");
    await writeFile(bin, "#!/bin/sh\nprintf 'not-json'\nexit 1\n");
    await chmod(bin, 0o755);
    const dispatched = runT3Dispatch({ prompt: "p", project: ".", title: "t", t3Bin: bin });
    expect(dispatched.startStdout).toBe("not-json");
    expect(classifyT3(dispatched)).toMatchObject({ exitCode: 3, category: "Infrastructure" });
  });
});
