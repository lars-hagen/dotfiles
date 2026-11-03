import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createCipheriv, pbkdf2Sync, createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decryptKey, loadSQLCipher, parseArgs, positiveInt, ReadOnlyDatabase, readCommand, timestamp } from "./signal";

describe("arguments and dates, before any Keychain access", () => {
  test("requires an explicit chat for messages and text for search", () => {
    expect(() => parseArgs(["messages"])).toThrow("requires");
    expect(() => parseArgs(["search", "--query", " "])).toThrow("nonempty");
    expect(() => parseArgs(["messages", "--chat", "a", "--conversation", "b"])).toThrow("not both");
  });
  test("rejects unknown, duplicate, missing, and command-inapplicable options", () => {
    for (const args of [
      ["stats", "--query", "secret"], ["stats", "--bad", "x"],
      ["conversations", "--limit"], ["conversations", "--limit", "3", "--limit", "2"],
      ["search", "--query", "x", "--offset", "3"],
    ]) expect(() => parseArgs(args)).toThrow();
  });
  test("enforces bounded integers", () => {
    expect(positiveInt("200", "limit")).toBe(200);
    expect(positiveInt("0", "offset", 0)).toBe(0);
    for (const value of ["0", "201", "1.5", "1e2", "-1", "NaN"]) expect(() => positiveInt(value, "limit")).toThrow();
  });
  test("validates calendar dates and explicit timezones", () => {
    expect(timestamp("2026-10-31")).toBe(Date.UTC(2026, 9, 31));
    expect(timestamp("2026-10-31T12:00:00+01:00")).toBe(Date.UTC(2026, 9, 31, 11));
    for (const value of ["2026-02-30", "2026-10-31T12:00:00", "yesterday", "2026-13-01"]) expect(() => timestamp(value)).toThrow();
    expect(() => parseArgs(["messages", "--chat", "a", "--since", "2026-10-31", "--before", "2026-10-30"])).toThrow("precede");
    expect(() => parseArgs(["messages", "--chat", "a", "--before-id", "2"])).toThrow("requires");
    expect(() => parseArgs(["search", "--query", "a\0b"])).toThrow("NUL");
  });
});

describe("Electron macOS v10 key unwrapping", () => {
  test("decrypts a synthetic key and clears supplied secret buffers", () => {
    const password = Buffer.from("fixture-password");
    const wrapping = pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
    const cipher = createCipheriv("aes-128-cbc", wrapping, Buffer.alloc(16, 32));
    const plain = "ab".repeat(32);
    const encrypted = Buffer.concat([Buffer.from("v10"), cipher.update(plain), cipher.final()]);
    const result = decryptKey(encrypted, password);
    expect(result.toString()).toBe(plain);
    expect(password.every(byte => byte === 0)).toBe(true);
    result.fill(0); wrapping.fill(0);
  });
  test("errors do not contain secret input", () => {
    const password = Buffer.from("not-for-logs");
    expect(() => decryptKey(Buffer.from("v11not-a-key"), password)).toThrow("Secret values withheld");
    expect(password.every(byte => byte === 0)).toBe(true);
  });
});

const libraryPath = "/Applications/Signal.app/Contents/Resources/app.asar.unpacked/node_modules/@signalapp/sqlcipher/prebuilds/darwin-arm64/@signalapp+sqlcipher.node";
const hasLibrary = process.platform === "darwin" && process.arch === "arm64" && existsSync(libraryPath);

describe.skipIf(!hasLibrary)("bundled SQLCipher against synthetic local history", () => {
  let dir: string, file: string;
  let lib: ReturnType<typeof loadSQLCipher>;
  let db: ReadOnlyDatabase;
  let hash: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "signal-fixture-"));
    file = join(dir, "db.sqlite");
    const fixture = new Database(file);
    fixture.exec(`CREATE TABLE conversations(id TEXT PRIMARY KEY,json TEXT);
      CREATE TABLE messages(id TEXT PRIMARY KEY,conversationId TEXT,sent_at INTEGER,type TEXT,body TEXT,json TEXT);`);
    for (const [id, name, active] of [["a", "Søren", 30], ["b", "Work", 20], ["c", "Duplicate", 10], ["d", "Duplicate", 0]] as const) {
      fixture.prepare("INSERT INTO conversations VALUES(?,?)").run(id, JSON.stringify({ name, type: "private", active_at: active, unreadCount: 2 }));
    }
    const insert = fixture.prepare("INSERT INTO messages VALUES(?,?,?,?,?,?)");
    insert.run("1", "a", timestamp("2026-10-01"), "incoming", "old hello", JSON.stringify({ sourceServiceId: "sender-a" }));
    insert.run("2", "a", timestamp("2026-10-30"), "outgoing", "æ ø å, 100%_literal", "{}");
    insert.run("3", "a", timestamp("2026-10-31"), "incoming", null, JSON.stringify({ attachments: [{ contentType: "image/png" }] }));
    insert.run("4", "b", timestamp("2026-10-31"), "incoming", "hello team", "{}");
    fixture.close();
    hash = createHash("sha256").update(readFileSync(file)).digest("hex");
    lib = loadSQLCipher(libraryPath);
    db = new ReadOnlyDatabase(lib, file);
    db.query("PRAGMA query_only=ON");
  });
  afterAll(() => {
    db?.close(); lib?.close();
    const after = createHash("sha256").update(readFileSync(file)).digest("hex");
    rmSync(dir, { recursive: true, force: true });
    expect(after).toBe(hash);
  });
  test("reports counts without message text", () => {
    expect(readCommand(db, "stats", {})).toEqual({ conversations: 4, messages: 4, messagesWithText: 3, readOnly: true });
  });
  test("lists, filters, and paginates conversations", () => {
    const chats = readCommand(db, "conversations", { query: "Søren" }) as any[];
    expect(chats.map(c => c.id)).toEqual(["a"]);
    expect((readCommand(db, "conversations", { limit: "1", offset: "1" }) as any[])[0].id).toBe("b");
  });
  test("reads only the requested tail in chronological order, including attachments", () => {
    const rows = readCommand(db, "messages", { chat: "Søren", limit: "2" }) as any[];
    expect(rows.map(m => m.id)).toEqual(["2", "3"]);
    expect(rows[0].body).toBe("æ ø å, 100%_literal");
    expect(rows[0].sender).toBe("You");
    expect(rows[1].attachmentCount).toBe(1);
    expect(rows[1].sentAt).toBe("2026-10-31T00:00:00.000Z");
  });
  test("rejects ambiguity and nonexistent chats", () => {
    expect(() => readCommand(db, "messages", { chat: "Duplicate" })).toThrow("Ambiguous");
    expect(() => readCommand(db, "messages", { chat: "missing" })).toThrow("not found");
    expect(() => readCommand(db, "messages", { conversation: "missing" })).toThrow("not found");
  });
  test("filters dates inclusively/exclusively and searches literal text", () => {
    expect((readCommand(db, "messages", { conversation: "a", since: "2026-10-30", before: "2026-10-31" }) as any[]).map(m => m.id)).toEqual(["2"]);
    expect((readCommand(db, "search", { query: "%_" }) as any[]).map(m => m.id)).toEqual(["2"]);
    expect((readCommand(db, "search", { query: "hello", conversation: "b" }) as any[]).map(m => m.id)).toEqual(["4"]);
    expect(readCommand(db, "search", { query: "' OR 1=1; --" })).toEqual([]);
  });
  test("pages messages without losing equal-timestamp rows", () => {
    const newest = (readCommand(db, "search", { query: "", limit: "1" }) as any[])[0];
    expect(newest.id).toBe("4");
    const older = readCommand(db, "search", { query: "", limit: "1", before: newest.sentAt, "before-id": newest.id }) as any[];
    expect(older[0].id).toBe("3");
  });
  test("does not permit database mutations, even without query_only", () => {
    db.query("PRAGMA query_only=OFF");
    expect(() => db.query("DELETE FROM messages")).toThrow();
    expect(() => db.query("CREATE TABLE forbidden(id) ")).toThrow();
    db.query("PRAGMA query_only=ON");
    expect((readCommand(db, "stats", {}) as any).messages).toBe(4);
  });
  test("missing databases are not created", () => {
    const absent = join(dir, "missing.sqlite");
    expect(() => new ReadOnlyDatabase(lib, absent)).toThrow("read-only");
    expect(existsSync(absent)).toBe(false);
  });
});
