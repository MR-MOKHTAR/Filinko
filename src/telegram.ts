import { basename } from "node:path";
import { Telegram, TelegramError } from "telegraf";

/** Uploads a file by hand, since requests are otherwise plain JSON (see below). */
export async function sendDocument(telegram: Telegram, chatId: number, path: string, caption: string): Promise<void> {
  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("caption", caption);
  form.set("disable_notification", "true");
  form.set("document", new File([await Bun.file(path).arrayBuffer()], basename(path)));
  const response = await fetch(`${telegram.options.apiRoot}/bot${telegram.token}/sendDocument`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  const answer = (await response.json()) as { ok: boolean; error_code: number; description: string };
  if (!answer.ok) throw new TelegramError(answer, { method: "sendDocument", payload: {} });
}

type Options = { signal?: AbortSignal; timeoutMs?: number };

/**
 * Replaces the function through which Telegraf makes every request.
 *
 * Telegraf calls node-fetch with `compress: true`. Bun swaps node-fetch for its own fetch, where
 * that option means "gzip the request body", so requests would depend on the Bot API server
 * unpacking them. Apart from the backup this bot sends no media, so plain JSON over Bun's fetch is all it needs.
 */
export function useBunFetch(): void {
  Telegram.prototype.callApi = async function callApi(
    this: Telegram,
    method: string,
    payload: object,
    { signal, timeoutMs = 60_000 }: Options = {},
  ) {
    const limit = AbortSignal.timeout(timeoutMs);
    const response = await fetch(`${this.options.apiRoot}/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload ?? {}),
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    const text = await response.text();
    let answer: { ok: boolean; result?: unknown; error_code: number; description: string };
    try {
      answer = JSON.parse(text);
    } catch {
      answer = { ok: false, error_code: response.status < 400 ? 502 : response.status, description: response.statusText || "not JSON" };
    }
    if (!answer.ok) throw new TelegramError(answer, { method, payload: {} });
    return answer.result as never;
  } as typeof Telegram.prototype.callApi;
}
