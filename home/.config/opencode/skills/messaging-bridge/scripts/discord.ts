#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// Reuse the user's dce credentials and rate-limited REST client, not another login or daemon.
type Client = { request<T = any>(method: string, endpoint: string, body?: any, multipart?: boolean): Promise<T> };
const dce = resolve(process.env.DCE_HOME || join(homedir(), "repos/dce"));
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const maxBytes = 25 * 1024 * 1024;
const help = `Discord through the existing dce account. JSON output.

  status                                      Check the saved account
  guilds [--limit 20]                          List servers
  conversations [--guild ID] [--limit 20]       DMs, or server channels
  messages --channel ID [--limit 30]           Recent history, chronological
           [--before ID | --after ID]
  message --channel ID --message ID            One message and its attachments
  attachment --channel ID --message ID         Download one attachment
             --index 0 --out /absolute/path
  prepare-send --channel ID                    Preview exact content and checksum
               [--text-file PATH] [--file PATH] [--reply-to ID]
  send <same options> --approval SHA256        Send once after human approval

IDs are Discord snowflakes. Files are capped at 25 MiB. No Gateway listener is started.
DCE_HOME defaults to ~/repos/dce. Approval checks integrity, not consent.`;

async function clientFromDce(): Promise<Client> {
  const load = (path: string) => import(pathToFileURL(join(dce, path)).href);
  if (!existsSync(join(dce, "src/discord/rest.ts"))) throw Error("dce checkout missing. Set DCE_HOME to its existing directory.");
  const { getDiscordToken } = await load("src/config/secrets.ts");
  const token = await getDiscordToken();
  if (!token) throw Error("No saved dce credential. Use the existing dce authentication setup.");
  const { DiscordRestClient } = await load("src/discord/rest.ts");
  return new DiscordRestClient(token);
}

function boundedFile(path: string, limit: number): Buffer {
  if (!statSync(path).isFile() || statSync(path).size > limit) throw Error("Expected a regular file within the size limit.");
  const bytes = readFileSync(path);
  if (bytes.length > limit) throw Error("File grew beyond the size limit.");
  return bytes;
}

function outputPath(path: string): string {
  if (!isAbsolute(path)) throw Error("--out must be an absolute new file path.");
  const target = join(realpathSync(dirname(path)), basename(path));
  let root = realpathSync(join(import.meta.dir, ".."));
  while (dirname(root) !== root && !existsSync(join(root, ".git"))) root = dirname(root);
  for (const blocked of [dce, realpathSync(join(import.meta.dir, "..")), ...(dirname(root) !== root ? [root] : [])]) {
    if (target === blocked || target.startsWith(blocked + "/")) throw Error("Keep private exports outside source repositories.");
  }
  if (existsSync(target)) throw Error("Refusing to overwrite an existing file.");
  return target;
}

export async function run(args: string[], injected?: Client): Promise<any> {
  if (!args.length || ["--help", "-h", "help"].includes(args[0])) return { help };
  const command = args[0];
  const fields: Record<string, string[]> = {
    status: [], guilds: ["limit"], conversations: ["guild", "limit"],
    messages: ["channel", "limit", "before", "after"], message: ["channel", "message"],
    attachment: ["channel", "message", "index", "out"],
    "prepare-send": ["channel", "text-file", "file", "reply-to"],
    send: ["channel", "text-file", "file", "reply-to", "approval"],
  };
  if (!fields[command]) throw Error(`Unknown command: ${command}`);
  const { values } = parseArgs({ args: args.slice(1), options: Object.fromEntries(fields[command].map(name => [name, { type: "string" as const }])), strict: true, allowPositionals: false });
  const v = values as Record<string, string>;
  const id = (key: string, required = true) => {
    if (!v[key] && !required) return undefined;
    if (!/^\d{15,22}$/.test(v[key] || "")) throw Error(`--${key} must be a Discord snowflake ID.`);
    return v[key];
  };
  const integer = (key: string, fallback: number, max: number) => {
    const value = v[key] ?? String(fallback);
    if (!/^\d+$/.test(value) || Number(value) > max || (key === "limit" && Number(value) < 1)) throw Error(`Invalid --${key}.`);
    return Number(value);
  };
  const channel = fields[command].includes("channel") ? id("channel")! : undefined;
  const message = fields[command].includes("message") ? id("message")! : undefined;
  const guild = id("guild", false);
  const before = id("before", false), after = id("after", false), replyTo = id("reply-to", false);
  if (before && after) throw Error("Choose --before or --after, not both.");
  const limit = integer("limit", command === "messages" ? 30 : 20, 100);
  const index = integer("index", 0, 99);
  const out = command === "attachment" ? outputPath(v.out || "") : undefined;

  let prepared: any, bytes: Buffer | undefined;
  if (["prepare-send", "send"].includes(command)) {
    const text = v["text-file"] ? new TextDecoder("utf-8", { fatal: true }).decode(boundedFile(v["text-file"], 8000)) : "";
    if (text.length > 2000 || text.includes("\0")) throw Error("Text must be valid UTF-8, at most 2000 UTF-16 units, without NUL.");
    bytes = v.file ? boundedFile(v.file, maxBytes) : undefined;
    if (!text.trim() && !bytes) throw Error("Provide --text-file or --file.");
    const content = { channelId: channel, text, replyTo: replyTo ?? null, file: bytes ? { name: basename(v.file), size: bytes.length, sha256: hash(bytes) } : null };
    prepared = { ...content, approval: hash(JSON.stringify(content)) };
    if (command === "send" && !/^[a-f0-9]{64}$/.test(v.approval || "")) throw Error("Provide the prepare-send approval checksum. Nothing sent.");
  }
  const client = injected ?? await clientFromDce();
  if (command === "status") {
    const account = await client.request("GET", "/users/@me");
    return { authenticated: true, accountId: account.id, username: account.username, transport: "dce-rest" };
  }
  if (command === "guilds") return (await client.request<any[]>("GET", "/users/@me/guilds")).slice(0, limit);
  if (command === "conversations") return (await client.request<any[]>("GET", guild ? `/guilds/${guild}/channels` : "/users/@me/channels")).slice(0, limit);
  if (command === "messages") {
    const params = new URLSearchParams({ limit: String(limit) });
    if (before) params.set("before", before);
    if (after) params.set("after", after);
    const messages = await client.request<any[]>("GET", `/channels/${channel}/messages?${params}`);
    return messages.sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0);
  }
  if (command === "message" || command === "attachment") {
    const found = await client.request("GET", `/channels/${channel}/messages/${message}`);
    if (command === "message") return found;
    const attachment = found.attachments?.[index];
    if (!attachment) throw Error("Attachment index not found on that message.");
    const url = new URL(attachment.url);
    if (url.protocol !== "https:" || !["cdn.discordapp.com", "media.discordapp.net"].includes(url.hostname) || url.username || url.password || url.port || !url.pathname.startsWith("/attachments/")) throw Error("Refusing a non-Discord attachment URL.");
    if (attachment.size > maxBytes) throw Error("Attachment exceeds 25 MiB.");
    // dce's old downloader forwards Authorization to CDN URLs. Keep credentials API-only.
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok || !response.body) throw Error(`Attachment download failed: HTTP ${response.status}. Refetch message metadata if its signed URL expired.`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw Error("Download exceeds 25 MiB.");
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    if (data.length !== attachment.size) throw Error("Attachment size mismatch. Nothing exported.");
    writeFileSync(out!, data, { flag: "wx", mode: 0o600 });
    return { path: out, bytes: data.length, sha256: hash(data), contentType: attachment.content_type ?? null };
  }
  const account = await client.request("GET", "/users/@me");
  const recipient = await client.request("GET", `/channels/${channel}`);
  // Bind the preview to the actual signed-in account as well as content and destination.
  const approval = hash(JSON.stringify({ accountId: account.id, content: prepared.approval }));
  if (command === "prepare-send") return { ...prepared, accountId: account.id, recipient, approval };
  // The caller's checksum binds both the account and the exact content.
  if (v.approval !== approval) throw Error("Account or content changed. Nothing sent.");
  const payload: any = { content: prepared.text, allowed_mentions: { parse: [], replied_user: false }, nonce: String(Date.now()), enforce_nonce: true };
  if (replyTo) {
    await client.request("GET", `/channels/${channel}/messages/${replyTo}`);
    payload.message_reference = { message_id: replyTo, channel_id: channel, fail_if_not_exists: true };
  }
  let body: any = payload;
  if (bytes) {
    body = new FormData();
    body.append("payload_json", JSON.stringify(payload));
    body.append("files[0]", new Blob([new Uint8Array(bytes)], { type: Bun.file(v.file).type }), prepared.file.name);
  }
  try {
    // Use request directly: dce.sendMessage retries failed replies as unthreaded posts.
    const sent = await client.request("POST", `/channels/${channel}/messages`, body, !!bytes);
    const persisted = await client.request("GET", `/channels/${channel}/messages/${sent.id}`);
    if (persisted.id !== sent.id || persisted.author.id !== account.id || persisted.channel_id !== channel || persisted.content !== prepared.text || (persisted.attachments?.length || 0) !== (bytes ? 1 : 0) || (bytes && (persisted.attachments[0].filename !== prepared.file.name || persisted.attachments[0].size !== bytes.length)) || (replyTo && persisted.message_reference?.message_id !== replyTo)) throw Error("Persisted message does not match the approved content.");
    return { messageId: sent.id, channelId: channel, persisted: true, transport: "dce-rest", attachments: persisted.attachments };
  } catch (error) {
    throw Error(`Send outcome uncertain. Inspect channel history before any retry. ${error instanceof Error ? error.message : "Request failed."}`);
  }
}

if (import.meta.main) {
  const print = console.log.bind(console);
  // dce emits rate-limit notices with console.log; keep stdout machine-readable.
  console.log = console.error.bind(console);
  try {
    const result = await run(process.argv.slice(2));
    print(result.help ?? JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Discord operation failed.");
    process.exitCode = 1;
  }
}
