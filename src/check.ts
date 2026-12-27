// bun run check: tells the admin what is wrong with the setup before the bot is started.
import { stat, access } from "node:fs/promises";
import { constants } from "node:fs";
import { loadConfig } from "./config.ts";
import { hideInLogs, log } from "./log.ts";
import { Storage } from "./storage.ts";
import { formatSize } from "./text.ts";

// os.userInfo() only reads $USER under Bun, which sudo and pm2 may leave empty or wrong.
const username = Bun.spawnSync(["id", "-un"]).stdout.toString().trim();
let failed = false;
const good = (text: string) => console.log(`✅ ${text}`);
const warn = (text: string) => console.log(`⚠️  ${text}`);
const bad = (text: string) => {
  failed = true;
  console.log(`❌ ${text}`);
};

try {
  const config = loadConfig();
  hideInLogs(config.botToken);
  good(".env کامل است");

  try {
    const response = await fetch(`${config.botApiUrl}/bot${config.botToken}/getMe`, { signal: AbortSignal.timeout(20_000) });
    const answer = (await response.json()) as { ok: boolean; result?: { username: string }; description?: string };
    if (answer.ok) good(`Bot API لوکال جواب داد: @${answer.result!.username}`);
    else bad(`Bot API لوکال توکن را قبول نکرد: ${answer.description}`);
  } catch (error) {
    bad(`به Bot API لوکال در ${config.botApiUrl} وصل نشدم`);
    log.error(error);
  }
  if (new URL(config.botApiUrl).hostname === "api.telegram.org") {
    bad("BOT_API_URL سرور عمومی تلگرام است؛ آن‌جا فقط فایل تا ۲۰ مگابایت گرفته می‌شود");
  }

  const storage = new Storage(config.storageDir);
  try {
    await storage.init();
    const free = await storage.freeBytes();
    good(`پوشهٔ ذخیره‌سازی آماده است: ${config.storageDir}`);
    const usable = free - config.minFreeDiskBytes;
    if (usable > 0) good(`${formatSize(free)} خالی است و ربات تا ${formatSize(usable)} از آن را پر می‌کند`);
    else bad(`فضای خالی (${formatSize(free)}) از MIN_FREE_DISK_GB کمتر است؛ هیچ فایلی قبول نمی‌شود`);
  } catch (error) {
    bad(`در پوشهٔ ${config.storageDir} نمی‌توانم بنویسم`);
    log.error(error);
  }

  if (config.apiDirOnHost) {
    try {
      await access(config.apiDirOnHost, constants.R_OK | constants.W_OK | constants.X_OK);
      good(`پوشهٔ Bot API در دسترس است: ${config.apiDirOnHost}`);
      const [api, own] = await Promise.all([stat(config.apiDirOnHost), stat(config.storageDir)]);
      if (api.dev !== own.dev) warn("پوشهٔ Bot API و STORAGE_DIR روی یک دیسک نیستند؛ هر فایل یک بار کپی می‌شود");
    } catch {
      bad(`کاربر ${username} به پوشهٔ ${config.apiDirOnHost} دسترسی ندارد`);
    }
  } else {
    warn(`این برنامه با کاربر «${username}» اجرا شد؛ سرور Bot API هم باید با همین کاربر اجرا شود (یا ربات با root)`);
  }

  if (!config.publicBaseUrl.startsWith("https://")) warn("PUBLIC_BASE_URL با https شروع نمی‌شود");
  if (config.publicBaseUrl.includes("example.com")) bad("PUBLIC_BASE_URL هنوز مقدار نمونه است");
} catch (error) {
  bad(error instanceof Error ? error.message : String(error));
}
process.exit(failed ? 1 : 0);
