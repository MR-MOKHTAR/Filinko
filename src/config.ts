import { dirname, join, resolve } from "node:path";

export interface Config {
  botToken: string;
  botApiUrl: string;
  adminIds: number[];
  publicBaseUrl: string;
  listenHost: string;
  port: number;
  trustProxy: boolean;
  storageDir: string;
  dbPath: string;
  /** 0 = unlimited */
  defaultQuotaBytes: number;
  /** How long new files are kept for people who chose nothing themselves. 0 = no limit */
  defaultExpirySecs: number;
  /** The longest anyone but an admin may keep a file. 0 = no limit */
  maxExpirySecs: number;
  /** Speed of one link, shared by everyone downloading it. 0 = no limit */
  maxSpeedBytes: number;
  /** Connections one person may have open to one link. 0 = no limit */
  maxConnections: number;
  backupDir: string;
  /** Daily copies of the database to keep. 0 = no backup */
  backupKeep: number;
  /** From this fill level on, people are asked to delete files. 0 = never */
  diskAlertPercent: number;
  minFreeDiskBytes: number;
  /** Kept free on the Bot API server's disk, when that is not the disk of storageDir. */
  minFreeApiDiskBytes: number;
  maxFileBytes: number;
  maxParallelDownloads: number;
  afterDownloadGraceSecs: number;
  apiDirInContainer: string;
  apiDirOnHost: string;
}

export const GB = 1024 ** 3;
export const MB = 1024 ** 2;

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const errors: string[] = [];

  const text = (key: string, fallback?: string): string => {
    const value = env[key]?.trim();
    if (value) return value;
    if (fallback === undefined) errors.push(`${key} در .env خالی است`);
    return fallback ?? "";
  };
  const number = (key: string, fallback: number, min: number, integer = false): number => {
    const raw = env[key]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || (integer && !Number.isInteger(value))) {
      errors.push(`${key} باید عددی از ${min} به بالا باشد`);
      return fallback;
    }
    return value;
  };
  const url = (key: string, fallback?: string): string => {
    const value = text(key, fallback).replace(/\/+$/, "");
    if (value && !/^https?:\/\/[^/\s]+/.test(value)) errors.push(`${key} باید با http:// یا https:// شروع شود`);
    return value;
  };

  const adminIds = text("ADMIN_IDS")
    .split(/[,\s]+/)
    .filter(Boolean)
    .map(Number);
  if (adminIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    errors.push("ADMIN_IDS باید آیدی عددی باشد، مثلا 123456789");
  }

  const config: Config = {
    botToken: text("BOT_TOKEN"),
    botApiUrl: url("BOT_API_URL"),
    adminIds,
    publicBaseUrl: url("PUBLIC_BASE_URL"),
    listenHost: text("LISTEN_HOST", "127.0.0.1"),
    port: number("PORT", 3090, 0, true),
    trustProxy: text("TRUST_PROXY", "true").toLowerCase() !== "false",
    storageDir: resolve(text("STORAGE_DIR", "./data/files")),
    dbPath: resolve(text("DB_PATH", "./data/bot.sqlite")),
    defaultQuotaBytes: Math.round(number("DEFAULT_QUOTA_GB", 10, 0) * GB),
    defaultExpirySecs: Math.round(number("DEFAULT_EXPIRY_DAYS", 0, 0) * 86400),
    maxExpirySecs: Math.round(number("MAX_EXPIRY_DAYS", 0, 0) * 86400),
    maxSpeedBytes: Math.round(number("MAX_SPEED_MB", 0, 0) * MB),
    maxConnections: number("MAX_CONNECTIONS", 16, 0, true),
    backupDir: join(dirname(resolve(text("DB_PATH", "./data/bot.sqlite"))), "backups"),
    backupKeep: number("BACKUP_KEEP_DAYS", 7, 0, true),
    diskAlertPercent: number("DISK_ALERT_PERCENT", 80, 0),
    minFreeDiskBytes: Math.round(number("MIN_FREE_DISK_GB", 3, 0) * GB),
    minFreeApiDiskBytes: Math.round(number("MIN_FREE_API_DISK_GB", 3, 0) * GB),
    maxFileBytes: Math.round(number("MAX_FILE_MB", 2048, 1) * MB),
    maxParallelDownloads: number("MAX_PARALLEL_DOWNLOADS", 2, 1, true),
    afterDownloadGraceSecs: Math.round(number("AFTER_DOWNLOAD_GRACE_MINUTES", 5, 0) * 60),
    apiDirInContainer: text("BOT_API_DIR_IN_CONTAINER", "").replace(/\/+$/, ""),
    apiDirOnHost: text("BOT_API_DIR_ON_HOST", "").replace(/\/+$/, ""),
  };

  if (Boolean(config.apiDirInContainer) !== Boolean(config.apiDirOnHost)) {
    errors.push("BOT_API_DIR_IN_CONTAINER و BOT_API_DIR_ON_HOST را یا هر دو پر کنید یا هیچ‌کدام");
  }
  if (config.diskAlertPercent > 100) errors.push("DISK_ALERT_PERCENT باید بین 0 تا 100 باشد");
  if (errors.length) throw new Error(`تنظیمات کامل نیست:\n- ${errors.join("\n- ")}`);
  return config;
}
