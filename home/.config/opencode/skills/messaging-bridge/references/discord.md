# Discord

Use `scripts/discord.ts`. It reuses the existing Bun project at `~/repos/dce`, including
its credential getter and rate-limited REST client. Set `DCE_HOME` only if that checkout
moves. Do not copy credentials, create another bot, or start the dce/Pi/Claude listeners.
The installed `pi-discord` and Claude Discord plugins are bot-agent ingress, not the
default adapter for the user's existing account.

```bash
MESSAGING_BRIDGE="$HOME/.config/opencode/skills/messaging-bridge"
bun "$MESSAGING_BRIDGE/scripts/discord.ts" status
bun "$MESSAGING_BRIDGE/scripts/discord.ts" guilds --limit 20
bun "$MESSAGING_BRIDGE/scripts/discord.ts" conversations --limit 20
bun "$MESSAGING_BRIDGE/scripts/discord.ts" conversations --guild "$GUILD_ID" --limit 30
```

`status` verifies the signed-in account and returns its ID/name. The existing dce
getter uses its private credential file, then OS Keychain. Never print either source
or read the repository's `discord_token.txt`. A 401 means the saved credential needs
refreshing through dce's existing setup; do not repeatedly retry or switch identities.
When collecting a replacement, use the host's secret input facility, not chat text or
a token in command arguments. Do not extract fresh browser credentials automatically.

## Read messages and attachments

Use exact channel/thread/DM IDs from discovery or a user-provided Discord link.
`conversations` lists DMs by default, or a guild's channels with `--guild`. A thread ID
is used as the channel ID. IDs are numeric snowflakes, not names. Keep results scoped;
do not enumerate every server or conversation to answer a request about one chat.

```bash
bun "$MESSAGING_BRIDGE/scripts/discord.ts" messages --channel "$CHANNEL_ID" --limit 30
bun "$MESSAGING_BRIDGE/scripts/discord.ts" messages --channel "$CHANNEL_ID" --before "$OLDEST_ID" --limit 100
bun "$MESSAGING_BRIDGE/scripts/discord.ts" message --channel "$CHANNEL_ID" --message "$MESSAGE_ID"

PRIVATE_DIR=$(mktemp -d "${TMPDIR:-/tmp}/discord-attachment.XXXXXX")
bun "$MESSAGING_BRIDGE/scripts/discord.ts" attachment \
  --channel "$CHANNEL_ID" --message "$MESSAGE_ID" --index 0 \
  --out "$PRIVATE_DIR/attachment.bin"
```

All commands return JSON. History is chronological, capped at 100 per page; use the
oldest ID as exclusive `--before`, or `--after` for newer messages. Message objects
include author, content, timestamps, replies, and attachment metadata. Reads use GET
requests, not scrolling, Gateway connections, typing indicators, or read acknowledgments.

Attachment download refetches that exact message to obtain its current signed CDN URL.
It accepts only Discord attachment CDN hosts, sends no account credential to the CDN,
rejects redirects, caps downloads at 25 MiB, verifies declared size, and writes a new
mode-600 file. Output includes path, byte count, SHA-256, and content type. An existing
destination is never overwritten. Keep private files outside source repositories.

For an explicitly requested longer archive, reuse dce's existing bounded exporter and
media cache rather than implement another crawler:

```bash
bun "$DCE_HOME/src/index.ts" export --channel "$CHANNEL_ID" \
  --since 1d --format json --media --reuse-media --output "$PRIVATE_DIR/history.json"
```

Resolve `DCE_HOME="${DCE_HOME:-$HOME/repos/dce}"` before that archive command. The exporter
can write dce's local ledger/cache and download all attachments within that time window.
Its `--browser` mode is a separate existing profile workflow, not a silent authentication
fallback. Follow the host's browser rules before using it.

## Approved text, replies, and file sends

Create a private UTF-8 text file with the exact message. Text is capped at 2000 UTF-16
units; one optional regular file is capped at 25 MiB. File-only sends are supported.
Resolve the exact channel and signed-in account before seeking approval.

```bash
ARGS=(--channel "$CHANNEL_ID" --text-file "$PRIVATE_DIR/message.txt")
# Optional, only when requested:
# ARGS+=(--file "/absolute/path/picture.jpg")
# ARGS+=(--reply-to "$MESSAGE_ID")

bun "$MESSAGING_BRIDGE/scripts/discord.ts" prepare-send "${ARGS[@]}" > "$PRIVATE_DIR/plan.json"
```

Review `accountId`, `recipient`, `text`, optional reply ID, filename/size/hash. Get human
approval for that exact destination and content. Then use the plan's `approval`:

```bash
APPROVAL=$(bun -e 'console.log((await Bun.file(process.argv[1]).json()).approval)' "$PRIVATE_DIR/plan.json")
bun "$MESSAGING_BRIDGE/scripts/discord.ts" send "${ARGS[@]}" --approval "$APPROVAL"
```

The checksum binds the account, channel, text, reply target, filename, and bytes. The
adapter reloads content before sending, disables automatic mentions and reply pings,
uses a nonce, posts once, and reads back the exact returned message ID. Success returns
`messageId`, `channelId`, `persisted:true`, `transport:"dce-rest"`, and attachments.
Persistence is not a recipient read receipt. A requested reply fails rather than being
silently retried as an unthreaded message. For an uncertain send, inspect bounded channel
history before any retry. There is no automatic transport switch or resend.

## Verification

`bun test "$MESSAGING_BRIDGE/scripts/discord.test.ts"` exercises the real dce REST client
against synthetic HTTP responses: approval binding, multipart upload, persisted readback,
history, and private attachment export without CDN credential leakage. It sends nothing
to Discord. Use `status` to check live authentication separately.
