import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import type { ReadOnlyDatabase } from "./signal";
import { getAttachmentMessage } from "./signal-attachments";

type Options = Record<string, string>;
const NAME = `COALESCE(NULLIF(json_extract(c.json,'$.name'),''),
  NULLIF(trim(COALESCE(json_extract(c.json,'$.profileName'),'') || ' ' || COALESCE(json_extract(c.json,'$.profileFamilyName'),'')),''),
  NULLIF(json_extract(c.json,'$.e164'),''), json_extract(c.json,'$.serviceId'), c.id)`;

export function runControl(request: Record<string, unknown>) {
  const native = request.transport === "native";
  const result = spawnSync(native ? "/usr/bin/swift" : process.execPath, [join(import.meta.dir, native ? "signal-native.swift" : "signal-cdp.ts")], {
    input: JSON.stringify(request), encoding: "utf8", timeout: 60000, maxBuffer: 65536,
  });
  if (result.status !== 0 || result.error) throw new Error(result.stderr.trim() || "Signal control timed out or failed. Inspect history before retrying; a send may have occurred.");
  return JSON.parse(result.stdout);
}

export function prepareSend(db: ReadOnlyDatabase, options: Options) {
  const identity = db.query("SELECT json_extract(json,'$.value') AS value FROM items WHERE id='uuid_id'")[0]?.value;
  if (typeof identity !== "string" || !/^[a-f0-9-]{36}\.\d+$/i.test(identity)) throw new Error("Cannot establish the local Signal account identity. Refusing sending.");
  const aci = identity.split(".")[0].toLowerCase();
  const query = options.self ? "lower(json_extract(c.json,'$.serviceId'))=?" : options.conversation ? "c.id=?" : `${NAME}=? COLLATE NOCASE`;
  const targets = db.query(`SELECT c.id, ${NAME} AS name, json_extract(c.json,'$.e164') AS phone,
    lower(json_extract(c.json,'$.serviceId')) AS serviceId FROM conversations c WHERE ${query} LIMIT 2`, [options.self ? aci : options.conversation ?? options.chat]);
  if (targets.length !== 1) throw new Error("Recipient missing or ambiguous. Use an exact conversation ID.");
  const target = targets[0];
  const isSelf = target.serviceId === aci;
  if (options.self && !isSelf) throw new Error("Recipient is not the local account.");
  const title = isSelf ? "Note to Self" : String(target.name);
  const uiTitle = String(target.name);
  let text = "";
  if (options["text-file"]) {
    const info = statSync(options["text-file"]);
    if (!info.isFile() || info.size > 64000) throw new Error("--text-file must be a regular UTF-8 file of at most 64000 bytes.");
    const bytes = readFileSync(options["text-file"]);
    if (bytes.length > 64000) throw new Error("Message file grew beyond the limit.");
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.trim() || text.includes("\0") || text.includes("\r")) throw new Error("Message must be nonempty UTF-8 with LF line endings and no NUL bytes.");
  }
  let file: { path: string; name: string; size: number; sha256: string } | undefined;
  if (options.file) {
    const path = resolve(options.file), info = statSync(path);
    if (!info.isFile() || info.size > 100 * 1024 * 1024) throw new Error("--file must be a regular file of at most 100 MiB.");
    const bytes = readFileSync(path);
    try {
      if (bytes.length > 100 * 1024 * 1024) throw new Error("Attachment grew beyond the limit.");
      file = { path, name: basename(path), size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    } finally { bytes.fill(0); }
  }
  if (!text && !file) throw new Error("A message or file is required.");
  const token = createHash("sha256").update(JSON.stringify({ conversationId: target.id, text, file: file && { name: file.name, size: file.size, sha256: file.sha256 } })).digest("hex");
  return { conversationId: String(target.id), recipient: title, uiTitle, isSelf, text, file, approval: token };
}

function matchingAttachment(db: ReadOnlyDatabase, id: unknown, file: { name: string | null; size: number; sha256: string } | undefined) {
  const attachments = getAttachmentMessage(db, String(id)).attachments ?? [];
  if (!file) return attachments.length === 0;
  const attachment = attachments[0];
  return attachments.length === 1 && (attachment.fileName ?? null) === file.name &&
    attachment.size === file.size && attachment.plaintextHash === file.sha256;
}

export function messageReceipt(db: ReadOnlyDatabase, id: string) {
  const row = db.query("SELECT id,conversationId,type,sent_at AS sentAt,json_extract(json,'$.sendStateByConversationId') AS states FROM messages WHERE id=?", [id])[0];
  if (!row || row.type !== "outgoing") throw new Error("Outgoing message not found.");
  const states = typeof row.states === "string" ? JSON.parse(row.states) : {};
  const deliveryStates = [...new Set(Object.values(states ?? {}).map((state: any) => state.status))].filter(Boolean);
  return { conversationId: row.conversationId, messageId: row.id,
    sentAt: new Date(Number(row.sentAt)).toISOString(), persisted: true, deliveryStates,
    deliveryConfirmed: deliveryStates.length > 0 && deliveryStates.every(state => ["Delivered", "Read", "Viewed"].includes(String(state))) };
}

export function sendMessage(db: ReadOnlyDatabase, options: Options) {
  const plan = prepareSend(db, options);
  if (options.approval !== plan.approval) throw new Error("Approval token does not match the recipient and exact current message. Run prepare-send again and obtain approval.");
  if (options.transport === "native" && ((!plan.isSelf && plan.recipient === "Note to Self") || db.query(`SELECT c.id FROM conversations c WHERE (${NAME}=? COLLATE NOCASE OR ${NAME}=? COLLATE NOCASE) AND c.id<>?`, [plan.recipient, plan.uiTitle, plan.conversationId]).length)) throw new Error("Ambiguous native UI recipient. Use the default CDP transport.");
  const since = Date.now() - 10 * 60 * 1000;
  if (db.query("SELECT id FROM messages WHERE conversationId=? AND type='outgoing' AND COALESCE(body,'')=? AND sent_at>=?", [plan.conversationId, plan.text, since]).some(row => matchingAttachment(db, row.id, plan.file))) {
    throw new Error("Identical recent outgoing message already exists. Refusing a possible duplicate; inspect history instead of retrying.");
  }
  let temporary: string | undefined;
  let snapshot: string | undefined;
  try {
    if (plan.file) {
      const bytes = readFileSync(plan.file.path);
      try {
        if (bytes.length !== plan.file.size || createHash("sha256").update(bytes).digest("hex") !== plan.file.sha256) throw new Error("Attachment changed after approval. Nothing sent.");
        temporary = mkdtempSync(join(tmpdir(), "signal-approved-send-")); chmodSync(temporary, 0o700);
        snapshot = join(temporary, plan.file.name); writeFileSync(snapshot, bytes, { flag: "wx", mode: 0o600 });
      } finally { bytes.fill(0); }
    }
    const started = Date.now();
    const submitted = runControl({ operation: "send", transport: options.transport ?? "cdp", conversationId: plan.conversationId, isSelf: plan.isSelf, title: plan.uiTitle, headerTitle: plan.recipient, text: plan.text, file: snapshot });
    const until = Date.now() + 15000;
    do {
      const rows = db.query(`SELECT id
        FROM messages WHERE conversationId=? AND type='outgoing' AND COALESCE(body,'')=? AND sent_at>=? AND (? IS NULL OR id=?) ORDER BY sent_at DESC`, [plan.conversationId, plan.text, started - 3000, submitted.messageId ?? null, submitted.messageId ?? null]).filter(row => matchingAttachment(db, row.id, submitted.attachment ?? plan.file));
      if (rows.length === 1) {
        return { ...messageReceipt(db, String(rows[0].id)), recipient: plan.recipient, transport: submitted.transport };
      }
      if (rows.length > 1) throw new Error("Multiple matching outgoing messages observed. Do not retry; inspect history.");
      Bun.sleepSync(300);
    } while (Date.now() < until);
    const observed = db.query("SELECT id FROM messages WHERE conversationId=? AND type='outgoing' AND COALESCE(body,'')=? AND sent_at>=? ORDER BY sent_at DESC LIMIT 3", [plan.conversationId, plan.text, started - 3000]).map(row => ({
      id: row.id, attachments: (getAttachmentMessage(db, String(row.id)).attachments ?? []).map(a => ({ name: a.fileName ?? null, size: a.size, sha256: a.plaintextHash })),
    }));
    throw new Error(`Send outcome unknown: no matching outgoing row observed within 15 seconds. Metadata: ${JSON.stringify({ expected: submitted.attachment ?? plan.file, observed })}. Do not resend; inspect history.`);
  } finally { if (temporary) rmSync(temporary, { recursive: true, force: true }); }
}
