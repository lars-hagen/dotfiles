import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { run } from "./discord";

test("existing dce REST client: approve, send attachment once, read back, download privately without leaking auth", async () => {
  const { DiscordRestClient } = await import(pathToFileURL(join(process.env.DCE_HOME || join(process.env.HOME!, "repos/dce"), "src/discord/rest.ts")).href);
  const client = new DiscordRestClient("synthetic-test-credential");
  const dir = mkdtempSync(join(tmpdir(), "discord-bridge-test-"));
  const originalFetch = globalThis.fetch;
  const channel = "123456789012345678", account = "223456789012345678", message = "323456789012345678";
  const content = "Attachment verification. æ ø å.\n";
  const data = Buffer.from("Private synthetic image fixture.");
  const textFile = join(dir, "text.txt"), file = join(dir, "image.png"), out = join(dir, "export.png");
  let posts = 0;
  let stored: any;
  writeFileSync(textFile, content, { mode: 0o600 });
  writeFileSync(file, data, { mode: 0o600 });
  globalThis.fetch = (async (input: any, options: any = {}) => {
    const url = new URL(String(input));
    if (url.hostname === "cdn.discordapp.com") {
      expect(options.headers).toBeUndefined();
      expect(options.redirect).toBe("error");
      return new Response(data);
    }
    expect(url.origin).toBe("https://discord.com");
    expect(options.headers.Authorization).toBe("synthetic-test-credential");
    let result: any;
    if (url.pathname.endsWith("/users/@me")) result = { id: account, username: "fixture" };
    else if (url.pathname.endsWith(`/channels/${channel}`)) result = { id: channel, type: 1, recipients: [{ id: "423456789012345678" }] };
    else if (options.method === "POST") {
      posts++;
      const form = options.body as FormData;
      const payload = JSON.parse(form.get("payload_json") as string);
      expect(payload.content).toBe(content);
      expect(payload.allowed_mentions).toEqual({ parse: [], replied_user: false });
      expect(payload.enforce_nonce).toBe(true);
      expect(Buffer.from(await (form.get("files[0]") as File).arrayBuffer())).toEqual(data);
      stored = { id: message, channel_id: channel, author: { id: account }, content, attachments: [{ id: "523456789012345678", filename: "image.png", size: data.length, content_type: "image/png", url: `https://cdn.discordapp.com/attachments/${channel}/523456789012345678/image.png` }] };
      result = stored;
    } else if (url.pathname.endsWith(`/messages/${message}`)) result = stored;
    else if (url.pathname.endsWith("/messages")) result = [stored];
    else throw Error("Unexpected test endpoint");
    return Response.json(result);
  }) as typeof fetch;
  try {
    const args = ["--channel", channel, "--text-file", textFile, "--file", file];
    const prepared = await run(["prepare-send", ...args], client);
    writeFileSync(textFile, "Changed after approval");
    await expect(run(["send", ...args, "--approval", prepared.approval], client)).rejects.toThrow("Account or content changed");
    expect(posts).toBe(0);
    writeFileSync(textFile, content);
    const receipt = await run(["send", ...args, "--approval", prepared.approval], client);
    expect(receipt).toMatchObject({ messageId: message, persisted: true, transport: "dce-rest" });
    expect(posts).toBe(1);
    expect((await run(["messages", "--channel", channel, "--limit", "1"], client))[0].content).toBe(content);
    const exported = await run(["attachment", "--channel", channel, "--message", message, "--out", out], client);
    expect(exported.bytes).toBe(data.length);
    expect(readFileSync(out)).toEqual(data);
    expect(statSync(out).mode & 0o777).toBe(0o600);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
