import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { messageReceipt, prepareSend, sendMessage } from "./signal-send";
import { parseArgs, readCommand, type ReadOnlyDatabase } from "./signal";
import { attachmentMetadata, getAttachmentMessage, selectAttachment } from "./signal-attachments";

const aci = "12345678-1234-1234-1234-123456789abc";
let fixture: Database, db: ReadOnlyDatabase, dir: string, text: string, file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "signal-send-test-")); chmodSync(dir, 0o700);
  text = join(dir, "message.txt"); file = join(dir, "attachment.txt");
  writeFileSync(text, "æ ø å\nExact message", { mode: 0o600 }); writeFileSync(file, "fixture attachment", { mode: 0o600 });
  fixture = new Database(":memory:");
  fixture.exec("CREATE TABLE items(id TEXT,json TEXT); CREATE TABLE conversations(id TEXT,json TEXT); CREATE TABLE messages(id TEXT,conversationId TEXT,type TEXT,body TEXT,sent_at INTEGER,json TEXT)");
  fixture.prepare("INSERT INTO items VALUES('uuid_id',?)").run(JSON.stringify({ value: aci + ".2" }));
  fixture.prepare("INSERT INTO conversations VALUES(?,?)").run("self", JSON.stringify({ profileName: "My Profile", serviceId: aci }));
  fixture.prepare("INSERT INTO conversations VALUES(?,?)").run("other", JSON.stringify({ name: "Søren", serviceId: "other-aci" }));
  db = { query: (sql: string, params: any[] = []) => fixture.prepare(sql).all(...params) } as unknown as ReadOnlyDatabase;
});
afterEach(() => { fixture.close(); rmSync(dir, { recursive: true, force: true }); });

test("validates selectors, approval, attachment options, and bare arguments before unlock", () => {
  expect(parseArgs(["prepare-send", "--self", "--file", file]).options.self).toBe("true");
  for (const args of [["prepare-send", "--self"], ["prepare-send", "--self", "--chat", "x", "--text-file", text], ["send", "--self", "--text-file", text], ["attachment", "--message", "a"], ["attachment", "--message", "a", "--out", file, "--variant", "bad"], ["stats", "data-dir", dir]]) expect(() => parseArgs(args)).toThrow();
});
test("resolves self by account ACI, preserving exact Unicode and newlines", () => {
  const p = prepareSend(db, { self: "true", "text-file": text });
  expect(p.isSelf).toBe(true); expect(p.conversationId).toBe("self");
  expect(p.recipient).toBe("Note to Self"); expect(p.uiTitle).toBe("My Profile");
  expect(p.text).toBe("æ ø å\nExact message"); expect(p.approval).toMatch(/^[0-9a-f]{64}$/);
});
test("approval binds recipient, exact text, attachment filename, and bytes", () => {
  const base = prepareSend(db, { self: "true", "text-file": text }).approval;
  expect(prepareSend(db, { chat: "Søren", "text-file": text }).approval).not.toBe(base);
  writeFileSync(text, "changed"); expect(prepareSend(db, { self: "true", "text-file": text }).approval).not.toBe(base);
  const options = { self: "true", "text-file": text, file };
  const withFile = prepareSend(db, options).approval; expect(withFile).not.toBe(base);
  writeFileSync(file, "different attachment"); expect(prepareSend(db, options).approval).not.toBe(withFile);
  const renamed = join(dir, "renamed.txt"); writeFileSync(renamed, "different attachment");
  expect(prepareSend(db, { ...options, file: renamed }).approval).not.toBe(prepareSend(db, options).approval);
  expect(prepareSend(db, { self: "true", file }).text).toBe("");
});
test("requires identity and recipient; duplicate names only block native fallback", () => {
  const options = { self: "true", "text-file": text };
  expect(() => prepareSend(db, { chat: "missing", "text-file": text })).toThrow("ambiguous");
  fixture.prepare("INSERT INTO conversations VALUES(?,?)").run("collision", JSON.stringify({ name: "My Profile" }));
  const plan = prepareSend(db, options);
  expect(() => sendMessage(db, { ...options, approval: plan.approval, transport: "native" })).toThrow("Ambiguous native");
  fixture.exec("DELETE FROM conversations WHERE id='collision'; DELETE FROM items");
  expect(() => prepareSend(db, options)).toThrow("identity");
});
test("rejects non-UTF8, whitespace-only, CR, NUL, directories, and oversized text", () => {
  for (const invalid of [Buffer.from([255]), Buffer.from(" \n"), Buffer.from("a\r\nb"), Buffer.from("a\0b"), Buffer.alloc(64001, 65)]) {
    writeFileSync(text, invalid); expect(() => prepareSend(db, { self: "true", "text-file": text })).toThrow();
  }
  expect(() => prepareSend(db, { self: "true", file: dir })).toThrow("regular file");
});
test("refuses stale approval and duplicate retries without invoking native UI", () => {
  const options = { self: "true", "text-file": text };
  const plan = prepareSend(db, options);
  expect(() => sendMessage(db, { ...options, approval: "0".repeat(64) })).toThrow("Approval token");
  fixture.prepare("INSERT INTO messages VALUES(?,?,?,?,?,?)").run("sent", "self", "outgoing", plan.text, Date.now(), "{}");
  expect(() => sendMessage(db, { ...options, approval: plan.approval })).toThrow("duplicate");
});

function normalizedSchema() {
  fixture.exec("ALTER TABLE messages ADD COLUMN isViewOnce INTEGER; ALTER TABLE messages ADD COLUMN isErased INTEGER; ALTER TABLE messages ADD COLUMN sourceServiceId TEXT; ALTER TABLE messages ADD COLUMN source TEXT");
  fixture.exec(`CREATE TABLE message_attachments(messageId TEXT,editHistoryIndex INTEGER,attachmentType TEXT,orderInMessage INTEGER,
    path TEXT,size INTEGER,plaintextHash TEXT,localKey TEXT,version INTEGER,fileName TEXT,contentType TEXT,pending INTEGER,error INTEGER,isViewOnce INTEGER,
    thumbnailPath TEXT,thumbnailSize INTEGER,thumbnailContentType TEXT,thumbnailLocalKey TEXT,thumbnailVersion INTEGER,
    screenshotPath TEXT,screenshotSize INTEGER,screenshotContentType TEXT,screenshotLocalKey TEXT,screenshotVersion INTEGER)`);
  fixture.prepare("INSERT INTO messages(id,conversationId,type,body,sent_at,json,sourceServiceId) VALUES(?,?,?,?,?,?,?)").run("modern", "self", "incoming", "Normalized fields", Date.now(), "{}", "other-aci");
  fixture.exec(`INSERT INTO message_attachments(messageId,editHistoryIndex,attachmentType,orderInMessage,path,size,version,fileName,thumbnailPath,thumbnailSize,thumbnailVersion)
    VALUES('modern',-1,'attachment',0,'main',10,2,'document.txt','thumb',2,2),
      ('modern',0,'attachment',0,'old',3,1,'old.txt',NULL,NULL,NULL),
      ('modern',-1,'quote',0,'quoted',4,1,'quoted.txt',NULL,NULL,NULL),
      ('modern',-1,'long-message',0,'long-text',20,2,NULL,NULL,NULL,NULL)`);
}
test("hydrates normalized current attachments, variants, long text, and column-based sender", () => {
  normalizedSchema();
  const message = getAttachmentMessage(db, "modern");
  expect(message.attachments).toHaveLength(1);
  expect(message.attachments![0].fileName).toBe("document.txt");
  expect(selectAttachment(message, 0, "thumbnail").path).toBe("thumb");
  expect(selectAttachment(message, 0, "body").path).toBe("long-text");
  expect(attachmentMetadata(message)[0].version).toBe(2);
  const rows = readCommand(db, "messages", { conversation: "self" }) as any[];
  expect(rows[0].attachmentCount).toBe(1); expect(rows[0].sender).toBe("Søren");
});
test("honors normalized privacy flags even when messages.json omits them", () => {
  normalizedSchema();
  fixture.exec("UPDATE messages SET isViewOnce=1 WHERE id='modern'");
  expect(() => selectAttachment(getAttachmentMessage(db, "modern"), 0, "main")).toThrow("View-once");
  expect(attachmentMetadata(getAttachmentMessage(db, "modern"))[0].exportable).toBe(false);
  fixture.exec("UPDATE messages SET isViewOnce=0,isErased=1 WHERE id='modern'");
  expect(() => selectAttachment(getAttachmentMessage(db, "modern"), 0, "main")).toThrow("erased");
  fixture.exec("UPDATE messages SET isErased=0; UPDATE message_attachments SET isViewOnce=1 WHERE attachmentType='attachment' AND editHistoryIndex=-1");
  expect(() => selectAttachment(getAttachmentMessage(db, "modern"), 0, "main")).toThrow("View-once");
});
test("duplicate file detection uses normalized filename, size, and hash without sending", () => {
  normalizedSchema();
  const options = { self: "true", file }, plan = prepareSend(db, options);
  fixture.prepare("UPDATE messages SET type='outgoing',body=NULL WHERE id='modern'").run();
  fixture.prepare("UPDATE message_attachments SET fileName=?,size=?,plaintextHash=? WHERE messageId='modern' AND attachmentType='attachment' AND editHistoryIndex=-1").run(plan.file!.name, plan.file!.size, plan.file!.sha256);
  expect(() => sendMessage(db, { ...options, approval: plan.approval })).toThrow("duplicate");
});
test("receipt distinguishes persistence, sending, delivery, and failure without exposing text", () => {
  fixture.prepare("INSERT INTO messages VALUES(?,?,?,?,?,?)").run("receipt", "self", "outgoing", "private body", Date.now(), "{}");
  for (const [status, delivered] of [["Pending", false], ["Sent", false], ["Delivered", true], ["Read", true], ["Viewed", true], ["Failed", false]] as const) {
    fixture.prepare("UPDATE messages SET json=? WHERE id='receipt'").run(JSON.stringify({ sendStateByConversationId: { recipient: { status } } }));
    const result = messageReceipt(db, "receipt"); expect(result.deliveryConfirmed).toBe(delivered); expect(result.persisted).toBe(true);
    expect(JSON.stringify(result)).not.toContain("private body");
  }
  expect(() => messageReceipt(db, "missing")).toThrow("not found");
});
