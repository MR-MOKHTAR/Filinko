// bun run check: tells the admin what is wrong with the setup before the bot is started.
import { loadConfig } from "./config.ts";
import { hideInLogs, log } from "./log.ts";
import { checkApiDirs, Storage } from "./storage.ts";
import { formatDuration, formatSize } from "./text.ts";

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
      const { closed, missing } = await checkApiDirs(config.apiDirOnHost, config.botToken);
      if (closed.length) bad(`کاربر ${username} اجازهٔ برداشتن فایل از این پوشه‌های Bot API را ندارد: ${closed.join("، ")}`);
      if (missing.length) {
        warn(`این پوشه‌های Bot API هنوز ساخته نشده‌اند و اگر سرور خودش بسازد، کاربر ${username} به آن‌ها دسترسی ندارد: ${missing.join("، ")}`);
      }
      if (closed.length || missing.length) console.log("   راه حل: بخش «دسترسی فایل‌ها» در README");
      else good(`پوشه‌های Bot API برای این ربات در دسترس‌اند: ${config.apiDirOnHost}`);
    } catch (error) {
      bad(`کاربر ${username} به پوشهٔ این ربات در ${config.apiDirOnHost} نمی‌رسد`);
      log.error(error);
    }

    const apiFree = await storage.otherDiskFreeBytes(config.apiDirOnHost).catch(() => null);
    if (apiFree !== null) {
      warn("پوشهٔ Bot API و STORAGE_DIR روی یک دیسک نیستند؛ هر فایل یک بار کپی می‌شود");
      const usable = apiFree - config.minFreeApiDiskBytes;
      if (usable > 0) good(`دیسک Bot API ${formatSize(apiFree)} خالی دارد و ${formatSize(usable)} از آن برای دریافت موقت است`);
      else bad(`فضای خالی دیسک Bot API (${formatSize(apiFree)}) از MIN_FREE_API_DISK_GB کمتر است؛ هیچ فایلی قبول نمی‌شود`);
    }
  } else {
    warn(`این برنامه با کاربر «${username}» اجرا شد؛ سرور Bot API هم باید با همین کاربر اجرا شود (یا ربات با root)`);
  }

  if (config.defaultExpirySecs) good(`فایل‌های جدید بعد از ${formatDuration(config.defaultExpirySecs)} خودکار حذف می‌شوند`);
  else warn("DEFAULT_EXPIRY_DAYS صفر است؛ فایل‌ها تا وقتی کسی حذفشان نکند روی دیسک می‌مانند");

  if (!config.publicBaseUrl.startsWith("https://")) warn("PUBLIC_BASE_URL با https شروع نمی‌شود");
  if (config.publicBaseUrl.includes("example.com")) bad("PUBLIC_BASE_URL هنوز مقدار نمونه است");
} catch (error) {
  bad(error instanceof Error ? error.message : String(error));
}
process.exit(failed ? 1 : 0);
