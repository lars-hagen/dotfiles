import { expect, mock, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const schema = () => ({});
mock.module("@earendil-works/pi-ai", () => ({
  Type: { Object: schema, Array: schema, String: schema, Optional: schema, Union: schema, Literal: schema },
}));
mock.module("@earendil-works/pi-coding-agent", () => ({ defineTool: (tool: unknown) => tool }));

type Result = { content: Array<{ text: string }>; details: { files: number; part: number | null; parts: number; returnedBytes: number; totalBytes: number } };
type Tool = { execute: (id: string, params: { paths: string[]; part?: 1 | 2 }, signal: undefined, update: undefined, ctx: { cwd: string }) => Promise<Result> };

async function loadTool(): Promise<Tool> {
  const extensionPath = join(import.meta.dir, "../extensions/audit-read.ts");
  const extension = (await import(extensionPath)).default as (pi: { registerTool(tool: Tool): void }) => void;
  let tool: Tool | undefined;
  extension({ registerTool: registered => { tool = registered; } });
  if (!tool) throw new Error("audit_read was not registered");
  return tool;
}

test("audit_read returns both complete ordered halves and retains full-file reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "audit-read-test-"));
  try {
    await writeFile(join(root, "audit-packed.txt"), "File: 000-task/000-task.txt\nQuestion æøå\nFile: source.c\n1: int value;\n2: int more;\n");
    const tool = await loadTool();
    const read = (part?: 1 | 2) => tool.execute("call", { paths: ["audit-packed.txt"], part }, undefined, undefined, { cwd: root });
    const [full, first, second] = await Promise.all([read(), read(1), read(2)]);
    expect(first.content[0].text + second.content[0].text).toBe(full.content[0].text);
    expect(first.content[0].text).toContain("File: 000-task/000-task.txt");
    expect(first.content[0].text.endsWith("\n")).toBe(true);
    expect(second.content[0].text.length).toBeGreaterThan(0);
    expect(first.details.part).toBe(1);
    expect(second.details.part).toBe(2);
    expect(first.details.returnedBytes + second.details.returnedBytes).toBe(full.details.totalBytes);
    expect(full.details.parts).toBe(1);
    await expect(tool.execute("call", { paths: ["../outside"] }, undefined, undefined, { cwd: root })).rejects.toThrow("path escapes");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("extension keeps Pi runtime imports and its path guard", async () => {
  const source = await readFile(join(import.meta.dir, "../extensions/audit-read.ts"), "utf8");
  expect(source).toContain('from "@earendil-works/pi-ai"');
  expect(source).toContain('from "@earendil-works/pi-coding-agent"');
  expect(source).toContain('rel.startsWith("..")');
});
