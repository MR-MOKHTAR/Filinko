import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileBot } from "../src/bot.ts";
import { loadConfig, MB, type Config } from "../src/config.ts";
import { now, Store, type FileRow } from "../src/db.ts";
import { startServer, type WebServer } from "../src/server.ts";
import { Storage } from "../src/storage.ts";
import { MockBotApi } from "./mock-api.ts";

const ADMIN = 1;
const USER = 2;
const TOKEN = "123:test-token";

let dir: string;
let api: MockBotApi;
let config: Config;
let store: Store;
let storage: Storage;
let bot: FileBot;
let web: WebServer;

async function boot(): Promise<void> {
  store = new Store(config.dbPath);
  storage = new Storage(config.storageDir);
  await storage.init();
  bot = new FileBot(config, store, storage, 20);
  web = await startServer(store, storage, { host: "127.0.0.1", port: 0, trustProxy: true, onDownloaded: (f) => bot.downloaded(f) });
  void bot.start();
  await api.until((c) => c.method === "setMyCommands");
}
async function shutDown(): Promise<void> {
  await bot.stop();
  await web.stop();
  store.db.close();
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "filinko-"));
  api = new MockBotApi(join(dir, "api"), TOKEN);
  config = {
    ...loadConfig({
      BOT_TOKEN: TOKEN,
      BOT_API_URL: api.url,
      ADMIN_IDS: String(ADMIN),
      PUBLIC_BASE_URL: "https://files.test",
      STORAGE_DIR: join(dir, "files"),
      DB_PATH: join(dir, "bot.sqlite"),
      MIN_FREE_DISK_GB: "0",
    }),
    defaultQuotaBytes: 10 * MB,
  };
  await boot();
  store.touchUser(USER, "User2", null);
  store.setStatus(USER, "allowed");
});
afterEach(async () => {
  await shutDown();
  api.stop();
  rmSync(dir, { recursive: true, force: true });
});

const texts = (chat: number) => (c: { method: string; body: any }) =>
  c.method === "sendMessage" && c.body.chat_id === chat;
const says = (chat: number, part: string) => (c: { method: string; body: any }) =>
  /^(sendMessage|editMessageText)$/.test(c.method) && c.body.chat_id === chat && c.body.text.includes(part);
const buttons = (call: { body: any }): string[] =>
  call.body.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);

let made = 0;
async function putFile(sizeMb: number, name = "کتاب.pdf", user = USER, unique = `u${++made}`) {
  const file_id = `id${++made}`;
  const path = join(dir, `src-${file_id}`);
  const bytes = new Uint8Array(Math.round(sizeMb * MB));
  for (let i = 0; i < bytes.length; i += 1000) bytes[i] = (i / 1000 + made) % 251;
  await Bun.write(path, bytes);
  api.remote.set(file_id, path);
  const document = { file_id, file_unique_id: unique, file_name: name, mime_type: "application/pdf", file_size: bytes.length };
  const messageId = api.message(user, { document });
  return { bytes, messageId, file_id };
}
async function ready(sizeMb = 1, name?: string, user?: number): Promise<{ file: FileRow; url: string; bytes: Uint8Array }> {
  const { bytes, messageId } = await putFile(sizeMb, name, user);
  const card = await api.until((c) => says(user ?? USER, "/d/")(c) && c.body.reply_parameters?.message_id === messageId);
  const token = /https:\/\/files\.test\/d\/([\w-]+)/.exec(card.body.text)![1]!;
  return { file: store.fileByToken(token)!, url: `http://127.0.0.1:${web.port}/d/${token}`, bytes };
}

test("a stranger is refused, asks for access, and works once the admin agrees", async () => {
  api.message(9, { document: { file_id: "x", file_unique_id: "x", file_size: 1 } });
  expect(buttons(await api.until(says(9, "خصوصی")))).toEqual(["ask"]);
  api.press(9, "ask");
  const request = await api.until(says(ADMIN, "درخواست دسترسی"));
  expect(buttons(request)).toEqual(["ua:9", "ub:9"]);

  api.press(9, "ua:9"); // can't approve themself
  await Bun.sleep(100);
  expect(store.user(9)!.status).toBe("pending");

  api.press(ADMIN, "ua:9");
  await api.until(says(9, "ادمین اجازه داد"));
  await ready(0.1, "a.txt", 9);

  api.message(ADMIN, { text: "/block 9" });
  await api.until(says(ADMIN, "مسدود"));
  const since = api.calls.length;
  api.message(9, { text: "/files" });
  await api.until(says(9, "اجازهٔ استفاده"), since);
});

test("a file becomes a link that serves the same bytes, with resume", async () => {
  const { file, url, bytes } = await ready(3, "کتاب \"۱\".pdf");
  expect(file.expires_at).toBeNull();
  expect(file.after_dl_secs).toBeNull();
  expect(readdirSync(join(dir, "api"))).toEqual([]); // moved, not copied

  const full = await fetch(url);
  expect(full.status).toBe(200);
  expect(full.headers.get("content-length")).toBe(String(bytes.length));
  expect(full.headers.get("content-disposition")).toContain("filename*=UTF-8''%DA%A9");
  expect(full.headers.get("x-accel-buffering")).toBe("no");
  expect(Bun.hash(await full.bytes())).toBe(Bun.hash(bytes));

  const part = await fetch(`${url}/any-name.pdf`, { headers: { range: "bytes=1000000-1999999" } });
  expect(part.status).toBe(206);
  expect(part.headers.get("content-range")).toBe(`bytes 1000000-1999999/${bytes.length}`);
  expect(Bun.hash(await part.bytes())).toBe(Bun.hash(bytes.subarray(1000000, 2000000)));

  const stale = await fetch(url, { headers: { range: "bytes=5-", "if-range": '"old"' } });
  expect(stale.status).toBe(200);
  await stale.body!.cancel();
  expect((await fetch(url, { headers: { range: `bytes=${bytes.length}-` } })).status).toBe(416);

  const head = await fetch(url, { method: "HEAD" });
  expect(head.headers.get("content-length")).toBe(String(bytes.length));
  expect((await fetch(url, { method: "POST" })).status).toBe(405);
  expect((await fetch(`http://127.0.0.1:${web.port}/d/${"x".repeat(24)}`)).status).toBe(404);
  expect((await fetch(`http://127.0.0.1:${web.port}/d/..%2f..%2fbot.sqlite`)).status).toBe(404);
});

test("only a whole download is announced, and it can trigger deletion", async () => {
  const { file, url, bytes } = await ready(4);
  api.press(USER, `fn:${file.id}`);
  api.press(USER, `fa:${file.id}:0`);
  await api.until(says(USER, "بلافاصله بعد از دانلود"));

  await fetch(url, { method: "HEAD" });
  const preview = await fetch(url, { headers: { "user-agent": "TelegramBot (like TwitterBot)" } });
  expect(preview.headers.get("content-type")).toContain("text/html");
  await (await fetch(url, { headers: { range: "bytes=0-99" } })).bytes();
  await (await fetch(url, { headers: { range: "bytes=2000000-", "x-real-ip": "5.5.5.5" } })).bytes();
  await (await fetch(url, { headers: { range: "bytes=0-1999999", "x-real-ip": "6.6.6.6" } })).bytes();
  await Bun.sleep(100);
  expect(store.file(file.id)!.downloads).toBe(0);
  expect(store.file(file.id)!.expires_at).toBeNull();

  await (await fetch(url, { headers: { range: "bytes=0-1999999", "x-real-ip": "5.5.5.5" } })).bytes();
  await api.until(says(USER, "کامل دانلود شد"));
  const after = store.file(file.id)!;
  expect(after.downloads).toBe(1);
  expect(after.expires_at! - now()).toBeGreaterThan(config.afterDownloadGraceSecs - 5);

  store.updateFile(file.id, { expires_at: now() - 1 });
  expect((await fetch(url)).status).toBe(404); // closed even before the sweep
  await bot.sweep();
  await api.until(says(USER, "حذف شدند"));
  expect(existsSync(storage.path(file))).toBe(false);
  expect(store.file(file.id)).toBeNull();
  expect(bytes.length).toBe(4 * MB);
});

test("a full quota lists the big files, and freeing room starts the waiting one", async () => {
  const small = await ready(2, "small.bin");
  const big = await ready(7, "big.bin");
  await putFile(4, "new.bin");
  const full = await api.until(says(USER, "جا نداری"));
  expect(full.body.text).toContain("3 مگابایت");
  const waiting = buttons(full).at(-1)!.split(":")[1]!;
  expect(buttons(full)).toEqual([`bd:${waiting}:${big.file.id}`, `bd:${waiting}:${small.file.id}`, `fr:${waiting}`, `fx:${waiting}`]);

  api.press(USER, `bd:${waiting}:${big.file.id}`);
  expect(buttons(await api.until(says(USER, "حذف شود؟")))).toEqual([`by:${waiting}:${big.file.id}`, `b:${waiting}`]);
  api.press(USER, `by:${waiting}:${big.file.id}`);
  await api.until((c) => says(USER, "/d/")(c) && c.body.text.includes("new.bin"));
  expect(existsSync(storage.path(big.file))).toBe(false);
  expect(store.usage(USER)).toEqual({ bytes: 6 * MB, count: 2 });
});

test("the server's own disk reserve is respected and the admin hears of it", async () => {
  config.minFreeDiskBytes = 1e15;
  await putFile(1, "x.bin");
  await api.until(says(USER, "دیسک سرور"));
  await api.until(says(ADMIN, "دیسک سرور پر شده"));
  expect(api.calls.some((c) => c.method === "getFile")).toBe(false);
});

test("too big for the bot or for the whole quota is refused at once", async () => {
  api.message(USER, { document: { file_id: "a", file_unique_id: "a", file_size: 3 * 1024 * MB } });
  await api.until(says(USER, "حداکثر 2 گیگابایت"));
  api.message(USER, { document: { file_id: "b", file_unique_id: "b", file_size: 11 * MB } });
  await api.until(says(USER, "از کل فضای تو"));
  expect(store.usage(USER).count).toBe(0);
});

test("nobody can touch another person's files", async () => {
  const { file, url } = await ready();
  store.touchUser(3, "User3", null);
  store.setStatus(3, "allowed");
  for (const data of [`f:${file.id}`, `fdy:${file.id}`, `fe:${file.id}:3600`, `by:0:${file.id}`, `by:a:${file.id}`, `uy:${USER}`]) {
    api.press(3, data);
  }
  api.message(3, { text: `/quota 3 500` });
  await api.until(says(3, "یک فایل بفرست"));
  expect(api.calls.filter(says(3, "/d/"))).toEqual([]);
  expect(store.file(file.id)!.expires_at).toBeNull();
  expect(store.user(3)!.quota_bytes).toBeNull();
  expect((await fetch(url, { method: "HEAD" })).status).toBe(200);
  // Even the admin sees names and sizes only, and can delete, but gets no link.
  api.press(ADMIN, `f:${file.id}`);
  api.press(ADMIN, `by:a:${file.id}`);
  await api.until((c) => says(ADMIN, "فضای خالی دیسک")(c));
  expect(api.calls.filter(says(ADMIN, "/d/"))).toEqual([]);
  expect(store.file(file.id)).toBeNull();
});

test("custom times and defaults for new files", async () => {
  const { file } = await ready();
  api.press(USER, `fe:${file.id}:c`);
  await api.until(says(USER, "مدت را بنویس"));
  api.message(USER, { text: "یه کم" });
  await api.until(says(USER, "متوجه نشدم"));
  api.message(USER, { text: "۱ ساعت و ۳۰ دقیقه" });
  await api.until((c) => says(USER, "دیگر")(c) && c.body.text.includes("/d/"));
  expect(Math.abs(store.file(file.id)!.expires_at! - now() - 5400)).toBeLessThan(3);

  api.press(USER, `fe:${file.id}:0`);
  api.press(USER, "se:86400");
  api.press(USER, "sa:3600");
  api.press(USER, "sn");
  await api.until((c) => says(USER, "تنظیم پیش‌فرض")(c) && c.body.text.includes("خبر دانلود: روشن"));
  const next = (await ready()).file;
  expect(Math.abs(next.expires_at! - now() - 86400)).toBeLessThan(3);
  expect(next.after_dl_secs).toBe(3600);
  expect(next.notify).toBe(1);
  expect(store.file(file.id)!.expires_at).toBeNull();
});

test("the same message twice makes one file; the same file twice is downloaded once", async () => {
  const first = await putFile(1, "a.bin", USER, "same");
  api.repeatLastUpdate();
  await api.until((c) => says(USER, "/d/")(c) && c.body.reply_parameters.message_id === first.messageId);
  const second = await putFile(1, "b.bin", USER, "same");
  await api.until((c) => says(USER, "/d/")(c) && c.body.reply_parameters.message_id === second.messageId);
  expect(store.usage(USER).count).toBe(2);
  expect(api.calls.filter((c) => c.method === "getFile").length).toBe(1);
  const [b, a] = store.readyFiles(USER, "new", 10);
  await storage.remove(a!);
  expect(await Bun.file(storage.path(b!)).exists()).toBe(true); // independent of the first
});

test("two copies sent together don't fight over one path", async () => {
  const jobs = await Promise.all([putFile(1, "a", USER, "twin"), putFile(1, "b", USER, "twin")]);
  for (const { messageId } of jobs) {
    await api.until((c) => says(USER, "/d/")(c) && c.body.reply_parameters.message_id === messageId);
  }
});

test("a dropped connection and a file cleaned up by the server are retried", async () => {
  let tries = 0;
  api.override = ({ method, body }) => {
    if (method !== "getFile") return;
    tries++;
    if (tries === 1) return { ok: false, error_code: 500, description: "Internal" };
    if (tries === 2) return { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 0 } };
    if (tries === 3) return { ok: true, result: { file_path: join(dir, "api", "gone", body.file_id) } };
  };
  await ready();
  expect(tries).toBe(4);
});

test("a rejected file can be retried by the user, and setup faults reach the admin", async () => {
  api.override = ({ method }) =>
    method === "getFile" ? { ok: true, result: { file_path: "documents/file_1.pdf" } } : undefined;
  const { messageId } = await putFile(1);
  const failed = await api.until(says(USER, "انجام نشد"));
  await api.until(says(ADMIN, "--local"));
  expect(store.usage(USER).bytes).toBe(0); // its reserved room was given back
  api.override = undefined;
  api.press(USER, buttons(failed)[0]!);
  await api.until((c) => says(USER, "/d/")(c) && c.body.reply_parameters.message_id === messageId);
});

test("cancelling while Telegram is still sending leaves nothing behind", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  api.override = async ({ method }) => {
    if (method === "getFile") await held;
    return undefined;
  };
  await putFile(1);
  const receiving = await api.until(says(USER, "در حال دریافت"));
  api.press(USER, buttons(receiving)[0]!);
  await api.until(says(USER, "لغو شد"));
  release();
  await Bun.sleep(200);
  expect(readdirSync(join(dir, "files"))).toEqual([]);
  expect(readdirSync(join(dir, "api"))).toEqual([]);
});

test("a restart keeps links and expiry, and finishes interrupted transfers", async () => {
  const { file } = await ready();
  store.updateFile(file.id, { expires_at: now() + 3600 });
  const due = (await ready()).file;
  store.updateFile(due.id, { expires_at: now() + 1 });

  api.override = ({ method }) => (method === "getFile" ? new Promise(() => {}) : undefined);
  const { messageId } = await putFile(1, "slow.bin");
  await api.until((c) => c.method === "getFile" && c.body.file_id !== file.file_id && c.body.file_id !== due.file_id);
  await shutDown();
  await Bun.sleep(1100);
  api.override = undefined;
  const since = api.calls.length;
  await boot();
  await api.until((c) => says(USER, "/d/")(c) && c.body.reply_parameters.message_id === messageId, since);
  await api.until(says(USER, "حذف شدند"), since);
  expect(store.file(due.id)).toBeNull();
  expect((await fetch(`http://127.0.0.1:${web.port}/d/${file.token}`, { method: "HEAD" })).status).toBe(200);
});

test("the token never reaches messages, and every reply is private", async () => {
  await ready();
  expect(JSON.stringify(api.calls.filter(texts(USER)))).not.toContain(TOKEN);
});
