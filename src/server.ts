import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { open, type FileHandle } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { now, type FileRow, type Store } from "./db.ts";
import type { Storage } from "./storage.ts";
import { DownloadTracker, parseRange, type ByteRange } from "./ranges.ts";
import { ConnectionLimit, GuessLimit, SpeedLimit } from "./limits.ts";
import { escapeHtml, formatSize, playableType, toLatinDigits } from "./text.ts";
import { log } from "./log.ts";

const CHUNK = 256 * 1024;

/**
 * Messengers and search engines open links by themselves to build a preview. They get a small page
 * instead of the file, so a preview never counts as a download or triggers "delete after download".
 */
const PREVIEW_AGENT =
  /[a-z]+bot\/|bot\.html|telegrambot|whatsapp|facebookexternalhit|facebot|twitterbot|discordbot|slackbot|slack-imgproxy|linkedinbot|skypeuripreview|viber|vkshare|pinterest|embedly|iframely|crawler|spider|google-inspectiontool|bingpreview/i;

export interface ServerOptions {
  host: string;
  port: number;
  trustProxy: boolean;
  /** Per link, shared by everyone downloading it. 0 or left out = no limit */
  maxSpeedBytes?: number;
  /** Per person and link. 0 or left out = no limit */
  maxConnections?: number;
  onDownloaded: (file: FileRow) => void;
}

export interface WebServer {
  port: number;
  stop: () => Promise<void>;
}

/**
 * node:http rather than Bun.serve: Bun.serve sends streamed bodies without Content-Length,
 * so browsers would show neither the size nor the progress of a download.
 */
export async function startServer(store: Store, storage: Storage, options: ServerOptions): Promise<WebServer> {
  const tracker = new DownloadTracker();
  const speed = new SpeedLimit(options.maxSpeedBytes ?? 0);
  const connections = new ConnectionLimit(options.maxConnections ?? 0);
  const guesses = new GuessLimit();

  /** The password form. Answers 403 so that a download manager doesn't save the page as the file. */
  function askPassword(response: ServerResponse, note = ""): void {
    page(
      response,
      403,
      "این فایل رمز دارد",
      note || "رمزی را که از فرستندهٔ لینک گرفته‌ای بنویس.",
      `<form method="post"><input name="p" inputmode="numeric" autocomplete="off" autofocus required aria-label="رمز"> <button>ادامه</button></form>`,
    );
  }

  async function unlock(request: IncomingMessage, response: ServerResponse, file: FileRow, path: string, client: string) {
    const key = `${file.id}|${client}`;
    if (guesses.blocked(key)) return page(response, 429, "تلاش زیاد", "چند دقیقه صبر کن و دوباره رمز را بنویس.");
    const typed = toLatinDigits(new URLSearchParams(await readBody(request, 1024)).get("p") ?? "").replace(/\D/g, "");
    if (typed !== file.password) {
      guesses.miss(key);
      return askPassword(response, "رمز درست نبود. دوباره بنویس.");
    }
    response.setHeader("location", `${path}?k=${file.pass_key}`);
    end(response, 303, "text/plain", "");
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const [pathname, search = ""] = (request.url ?? "/").split("?", 2) as [string, string?];
    if (pathname === "/health") return end(response, 200, "text/plain", "ok\n");
    if (pathname === "/robots.txt") return end(response, 200, "text/plain", "User-agent: *\nDisallow: /\n");

    // /d/<token> downloads and /v/<token> plays; a file name after it is ignored
    const [, kind, token] = /^\/([dv])\/([\w-]{16,64})(?:\/[^/]*)?$/.exec(pathname) ?? [];
    const file = token ? store.fileByToken(token) : null;
    const realIp = options.trustProxy ? request.headers["x-real-ip"] : undefined;
    const client = String(realIp ?? request.socket.remoteAddress ?? "?");

    const posting = request.method === "POST" && file?.status === "ready" && file.password !== null;
    if (!posting && request.method !== "GET" && request.method !== "HEAD") {
      response.setHeader("allow", "GET, HEAD");
      return end(response, 405, "text/plain", "");
    }
    if (!file || file.status !== "ready" || (file.expires_at !== null && file.expires_at <= now())) {
      return page(response, 404, "این لینک وجود ندارد", "شاید فایل حذف شده یا زمانش تمام شده باشد.");
    }

    if (file.downloads_left === 0) {
      return page(response, 404, "این لینک بسته شده است", "سقف دانلودی که فرستنده گذاشته بود پر شده است.");
    }
    const query = new URLSearchParams(search);
    if (file.password !== null) {
      if (posting) return unlock(request, response, file, `/${kind}/${token}`, client);
      if (query.get("k") !== file.pass_key) return askPassword(response);
    }

    const playable = canPlay(file);
    if (kind === "v") {
      const source = `/d/${token}?${file.password === null ? "" : `k=${file.pass_key}&`}`;
      if (playable) return player(response, file, playable, source);
      response.setHeader("location", source);
      return end(response, 302, "text/plain", "");
    }
    const inline = query.has("inline") ? playable : null;

    const agent = request.headers["user-agent"] ?? "";
    if (PREVIEW_AGENT.test(agent)) return page(response, 200, file.name, formatSize(file.size));

    const etag = `"${file.token.slice(0, 8)}-${file.size}"`;
    response.setHeader("accept-ranges", "bytes");
    response.setHeader("etag", etag);
    response.setHeader("cache-control", "private, no-cache");

    const ifRange = request.headers["if-range"];
    const asked = ifRange && ifRange !== etag ? null : parseRange(request.headers.range ?? null, file.size);
    if (asked === "invalid") {
      response.setHeader("content-range", `bytes */${file.size}`);
      return end(response, 416, "text/plain", "");
    }
    const range = asked ?? { start: 0, end: file.size };

    const slot = `${file.id}|${client}`;
    let source: FileHandle | undefined;
    if (request.method === "GET") {
      if (!connections.enter(slot)) {
        response.setHeader("retry-after", "5");
        return page(response, 429, "اتصال زیاد", "تعداد اتصال‌های همزمان به این فایل زیاد است. در برنامهٔ دانلود کمترش کن.");
      }
      try {
        source = await open(storage.path(file), "r");
      } catch (error) {
        connections.leave(slot);
        log.error(`file ${file.id} is in the database but can't be opened:`, error);
        return page(response, 404, "این فایل در دسترس نیست", "فایل روی سرور پیدا نشد.");
      }
    }

    if (asked) response.setHeader("content-range", `bytes ${range.start}-${range.end - 1}/${file.size}`);
    response.writeHead(asked ? 206 : 200, {
      "content-type": inline ?? file.mime,
      "content-length": range.end - range.start,
      "content-disposition": contentDisposition(file.name, inline ? "inline" : "attachment"),
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex, nofollow",
      "content-security-policy": "sandbox; default-src 'none'",
      // nginx must not copy the file into its own temp files: that would use disk
      // and make every download look finished long before the client has it.
      "x-accel-buffering": "no",
    });
    if (!source) {
      response.end();
      return;
    }

    const sent = await sendRange(source, range, response, (bytes) => speed.take(file.id, bytes)).finally(() =>
      connections.leave(slot),
    );
    if (tracker.add(`${file.id}|${client}|${agent}`, sent, file.size)) options.onDownloaded(file);
  }

  const server: Server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      log.error("web:", error);
      if (response.headersSent) response.destroy();
      else end(response, 500, "text/plain", "Internal error\n");
    });
  });
  // A slow client may pause for long; nginx applies its own send_timeout.
  server.requestTimeout = 0;
  server.timeout = 0;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections(); // clients resume broken downloads after the restart
      }),
  };
}

/**
 * Sends part of a file, reading the next chunk only when the socket has taken the last one, so
 * memory stays flat whatever the file size. Returns the range that went out before the client left.
 */
async function sendRange(
  source: FileHandle,
  range: ByteRange,
  response: ServerResponse,
  turn: (bytes: number) => Promise<void>,
): Promise<ByteRange> {
  let position = range.start;
  let gone = false;
  let wake = () => {};
  response.on("close", () => {
    gone = true;
    wake();
  });
  response.on("drain", () => wake());
  response.on("error", () => {}); // "close" follows
  try {
    while (position < range.end && !gone) {
      const want = Math.min(CHUNK, range.end - position);
      await turn(want);
      if (gone) break;
      const { bytesRead, buffer } = await source.read(Buffer.allocUnsafeSlow(want), 0, want, position);
      if (gone) break;
      if (bytesRead === 0) throw new Error("stored file is shorter than expected");
      const room = response.write(buffer.subarray(0, bytesRead));
      if (!room) {
        await new Promise<void>((resolve) => (wake = resolve));
        if (gone) break; // this chunk never left
      }
      position += bytesRead;
    }
    if (!gone) {
      await new Promise<void>((resolve) => {
        wake = resolve;
        response.end(resolve);
      });
    }
  } finally {
    await source.close();
  }
  return { start: range.start, end: position };
}

/**
 * Playing takes many partial requests, also after every byte has arrived once. A link that closes
 * or a file that goes after the first whole download would break off in the middle.
 */
export function canPlay(file: Pick<FileRow, "name" | "mime" | "after_dl_secs" | "downloads_left">): string | null {
  return file.after_dl_secs === null && file.downloads_left === null ? playableType(file.name, file.mime) : null;
}

async function readBody(request: IncomingMessage, max: number): Promise<string> {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > max) return "";
  }
  return body;
}

export function contentDisposition(name: string, kind: "attachment" | "inline" = "attachment"): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(name.toWellFormed()).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function end(response: ServerResponse, status: number, type: string, body: string): void {
  response.writeHead(status, {
    "content-type": `${type}; charset=utf-8`,
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-robots-tag": "noindex",
  });
  response.end(body);
}

function player(response: ServerResponse, file: FileRow, type: string, source: string): void {
  const tag = type.startsWith("video/") ? "video" : "audio";
  response.setHeader("content-security-policy", "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'");
  response.setHeader("referrer-policy", "no-referrer");
  page(
    response,
    200,
    file.name,
    formatSize(file.size),
    `<${tag} controls preload="metadata" src="${escapeHtml(source)}inline=1"></${tag}><p><a href="${escapeHtml(source)}">دانلود</a></p>`,
  );
}

/** `extra` is HTML and goes in as it is. */
function page(response: ServerResponse, status: number, title: string, body: string, extra = ""): void {
  const [safeTitle, safeBody] = [escapeHtml(title), escapeHtml(body)];
  end(
    response,
    status,
    "text/html",
    `<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="robots" content="noindex"><meta property="og:title" content="${safeTitle}"><meta property="og:description" content="${safeBody}">
<title>${safeTitle}</title><style>body{font:18px/1.8 Tahoma,sans-serif;max-width:32rem;margin:20vh auto;padding:0 1rem;text-align:center;color-scheme:light dark}h1{font-size:1.4rem;overflow-wrap:anywhere}video,audio{width:100%;max-height:70vh}input,button{font:inherit;padding:.3rem .8rem}input{width:9em;text-align:center}</style>
<h1>${safeTitle}</h1><p>${safeBody}</p>${extra}</html>\n`,
  );
}
