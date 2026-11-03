# Signal Desktop on macOS

## Prerequisites and consent

Tested on Apple Silicon with Signal Desktop 8.33.0 and Bun 1.4.4. Requires the existing
Signal app, its linked desktop profile, and that user's macOS login Keychain. The adapter
uses Signal's bundled SQLCipher. No Homebrew package, Python module, new Signal device,
phone relinking, or database export is needed.

For CDP text/file sending, read [the sending workflow](signal-sending.md). The commands
below read history or explicitly export attachments; they never send receipts or messages.

Only read history the user has requested. Tell them before the first unlocking command:
"This requests Signal's Keychain entry. If macOS prompts, choose Allow for this attempt."
Do not ask them to paste a password or key into chat. Do not choose Always Allow, change
Keychain ACLs, or weaken macOS security settings. The OS may grant access without a prompt.
Each command is a separate process and requests the entry again; do not persist the secret
to avoid prompts. Denial or timeout stops the command, with no automatic repeated prompt.

## Exact commands

Set the skill location once. Run Bun directly, not `bunx`, Node, or Electron:

```bash
MESSAGING_BRIDGE="$HOME/.config/opencode/skills/messaging-bridge"
SIGNAL="$MESSAGING_BRIDGE/scripts/signal.ts"
bun "$SIGNAL" --help
bun "$SIGNAL" status
bun "$SIGNAL" stats
```

`status` checks file presence and platform without accessing Keychain. `stats` verifies the
key and database decryption and returns conversation/message/text counts with `readOnly:true`.
Do not dump a transcript to prove access.

### Find a person or group

```bash
bun "$SIGNAL" conversations --query "Søren" --limit 10
bun "$SIGNAL" conversations --limit 50 --offset 50
```

`--query` matches a literal substring of display name, conversation ID, or phone number.
Rows contain `id`, `name`, `type`, `activeAt` (Unix milliseconds or null), and `unreadCount`.
Recent activity sorts first. Names prefer the local contact/group name, then profile name,
phone, service ID, or conversation ID. SQLite's case folding is ASCII only; preserve Danish
spelling and case for non-ASCII letters when searching. Profile names are not verified identities.

### Read a bounded thread

```bash
bun "$SIGNAL" messages --chat "Søren" --limit 15
bun "$SIGNAL" messages --chat "Søren" --since "2026-10-17" --before "2026-11-01" --limit 30
```

`--chat` selects an exact display name, not a substring. Ambiguous names fail. For duplicate
names or identifiers, use `--conversation` with the exact `id` from `conversations` instead
of `--chat`. This also supports groups. Do not infer a stable conversation ID from a phone
number or Signal service ID; they are different identifiers.

Default: latest 30 messages, returned oldest to newest. The limit is 1 through 200.
No date filter is applied unless supplied. For a current-context summary, set `--since` to
14 days before the current date and use about 15 messages. If that is empty or thin, report
the last activity date and widen only as the user's task warrants. Do not describe old
messages as a live conversation.

### Search message text

```bash
bun "$SIGNAL" search --query "invoice" --since "2026-10-01" --limit 20
bun "$SIGNAL" search --chat "Søren" --query "meeting" --limit 10
```

Search is a literal substring of the separate `messages.body` column, with ASCII case
folding. `%`, `_`, quotes, and SQL-looking input are literal text, not wildcards or queries.
Do not search `json_extract(json,'$.body')`: this tested Signal schema stores text separately,
and that JSON expression incorrectly reports no text. Date filters use the **sent timestamp**,
not the `received_at` ordering counter.

### Page further back without gaps at equal timestamps

Keep the same chat/search/date filters. Set `--before` to the **oldest returned** `sentAt`
and `--before-id` to that row's `id`. Without `--before-id`, `--before` is an exclusive
timestamp boundary. Both fields together are the stable cursor. Stop at an empty page or
the requested range; do not exhaust every conversation by default.

### Output

All successful output is JSON on stdout. The Keychain notice and failures go to stderr;
exit code 1 means failure. Conversation and message commands return arrays. Empty arrays
mean no matching local history, not failed authentication.

Each message includes:

- `id`, `conversationId`, and `chat` for attribution and pagination.
- `sentAt`: absolute UTC ISO timestamp, or null when absent.
- `direction`: Signal's stored type, such as `incoming` or `outgoing`; system events can differ.
- `sender`: `You` for outgoing messages; otherwise a matched local contact name, source ID,
  or `Unknown`. `senderId` retains the source identifier when available. Do not treat a
  source ID or inferred contact name as a verified identity.
- `body`: text or null. Null/empty text does not mean a message is absent.
- `attachmentCount`: metadata count. History commands do not decrypt/export attachment bytes.

Output intentionally contains the requested private messages. Avoid broad console dumps,
committed fixtures, or logs. The adapter creates no plaintext cache. If an export is explicitly
requested, choose an absolute path outside the skill/repository and use restrictive permissions
(directory 700, file 600); do not add persistence merely to make routine reading easier.

## Attachments and images

Find a message with `messages` or `search`; use its exact message ID. Inspect safe metadata
before choosing an index. Filenames are untrusted; supply your own explicit destination.

```bash
bun "$SIGNAL" attachments --message "$MESSAGE_ID"
EXPORT_DIR=$(mktemp -d "${TMPDIR:-/tmp}/signal-export.XXXXXX")
chmod 700 "$EXPORT_DIR"
bun "$SIGNAL" attachment --message "$MESSAGE_ID" --index 0 --out "$EXPORT_DIR/attachment"
```

`attachments` returns zero-based index, filename, content type, byte size, local version,
download/pending/error flags, thumbnail/screenshot availability, and exportability. It never
returns encryption keys or internal paths. `attachment` returns absolute path, byte count,
SHA256, and content type. Files are mode 600, existing files are never overwritten, and
exports into the Signal profile or this skill's git repository are refused. Keep only requested
exports; do not publish them or execute attachments. Use the host's local image/file reader
on the resulting file when the user asks to inspect it.

Available alternate representations:

```bash
bun "$SIGNAL" attachment --message "$MESSAGE_ID" --index 0 --variant thumbnail --out "$EXPORT_DIR/thumbnail"
bun "$SIGNAL" attachment --message "$MESSAGE_ID" --index 0 --variant screenshot --out "$EXPORT_DIR/screenshot"
bun "$SIGNAL" attachment --message "$MESSAGE_ID" --variant body --out "$EXPORT_DIR/long-message.txt"
```

`body` selects Signal's long-text body attachment independently of `--index`. Missing variants
fail; they are not generated. Default memory bound is 100 MiB, adjustable with `--max-mb`
(1 through 1024). v2 files authenticate HMAC-SHA256 before AES-256-CBC decryption, trim
privacy padding to the declared size, and verify any stored plaintext hash. Legacy local
plaintext attachments are supported. Unknown versions or failed authentication stop without
an export. Reads are confined to regular files beneath `attachments.noindex`.

Undownloaded files must be downloaded in Signal by the user; the adapter never contacts a
CDN. View-once/erased attachments are refused. It does not recover expired/deleted media,
export another message's quoted attachments, transcribe audio, or OCR pictures automatically.
Current Signal stores attachments in `message_attachments` and privacy/source fields in
separate message columns. The adapter reads current direct attachments (`editHistoryIndex=-1`),
not stale JSON, edit-history media, or quoted previews. Older JSON-based layouts are supported
when the normalized table is absent. Never dump raw attachment rows; they contain local keys.

## Database safety and limits

- Opens the original database using `SQLITE_OPEN_READONLY` and verifies `sqlite3_db_readonly`.
  Also enables `query_only` and uses a transaction for a consistent committed SQLite snapshot,
  including the WAL. It does not copy a live database/WAL pair, which could be inconsistent.
- Initializes Signal's native addon **before** using its C exports through Bun FFI. Merely
  `dlopen`ing the library is insufficient; uninitialized SQLite configuration can crash Bun.
- Reads only the `Signal Safe Storage` Keychain item using `/usr/bin/security`. Password and
  unwrapped key stay in process memory; buffers are cleared where possible. JavaScript/runtime
  or native internal copies cannot be guaranteed wiped. No key is a shell argument or file.
- Unwraps Electron macOS `v10`: PBKDF2-SHA1, salt `saltysalt`, 1003 iterations, 16-byte AES key;
  AES-128-CBC with 16 ASCII spaces as IV. The result must be a 64-hex-character SQLCipher key.
  This describes a tested format, not a promise about future Signal/Electron versions.
- History and attachment commands do not send, change unread state, delete, or migrate.
  Sending is a separate explicit CDP workflow. SQLite may coordinate through existing
  WAL shared-memory files; the adapter never writes application database content. Signal
  itself may continue writing while open.
- Only synced local history is visible. Missing/expired/deleted/view-once messages and
  unsynced phone history are not recovered. Message text search does not OCR attachments.

## Diagnostics

```bash
bun "$SIGNAL" status
bun "$SIGNAL" status --data-dir "$HOME/Library/Application Support/Signal" --app-path "/Applications/Signal.app"
bun test "$MESSAGING_BRIDGE/scripts/"signal*.test.ts
```

All read commands accept `--data-dir`, `--app-path`, and `--keychain-service` for a deliberately
selected installation/profile. Use the matching Keychain entry; do not try unrelated entries.

| Failure | Next action |
| --- | --- |
| Missing files | Check the selected app/profile. Do not create a profile, relink, or install packages automatically. |
| Keychain denied, locked, not found, or timeout | Report the error. User must unlock/approve the item or select the correct service. Do not loop prompts or request secrets in chat. |
| Unsupported key format or decryption failure | Stop. Check profile/service and Signal version. Never print `encryptedKey`, the Keychain value, or the unwrapped key. |
| Native library/export load failure | Check installed Signal and Bun compatibility. Do not substitute ordinary SQLite for an encrypted database. |
| Schema/tokenizer query failure | Inspect metadata narrowly and update the adapter. Do not rewrite or migrate the user's database. |
| Database busy | Retry the same bounded read once. If still busy, report it; do not kill Signal or remove WAL/SHM files. |
| Empty or ambiguous result | Find the exact conversation ID, check absolute date filters and local sync coverage. Do not guess a recipient. |
| Attachment missing or unsupported | Check metadata/download state. Do not bypass view-once restrictions or try arbitrary paths. |
| Attachment authentication/hash failure | Stop without exporting; report the error. Do not disable verification. |

Synthetic tests cover key unwrapping, argument validation, Unicode text, literal search,
chat ambiguity, timestamps, cursor paging, attachment metadata, and enforcement of read-only
access. Additional tests cover authenticated attachment extraction, path confinement, private
exports, approval binding, self-account resolution, and duplicate-send refusal. They use
temporary **synthetic** data, never copies of real conversations. Live sends are opt-in, separate from the synthetic suite, and require recipient-scoped approval.
