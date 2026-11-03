import { afterEach, beforeEach, expect, test } from "bun:test";
import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachmentMetadata, decryptAttachment, exportAttachment, readAttachment, selectAttachment, type Attachment } from "./signal-attachments";

let dir: string, profile: string, output: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "signal-attachment-test-")); chmodSync(dir, 0o700);
  profile = join(dir, "profile"); output = join(dir, "export.txt"); mkdirSync(join(profile, "attachments.noindex"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fixture() {
  const content = Buffer.from("æ ø å, private synthetic attachment\n");
  const keys = randomBytes(64), iv = randomBytes(16);
  const padded = Buffer.concat([content, Buffer.alloc(100)]);
  const cipher = createCipheriv("aes-256-cbc", keys.subarray(0, 32), iv);
  const payload = Buffer.concat([iv, cipher.update(padded), cipher.final()]);
  const bytes = Buffer.concat([payload, createHmac("sha256", keys.subarray(32)).update(payload).digest()]);
  const a: Attachment = { path: "fixture", version: 2, localKey: keys.toString("base64"), size: content.length,
    fileName: "fixture.txt", contentType: "text/plain", plaintextHash: createHash("sha256").update(content).digest("hex") };
  return { content, bytes, a };
}

test("decrypts v2 after authenticating, removes privacy padding, and verifies plaintext hash", () => {
  const { content, bytes, a } = fixture();
  expect(decryptAttachment(bytes, a)).toEqual(content);
});
test("rejects tampering before exporting plaintext", () => {
  const { bytes, a } = fixture(); bytes[20] ^= 1;
  writeFileSync(join(profile, "attachments.noindex/fixture"), bytes);
  expect(() => exportAttachment(profile, a, output)).toThrow("authentication failed");
  expect(existsSync(output)).toBe(false);
});
test("rejects invalid keys, unsupported versions, excessive sizes, and incorrect hashes", () => {
  const { bytes, a } = fixture();
  expect(() => decryptAttachment(bytes, { ...a, localKey: "bad" })).toThrow("metadata");
  expect(() => decryptAttachment(bytes, { ...a, version: 3 })).toThrow("Unsupported");
  expect(() => decryptAttachment(bytes, { ...a, size: -1 })).toThrow("size");
  expect(() => decryptAttachment(bytes, a, 1)).toThrow("size");
  expect(() => decryptAttachment(bytes, { ...a, plaintextHash: "ff".repeat(32) })).toThrow("hash mismatch");
});
test("reads legacy plaintext files and rejects truncated data", () => {
  const content = Buffer.from("legacy");
  expect(decryptAttachment(content, { version: 1, size: content.length })).toEqual(content);
  expect(() => decryptAttachment(content, { size: 100 })).toThrow("shorter");
});
test("metadata never exposes attachment or local encryption keys", () => {
  const { a } = fixture();
  const metadata = JSON.stringify(attachmentMetadata({ attachments: [a] }));
  expect(metadata).not.toContain(a.localKey!);
  expect(metadata).not.toContain("localKey");
  expect(metadata).not.toContain("plaintextHash");
});
test("selects variants and refuses view-once, erased, or undownloaded attachments", () => {
  const a = { path: "original", thumbnail: { path: "thumbnail" }, screenshot: { path: "screenshot" } };
  expect(selectAttachment({ attachments: [a] }, 0, "thumbnail").path).toBe("thumbnail");
  expect(selectAttachment({ bodyAttachment: a }, 0, "body").path).toBe("original");
  for (const message of [{ isViewOnce: true, attachments: [a] }, { isErased: true, attachments: [a] }, {}]) expect(() => selectAttachment(message, 0, "main")).toThrow();
});
test("exports with private permissions without overwriting or changing source", () => {
  const { a, bytes, content } = fixture(); const source = join(profile, "attachments.noindex/fixture");
  writeFileSync(source, bytes);
  const result = exportAttachment(profile, a, output);
  expect(result.bytes).toBe(content.length);
  expect(readFileSync(output)).toEqual(content);
  expect(statSync(output).mode & 0o777).toBe(0o600);
  expect(readFileSync(source)).toEqual(bytes);
  expect(() => exportAttachment(profile, a, output)).toThrow();
});
test("rejects traversal, symlink escapes, and writes inside Signal or the repository", () => {
  const { a, bytes } = fixture(); const outside = join(dir, "outside"); writeFileSync(outside, bytes);
  symlinkSync(outside, join(profile, "attachments.noindex/link"));
  expect(() => readAttachment(profile, { ...a, path: "link" })).toThrow("escapes");
  expect(() => readAttachment(profile, { ...a, path: "../outside" })).toThrow("relative");
  expect(() => readAttachment(profile, { ...a, path: outside })).toThrow("relative");
  expect(() => exportAttachment(profile, a, join(profile, "forbidden"))).toThrow("Refusing");
  expect(() => exportAttachment(profile, a, join(import.meta.dir, "forbidden"))).toThrow("Refusing");
  expect(() => exportAttachment(profile, a, "relative.txt")).toThrow("absolute");
});
