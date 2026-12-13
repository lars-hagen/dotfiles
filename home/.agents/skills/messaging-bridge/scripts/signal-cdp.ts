import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Shared local connection. The CLI exposes fixed actions, not arbitrary JavaScript.
export async function withSignal<T>(action: (call: (method: string, params?: Record<string, unknown>) => Promise<any>, contextId: number) => Promise<T>): Promise<T> {
  let port: number;
  try {
    port = Number(readFileSync(join(homedir(), "Library/Application Support/Signal/DevToolsActivePort"), "utf8").split("\n")[0]);
  } catch { throw new Error("Signal CDP unavailable. Start Signal using Signal DevTools.app."); }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid Signal CDP port.");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
  const pages = targets.filter((target: any) => target.type === "page" && target.url === "file:///Applications/Signal.app/Contents/Resources/app.asar/background.html");
  if (pages.length !== 1) throw new Error("Expected one Signal main-window CDP target.");
  const endpoint = new URL(pages[0].webSocketDebuggerUrl);
  if (endpoint.protocol !== "ws:" || endpoint.hostname !== "127.0.0.1" || endpoint.port !== String(port)) throw new Error("Refusing a nonlocal Signal CDP endpoint.");
  const socket = new WebSocket(endpoint);
  const pending = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const contexts = new Set<number>();
  let sequence = 0;
  socket.addEventListener("message", event => {
    const message = JSON.parse(String(event.data));
    if (message.method === "Runtime.executionContextCreated") contexts.add(message.params.context.id);
    if (message.method === "Runtime.executionContextDestroyed") contexts.delete(message.params.executionContextId);
    const task = pending.get(message.id);
    if (!task) return;
    clearTimeout(task.timer); pending.delete(message.id);
    if (message.error) task.reject(new Error(`Signal CDP request failed: ${message.error.message}`));
    else task.resolve(message.result);
  });
  function call(method: string, params: Record<string, unknown> = {}): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Signal CDP ${method} timed out.`)); }, 10000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Signal CDP connection timed out.")), 3000);
      socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Signal CDP connection failed.")); }, { once: true });
    });
    await call("Runtime.enable");
    let contextId: number | undefined;
    for (const id of contexts) {
      const probe = await call("Runtime.evaluate", { contextId: id, expression: 'typeof window!=="undefined" && typeof window.reduxActions?.conversations?.showConversation==="function" && typeof window.ConversationController?.get==="function"', returnByValue: true });
      if (probe.result?.value === true) {
        if (contextId !== undefined) throw new Error("Ambiguous Signal renderer context.");
        contextId = id;
      }
    }
    if (contextId === undefined) throw new Error("Signal's isolated renderer context is unavailable.");
    return await action(call, contextId);
  } finally {
    for (const task of pending.values()) { clearTimeout(task.timer); task.reject(new Error("Signal CDP connection closed.")); }
    socket.close();
  }
}

type Request = { operation?: "status" | "open" | "send"; conversationId?: string; isSelf?: boolean; text?: string; file?: string };

export async function controlSignal(request: Request) {
  if (request.operation !== "status" && (!request.conversationId || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(request.conversationId) || typeof request.isSelf !== "boolean")) throw new Error("Missing verified local recipient. No send attempted.");
  return withSignal(async (call, contextId) => {
    async function evaluate(expression: string) {
      const result = await call("Runtime.evaluate", { contextId, expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description?.split("\n")[0] || "Signal renderer action failed.");
      return result.result?.value;
    }
    if (request.operation === "status") return { connected: true, transport: "cdp" };
    const id = JSON.stringify(request.conversationId);
    const identity = `const id=${id};const model=window.ConversationController.get(id);if(!model${request.isSelf ? "||window.ConversationController.getOurConversationId()!==id" : ""})throw Error('Recipient mismatch');`;
    await evaluate(`(async()=>{${identity}await window.reduxActions.conversations.showConversation({conversationId:id});if(window.reduxStore.getState().nav.selectedLocation.details?.conversationId!==id)throw Error('Navigation failed');})()`);
    if (request.operation !== "send") return { opened: true, transport: "cdp" };
    if (!request.text?.trim() && !request.file) throw new Error("Missing text or attachment. No send attempted.");
    const guard = `${identity}const state=window.reduxStore.getState();const composer=state.composer.conversations[id]||{};if(state.nav.selectedLocation.details?.conversationId!==id)throw Error('Recipient changed');if(model.get('draft')||model.get('draftEditMessage')||model.get('quotedMessageId')||composer.quotedMessage||model.get('draftIsViewOnce')||composer.isViewOnce||composer.disabledCounter||(state.audioRecorder?.recordingState&&state.audioRecorder.recordingState!=='idle'))throw Error('Existing draft, reply, edit, recording, view-once or busy composer. No send attempted');`;
    await evaluate(`(()=>{${guard}if((model.get('draftAttachments')||[]).length||(composer.attachments||[]).length)throw Error('Existing attachment. No send attempted');if(typeof window.reduxActions.composer.sendMultiMediaMessage!=='function'||typeof window.reduxActions.composer.processAttachments!=='function'||typeof window.MessageCache?.findBySentAt!=='function')throw Error('Unsupported Signal composer API. No send attempted');})()`);
    let attachment: { name: string | null; size: number; sha256: string } | undefined;
    if (request.file) {
      // Detached input obtains a real Electron File without touching the visible UI or
      // dispatching a second React upload. Signal processes it once through its own API.
      const input = await call("Runtime.evaluate", { contextId, expression: "Object.assign(document.createElement('input'),{type:'file'})" });
      const objectId = input.result?.objectId;
      if (!objectId) throw new Error("Cannot create attachment input. No send attempted.");
      try {
        await call("DOM.setFileInputFiles", { objectId, files: [request.file] });
        const processed = await call("Runtime.callFunctionOn", { objectId, functionDeclaration: `async function(){${guard}if(this.files.length!==1)throw Error('Expected one file');await window.reduxActions.composer.processAttachments({conversationId:id,files:Array.from(this.files)});}`, awaitPromise: true, returnByValue: true });
        if (processed.exceptionDetails) throw new Error("Signal attachment processing failed. Draft may remain; no send attempted.");
      } finally { await call("Runtime.releaseObject", { objectId }); }
      const until = Date.now() + 20000;
      do {
        attachment = await evaluate(`(()=>{${guard}const a=model.get('draftAttachments')||[];if(a.length!==1)throw Error('Attachment context changed. No send attempted');if(a[0].pending||!a[0].plaintextHash)return null;return {name:a[0].fileName??null,size:a[0].size,sha256:a[0].plaintextHash};})()`);
        if (attachment) break;
        await Bun.sleep(100);
      } while (Date.now() < until);
      if (!attachment) throw new Error("Attachment processing timed out. Draft left unsent.");
    }
    // Bound Redux action uses the exact approved text, without editing the user's draft.
    // After submission, persistence is verified separately through the read-only database.
    const sent = await evaluate(`(async()=>{${guard}const attachments=model.get('draftAttachments')||[];if(attachments.length!==${request.file ? 1 : 0}||attachments.some(a=>a.pending))throw Error('Attachment context changed. No send attempted');const expected=${JSON.stringify(attachment ?? null)};if(expected&&((attachments[0].fileName??null)!==expected.name||attachments[0].size!==expected.size||attachments[0].plaintextHash!==expected.sha256))throw Error('Approved attachment changed. No send attempted');const timestamp=Date.now();await window.reduxActions.composer.sendMultiMediaMessage(id,{message:${JSON.stringify(request.text ?? "")},draftAttachments:attachments,isViewOnce:false,timestamp});const message=await window.MessageCache.findBySentAt(timestamp,m=>m.get('conversationId')===id&&m.get('type')==='outgoing'&&(m.get('body')||'')===${JSON.stringify(request.text ?? "")});if(!message)throw Error('Submitted message not found. Inspect history; do not resend');const a=message.get('attachments')||[];if(a.length!==${request.file ? 1 : 0}||(a[0]&&!a[0].plaintextHash))throw Error('Submitted attachment not resolved. Inspect history; do not resend');return {messageId:message.id,attachment:a[0]?{name:a[0].fileName??null,size:a[0].size,sha256:a[0].plaintextHash}:undefined};})()`);
    return { sendSubmitted: true, transport: "cdp", ...sent };
  });
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await controlSignal(JSON.parse(await Bun.stdin.text())))); }
  catch (error) { console.error(error instanceof Error ? error.message : "Signal CDP operation failed."); process.exitCode = 1; }
}
