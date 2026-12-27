import { unlink } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { type FileRow, type Store } from "./db.ts";
import { MissingFileError, NoAccessError, type Storage } from "./storage.ts";
import type { Config } from "./config.ts";
import { log } from "./log.ts";

export interface ReceiverEvents {
  onReady: (file: FileRow) => Promise<void>;
  onFailed: (file: FileRow) => Promise<void>;
  /** Something only the admin can fix. */
  onAdminProblem: (text: string) => Promise<void>;
}

/** "api-disk": the disk where the Bot API server downloads, before the file is moved to storage. */
export type NoRoom = { reason: "quota" | "disk" | "api-disk"; missingBytes: number };

class ApiError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}
/** Retrying can't help until the admin changes the setup. */
class SetupError extends Error {}

const NETWORK_TRIES = 40;
const REJECTED_TRIES = 3;

/** Brings files from the local Bot API server into storage, a few at a time. */
export class Receiver {
  private readonly active = new Map<number, Promise<void>>();
  private readonly activeUnique = new Set<string>();
  private readonly stopping = new AbortController();

  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly storage: Storage,
    private readonly events: ReceiverEvents,
    private readonly retryBaseMs = 5000,
  ) {}

  quotaOf(userId: number): number {
    const quota = this.store.user(userId)?.quota_bytes;
    if (quota !== null && quota !== undefined) return quota;
    return this.config.adminIds.includes(userId) ? 0 : this.config.defaultQuotaBytes;
  }

  /** The longest this person may keep a file; null = no limit. */
  maxExpiryOf(userId: number): number | null {
    return this.config.adminIds.includes(userId) ? null : this.config.maxExpirySecs || null;
  }

  /** Brings a wished time (null = forever) down to what this person may have. */
  limitExpiry(userId: number, secs: number | null): number | null {
    const max = this.maxExpiryOf(userId);
    return max === null ? secs : Math.min(secs ?? max, max);
  }

  /** How long this person's new files are kept; null = no limit. */
  expiryOf(userId: number): number | null {
    return this.limitExpiry(userId, (this.store.user(userId)?.def_expiry_secs ?? this.config.defaultExpirySecs) || null);
  }

  /** Marks the file as queued and reserves its size, or says why there is no room. Call kick() after. */
  async reserve(id: number): Promise<NoRoom | null> {
    const [free, apiFree] = await Promise.all([this.storage.freeBytes(), this.apiDiskFree()]);
    // No awaits below: checking and reserving must not interleave with another file.
    const file = this.store.file(id);
    if (!file || file.status !== "waiting") return null;

    const quota = this.quotaOf(file.owner_id);
    if (quota > 0) {
      const missing = this.store.usage(file.owner_id).bytes + file.size - quota;
      if (missing > 0) return { reason: "quota", missingBytes: missing };
    }
    if (!this.store.readyTwin(file.unique_id)) {
      const missing = file.size + this.store.queuedBytes() + this.config.minFreeDiskBytes - free;
      if (missing > 0) return { reason: "disk", missingBytes: missing };
      if (apiFree !== null) {
        const apiMissing = this.peakDownloadBytes(file.size) + this.config.minFreeApiDiskBytes - apiFree;
        if (apiMissing > 0) return { reason: "api-disk", missingBytes: apiMissing };
      }
    }
    this.store.updateFile(id, { status: "queued" });
    return null;
  }

  /** Null when there is nothing to check: the same disk as the storage, or a folder we don't know. */
  private async apiDiskFree(): Promise<number | null> {
    if (!this.config.apiDirOnHost) return null;
    return this.storage.otherDiskFreeBytes(this.config.apiDirOnHost).catch((error) => {
      log.error("can't read the free space of the Bot API disk:", error);
      return null;
    });
  }

  /** Files leave that disk one by one, so only as many as are fetched at once ever share it. */
  private peakDownloadBytes(newSize: number): number {
    return [newSize, ...this.store.queued().map((file) => file.size)]
      .sort((a, b) => b - a)
      .slice(0, this.config.maxParallelDownloads)
      .reduce((sum, size) => sum + size, 0);
  }

  /** Starts as many queued files as allowed. Also picks up what a restart interrupted. */
  kick(): void {
    if (this.stopping.signal.aborted) return;
    for (const file of this.store.queued()) {
      if (this.active.size >= this.config.maxParallelDownloads) return;
      // The same Telegram file twice at once would mean two jobs moving one path.
      if (this.active.has(file.id) || this.activeUnique.has(file.unique_id)) continue;
      this.activeUnique.add(file.unique_id);
      const job = this.receive(file).finally(() => {
        this.active.delete(file.id);
        this.activeUnique.delete(file.unique_id);
        this.kick();
      });
      this.active.set(file.id, job);
    }
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.allSettled(this.active.values());
  }

  private async receive(file: FileRow): Promise<void> {
    try {
      const twin = this.store.readyTwin(file.unique_id);
      const size =
        twin && (await this.storage.shareFrom(twin, file)) ? twin.size : await this.fetchFromTelegram(file);
      const current = this.store.file(file.id);
      if (size === null || !current) {
        await this.storage.remove(file); // cancelled meanwhile
        return;
      }
      this.store.setExpiry(file.id, this.expiryOf(file.owner_id));
      this.store.updateFile(file.id, { status: "ready", size });
      log.info(`file ${file.id} ready, ${size} bytes`);
      await this.events.onReady(this.store.file(file.id)!).catch((error) => log.error("onReady:", error));
    } catch (error) {
      if (this.stopping.signal.aborted) return; // stays queued; the next start picks it up
      log.error(`file ${file.id} failed:`, error);
      if (this.store.file(file.id)) {
        this.store.updateFile(file.id, { status: "waiting" });
        await this.events.onFailed(this.store.file(file.id)!).catch((e) => log.error("onFailed:", e));
      }
      if (error instanceof SetupError) {
        await this.events.onAdminProblem(error.message).catch((e) => log.error("onAdminProblem:", e));
      }
    }
  }

  /** Returns the stored size, or null when the user cancelled. */
  private async fetchFromTelegram(file: FileRow): Promise<number | null> {
    let missing = 0;
    for (;;) {
      const source = await this.localPath(file.file_id);
      if (!this.store.file(file.id)) {
        await unlink(source).catch(() => {});
        return null;
      }
      try {
        return await this.storage.adopt(source, file);
      } catch (error) {
        if (error instanceof NoAccessError) {
          throw new SetupError(
            `ربات اجازهٔ خواندن یا جابه‌جا کردن فایل‌های Bot API لوکال را ندارد:\n${source}\n\nربات و سرور Bot API را با یک کاربر لینوکس اجرا کن (بخش «دسترسی فایل‌ها» در README).`,
          );
        }
        // The server can briefly answer with a file it has just cleaned up; asking again fetches it anew.
        if (error instanceof MissingFileError && ++missing < REJECTED_TRIES) {
          await this.pause(this.retryBaseMs);
          continue;
        }
        if (error instanceof MissingFileError) {
          throw new SetupError(
            `${error.message}\n\nاگر Bot API لوکال داخل Docker است، BOT_API_DIR_IN_CONTAINER و BOT_API_DIR_ON_HOST را در .env تنظیم کن.`,
          );
        }
        throw error;
      }
    }
  }

  /** Asks the server to download the file and waits, for as long as it takes. */
  private async localPath(fileId: string): Promise<string> {
    let network = 0;
    let rejected = 0;
    for (;;) {
      try {
        return this.toHostPath(await this.getFile(fileId));
      } catch (error) {
        if (this.stopping.signal.aborted || error instanceof SetupError) throw error;
        if (error instanceof ApiError && error.code < 500 && error.code !== 429) {
          if (/too big/i.test(error.message)) {
            throw new SetupError("سرور Bot API فایل بزرگ را رد کرد. باید با گزینهٔ ‎--local اجرا شود.");
          }
          if (++rejected >= REJECTED_TRIES) throw error;
        } else if (++network >= NETWORK_TRIES) throw error;
        log.error("getFile, will retry:", error);
        const wait = error instanceof ApiError && error.retryAfter ? error.retryAfter * 1000 : 0;
        await this.pause(Math.max(wait, Math.min(60_000, this.retryBaseMs * 2 ** Math.min(network + rejected - 1, 5))));
      }
    }
  }

  /**
   * Not Telegraf's getFile: a 2 GB file can take longer than the 5 minutes after which Bun's fetch
   * gives up by default. If the connection drops, a new call joins the download already running.
   */
  private async getFile(fileId: string): Promise<string> {
    const response = await fetch(`${this.config.botApiUrl}/bot${this.config.botToken}/getFile`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file_id: fileId }),
      signal: this.stopping.signal,
      timeout: false,
    } as RequestInit);
    const answer = (await response.json()) as {
      ok: boolean;
      result?: { file_path?: string };
      error_code?: number;
      description?: string;
      parameters?: { retry_after?: number };
    };
    if (!answer.ok) {
      throw new ApiError(
        answer.error_code ?? response.status,
        answer.description ?? "unknown error",
        answer.parameters?.retry_after,
      );
    }
    if (!answer.result?.file_path) throw new ApiError(500, "getFile gave no path");
    return answer.result.file_path;
  }

  private toHostPath(path: string): string {
    if (!isAbsolute(path)) throw new SetupError("سرور Bot API با گزینهٔ ‎--local اجرا نشده است.");
    const { apiDirInContainer: inside, apiDirOnHost: outside } = this.config;
    return inside && path.startsWith(`${inside}/`) ? outside + path.slice(inside.length) : path;
  }

  private pause(ms: number): Promise<void> {
    const { signal } = this.stopping;
    return new Promise((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer);
        reject(new Error("stopping"));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", stop);
        resolve();
      }, ms);
      signal.addEventListener("abort", stop, { once: true });
    });
  }
}
