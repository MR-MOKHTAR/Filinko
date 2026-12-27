import { mkdirSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";

export interface Call {
  method: string;
  body: any;
}

/** A stand-in for a local Bot API server started with --local. */
export class MockBotApi {
  readonly calls: Call[] = [];
  /** file_id → path of the bytes Telegram would hold */
  readonly remote = new Map<string, string>();
  /** Lets a test replace the answer to a method. */
  override: ((call: Call) => object | undefined | Promise<object | undefined>) | undefined;
  private readonly updates: any[] = [];
  private updateId = 100;
  private messageId = 1000;
  private readonly server;

  constructor(
    readonly dir: string,
    readonly token: string,
  ) {
    mkdirSync(dir, { recursive: true });
    this.server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      fetch: async (request) => {
        const [, bot, method = ""] = new URL(request.url).pathname.split("/");
        if (bot !== `bot${token}`) return Response.json({ ok: false, error_code: 401, description: "Unauthorized" });
        const upload = request.headers.get("content-type")?.startsWith("multipart/");
        const text = upload ? "" : await request.text();
        const body = upload ? Object.fromEntries(await request.formData()) : text ? JSON.parse(text) : {};
        const call: Call = { method, body };
        if (method !== "getUpdates") this.calls.push(call);
        const answer = (await this.override?.(call)) ?? (await this.answer(call));
        return Response.json(answer);
      },
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server.stop(true);
  }

  private async answer({ method, body }: Call): Promise<object> {
    const ok = (result: unknown) => ({ ok: true, result });
    switch (method) {
      case "getMe":
        return ok({ id: 1, is_bot: true, first_name: "Filinko", username: "test_bot" });
      case "getUpdates": {
        for (let i = 0; i < 40; i++) {
          while (this.updates[0]?.update_id < body.offset) this.updates.shift();
          if (this.updates.length) break;
          await Bun.sleep(25);
        }
        return ok([...this.updates]);
      }
      case "getFile": {
        const source = this.remote.get(body.file_id);
        if (!source) return { ok: false, error_code: 400, description: "Bad Request: wrong file_id or the file is temporarily unavailable" };
        const path = join(this.dir, `${body.file_id}.dat`);
        if (!(await Bun.file(path).exists())) await copyFile(source, path);
        return ok({ file_id: body.file_id, file_path: path });
      }
      case "sendMessage":
        return ok({ message_id: ++this.messageId, date: 0, chat: { id: body.chat_id, type: "private" }, text: body.text });
      default:
        return ok(true);
    }
  }

  private from(id: number) {
    return { id, is_bot: false, first_name: `User${id}`, username: `u${id}` };
  }

  message(userId: number, content: object): number {
    const message_id = ++this.messageId;
    const text = (content as { text?: string }).text;
    const entities = text?.startsWith("/")
      ? [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }]
      : undefined;
    this.updates.push({
      update_id: ++this.updateId,
      message: { message_id, date: 0, from: this.from(userId), chat: { id: userId, type: "private" }, entities, ...content },
    });
    return message_id;
  }

  repeatLastUpdate(): void {
    this.updates.push({ ...this.updates.at(-1), update_id: ++this.updateId });
  }

  press(userId: number, data: string, messageId = 1): void {
    this.updates.push({
      update_id: ++this.updateId,
      callback_query: {
        id: String(this.updateId),
        from: this.from(userId),
        chat_instance: "1",
        data,
        message: { message_id: messageId, date: 0, chat: { id: userId, type: "private" }, text: "…" },
      },
    });
  }

  /** Waits for a call that matches, looking only at calls from index `since` on. */
  async until(match: (call: Call) => boolean, since = 0, timeoutMs = 8000): Promise<Call> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.calls.slice(since).find(match);
      if (found) return found;
      if (Date.now() > deadline) {
        const seen = this.calls.slice(since).map((c) => `${c.method} ${JSON.stringify(c.body).slice(0, 200)}`);
        throw new Error(`no matching call. Seen:\n${seen.join("\n")}`);
      }
      await Bun.sleep(10);
    }
  }
}
