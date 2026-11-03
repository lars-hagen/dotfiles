// Explicitly opt-in live check. Requires human approval to send a test to self.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.argv.slice(2).join(" ") !== "--approved-self-send") {
  console.error("Requires approval to send a test message/file to Note to Self. Run with --approved-self-send only after obtaining it.");
  process.exit(1);
}
function command(...args: string[]) {
  const result = spawnSync(process.execPath, [join(import.meta.dir, "signal.ts"), ...args], {
    encoding: "utf8", timeout: 90000, maxBuffer: 65536,
  });
  if (result.status !== 0 || result.error) throw new Error(result.stderr.trim() || "CLI failed. Inspect history before retrying; a send may have occurred.");
  return JSON.parse(result.stdout);
}
const dir = mkdtempSync(join(tmpdir(), "signal-navigation-e2e-"));
chmodSync(dir, 0o700);
try {
  const text = join(dir, "caption.txt"), file = join(dir, "signal-api-verification.txt");
  const caption = `Signal CDP verification. æ ø å.\n${new Date().toISOString()}`;
  const content = Buffer.from(caption + "\nAttachment round-trip.");
  writeFileSync(text, caption, { mode: 0o600 }); writeFileSync(file, content, { mode: 0o600 });
  const options = ["--self", "--text-file", text, "--file", file];
  const plan = command("prepare-send", ...options);
  if (!plan.isSelf || plan.recipient !== "Note to Self") throw new Error("Self identity verification failed.");
  const sent = command("send", ...options, "--approval", plan.approval);
  if (!sent.persisted || sent.conversationId !== plan.conversationId || sent.transport !== "cdp") throw new Error("Expected persisted self send using CDP. Do not retry.");
  const output = join(dir, "round-trip.txt");
  const exported = command("attachment", "--message", sent.messageId, "--out", output);
  if (!readFileSync(output).equals(content) || exported.sha256 !== plan.file.sha256) throw new Error("Attachment round-trip mismatch. Do not resend.");
  console.log(JSON.stringify({ ...sent, attachmentRoundTrip: true }));
} finally { rmSync(dir, { recursive: true, force: true }); }
