import { createDecipheriv, createHash, createHmac, timingSafeEqual } from "node:crypto";
import { constants, closeSync, existsSync, fstatSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ReadOnlyDatabase } from "./signal";

export type Attachment = {
  path?: string; version?: number; localKey?: string; size?: number; plaintextHash?: string;
  fileName?: string; contentType?: string; pending?: boolean; error?: boolean;
  thumbnail?: Attachment; screenshot?: Attachment;
};
export type AttachmentMessage = { attachments?: Attachment[]; bodyAttachment?: Attachment; isViewOnce?: boolean; isErased?: boolean };

// Modern Signal normalizes attachments and privacy flags outside messages.json.
// Read only current (-1), direct attachments, never edit-history/quoted/preview media.
export function getAttachmentMessage(db: ReadOnlyDatabase, id: string): AttachmentMessage {
  const columns = new Set(db.query("PRAGMA table_info(messages)").map(row => row.name));
  const flags = ["isViewOnce", "isErased"].filter(name => columns.has(name));
  const row = db.query(`SELECT json${flags.map(name => `,${name}`).join("")} FROM messages WHERE id=?`, [id])[0];
  if (!row || typeof row.json !== "string") throw new Error("Message not found.");
  const message = JSON.parse(row.json) as AttachmentMessage;
  message.isViewOnce = Boolean(message.isViewOnce || row.isViewOnce);
  message.isErased = Boolean(message.isErased || row.isErased);
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_attachments'").length) return message;
  const rows = db.query(`SELECT attachmentType,path,size,plaintextHash,localKey,version,fileName,contentType,pending,error,isViewOnce,
    thumbnailPath,thumbnailSize,thumbnailContentType,thumbnailLocalKey,thumbnailVersion,
    screenshotPath,screenshotSize,screenshotContentType,screenshotLocalKey,screenshotVersion
    FROM message_attachments WHERE messageId=? AND editHistoryIndex=-1 AND attachmentType IN ('attachment','long-message')
    ORDER BY orderInMessage`, [id]);
  const toAttachment = (row: Record<string, unknown>, prefix = ""): Attachment => {
    const value: Record<string, unknown> = {};
    for (const field of ["path", "size", "plaintextHash", "localKey", "version", "fileName", "contentType", "pending", "error"]) {
      const key = prefix ? prefix + field[0].toUpperCase() + field.slice(1) : field;
      if (row[key] != null) value[field] = row[key];
    }
    return value as Attachment;
  };
  message.attachments = [];
  for (const row of rows) {
    message.isViewOnce ||= Boolean(row.isViewOnce);
    const attachment = toAttachment(row);
    if (row.thumbnailPath) attachment.thumbnail = toAttachment(row, "thumbnail");
    if (row.screenshotPath) attachment.screenshot = toAttachment(row, "screenshot");
    if (row.attachmentType === "long-message") message.bodyAttachment = attachment;
    else message.attachments.push(attachment);
  }
  return message;
}

export function attachmentMetadata(message: AttachmentMessage) {
  return (message.attachments ?? []).map((a, index) => ({ index, fileName: a.fileName ?? null,
    contentType: a.contentType ?? null, size: a.size ?? null, version: a.version ?? 1,
    downloaded: Boolean(a.path), pending: Boolean(a.pending), error: Boolean(a.error),
    thumbnail: Boolean(a.thumbnail?.path), screenshot: Boolean(a.screenshot?.path),
    exportable: !message.isViewOnce && !message.isErased && Boolean(a.path) }));
}

export function selectAttachment(message: AttachmentMessage, index: number, variant: string): Attachment {
  if (message.isViewOnce || message.isErased) throw new Error("View-once or erased message attachments are not exportable.");
  const a = variant === "body" ? message.bodyAttachment : message.attachments?.[index];
  const selected = variant === "thumbnail" ? a?.thumbnail : variant === "screenshot" ? a?.screenshot : a;
  if (!selected?.path) throw new Error("Attachment is not downloaded locally. Download it in Signal; this command does not contact a CDN.");
  return selected;
}

export function decryptAttachment(bytes: Buffer, a: Attachment, maxBytes = 100 * 1024 * 1024): Buffer {
  if (!Number.isSafeInteger(a.size) || a.size! < 0 || a.size! > maxBytes) throw new Error("Invalid or excessive attachment size.");
  let plain: Buffer;
  if (a.version === 2) {
    const keys = Buffer.from(a.localKey ?? "", "base64");
    try {
      if (keys.length !== 64 || bytes.length < 64 || (bytes.length - 48) % 16 !== 0) throw new Error("Invalid v2 attachment encryption metadata.");
      const payload = bytes.subarray(0, -32);
      const mac = createHmac("sha256", keys.subarray(32)).update(payload).digest();
      if (!timingSafeEqual(mac, bytes.subarray(-32))) throw new Error("Attachment authentication failed. No plaintext was exported.");
      const decipher = createDecipheriv("aes-256-cbc", keys.subarray(0, 32), payload.subarray(0, 16));
      plain = Buffer.concat([decipher.update(payload.subarray(16)), decipher.final()]);
    } finally { keys.fill(0); }
  } else if (a.version === undefined || a.version === 1) plain = Buffer.from(bytes);
  else throw new Error("Unsupported local attachment version.");
  if (plain.length < a.size!) { plain.fill(0); throw new Error("Attachment is shorter than its declared size."); }
  // Signal v2 applies privacy padding before AES padding. Only the declared bytes are content.
  const content = Buffer.from(plain.subarray(0, a.size!));
  plain.fill(0);
  if (a.plaintextHash && createHash("sha256").update(content).digest("hex") !== a.plaintextHash.toLowerCase()) {
    content.fill(0); throw new Error("Attachment plaintext hash mismatch. No plaintext was exported.");
  }
  return content;
}

export function readAttachment(dataDir: string, a: Attachment, maxBytes = 100 * 1024 * 1024): Buffer {
  if (!a.path || isAbsolute(a.path) || a.path.split(/[\\/]/).includes("..")) throw new Error("Invalid relative attachment path.");
  const root = realpathSync(join(dataDir, "attachments.noindex"));
  const file = realpathSync(join(root, a.path));
  const rel = relative(root, file);
  if (!rel || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("Attachment path escapes the Signal attachment directory.");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes * 1.1 + 4096) throw new Error("Attachment file exceeds the bounded read limit or is not a regular file.");
    return decryptAttachment(readFileSync(fd), a, maxBytes);
  } finally { closeSync(fd); }
}

export function exportAttachment(dataDir: string, a: Attachment, destination: string, maxBytes?: number) {
  if (!isAbsolute(destination)) throw new Error("--out must be an absolute path outside the Signal profile and skill repository.");
  const parent = realpathSync(dirname(destination));
  const output = join(parent, destination.split(sep).at(-1)!);
  const profile = realpathSync(dataDir);
  const skill = realpathSync(resolve(import.meta.dir, ".."));
  let repository = skill;
  while (dirname(repository) !== repository && !existsSync(join(repository, ".git"))) repository = dirname(repository);
  if (!existsSync(join(repository, ".git"))) repository = skill;
  for (const forbidden of [profile, repository]) {
    if (output === forbidden || output.startsWith(forbidden + sep)) throw new Error("Refusing to export into the Signal profile or skill directory.");
  }
  const content = readAttachment(dataDir, a, maxBytes);
  try {
    writeFileSync(output, content, { flag: "wx", mode: 0o600 });
    return { path: output, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex"), contentType: a.contentType ?? null };
  } finally { content.fill(0); }
}
