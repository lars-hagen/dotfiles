#!/usr/bin/env bun
import { CString, dlopen, FFIType as T, ptr } from "bun:ffi";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { attachmentMetadata, exportAttachment, getAttachmentMessage, selectAttachment } from "./signal-attachments";
import { messageReceipt, prepareSend, runControl, sendMessage } from "./signal-send";

const HELP = `Signal Desktop history, attachment export, and approved text/file sending on macOS. JSON output.

Usage: bun signal.ts <command> [options]

Commands:
  status          Check files and prerequisites. Does not request Keychain access.
  stats           Verify decryption and return counts, without message contents.
  conversations   List recent chats. Optional --query matches names or identifiers.
  messages        Read a chat selected by --chat EXACT_NAME or --conversation ID.
  search          Find message text containing --query, optionally within a chat.
  attachments     Inspect safe metadata for --message ID, without exporting keys.
  attachment      Export --message ID, --index N (default 0) to absolute --out PATH.
  control-status  Check CDP connection. --transport native checks fallback permission.
  prepare-send    Preview exact --text-file/--file and --self, --chat, or --conversation.
  send            Send that exact plan through CDP with --approval TOKEN.
  receipt         Check persisted outgoing --message ID and current delivery states.

Options:
  --chat NAME          Exact conversation name. Ambiguity fails instead of guessing.
  --conversation ID    Stable conversation ID from conversations output.
  --query TEXT         Literal substring, not SQL or wildcard syntax.
  --since DATE         Inclusive sent timestamp. YYYY-MM-DD or ISO with timezone.
  --before DATE        Exclusive sent timestamp. Same date format.
  --before-id ID       With --before, page before this ID at the same timestamp.
  --limit N            Rows per page, 1..200. Default 30 messages, 50 conversations.
  --offset N           Conversation pagination only. Default 0.
  --message ID         Message ID from messages/search output.
  --index N            Zero-based attachment index. Default 0.
  --variant KIND       main (default), thumbnail, screenshot, or body.
  --out PATH           New export file. Never overwrite; mode 600.
  --max-mb N           Attachment memory bound, 1..1024 MiB. Default 100.
  --self               Resolve this account's verified Note to Self conversation.
  --text-file PATH     Exact UTF-8 message text, at most 64000 bytes.
  --file PATH          One regular attachment, at most 100 MiB. May accompany text.
  --transport MODE     cdp (default); native is an explicit recovery fallback.
  --approval TOKEN     Hash returned by prepare-send. Not a substitute for user consent.
  --data-dir PATH      Default ~/Library/Application Support/Signal.
  --app-path PATH      Default /Applications/Signal.app.
  --keychain-service S Default "Signal Safe Storage".
  --help               Show this help without accessing files or Keychain.

messages/search return the latest matching page in chronological order. To page older,
use --before and --before-id with the oldest returned sentAt and id.
History reads do not send receipts. Export is explicit. Sending uses local CDP and can mark a chat read. Native fallback alone needs
macOS Accessibility access, Swift, and English Signal UI.
The database connection is always read-only. Never retry an uncertain send automatically.
`;

type Options = Record<string, string>;
type Row = Record<string, string | number | null>;
const COMMAND_OPTIONS: Record<string, string[]> = {
  status: [], stats: [], "control-status": ["transport"],
  conversations: ["query", "limit", "offset"],
  messages: ["chat", "conversation", "since", "before", "before-id", "limit"],
  search: ["query", "chat", "conversation", "since", "before", "before-id", "limit"],
  attachments: ["message"],
  receipt: ["message"],
  attachment: ["message", "index", "variant", "out", "max-mb"],
  "prepare-send": ["self", "chat", "conversation", "text-file", "file"],
  send: ["self", "chat", "conversation", "text-file", "file", "approval", "transport"],
};

export function positiveInt(value: string, name: string, min = 1, max = 200): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max) {
    throw new Error(`--${name} must be an integer from ${min} to ${max}.`);
  }
  return Number(value);
}

export function timestamp(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) {
    throw new Error("Dates must be YYYY-MM-DD or ISO timestamps with an explicit timezone.");
  }
  const date = value.slice(0, 10);
  const midnight = Date.parse(`${date}T00:00:00Z`);
  const result = Date.parse(value.length === 10 ? `${value}T00:00:00Z` : value);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date || !Number.isFinite(result)) {
    throw new Error("Invalid calendar date.");
  }
  return result;
}

export function parseArgs(args: string[]): { command: string; options: Options } {
  const [command, ...rest] = args;
  if (!Object.hasOwn(COMMAND_OPTIONS, command ?? "")) throw new Error("Choose a command. Run with --help for usage.");
  const allowed = new Set([...COMMAND_OPTIONS[command], "data-dir", "app-path", "keychain-service"]);
  const options: Options = {};
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith("--")) throw new Error(`Expected an option, got: ${rest[i]}`);
    const name = rest[i].replace(/^--/, "");
    const value = name === "self" ? "true" : rest[++i];
    if (!allowed.has(name)) throw new Error(`Unknown option: --${name}`);
    if (!value || value.startsWith("--") || Object.hasOwn(options, name)) throw new Error(`Missing or duplicate --${name}.`);
    if (value.includes("\0")) throw new Error("NUL bytes are not supported.");
    options[name] = value;
  }
  if (options.chat && options.conversation) throw new Error("Use --chat or --conversation, not both.");
  if (options.self && (options.chat || options.conversation)) throw new Error("Use --self or another recipient selector, not both.");
  if (["prepare-send", "send"].includes(command) && ((!options.self && !options.chat && !options.conversation) || (!options["text-file"] && !options.file))) throw new Error("Sending requires a recipient and --text-file or --file.");
  if (command === "send" && !/^[a-f0-9]{64}$/.test(options.approval ?? "")) throw new Error("send requires the --approval hash from prepare-send and user approval.");
  if (["attachments", "attachment", "receipt"].includes(command) && !options.message) throw new Error("This command requires --message ID.");
  if (command === "attachment" && !options.out) throw new Error("attachment requires an absolute --out path.");
  if (options.transport && !["cdp", "native"].includes(options.transport)) throw new Error("--transport must be cdp or native.");
  if (options.index) positiveInt(options.index, "index", 0, 1000);
  if (options["max-mb"]) positiveInt(options["max-mb"], "max-mb", 1, 1024);
  if (options.variant && !["main", "thumbnail", "screenshot", "body"].includes(options.variant)) throw new Error("Unknown attachment variant.");
  if (command === "messages" && !options.chat && !options.conversation) throw new Error("messages requires --chat or --conversation.");
  if (command === "search" && !options.query?.trim()) throw new Error("search requires a nonempty --query.");
  if (options.limit) positiveInt(options.limit, "limit");
  if (options.offset) positiveInt(options.offset, "offset", 0, Number.MAX_SAFE_INTEGER);
  if (options.since) timestamp(options.since);
  if (options.before) timestamp(options.before);
  if (options["before-id"] && !options.before) throw new Error("--before-id requires --before.");
  if (options.since && options.before && timestamp(options.since) >= timestamp(options.before)) throw new Error("--since must precede --before.");
  return { command, options };
}

const cstring = (s: string) => {
  if (s.includes("\0")) throw new Error("NUL bytes are not supported.");
  return Buffer.from(`${s}\0`);
};
const nativePath = (app: string) => join(app, "Contents/Resources/app.asar.unpacked/node_modules/@signalapp/sqlcipher/prebuilds/darwin-arm64/@signalapp+sqlcipher.node");

// Signal ships the required SQLCipher implementation. Bun FFI avoids installing a second
// database engine or evaluating the app's JavaScript and survives wrapper API changes.
export function loadSQLCipher(library: string) {
  // The addon initializes Signal's SQLite allocator/configuration. Calling its C exports
  // before N-API initialization can crash, even though dlopen itself succeeds.
  require(library);
  return dlopen(library, {
    sqlite3_open_v2: { args: [T.ptr, T.ptr, T.i32, T.ptr], returns: T.i32 },
    sqlite3_close: { args: [T.ptr], returns: T.i32 },
    sqlite3_key: { args: [T.ptr, T.ptr, T.i32], returns: T.i32 },
    sqlite3_db_readonly: { args: [T.ptr, T.ptr], returns: T.i32 },
    sqlite3_busy_timeout: { args: [T.ptr, T.i32], returns: T.i32 },
    sqlite3_prepare_v2: { args: [T.ptr, T.ptr, T.i32, T.ptr, T.ptr], returns: T.i32 },
    sqlite3_bind_text: { args: [T.ptr, T.i32, T.ptr, T.i32, T.ptr], returns: T.i32 },
    sqlite3_bind_double: { args: [T.ptr, T.i32, T.f64], returns: T.i32 },
    sqlite3_step: { args: [T.ptr], returns: T.i32 },
    sqlite3_finalize: { args: [T.ptr], returns: T.i32 },
    sqlite3_column_count: { args: [T.ptr], returns: T.i32 },
    sqlite3_column_name: { args: [T.ptr, T.i32], returns: T.cstring },
    sqlite3_column_type: { args: [T.ptr, T.i32], returns: T.i32 },
    sqlite3_column_double: { args: [T.ptr, T.i32], returns: T.f64 },
    sqlite3_column_text: { args: [T.ptr, T.i32], returns: T.ptr },
    sqlite3_column_bytes: { args: [T.ptr, T.i32], returns: T.i32 },
  });
}

export class ReadOnlyDatabase {
  private handle: number;
  constructor(private library: ReturnType<typeof loadSQLCipher>, file: string) {
    const out = new BigUint64Array(1);
    // SQLITE_OPEN_READONLY. Never fall back to read-write or create a missing database.
    const code = library.symbols.sqlite3_open_v2(ptr(cstring(file)), ptr(out), 1, null);
    this.handle = Number(out[0]);
    if (code !== 0) {
      this.close();
      throw new Error(`Cannot open database read-only (SQLite ${code}). Check the data directory and macOS file access.`);
    }
    if (library.symbols.sqlite3_db_readonly(this.handle, ptr(cstring("main"))) !== 1) {
      this.close(); throw new Error("Refusing a database connection that is not read-only.");
    }
    library.symbols.sqlite3_busy_timeout(this.handle, 3000);
  }
  unlock(key: Buffer) {
    const spec = Buffer.concat([Buffer.from("x'"), key, Buffer.from("'")]);
    try {
      if (this.library.symbols.sqlite3_key(this.handle, ptr(spec), spec.length) !== 0) throw new Error("SQLCipher rejected the database key.");
    } finally { spec.fill(0); key.fill(0); }
    try { this.query("SELECT count(*) AS tables FROM sqlite_master"); }
    catch { throw new Error("Database decryption failed. Check the selected Signal profile and Keychain service; no data was modified."); }
  }
  query(sql: string, params: (string | number)[] = []): Row[] {
    const s = this.library.symbols;
    const out = new BigUint64Array(1);
    const sqlBuffer = cstring(sql);
    const code = s.sqlite3_prepare_v2(this.handle, ptr(sqlBuffer), sqlBuffer.length, ptr(out), null);
    const statement = Number(out[0]);
    if (code !== 0) {
      if (statement) s.sqlite3_finalize(statement);
      throw new Error(`Cannot prepare read query (SQLite ${code}). Signal's database schema or tokenizer may have changed.`);
    }
    // SQLITE_STATIC: keep text buffers alive until the statement is finalized.
    const buffers: Buffer[] = [];
    try {
      params.forEach((v, i) => {
        let rc: number;
        if (typeof v === "number") rc = s.sqlite3_bind_double(statement, i + 1, v);
        else { const b = cstring(v); buffers.push(b); rc = s.sqlite3_bind_text(statement, i + 1, ptr(b), b.length - 1, null); }
        if (rc !== 0) throw new Error(`Cannot bind query parameter (SQLite ${rc}).`);
      });
      const result: Row[] = [];
      let rc: number;
      while ((rc = s.sqlite3_step(statement)) === 100) {
        const row: Row = {};
        for (let i = 0; i < s.sqlite3_column_count(statement); i++) {
          const name = String(s.sqlite3_column_name(statement, i));
          const type = s.sqlite3_column_type(statement, i);
          if (type === 5) row[name] = null;
          else if (type === 1 || type === 2) row[name] = s.sqlite3_column_double(statement, i);
          else if (type === 3) {
            const length = s.sqlite3_column_bytes(statement, i);
            const address = s.sqlite3_column_text(statement, i);
            row[name] = length ? String(new CString(address, 0, length)) : "";
          } else throw new Error("Unexpected binary column in text query.");
        }
        result.push(row);
      }
      if (rc !== 101) throw new Error(`Read query failed (SQLite ${rc}). If Signal is busy, retry once; otherwise inspect schema compatibility.`);
      return result;
    } finally { s.sqlite3_finalize(statement); buffers.length = 0; }
  }
  close() {
    if (this.handle) { this.library.symbols.sqlite3_close(this.handle); this.handle = 0; }
  }
}

export function decryptKey(encrypted: Buffer, password: Buffer): Buffer {
  let wrapping: Buffer | undefined;
  try {
    if (encrypted.subarray(0, 3).toString() !== "v10") throw new Error("Unsupported Signal encrypted-key format. Expected Electron macOS v10.");
    wrapping = pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
    const decipher = createDecipheriv("aes-128-cbc", wrapping, Buffer.alloc(16, 32));
    const key = Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()]);
    if (!/^[a-f0-9]{64}$/i.test(key.toString())) { key.fill(0); throw new Error("Unexpected decrypted database-key format."); }
    return key;
  } catch {
    throw new Error("Cannot unwrap Signal's database key. Check encrypted-key format and the matching Keychain service. Secret values withheld.");
  } finally { wrapping?.fill(0); password.fill(0); }
}

function keyFromKeychain(encrypted: Buffer, service: string): Buffer {
  process.stderr.write("Requesting macOS Keychain access for Signal. If prompted, choose Allow for this attempt.\n");
  const result = spawnSync("/usr/bin/security", ["find-generic-password", "-s", service, "-w"], { timeout: 120000, maxBuffer: 65536 });
  if (result.status !== 0 || result.error) {
    result.stdout?.fill(0);
    throw new Error(`Keychain access failed (exit ${result.status ?? "timeout"}). Unlock Keychain and approve the prompt, or check the service name. No automatic denial retry; no secrets logged.`);
  }
  const output = result.stdout;
  // security adds one newline. Do not trim other password bytes.
  let end = output.length;
  if (output[end - 1] === 10) end--;
  try { return decryptKey(encrypted, output.subarray(0, end)); }
  finally { output.fill(0); }
}

const CHAT_NAME = `COALESCE(NULLIF(json_extract(c.json,'$.name'),''),
  NULLIF(trim(COALESCE(json_extract(c.json,'$.profileName'),'') || ' ' || COALESCE(json_extract(c.json,'$.profileFamilyName'),'')),''),
  NULLIF(json_extract(c.json,'$.e164'),''), json_extract(c.json,'$.serviceId'), c.id)`;

export function readCommand(db: ReadOnlyDatabase, command: string, options: Options) {
  if (command === "stats") return {
    ...db.query(`SELECT (SELECT count(*) FROM conversations) AS conversations, count(*) AS messages,
      COALESCE(sum(CASE WHEN length(body)>0 THEN 1 ELSE 0 END),0) AS messagesWithText FROM messages`)[0],
    readOnly: true,
  };
  const limit = Number(options.limit ?? (command === "conversations" ? 50 : 30));
  if (command === "conversations") {
    const params: (string | number)[] = [];
    const filter = options.query ? `WHERE instr(lower(${CHAT_NAME}),lower(?))>0 OR instr(lower(c.id),lower(?))>0
      OR instr(COALESCE(json_extract(c.json,'$.e164'),''),?)>0` : "";
    if (options.query) params.push(options.query, options.query, options.query);
    params.push(limit, Number(options.offset ?? 0));
    return db.query(`SELECT c.id, ${CHAT_NAME} AS name, json_extract(c.json,'$.type') AS type,
      json_extract(c.json,'$.active_at') AS activeAt, json_extract(c.json,'$.unreadCount') AS unreadCount
      FROM conversations c ${filter}
      ORDER BY COALESCE(json_extract(c.json,'$.active_at'),0) DESC, c.id LIMIT ? OFFSET ?`, params);
  }
  let conversation = options.conversation;
  if (options.chat) {
    const matches = db.query(`SELECT c.id FROM conversations c WHERE ${CHAT_NAME} = ? COLLATE NOCASE LIMIT 2`, [options.chat]);
    if (matches.length !== 1) throw new Error(matches.length ? "Ambiguous chat name. List conversations and use --conversation ID." : "Chat not found. List conversations with --query first.");
    conversation = String(matches[0].id);
  }
  if (conversation && !db.query("SELECT id FROM conversations WHERE id=?", [conversation]).length) throw new Error("Conversation ID not found.");
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (conversation) { conditions.push("m.conversationId=?"); params.push(conversation); }
  if (options.since) { conditions.push("m.sent_at>=?"); params.push(timestamp(options.since)); }
  if (options.before) {
    if (options["before-id"]) {
      conditions.push("(m.sent_at<? OR (m.sent_at=? AND m.id<?))");
      params.push(timestamp(options.before), timestamp(options.before), options["before-id"]);
    } else { conditions.push("m.sent_at<?"); params.push(timestamp(options.before)); }
  }
  if (options.query) { conditions.push("instr(lower(m.body),lower(?))>0"); params.push(options.query); }
  params.push(limit);
  const normalizedAttachments = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_attachments'").length > 0;
  const attachmentCount = normalizedAttachments ? "(SELECT count(*) FROM message_attachments a WHERE a.messageId=m.id AND a.editHistoryIndex=-1 AND a.attachmentType='attachment')" : "COALESCE(json_array_length(json_extract(m.json,'$.attachments')),0)";
  const columns = new Set(db.query("PRAGMA table_info(messages)").map(row => row.name));
  const sourceServiceId = columns.has("sourceServiceId") ? "m.sourceServiceId" : "json_extract(m.json,'$.sourceServiceId')";
  const source = columns.has("source") ? "m.source" : "json_extract(m.json,'$.source')";
  const rows = db.query(`SELECT m.id, m.conversationId, ${CHAT_NAME} AS chat, m.sent_at AS sentAt,
    m.type AS direction, m.body,
    COALESCE(${sourceServiceId},${source}) AS senderId,
    CASE WHEN m.type='outgoing' THEN 'You' ELSE COALESCE(
      (SELECT ${CHAT_NAME.replaceAll("c.", "sender.")} FROM conversations sender WHERE
        json_extract(sender.json,'$.serviceId')=${sourceServiceId} OR
        json_extract(sender.json,'$.e164')=${source} LIMIT 1),
      ${sourceServiceId},${source},'Unknown') END AS sender,
    ${attachmentCount} AS attachmentCount
    FROM messages m LEFT JOIN conversations c ON c.id=m.conversationId
    ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
    ORDER BY m.sent_at DESC, m.id DESC LIMIT ?`, params);
  return rows.reverse().map(row => ({ ...row, sentAt: row.sentAt ? new Date(Number(row.sentAt)).toISOString() : null }));
}

export function main(args: string[]) {
  if (!args.length || args.includes("--help")) { console.log(HELP); return; }
  const { command, options } = parseArgs(args);
  if (command === "control-status") { console.log(JSON.stringify(runControl({ operation: "status", transport: options.transport }), null, 2)); return; }
  const data = options["data-dir"] ?? join(homedir(), "Library/Application Support/Signal");
  const app = options["app-path"] ?? "/Applications/Signal.app";
  const database = join(data, "sql/db.sqlite");
  const config = join(data, "config.json");
  const libraryPath = nativePath(app);
  const status = { platform: process.platform, arch: process.arch, database, databaseExists: existsSync(database),
    configExists: existsSync(config), sqlcipherExists: existsSync(libraryPath), keychainRequested: false };
  if (command === "status") { console.log(JSON.stringify(status, null, 2)); return; }
  if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("This adapter currently supports macOS Apple Silicon only.");
  if (!status.databaseExists || !status.configExists || !status.sqlcipherExists) throw new Error("Missing Signal files. Run status and check --data-dir / --app-path. Do not install or relink Signal automatically.");
  if (command === "send" && (realpathSync(data) !== realpathSync(join(homedir(), "Library/Application Support/Signal")) || realpathSync(app) !== realpathSync("/Applications/Signal.app"))) throw new Error("Sending supports only the default Signal installation/profile. Refusing a possible profile mismatch.");
  const cfg = JSON.parse(readFileSync(config, "utf8"));
  if (typeof cfg.encryptedKey !== "string" || !/^(?:[a-f0-9]{2})+$/i.test(cfg.encryptedKey)) throw new Error("Expected encryptedKey in Signal config. Legacy plaintext keys are not supported by this adapter.");
  const encrypted = Buffer.from(cfg.encryptedKey, "hex");
  if (encrypted.subarray(0, 3).toString() !== "v10") throw new Error("Unsupported encrypted-key version. No Keychain access attempted.");
  let library: ReturnType<typeof loadSQLCipher>;
  try { library = loadSQLCipher(libraryPath); }
  catch { throw new Error("Cannot load Signal's bundled SQLCipher exports. Check Signal/Bun version compatibility; no Keychain access attempted."); }
  let db: ReadOnlyDatabase | undefined;
  try {
    db = new ReadOnlyDatabase(library, database);
    db.unlock(keyFromKeychain(encrypted, options["keychain-service"] ?? "Signal Safe Storage"));
    db.query("PRAGMA query_only=ON");
    db.query("BEGIN"); // A consistent SQLite read snapshot, including committed WAL pages.
    let result: unknown;
    if (["attachments", "attachment"].includes(command)) {
      const message = getAttachmentMessage(db, options.message);
      result = command === "attachments" ? { messageId: options.message, attachments: attachmentMetadata(message), bodyAttachment: Boolean(message.bodyAttachment?.path) }
        : exportAttachment(data, selectAttachment(message, Number(options.index ?? 0), options.variant ?? "main"), options.out, Number(options["max-mb"] ?? 100) * 1024 * 1024);
    } else if (command === "receipt") result = messageReceipt(db, options.message);
    else if (command === "prepare-send") {
      const plan = prepareSend(db, options);
      result = plan;
    } else if (command !== "send") result = readCommand(db, command, options);
    db.query("ROLLBACK");
    if (command === "send") result = sendMessage(db, options); // Release the read snapshot before app writes and verification.
    console.log(JSON.stringify(result, null, 2));
  } finally { db?.close(); library.close(); }
}

if (import.meta.main) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error instanceof Error ? error.message : "Signal read failed."); process.exitCode = 1; }
}
