import { Telegraf, type Context } from "telegraf";
import type { Message } from "telegraf/types";
import { GB, type Config } from "./config.ts";
import { now, type FileRow, type NewFile, type Store, type User } from "./db.ts";
import { Receiver } from "./receiver.ts";
import type { Storage } from "./storage.ts";
import { Views, type View } from "./views.ts";
import { cleanFileName, escapeHtml, formatSize, parseDuration, toLatinDigits } from "./text.ts";
import { log } from "./log.ts";
import { useBunFetch } from "./telegram.ts";

useBunFetch();

const HTML = { parse_mode: "HTML", link_preview_options: { is_disabled: true } } as const;
const GONE = "این فایل دیگر وجود ندارد";
const NOTIFY_GAP_MS = 60_000;
const ADMIN_ALERT_GAP_MS = 3600_000;

type Ctx = Context;

/** What a person's next text message will be read as. */
type Asking = { for: "file"; id: number } | { for: "settings" };

/** Retries what is worth retrying: rate limits, and a Bot API server that is restarting. */
async function send<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const { code, parameters } = error as { code?: unknown; parameters?: { retry_after?: number } };
      const rejected = typeof code === "number" && code < 500 && code !== 429;
      if (rejected || attempt >= 5) throw error;
      await Bun.sleep((parameters?.retry_after ?? attempt) * 1000);
    }
  }
}

function incomingFile(message: Message): Omit<NewFile, "owner_id" | "chat_id" | "message_id"> | null {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const make = (
    file: { file_id: string; file_unique_id: string; file_size?: number; mime_type?: string; file_name?: string },
    kind: string,
    extension: string,
    mime: string,
  ) => {
    const type = file.mime_type ?? mime;
    return {
      file_id: file.file_id,
      unique_id: file.file_unique_id,
      name: cleanFileName(file.file_name, `${kind}_${stamp}${extension}`),
      mime: /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : "application/octet-stream",
      size: file.file_size ?? 0,
    };
  };
  // An animation also carries a "document" field, so it is checked first.
  if ("animation" in message) return make(message.animation, "animation", ".mp4", "video/mp4");
  if ("document" in message) return make(message.document, "file", "", "application/octet-stream");
  if ("video" in message) return make(message.video, "video", ".mp4", "video/mp4");
  if ("audio" in message) return make(message.audio, "audio", ".mp3", "audio/mpeg");
  if ("voice" in message) return make(message.voice, "voice", ".ogg", "audio/ogg");
  if ("video_note" in message) return make(message.video_note, "video", ".mp4", "video/mp4");
  if ("photo" in message) return make(message.photo.at(-1)!, "photo", ".jpg", "image/jpeg");
  return null;
}

export class FileBot {
  readonly telegraf: Telegraf<Ctx>;
  readonly receiver: Receiver;
  private readonly views: Views;
  private readonly asking = new Map<number, Asking>();
  private readonly lastRequest = new Map<number, number>();
  private readonly lastAlert = new Map<string, number>();
  private readonly downloadNews = new Map<number, number>();
  private readonly stopping = new AbortController();
  private sweepTimer?: Timer;
  private sweeping = false;

  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly storage: Storage,
    receiverRetryMs?: number,
  ) {
    this.telegraf = new Telegraf(config.botToken, { telegram: { apiRoot: config.botApiUrl, webhookReply: false } });
    this.receiver = new Receiver(
      config,
      store,
      storage,
      {
        onReady: (file) => this.replaceStatus(file, this.views.file(file)),
        onFailed: (file) => this.replaceStatus(file, this.views.failed(file)),
        onAdminProblem: (text) => this.alertAdmins("setup", `⚠️ ${escapeHtml(text)}`),
      },
      receiverRetryMs,
    );
    this.views = new Views(config, store, this.receiver);
    this.addHandlers();
  }

  // ───── running ─────

  async start(): Promise<void> {
    for (const id of this.config.adminIds) this.store.setStatus(id, "allowed");
    this.receiver.kick();
    this.sweepTimer = setInterval(() => void this.sweep(), 20_000);
    void this.sweep();
    await this.poll();
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    clearInterval(this.sweepTimer);
    await this.receiver.stop();
  }

  /**
   * Telegraf's own launch() gives up when the connection to the server breaks in a way it doesn't
   * recognise, which is the case for Bun's network errors. The local server can restart at any
   * time, so this loop just keeps trying.
   */
  private async poll(): Promise<void> {
    const { signal } = this.stopping;
    const { telegram } = this.telegraf;
    let offset = 0;
    let prepared = false;
    while (!signal.aborted) {
      try {
        if (!prepared) {
          this.telegraf.botInfo = await telegram.getMe();
          await telegram.deleteWebhook();
          await this.publishCommands();
          prepared = true;
          log.info(`bot @${this.telegraf.botInfo.username} is running`);
        }
        const updates = await telegram.callApi(
          "getUpdates",
          { offset, timeout: 50, allowed_updates: ["message", "callback_query"] },
          { signal, timeoutMs: 90_000 } as never,
        );
        await Promise.all(updates.map((update) => this.telegraf.handleUpdate(update)));
        offset = (updates.at(-1)?.update_id ?? offset - 1) + 1;
      } catch (error) {
        if (signal.aborted) return;
        log.error("polling, will retry:", error);
        await Bun.sleep(5000);
      }
    }
  }

  private async publishCommands(): Promise<void> {
    const everyone = [
      { command: "files", description: "فایل‌های من" },
      { command: "space", description: "فضای من و فایل‌های بزرگ" },
      { command: "settings", description: "تنظیم پیش‌فرض فایل‌های جدید" },
      { command: "help", description: "راهنما" },
    ];
    const admin = [
      { command: "users", description: "کاربران و سهمیه‌ها" },
      { command: "stats", description: "وضعیت دیسک" },
    ];
    await this.telegraf.telegram.setMyCommands(everyone);
    for (const id of this.config.adminIds) {
      // Fails until that admin has opened the bot once.
      await this.telegraf.telegram
        .setMyCommands([...everyone, ...admin], { scope: { type: "chat", chat_id: id } })
        .catch(() => {});
    }
  }

  // ───── messages the bot starts itself ─────

  /** A new message rather than an edit, so the person gets a notification when a long transfer ends. */
  private async replaceStatus(file: FileRow, view: View): Promise<void> {
    const sent = await send(() =>
      this.telegraf.telegram.sendMessage(file.chat_id, view.text, {
        ...HTML,
        ...view.keyboard,
        reply_parameters: { message_id: file.message_id, allow_sending_without_reply: true },
      }),
    );
    if (file.status_message_id) {
      await this.telegraf.telegram.deleteMessage(file.chat_id, file.status_message_id).catch(() => {});
    }
    this.store.updateFile(file.id, { status_message_id: sent.message_id });
  }

  private async alertAdmins(kind: string, html: string): Promise<void> {
    if (Date.now() - (this.lastAlert.get(kind) ?? 0) < ADMIN_ALERT_GAP_MS) return;
    this.lastAlert.set(kind, Date.now());
    for (const id of this.config.adminIds) {
      await send(() => this.telegraf.telegram.sendMessage(id, html, HTML)).catch((e) => log.error("admin alert:", e));
    }
  }

  /** Called by the web server when someone has received a whole file. */
  downloaded(file: FileRow): void {
    const updated = this.store.recordDownload(file.id, this.config.afterDownloadGraceSecs);
    if (!updated) return;
    log.info(`file ${file.id} downloaded, ${updated.downloads} so far`);
    if (!updated.notify) return;

    // First news at once; a busy link then gets one summary a minute.
    const collected = this.downloadNews.get(file.id);
    if (collected !== undefined) {
      this.downloadNews.set(file.id, collected + 1);
      return;
    }
    this.downloadNews.set(file.id, 0);
    void this.tellDownloaded(updated, 1);
    const flush = () => {
      const count = this.downloadNews.get(file.id) ?? 0;
      const current = this.store.file(file.id);
      if (!count || !current) {
        this.downloadNews.delete(file.id);
        return;
      }
      this.downloadNews.set(file.id, 0);
      void this.tellDownloaded(current, count);
      setTimeout(flush, NOTIFY_GAP_MS).unref();
    };
    setTimeout(flush, NOTIFY_GAP_MS).unref();
  }

  private async tellDownloaded(file: FileRow, count: number): Promise<void> {
    const times = count > 1 ? `${count} بار دیگر ` : "";
    const lines = [`📥 <code>${escapeHtml(file.name)}</code> ${times}کامل دانلود شد.`];
    if (file.downloads > 1) lines.push(`در مجموع: ${file.downloads} بار`);
    if (file.after_dl_secs !== null && file.expires_at !== null) {
      const minutes = Math.max(1, Math.round((file.expires_at - now()) / 60));
      lines.push(minutes >= 120 ? `حدود ${Math.round(minutes / 60)} ساعت دیگر حذف می‌شود.` : `حدود ${minutes} دقیقهٔ دیگر حذف می‌شود.`);
    }
    await send(() => this.telegraf.telegram.sendMessage(file.owner_id, lines.join("\n"), HTML)).catch((e) =>
      log.error("download news:", e),
    );
  }

  /** Deletes what is due. Times live in the database, so a restart changes nothing. */
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      this.store.dropStaleWaiting(86400);
      const gone = new Map<number, string[]>();
      for (const file of this.store.expired()) {
        await this.erase(file);
        gone.set(file.owner_id, [...(gone.get(file.owner_id) ?? []), file.name]);
      }
      for (const [owner, names] of gone) {
        const list = names.slice(0, 20).map((name) => `• <code>${escapeHtml(name)}</code>`);
        if (names.length > 20) list.push(`و ${names.length - 20} فایل دیگر`);
        await send(() =>
          this.telegraf.telegram.sendMessage(owner, `🗑 زمان این فایل‌ها تمام شد و حذف شدند:\n${list.join("\n")}`, {
            ...HTML,
            disable_notification: true,
          }),
        ).catch((e) => log.error("expiry news:", e));
      }
    } catch (error) {
      log.error("sweep:", error);
    } finally {
      this.sweeping = false;
    }
  }

  private async erase(file: FileRow): Promise<void> {
    await this.storage.remove(file);
    this.store.removeFile(file.id);
  }

  // ───── handlers ─────

  private isAdmin(id: number): boolean {
    return this.config.adminIds.includes(id);
  }

  private async show(ctx: Ctx, view: View): Promise<void> {
    if (ctx.callbackQuery) {
      await ctx.editMessageText(view.text, { ...HTML, ...view.keyboard }).catch((error) => {
        if (!/not modified/i.test(String(error?.message))) throw error;
      });
    } else {
      await send(() => ctx.reply(view.text, { ...HTML, ...view.keyboard }));
    }
  }

  private addHandlers(): void {
    const bot = this.telegraf;

    bot.catch((error, ctx) => log.error(`update ${ctx.update.update_id}:`, error));

    bot.use(async (ctx, next) => {
      const { from, chat } = ctx;
      if (!from || from.is_bot || chat?.type !== "private") return;
      const name = [from.first_name, from.last_name].filter(Boolean).join(" ").trim() || String(from.id);
      const user = this.store.touchUser(from.id, name, from.username ?? null);
      if (this.isAdmin(from.id) || user.status === "allowed") return next();
      await this.greetStranger(ctx, user);
    });

    this.addAdminHandlers();
    this.addFileHandlers();
    this.addSettingsHandlers();

    const help = (ctx: Ctx) => this.show(ctx, this.views.help(this.isAdmin(ctx.from!.id)));
    bot.start(help);
    bot.help(help);

    bot.on("callback_query", (ctx) => ctx.answerCbQuery("این دکمه دیگر کار نمی‌کند"));
    bot.on("message", async (ctx) => {
      const file = incomingFile(ctx.message);
      if (file) return this.accept(ctx, file);
      const asking = this.asking.get(ctx.from.id);
      if (asking && "text" in ctx.message) return this.readDuration(ctx, asking, ctx.message.text);
      await ctx.reply("یک فایل بفرست تا لینک دانلودش را بسازم. راهنما: /help");
    });
  }

  private async greetStranger(ctx: Ctx, user: User): Promise<void> {
    if (ctx.callbackQuery && "data" in ctx.callbackQuery && ctx.callbackQuery.data === "ask" && user.status === "pending") {
      const last = this.lastRequest.get(user.id) ?? 0;
      if (Date.now() - last > 12 * 3600_000) {
        this.lastRequest.set(user.id, Date.now());
        const { text, keyboard } = this.views.accessRequest(user);
        for (const admin of this.config.adminIds) {
          await send(() => ctx.telegram.sendMessage(admin, text, { ...HTML, ...keyboard })).catch((e) =>
            log.error("access request:", e),
          );
        }
      }
      await ctx.answerCbQuery();
      await ctx.editMessageText("درخواستت برای ادمین فرستاده شد. وقتی اجازه بدهد، همین‌جا خبر می‌دهم.").catch(() => {});
      return;
    }
    if (ctx.callbackQuery) {
      await ctx.answerCbQuery("اجازهٔ استفاده نداری");
      return;
    }
    if (user.status === "blocked") {
      await ctx.reply("اجازهٔ استفاده از این ربات را نداری.");
      return;
    }
    await ctx.reply("این ربات خصوصی است و فقط با اجازهٔ ادمین کار می‌کند.", {
      reply_markup: { inline_keyboard: [[{ text: "درخواست دسترسی", callback_data: "ask" }]] },
    });
  }

  // ───── receiving files ─────

  private async accept(ctx: Ctx, incoming: Omit<NewFile, "owner_id" | "chat_id" | "message_id">): Promise<void> {
    const reply = (text: string) =>
      send(() => ctx.reply(text, { ...HTML, reply_parameters: { message_id: ctx.message!.message_id } }));
    if (incoming.size > this.config.maxFileBytes) {
      await reply(`این فایل ${formatSize(incoming.size)} است و حداکثر ${formatSize(this.config.maxFileBytes)} قبول می‌کنم.`);
      return;
    }
    const quota = this.receiver.quotaOf(ctx.from!.id);
    if (quota && incoming.size > quota) {
      await reply(`این فایل ${formatSize(incoming.size)} است و از کل فضای تو (${formatSize(quota)}) بزرگ‌تر است. برای فضای بیشتر به ادمین بگو.`);
      return;
    }
    const file = this.store.addFile({
      ...incoming,
      owner_id: ctx.from!.id,
      chat_id: ctx.chat!.id,
      message_id: ctx.message!.message_id,
    });
    if (!file) return; // the same message, delivered twice
    const user = this.store.user(file.owner_id)!;
    this.store.updateFile(file.id, { after_dl_secs: user.def_after_dl_secs, notify: user.def_notify });

    const view = await this.tryReserve(file);
    try {
      const sent = await send(() =>
        ctx.reply(view.text, { ...HTML, ...view.keyboard, reply_parameters: { message_id: file.message_id } }),
      );
      this.store.updateFile(file.id, { status_message_id: sent.message_id });
    } finally {
      this.receiver.kick();
    }
  }

  /** Reserves room and returns what to tell the user. The caller starts the queue once that is on screen. */
  private async tryReserve(file: FileRow): Promise<View> {
    const problem = await this.receiver.reserve(file.id);
    if (!problem) return this.views.receiving(file);
    if (problem.reason === "disk") {
      void this.alertAdmins("disk", "⚠️ دیسک سرور پر شده و فایل جدید جا نمی‌شود. بزرگ‌ترین فایل‌ها: /stats");
    }
    return this.views.noRoom(file, problem);
  }

  private async retry(ctx: Ctx, file: FileRow): Promise<void> {
    const view = await this.tryReserve(file);
    try {
      await this.show(ctx, view);
      this.store.updateFile(file.id, { status_message_id: ctx.callbackQuery!.message!.message_id });
    } finally {
      this.receiver.kick();
    }
  }

  // ───── one file ─────

  private addFileHandlers(): void {
    const bot = this.telegraf;

    /** Runs `then` with the file if it exists and belongs to the person pressing the button. */
    const own =
      (statuses: FileRow["status"][], then: (ctx: Ctx, file: FileRow, args: string[]) => Promise<unknown>) =>
      async (ctx: Ctx & { match: RegExpExecArray }) => {
        const file = this.store.file(Number(ctx.match[1]));
        if (!file || file.owner_id !== ctx.from!.id || !statuses.includes(file.status)) {
          await ctx.answerCbQuery(GONE);
          return;
        }
        await then(ctx, file, ctx.match.slice(2));
        await ctx.answerCbQuery().catch(() => {});
      };
    const refreshed = (file: FileRow) => this.store.file(file.id)!;

    bot.command("files", (ctx) => this.show(ctx, this.views.files(ctx.from.id, "new", 0)));
    bot.action(/^l:(new|big):(\d+)$/, async (ctx) => {
      await this.show(ctx, this.views.files(ctx.from.id, ctx.match[1] as "new" | "big", Number(ctx.match[2])));
      await ctx.answerCbQuery();
    });

    bot.action(/^f:(\d+)$/, own(["ready"], (ctx, file) => {
      this.asking.delete(ctx.from!.id);
      return this.show(ctx, this.views.file(file));
    }));

    bot.action(/^fe:(\d+)$/, own(["ready"], (ctx, file) => this.show(ctx, this.views.fileExpiry(file))));
    bot.action(/^fe:(\d+):c$/, own(["ready"], async (ctx, file) => {
      this.asking.set(ctx.from!.id, { for: "file", id: file.id });
      await this.askDuration(ctx);
    }));
    bot.action(/^fe:(\d+):(\d+)$/, own(["ready"], (ctx, file, [secs]) => {
      this.store.updateFile(file.id, { expires_at: Number(secs) ? now() + Number(secs) : null });
      return this.show(ctx, this.views.file(refreshed(file)));
    }));

    bot.action(/^fa:(\d+)$/, own(["ready"], (ctx, file) => this.show(ctx, this.views.fileAfterDownload(file))));
    bot.action(/^fa:(\d+):(n|\d+)$/, own(["ready"], (ctx, file, [value]) => {
      this.store.updateFile(file.id, { after_dl_secs: value === "n" ? null : Number(value) });
      return this.show(ctx, this.views.file(refreshed(file)));
    }));

    bot.action(/^fn:(\d+)$/, own(["ready"], (ctx, file) => {
      this.store.updateFile(file.id, { notify: file.notify ? 0 : 1 });
      return this.show(ctx, this.views.file(refreshed(file)));
    }));

    bot.action(/^fd:(\d+)$/, own(["ready"], (ctx, file) =>
      this.show(ctx, this.views.confirmDelete(file, `fdy:${file.id}`, `f:${file.id}`)),
    ));
    bot.action(/^fdy:(\d+)$/, own(["ready"], async (ctx, file) => {
      await this.erase(file);
      await this.show(ctx, { text: `🗑 <code>${escapeHtml(file.name)}</code> حذف شد.` });
    }));

    bot.action(/^fx:(\d+)$/, own(["queued", "waiting"], async (ctx, file) => {
      this.store.removeFile(file.id);
      await this.show(ctx, { text: `دریافت <code>${escapeHtml(file.name)}</code> لغو شد.` });
    }));
    bot.action(/^fr:(\d+)$/, own(["waiting"], (ctx, file) => this.retry(ctx, file)));

    // The "biggest files" list, shown in /space, when a new file has no room, and in the admin's /stats.
    bot.command("space", (ctx) => this.show(ctx, this.views.space(ctx.from.id)));
    const big =
      (then: (ctx: Ctx, context: string, file: FileRow) => Promise<unknown>) =>
      async (ctx: Ctx & { match: RegExpExecArray }) => {
        const context = ctx.match[1]!;
        const file = this.store.file(Number(ctx.match[2]));
        const allowed = context === "a" ? this.isAdmin(ctx.from!.id) : file?.owner_id === ctx.from!.id;
        if (!file || !allowed || file.status !== "ready") {
          await ctx.answerCbQuery(GONE);
          return;
        }
        await then(ctx, context, file);
        await ctx.answerCbQuery().catch(() => {});
      };
    bot.action(/^bd:(a|\d+):(\d+)$/, big((ctx, context, file) =>
      this.show(ctx, this.views.confirmDelete(file, `by:${context}:${file.id}`, `b:${context}`)),
    ));
    bot.action(/^by:(a|\d+):(\d+)$/, big(async (ctx, context, file) => {
      await this.erase(file);
      await this.showBig(ctx, context);
    }));
    bot.action(/^b:(a|\d+)$/, async (ctx) => {
      await this.showBig(ctx, ctx.match[1]!);
      await ctx.answerCbQuery().catch(() => {});
    });
  }

  private async showBig(ctx: Ctx, context: string): Promise<void> {
    if (context === "a") {
      if (this.isAdmin(ctx.from!.id)) await this.show(ctx, this.views.stats(await this.storage.freeBytes()));
      return;
    }
    const waiting = this.store.file(Number(context));
    if (waiting?.owner_id === ctx.from!.id && waiting.status === "waiting") return this.retry(ctx, waiting);
    await this.show(ctx, this.views.space(ctx.from!.id));
  }

  // ───── defaults and custom times ─────

  private addSettingsHandlers(): void {
    const bot = this.telegraf;
    const me = (ctx: Ctx) => this.store.user(ctx.from!.id)!;
    const act = (pattern: RegExp, then: (ctx: Ctx, value: string) => View | Promise<View | null>) =>
      bot.action(pattern, async (ctx) => {
        const view = await then(ctx, ctx.match[1] ?? "");
        if (view) await this.show(ctx, view);
        await ctx.answerCbQuery().catch(() => {});
      });

    bot.command("settings", (ctx) => this.show(ctx, this.views.settings(me(ctx))));
    act(/^s$/, (ctx) => {
      this.asking.delete(ctx.from!.id);
      return this.views.settings(me(ctx));
    });
    act(/^se$/, (ctx) => this.views.settingsExpiry(me(ctx)));
    act(/^se:c$/, async (ctx) => {
      this.asking.set(ctx.from!.id, { for: "settings" });
      await this.askDuration(ctx);
      return null;
    });
    act(/^se:(\d+)$/, (ctx, secs) => {
      this.store.setDefaults(ctx.from!.id, { def_expiry_secs: Number(secs) || null });
      return this.views.settings(me(ctx));
    });
    act(/^sa$/, (ctx) => this.views.settingsAfterDownload(me(ctx)));
    act(/^sa:(n|\d+)$/, (ctx, value) => {
      this.store.setDefaults(ctx.from!.id, { def_after_dl_secs: value === "n" ? null : Number(value) });
      return this.views.settings(me(ctx));
    });
    act(/^sn$/, (ctx) => {
      this.store.setDefaults(ctx.from!.id, { def_notify: me(ctx).def_notify ? 0 : 1 });
      return this.views.settings(me(ctx));
    });
  }

  private async askDuration(ctx: Ctx): Promise<void> {
    await ctx.reply("مدت را بنویس، مثلا: «۱ ساعت»، «۹۰ دقیقه» یا «۲ روز و ۶ ساعت». عدد تنها یعنی ساعت.");
  }

  private async readDuration(ctx: Ctx, asking: Asking, text: string): Promise<void> {
    const secs = parseDuration(text);
    if (secs === null) {
      await ctx.reply("متوجه نشدم. مثلا بنویس «۳ ساعت» یا «۲ روز»؛ از ۱ دقیقه تا ۳۶۵ روز.");
      return;
    }
    this.asking.delete(ctx.from!.id);
    if (asking.for === "settings") {
      this.store.setDefaults(ctx.from!.id, { def_expiry_secs: secs });
      await this.show(ctx, this.views.settings(this.store.user(ctx.from!.id)!));
      return;
    }
    const file = this.store.file(asking.id);
    if (file?.owner_id !== ctx.from!.id || file.status !== "ready") {
      await ctx.reply(`${GONE}.`);
      return;
    }
    this.store.updateFile(file.id, { expires_at: now() + secs });
    await this.show(ctx, this.views.file(this.store.file(file.id)!));
  }

  // ───── admin ─────

  private addAdminHandlers(): void {
    const bot = this.telegraf;

    const command = (name: string, then: (ctx: Ctx, args: string[]) => Promise<unknown>) =>
      bot.command(name, async (ctx, next) => {
        if (!this.isAdmin(ctx.from.id)) return next();
        await then(ctx, toLatinDigits(ctx.message.text).trim().split(/\s+/).slice(1));
      });
    const action = (pattern: RegExp, then: (ctx: Ctx, id: number, value: string) => Promise<unknown>) =>
      bot.action(pattern, async (ctx, next) => {
        if (!this.isAdmin(ctx.from.id)) return next();
        await then(ctx, Number(ctx.match[1]), ctx.match[2] ?? "");
        await ctx.answerCbQuery().catch(() => {});
      });
    const parseId = (text?: string) => (/^\d{1,15}$/.test(text ?? "") ? Number(text) : null);
    const parseQuota = (text?: string) => {
      const gb = Number(text);
      return text !== undefined && Number.isFinite(gb) && gb >= 0 ? Math.round(gb * GB) : null;
    };
    const card = (ctx: Ctx, id: number) => {
      const user = this.store.user(id);
      return user ? this.show(ctx, this.views.user(user)) : this.show(ctx, this.views.users(0));
    };

    command("users", (ctx) => this.show(ctx, this.views.users(0)));
    command("stats", async (ctx) => this.show(ctx, this.views.stats(await this.storage.freeBytes())));
    command("allow", async (ctx, [idText, quotaText]) => {
      const id = parseId(idText);
      const quota = parseQuota(quotaText);
      if (!id || (quotaText && quota === null)) return ctx.reply("مثال: /allow 123456789 10");
      await this.allow(id);
      if (quota !== null) this.store.setQuota(id, quota);
      return card(ctx, id);
    });
    command("block", async (ctx, [idText]) => {
      const id = parseId(idText);
      if (!id || this.isAdmin(id)) return ctx.reply("مثال: /block 123456789");
      this.store.setStatus(id, "blocked");
      return card(ctx, id);
    });
    command("quota", async (ctx, [idText, quotaText]) => {
      const id = parseId(idText);
      const quota = parseQuota(quotaText);
      if (!id || quota === null) return ctx.reply("مثال: /quota 123456789 20 (گیگابایت؛ 0 یعنی نامحدود)");
      if (!this.store.user(id)) return ctx.reply("این کاربر را نمی‌شناسم. اول با /allow اجازه بده.");
      this.store.setQuota(id, quota);
      return card(ctx, id);
    });

    action(/^u:(\d+)$/, (ctx, page) => this.show(ctx, this.views.users(page)));
    action(/^uc:(\d+)$/, card);
    action(/^ua:(\d+)$/, async (ctx, id) => {
      await this.allow(id);
      await card(ctx, id);
    });
    action(/^ub:(\d+)$/, async (ctx, id) => {
      if (!this.isAdmin(id)) this.store.setStatus(id, "blocked");
      await card(ctx, id);
    });
    action(/^uq:(\d+):(\d+)$/, (ctx, id, gb) => {
      this.store.setQuota(id, Number(gb) * GB);
      return card(ctx, id);
    });
    action(/^ux:(\d+)$/, async (ctx, id) => {
      const user = this.store.user(id);
      if (user) await this.show(ctx, this.views.confirmWipe(user));
    });
    action(/^uy:(\d+)$/, async (ctx, id) => {
      for (const file of this.store.allOf(id)) await this.erase(file);
      await card(ctx, id);
    });
  }

  private async allow(id: number): Promise<void> {
    const before = this.store.user(id)?.status;
    this.store.setStatus(id, "allowed");
    if (before === "allowed") return;
    // Fails when that person has never opened the bot.
    await this.telegraf.telegram
      .sendMessage(id, "✅ ادمین اجازه داد. فایلت را بفرست تا لینک دانلود بگیری. راهنما: /help")
      .catch(() => {});
  }
}
