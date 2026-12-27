import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { open, type FileHandle } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { now, type FileRow, type Store } from "./db.ts";
import type { Storage } from "./storage.ts";
import { DownloadTracker, parseRange, type ByteRange } from "./ranges.ts";
import { formatSize, escapeHtml } from "./text.ts";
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

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const pathname = (request.url ?? "/").split("?", 1)[0]!;
    if (pathname === "/health") return end(response, 200, "text/plain", "ok\n");
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.setHeader("allow", "GET, HEAD");
      return end(response, 405, "text/plain", "");
    }
    if (pathname === "/robots.txt") return end(response, 200, "text/plain", "User-agent: *\nDisallow: /\n");

    // /d/<token>, optionally followed by a file name that is ignored
    const token = /^\/d\/([\w-]{16,64})(?:\/[^/]*)?$/.exec(pathname)?.[1];
    const file = token ? store.fileByToken(token) : null;
    if (!file || file.status !== "ready" || (file.expires_at !== null && file.expires_at <= now())) {
      return page(response, 404, "این لینک وجود ندارد", "شاید فایل حذف شده یا زمانش تمام شده باشد.");
    }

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

    let source: FileHandle | undefined;
    if (request.method === "GET") {
      try {
        source = await open(storage.path(file), "r");
      } catch (error) {
        log.error(`file ${file.id} is in the database but can't be opened:`, error);
        return page(response, 404, "این فایل در دسترس نیست", "فایل روی سرور پیدا نشد.");
      }
    }

    if (asked) response.setHeader("content-range", `bytes ${range.start}-${range.end - 1}/${file.size}`);
    response.writeHead(asked ? 206 : 200, {
      "content-type": file.mime,
      "content-length": range.end - range.start,
      "content-disposition": contentDisposition(file.name),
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

    const sent = await sendRange(source, range, response);
    const realIp = options.trustProxy ? request.headers["x-real-ip"] : undefined;
    const client = realIp ?? request.socket.remoteAddress ?? "?";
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
async function sendRange(source: FileHandle, range: ByteRange, response: ServerResponse): Promise<ByteRange> {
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

export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(name.toWellFormed()).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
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

function page(response: ServerResponse, status: number, title: string, body: string): void {
  const [safeTitle, safeBody] = [escapeHtml(title), escapeHtml(body)];
  end(
    response,
    status,
    "text/html",
    `<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="robots" content="noindex"><meta property="og:title" content="${safeTitle}"><meta property="og:description" content="${safeBody}">
<title>${safeTitle}</title><style>body{font:18px/1.8 Tahoma,sans-serif;max-width:32rem;margin:20vh auto;padding:0 1rem;text-align:center;color-scheme:light dark}h1{font-size:1.4rem;overflow-wrap:anywhere}</style>
<h1>${safeTitle}</h1><p>${safeBody}</p></html>\n`,
  );
}
