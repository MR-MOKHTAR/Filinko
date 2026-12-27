import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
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
  web = await startServer(store, storage, {
    host: "127.0.0.1",
    port: 0,
    trustProxy: true,
    maxSpeedBytes: config.maxSpeedBytes,
    maxConnections: config.maxConnections,
    onDownloaded: (f) => bot.downloaded(f),
  });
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
      BACKUP_KEEP_DAYS: "0",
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
async function putFile(sizeMb: number, name = "کتاب.pdf", user = USER, unique = `u${++made}`, album?: string) {
  const file_id = `id${++made}`;
  const path = join(dir, `src-${file_id}`);
  const bytes = new Uint8Array(Math.round(sizeMb * MB));
  for (let i = 0; i < bytes.length; i += 1000) bytes[i] = (i / 1000 + made) % 251;
  await Bun.write(path, bytes);
  api.remote.set(file_id, path);
  const document = { file_id, file_unique_id: unique, file_name: name, mime_type: "application/pdf", file_size: bytes.length };
  const messageId = api.message(user, { document, ...(album ? { media_group_id: album } : {}) });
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

/** A folder on some other disk than the tests' own, where the system has one. */
const OTHER_DISK = "/dev/shm";
const hasOtherDisk = existsSync(OTHER_DISK) && statSync(OTHER_DISK).dev !== statSync(tmpdir()).dev;

test.skipIf(!hasOtherDisk)("a full Bot API disk stops new files, and a retry works once it has room", async () => {
  config.apiDirOnHost = OTHER_DISK;
  config.minFreeApiDiskBytes = 1e15;
  await putFile(1, "x.bin");
  const refused = await api.until(says(USER, "سرور الان برای دریافت"));
  expect(buttons(refused).map((data) => data.split(":")[0])).toEqual(["fr", "fx"]);
  await api.until(says(ADMIN, "Bot API لوکال فایل‌ها را رویش دانلود می‌کند"));
  expect(api.calls.some((c) => c.method === "getFile")).toBe(false);

  config.minFreeApiDiskBytes = 0;
  api.press(USER, buttons(refused)[0]!);
  await api.until(says(USER, "/d/"));
});

test.skipIf(!hasOtherDisk)("only files fetched at the same time have to fit on the Bot API disk together", async () => {
  config.apiDirOnHost = OTHER_DISK;
  config.maxParallelDownloads = 2;
  storage.otherDiskFreeBytes = async () => 5 * MB;
  config.minFreeApiDiskBytes = 1 * MB;
  api.override = ({ method }) => (method === "getFile" ? new Promise(() => {}) : undefined);
  for (const name of ["a", "b", "c"]) await putFile(2, name); // 6 MB in all, 4 MB at once
  await api.until((c) => says(USER, "در حال دریافت")(c) && c.body.text.includes(">c<"));
  await putFile(3, "d");
  const refused = await api.until(says(USER, "سرور الان برای دریافت"));
  expect(refused.body.text).toContain(">d<");
});

test("the Bot API disk is not counted twice when it is also the storage disk", async () => {
  config.apiDirOnHost = join(dir, "api");
  config.minFreeApiDiskBytes = 1e15;
  await ready();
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

const DAY = 86400;

test("new files get the default time from .env, and a person's own choice wins", async () => {
  config.defaultExpirySecs = 7 * DAY;
  const first = (await ready()).file;
  expect(Math.abs(first.expires_at! - now() - 7 * DAY)).toBeLessThan(3);
  api.press(USER, "se:0");
  await api.until((c) => says(USER, "تنظیم پیش‌فرض")(c) && c.body.text.includes("حذف خودکار: بدون محدودیت"));
  expect((await ready()).file.expires_at).toBeNull();
  expect(store.file(first.id)!.expires_at).toBe(first.expires_at);
});

test("owners are warned once, a day ahead, and can keep a file", async () => {
  const [keep, drop, brief] = [(await ready(1, "keep.bin")).file, (await ready(1, "drop.bin")).file, (await ready(1, "brief.bin")).file];
  store.setExpiry(keep.id, 7 * DAY);
  store.setExpiry(drop.id, 7 * DAY);
  store.setExpiry(brief.id, 3600); // chosen that short on purpose: no warning
  await bot.sweep();
  expect(api.calls.some(says(USER, "به‌زودی"))).toBe(false);

  for (const { id } of [keep, drop]) store.updateFile(id, { expires_at: now() + DAY - 60 });
  await bot.sweep();
  await bot.sweep();
  const warnings = api.calls.filter(says(USER, "به‌زودی"));
  expect(warnings.length).toBe(1);
  expect(buttons(warnings[0]!)).toEqual([`k:${keep.id}`, `k:${drop.id}`]);

  api.press(3, `k:${drop.id}`); // a stranger
  api.press(USER, `k:${keep.id}`);
  const rest = await api.until((c) => c.method === "editMessageText" && says(USER, "به‌زودی")(c));
  expect(buttons(rest)).toEqual([`k:${drop.id}`]);
  expect(Math.abs(store.file(keep.id)!.expires_at! - now() - 7 * DAY)).toBeLessThan(3);
  expect(store.file(drop.id)!.expires_at! - now()).toBeLessThan(DAY);

  // The old button must not shorten what was chosen later.
  store.setExpiry(keep.id, null);
  api.press(USER, `k:${keep.id}`);
  await Bun.sleep(150);
  expect(store.file(keep.id)!.expires_at).toBeNull();
});

test("when the disk fills up, those who hold the most are asked once a day, and nothing is deleted", async () => {
  const { file } = await ready(8, "big.bin");
  store.touchUser(3, "User3", null);
  store.setStatus(3, "allowed");
  await ready(0.2, "tiny.bin", 3);

  storage.freeBytes = async () => 4 * MB; // 8.2 of 12.2 MB
  await bot.sweep();
  expect(api.calls.some(says(USER, "فضای سرور"))).toBe(false);

  storage.freeBytes = async () => 1 * MB; // 8.2 of 9.2 MB
  await bot.sweep();
  await bot.sweep();
  const asked = api.calls.filter(says(USER, "فضای سرور"));
  expect(asked.length).toBe(1);
  expect(asked[0]!.body.text).toContain("89٪");
  expect(buttons(asked[0]!)).toEqual([`bd:0:${file.id}`, "l:new:0"]);
  expect(api.calls.some(says(3, "فضای سرور"))).toBe(false);
  expect(api.calls.filter(says(ADMIN, "از سهم ربات")).length).toBe(1);
  expect(store.usage().count).toBe(2);

  store.db.exec(`UPDATE users SET space_asked_at = space_asked_at - ${DAY}`);
  await bot.sweep();
  expect(api.calls.filter(says(USER, "فضای سرور")).length).toBe(2);
});

test("one file that can't be deleted doesn't keep the others on disk", async () => {
  const [stuck, other] = [(await ready()).file, (await ready()).file];
  store.updateFile(stuck.id, { expires_at: now() - 10 });
  store.updateFile(other.id, { expires_at: now() - 5 });
  const remove = storage.remove.bind(storage);
  storage.remove = async (file) => {
    if (file.id === stuck.id) throw new Error("no");
    return remove(file);
  };
  await bot.sweep();
  expect(store.file(other.id)).toBeNull();
  expect(store.file(stuck.id)).not.toBeNull();
});

test("a restart clears leftovers, but never files this database doesn't know of", async () => {
  const { file } = await ready();
  const gone = (await ready()).file;
  store.removeFile(gone.id); // as after a crash between the two steps
  const unknown = { id: gone.id + 50 };
  for (const name of [storage.path(unknown), `${storage.path(file)}.part`, join(dir, "files", "notes.txt")]) await Bun.write(name, "x");
  await shutDown();
  const since = api.calls.length;
  await boot();
  await api.until((c) => c.method === "setMyCommands", since); // comes after the cleaning
  expect(readdirSync(join(dir, "files")).sort()).toEqual([`${file.id}.bin`, `${unknown.id}.bin`, "notes.txt"].sort());
});

/** Presses a button and gives the text that then replaces the message. */
async function press(data: string, user = USER) {
  const since = api.calls.length;
  api.press(user, data);
  return api.until((c) => c.method === "editMessageText" && c.body.chat_id === user, since);
}

test("the database is backed up once a day, kept for some days, and sent to the admin", async () => {
  const { file } = await ready();
  const dirOf = config.backupDir;
  await Bun.write(join(dirOf, "filinko-2020-01-01.sqlite"), "old");
  await Bun.write(join(dirOf, "filinko-2020-01-02.sqlite"), "old");
  await Bun.write(join(dirOf, "mine.txt"), "not a backup");
  config.backupKeep = 2;
  await bot.sweep();
  await bot.sweep();
  const today = `filinko-${new Date().toISOString().slice(0, 10)}.sqlite`;
  expect(readdirSync(dirOf).sort()).toEqual(["filinko-2020-01-02.sqlite", today, "mine.txt"].sort());
  expect(statSync(join(dirOf, today)).mode & 0o777).toBe(0o600);

  const sent = api.calls.filter((c) => c.method === "sendDocument");
  expect(sent.map((c) => c.body.chat_id)).toEqual([String(ADMIN)]);
  expect((sent[0]!.body.document as File).name).toBe(today);
  await Bun.write(join(dir, "restored.sqlite"), sent[0]!.body.document as File);
  const restored = new Database(join(dir, "restored.sqlite"), { readonly: true });
  expect(restored.query("SELECT token FROM files").all()).toEqual([{ token: file.token }]);
  restored.close();
});

test("a failed backup is reported, not repeated every few seconds, and stops nothing else", async () => {
  await Bun.write(config.backupDir, "a file where the folder should be");
  config.backupKeep = 2;
  await bot.sweep();
  await bot.sweep();
  expect(api.calls.filter(says(ADMIN, "بکاپ روزانهٔ دیتابیس انجام نشد")).length).toBe(1);
  await ready();
});

test("a new link closes the old one and keeps the file", async () => {
  const { file, url, bytes } = await ready();
  expect(buttons(await press(`fk:${file.id}`))).toEqual([`fky:${file.id}`, `f:${file.id}`]);
  expect((await fetch(url, { method: "HEAD" })).status).toBe(200);
  const card = await press(`fky:${file.id}`);
  const fresh = store.file(file.id)!.token;
  expect(fresh).not.toBe(file.token);
  expect(card.body.text).toContain(`/d/${fresh}`);
  expect((await fetch(url)).status).toBe(404);
  const got = await fetch(`http://127.0.0.1:${web.port}/d/${fresh}`);
  expect(Bun.hash(await got.bytes())).toBe(Bun.hash(bytes));
});

test("users can't go beyond the longest time, admins can", async () => {
  config.maxExpirySecs = 30 * DAY;
  const { file } = await ready();
  const left = (id: number) => store.file(id)!.expires_at! - now();
  expect(Math.abs(left(file.id) - 30 * DAY)).toBeLessThan(3); // no default set: the maximum applies
  expect(buttons(await press(`fe:${file.id}`))).not.toContain(`fe:${file.id}:0`);
  expect(buttons(await press("se"))).not.toContain("se:0");
  for (const secs of [0, 90 * DAY]) {
    await press(`fe:${file.id}:${secs}`); // from an old message
    expect(Math.abs(left(file.id) - 30 * DAY)).toBeLessThan(3);
  }
  api.press(USER, `fe:${file.id}:c`);
  await api.until(says(USER, "مدت را بنویس"));
  api.message(USER, { text: "۶۰ روز" });
  await api.until(says(USER, "حداکثر مهلت 30 روز"));
  api.message(USER, { text: "۲۰ روز" });
  await api.until((c) => says(USER, "/d/")(c) && c.body.text.includes("20 روز"));

  const own = (await ready(1, "admin.bin", ADMIN)).file;
  expect(own.expires_at).toBeNull();
  expect(buttons(await press(`fe:${own.id}`, ADMIN))).toContain(`fe:${own.id}:0`);
});

test("one link's speed is shared, and one person's connections to it are counted", async () => {
  await web.stop();
  web = await startServer(store, storage, { host: "127.0.0.1", port: 0, trustProxy: true, maxSpeedBytes: 4 * MB, maxConnections: 2, onDownloaded: () => {} });
  const { url, bytes } = await ready(2);
  const get = (ip: string) => fetch(url, { headers: { "x-real-ip": ip } });
  const started = performance.now();
  const both = await Promise.all([get("1.1.1.1"), get("1.1.1.1")]);
  const third = await get("1.1.1.1");
  expect(third.status).toBe(429);
  expect(third.headers.get("retry-after")).toBe("5");
  const other = await get("2.2.2.2"); // someone else is not held back
  expect(other.status).toBe(200);
  await other.body!.cancel();
  for (const response of both) expect(Bun.hash(await response.bytes())).toBe(Bun.hash(bytes));
  expect(performance.now() - started).toBeGreaterThan(800); // 4 MB in all at 4 MB/s
  await Bun.sleep(50);
  const again = await get("1.1.1.1"); // the places are free again
  expect(again.status).toBe(200);
  await again.body!.cancel();
});

test("downloaded files can be deleted together, but only those that were shown", async () => {
  const [a, b, c] = [await ready(1, "a.bin"), await ready(2, "b.bin"), await ready(1, "c.bin")];
  api.message(USER, { text: "/space" });
  expect(buttons(await api.until(says(USER, "بزرگ‌ترین فایل‌ها")))).not.toContain("c");
  await (await fetch(a.url)).bytes();
  await Bun.sleep(50);
  const confirm = await press("c");
  expect(confirm.body.text).toContain("a.bin");
  expect(confirm.body.text).not.toContain("b.bin");

  await (await fetch(b.url)).bytes(); // downloaded while the question was on screen
  await Bun.sleep(50);
  const again = await press(buttons(confirm)[0]!);
  expect(again.body.text).toContain("b.bin");
  expect(store.usage(USER).count).toBe(3);
  await press(buttons(again)[0]!);
  expect(store.readyFiles(USER, "new", 10).map((file) => file.id)).toEqual([c.file.id]);
  expect(readdirSync(join(dir, "files"))).toEqual([`${c.file.id}.bin`]);
});

test("a password guards the file, and works with download managers after it was typed", async () => {
  const { file, url, bytes } = await ready(1, "clip.mp4");
  const card = await press(`fp:${file.id}`);
  const { password, pass_key } = store.file(file.id)!;
  expect(password).toMatch(/^\d{8}$/);
  expect(card.body.text).toContain(password!);

  const closed = await fetch(url);
  expect(closed.status).toBe(403);
  const html = await closed.text();
  expect(html).toContain("<form");
  expect(html).not.toContain("clip.mp4");
  expect((await fetch(`${url}?k=wrong`)).status).toBe(403);
  expect((await fetch(url.replace("/d/", "/v/"))).status).toBe(403);

  const type = (p: string, ip = "1.1.1.1") =>
    fetch(url, { method: "POST", redirect: "manual", headers: { "x-real-ip": ip }, body: new URLSearchParams({ p }) });
  expect((await type("123")).status).toBe(403);
  const persian = password!.replace(/\d/g, (digit) => "۰۱۲۳۴۵۶۷۸۹"[Number(digit)]!);
  const right = await type(` ${persian.slice(0, 4)} ${persian.slice(4)} `);
  expect(right.status).toBe(303);
  expect(right.headers.get("location")).toBe(`/d/${file.token}?k=${pass_key}`);
  const open = new URL(right.headers.get("location")!, url).href;
  expect(Bun.hash(await (await fetch(open)).bytes())).toBe(Bun.hash(bytes));
  expect((await fetch(open, { headers: { range: "bytes=5-9" } })).status).toBe(206);

  for (let i = 0; i < 10; i++) await type("1", "9.9.9.9");
  expect((await type(password!, "9.9.9.9")).status).toBe(429);
  expect((await type(password!)).status).toBe(303); // others are not locked out

  await press(`fp:${file.id}`);
  expect((await fetch(url, { method: "HEAD" })).status).toBe(200);
  expect((await type("1")).status).toBe(405);
  await press(`fp:${file.id}`);
  expect((await fetch(open)).status).toBe(403); // new digits, new address
});

test("a link closes after the chosen number of downloads, and can be opened again", async () => {
  const { file, url } = await ready();
  await (await fetch(url)).bytes(); // before the limit: doesn't count towards it
  await press(`fl:${file.id}:2`);
  await (await fetch(url, { headers: { range: "bytes=0-10" } })).bytes();
  await (await fetch(url)).bytes();
  await Bun.sleep(50);
  expect(store.file(file.id)!.downloads_left).toBe(1);
  await (await fetch(url)).bytes();
  expect(buttons(await api.until(says(USER, "سقف دانلود")))).toEqual([`fd:${file.id}`, `fl:${file.id}`]);
  const closed = await fetch(url);
  expect(closed.status).toBe(404);
  expect(await closed.text()).toContain("بسته شده");
  expect(existsSync(storage.path(file))).toBe(true);
  await press(`fl:${file.id}:n`);
  expect((await fetch(url, { method: "HEAD" })).status).toBe(200);
});

test("files sent together get one message", async () => {
  const sent = [await putFile(1, "1.bin", USER, "x1", "777"), await putFile(1, "2.bin", USER, "x2", "777"), await putFile(1, "3.bin", USER, "x3", "777")];
  const receiving = await api.until(says(USER, "در حال دریافت 3 فایل"));
  expect(buttons(receiving)).toEqual(["ax:777"]);
  const card = await api.until(says(USER, "3 فایل آماده شد"));
  expect(card.body.reply_parameters.message_id).toBe(sent[0]!.messageId);
  const files = store.albumFiles(USER, "777");
  expect(files.map((file) => file.name)).toEqual(["1.bin", "2.bin", "3.bin"]);
  for (const file of files) expect(card.body.text).toContain(`/d/${file.token}`);
  expect(buttons(card)).toEqual(files.map((file) => `n:${file.id}`));
  await Bun.sleep(100);
  expect(api.calls.filter(texts(USER)).length).toBe(2);
  expect(api.calls.filter((c) => c.method === "deleteMessage").length).toBe(1);

  api.press(USER, `n:${files[1]!.id}`);
  const single = await api.until((c) => texts(USER)(c) && c.body.text.includes("حجم:"));
  expect(single.body.text).toContain("2.bin");
});

test("an album goes on without a file that fails or finds no room", async () => {
  const bad = await putFile(1, "bad.bin", USER, "y1", "888");
  await putFile(1, "good.bin", USER, "y2", "888");
  await putFile(1, "fine.bin", USER, "y3", "888");
  await putFile(9, "huge.bin", USER, "y4", "888"); // the quota is 10 MB
  api.override = ({ method, body }) =>
    method === "getFile" && body.file_id === bad.file_id ? { ok: false, error_code: 400, description: "Bad Request" } : undefined;
  expect((await api.until(says(USER, "جا نداری"))).body.text).toContain("huge.bin");
  const card = await api.until(says(USER, "2 فایل آماده شد"));
  expect(card.body.text).toContain("good.bin");
  expect(card.body.text).not.toContain("bad.bin");
  const failed = await api.until(says(USER, "انجام نشد"));
  api.override = undefined;
  api.press(USER, buttons(failed)[0]!);
  await api.until((c) => says(USER, "حجم:")(c) && c.body.text.includes("bad.bin"));
});

test("an album can be cancelled, and survives a restart", async () => {
  api.override = ({ method }) => (method === "getFile" ? new Promise(() => {}) : undefined);
  await putFile(1, "1.bin", USER, "z1", "999");
  await putFile(1, "2.bin", USER, "z2", "999");
  await api.until(says(USER, "در حال دریافت 2 فایل"));
  store.touchUser(3, "User3", null);
  store.setStatus(3, "allowed");
  expect((await press("ax:999", 3)).body.text).toContain("چیزی در حال دریافت نیست"); // someone else's album
  expect(store.albumFiles(USER, "999").length).toBe(2);
  await shutDown();
  api.override = undefined;
  const since = api.calls.length;
  await boot();
  await api.until(says(USER, "2 فایل آماده شد"), since);

  api.override = ({ method }) => (method === "getFile" ? new Promise(() => {}) : undefined);
  await putFile(1, "3.bin", USER, "z3", "1000");
  await putFile(1, "4.bin", USER, "z4", "1000");
  await api.until(says(USER, "در حال دریافت 2 فایل"), since);
  expect((await press("ax:1000")).body.text).toContain("2 فایل لغو شد");
  expect(store.albumFiles(USER, "1000")).toEqual([]);
});

test("videos play in the browser, except where playing would break off", async () => {
  const { file, url, bytes } = await ready(1, "clip.mp4");
  store.db.query("UPDATE files SET mime = 'video/mp4' WHERE id = ?").run(file.id);
  expect((await press(`f:${file.id}`)).body.text).toContain(`/v/${file.token}`);
  const watch = url.replace("/d/", "/v/");
  const html = await (await fetch(watch)).text();
  const source = /<video[^>]* src="([^"]+)"/.exec(html)![1]!.replaceAll("&amp;", "&");
  const part = await fetch(new URL(source, url), { headers: { range: "bytes=0-99" } });
  expect(part.status).toBe(206);
  expect(part.headers.get("content-type")).toBe("video/mp4");
  expect(part.headers.get("content-disposition")).toStartWith("inline");
  expect(Bun.hash(await part.bytes())).toBe(Bun.hash(bytes.subarray(0, 100)));
  expect((await fetch(url, { method: "HEAD" })).headers.get("content-disposition")).toStartWith("attachment");

  store.setPassword(file.id, true);
  const locked = await (await fetch(`${watch}?k=${store.file(file.id)!.pass_key}`)).text();
  const lockedSource = /<video[^>]* src="([^"]+)"/.exec(locked)![1]!.replaceAll("&amp;", "&");
  expect((await fetch(new URL(lockedSource, url), { method: "HEAD" })).status).toBe(200);
  store.setPassword(file.id, false);

  await press(`fl:${file.id}:1`);
  expect((await fetch(watch, { redirect: "manual" })).status).toBe(302);
  expect((await fetch(`${url}?inline=1`, { method: "HEAD" })).headers.get("content-disposition")).toStartWith("attachment");

  // A page that could run scripts is never shown, whatever the link says.
  const page = await ready(0.1, "x.html");
  store.db.query("UPDATE files SET mime = 'text/html' WHERE id = ?").run(page.file.id);
  expect((await fetch(`${page.url}?inline=1`, { method: "HEAD" })).headers.get("content-disposition")).toStartWith("attachment");
});

test("search finds names however they were typed, and only one's own", async () => {
  const book = (await ready(0.1, "كتاب_علي ۱۲.pdf")).file;
  await ready(0.1, "photo.jpg");
  store.touchUser(3, "User3", null);
  store.setStatus(3, "allowed");
  await ready(0.1, "کتاب دیگری.pdf", 3);
  api.message(USER, { text: "/files 12 کتاب علی" });
  expect(buttons(await api.until(says(USER, "1 فایل با")))).toEqual([`f:${book.id}`, "q", "l:new:0"]);

  api.press(USER, "q");
  await api.until(says(USER, "بخشی از نام"));
  api.message(USER, { text: "<b>هیچ" });
  await api.until(says(USER, "«&lt;b&gt;هیچ» پیدا نشد"));

  // A command ends the question, so the next text is not taken for its answer.
  let since = api.calls.length;
  api.press(USER, "q");
  await api.until(says(USER, "بخشی از نام"), since);
  api.message(USER, { text: "/space" });
  await api.until(says(USER, "بزرگ‌ترین فایل‌ها"), since);
  since = api.calls.length;
  api.message(USER, { text: "photo" });
  await api.until(says(USER, "یک فایل بفرست"), since);
});

test("the token never reaches messages, and every reply is private", async () => {
  await ready();
  expect(JSON.stringify(api.calls.filter(texts(USER)))).not.toContain(TOKEN);
});
