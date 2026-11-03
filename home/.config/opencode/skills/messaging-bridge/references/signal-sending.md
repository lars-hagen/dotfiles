# Approved Signal sending

Use [database commands](signal.md) for history, search, attachment export, and receipts.
CDP is the default for opening existing conversations and sending text plus one local file.
Native UI is an explicit fallback, not part of the default path.

## Connection

```bash
MESSAGING_BRIDGE="$HOME/.config/opencode/skills/messaging-bridge"
SIGNAL="$MESSAGING_BRIDGE/scripts/signal.ts"
bun "$SIGNAL" control-status
```

Returns `connected: true, transport: "cdp"` without Keychain access. Requires Bun and the
existing default Signal Desktop session. CDP needs neither Swift, Accessibility permission,
clipboard access, English UI, nor a visible inspector. Avoid simultaneous operations or
editing the target conversation while sending. Opening a conversation can mark it read.

On this machine the approved Dock/login launcher is `$HOME/Applications/Signal DevTools.app`.
It starts the unchanged signed app with:

```text
--enable-dev-tools --remote-debugging-address=127.0.0.1 --remote-debugging-port=0
```

The ephemeral port is discovered from the default profile's `DevToolsActivePort`. The adapter
accepts only a loopback endpoint and the packaged Signal main-window target. Debug access
exposes private application state; enabling it or restarting Signal requires approval unless
already granted. Launching `/Applications/Signal.app` directly bypasses this wrapper.

## Prepare and send

Read only the recent context needed, resolve the exact recipient, and prepare a private UTF-8
text file. LF newlines and Danish æ ø å work; text is limited to 64000 bytes, without NUL/CR.

```bash
DRAFT_DIR=$(mktemp -d "${TMPDIR:-/tmp}/signal-draft.XXXXXX")
chmod 700 "$DRAFT_DIR"
printf '%s' 'Message text.' > "$DRAFT_DIR/message.txt"
chmod 600 "$DRAFT_DIR/message.txt"
ARGS=(--self --text-file "$DRAFT_DIR/message.txt")
PLAN=$(bun "$SIGNAL" prepare-send "${ARGS[@]}")
printf '%s\n' "$PLAN"
```

`--self` resolves the account's ACI and matching local conversation, independently checked in
the renderer. For someone else, replace it with `--conversation "$CONVERSATION_ID"` or an
exact unique `--chat NAME`. Duplicate display names require an ID, not guessing.

For an attachment, add `--file "$ATTACHMENT_PATH"` to `ARGS` **before preparing**. One regular
file up to 100 MiB; omit `--text-file` for a file-only message. The same arguments must be used
for prepare and send.

Obtain approval for the plan's exact recipient, text, and file unless scoped standing approval
already covers them. The hash binds that content; generating it is not consent.

```bash
APPROVAL=$(printf '%s' "$PLAN" | bun -e 'process.stdout.write(JSON.parse(await Bun.stdin.text()).approval)')
bun "$SIGNAL" send "${ARGS[@]}" --approval "$APPROVAL"
```

Changed content requires a new plan. Files are rehashed and copied to a private mode-600
snapshot before staging. Signal's own processor handles images/videos. Verification uses the
final sent attachment's size/hash, so normal media conversion is not mistaken for send failure;
Signal may omit image filenames. Documents retain filename and exact-byte checks.

## What the CDP adapter does

`signal-cdp.ts` finds the isolated renderer context and calls dispatch-bound Signal actions:

- `conversations.showConversation({conversationId})` selects the verified local ID.
- `composer.processAttachments({conversationId,files})` processes a real Electron `File`
  from a detached input populated with `DOM.setFileInputFiles`. No visible file picker.
- `composer.sendMultiMediaMessage(conversationId,{message,draftAttachments,isViewOnce:false})`
  submits the exact text and ready attachments once. Do not dispatch these bound actions again.

A unique send timestamp identifies the resulting MessageCache entry. Its final attachment
metadata includes any send-time downscaling; the database must independently match that exact
message ID, text, size, and hash. User media-quality preferences are preserved.

Existing drafts, attachments, quotes, edits, recording, view-once, and busy composer state
are refused. Recipient and attachment identity are rechecked before submission. Caller-supplied
JavaScript and arbitrary endpoints are not accepted. This private API was tested on 8.33.0;
a future Signal update can require adapter changes.

Open a verified local conversation without sending:

```bash
printf '{"conversationId":"%s","isSelf":false}\n' "$CONVERSATION_ID" |
  bun "$MESSAGING_BRIDGE/scripts/signal-cdp.ts"
```

## Verification and recovery

The database remains read-only and releases its snapshot before the app sends. A fresh
outgoing row must match recipient, exact text, and processed attachment metadata. A recent
identical message is refused as a possible duplicate. Receipt output contains no message body:

```bash
bun "$SIGNAL" receipt --message "$MESSAGE_ID"
```

`persisted` confirms the row exists. `Sent` is not delivery confirmation; only
Delivered/Read/Viewed count as delivered. On a timeout or unknown outcome, inspect the bounded
recent history and receipt. **Never resend or fall back automatically after submission.**
A staging failure can leave a draft; preserve user drafts and remove only known task-created
artifacts. Remove temporary files after a definitive result, not user-supplied originals.

### Explicit native fallback

Only after CDP fails **before submission**, and history confirms no send, use the same
approved plan with `--transport native`:

```bash
bun "$SIGNAL" control-status --transport native
bun "$SIGNAL" send "${ARGS[@]}" --approval "$APPROVAL" --transport native
```

This separate Swift helper needs macOS Accessibility permission, English Signal, one window
without dialogs, and an unambiguous recipient name. It searches/selects the exact recipient,
checks the header/draft/focus, preserves the clipboard, and submits once. Duplicate names are
refused for this fallback. Native media conversion can require manual history verification.

## Live check

With explicit approval to test against self:

```bash
bun "$MESSAGING_BRIDGE/scripts/signal.e2e.ts" --approved-self-send
```

One CDP text/document send, persisted-row verification, and byte-exact attachment export
roundtrip; cleans its own files. CDP image sending was also live-verified with processed-media
hash checks. Synthetic tests run separately without sending messages.
