import { Markup } from "telegraf";
import type { InlineKeyboardButton, InlineKeyboardMarkup } from "telegraf/types";
import { GB, type Config } from "./config.ts";
import { now, type FileRow, type Store, type User } from "./db.ts";
import type { NoRoom, Receiver } from "./receiver.ts";
import { canPlay } from "./server.ts";
import { escapeHtml, foldText, formatDuration, formatSize } from "./text.ts";

export interface View {
  text: string;
  keyboard?: Markup.Markup<InlineKeyboardMarkup>;
}

type Row = InlineKeyboardButton[];
const button = (text: string, data: string) => Markup.button.callback(text, data);
const view = (lines: (string | false)[], rows: Row[] = []): View => ({
  text: lines.filter((line) => line !== false).join("\n"),
  keyboard: Markup.inlineKeyboard(rows),
});
const code = (text: string) => `<code>${escapeHtml(text)}</code>`;
const short = (name: string, max = 28) => (name.length > max ? `${name.slice(0, max - 1).toWellFormed()}…` : name);

const PAGE = 8;
const BIG = 6;

/** Who is looking at the "big files" list: a waiting file's id, "0" for plain /space, "a" for the admin. */
export type BigContext = string;

const EXPIRY_CHOICES = [3600, 6 * 3600, 86400, 2 * 86400, 7 * 86400, 30 * 86400];
/** What one press on "keep" in the deletion warning gives. */
export const KEEP_SECS = 7 * 86400;
const AFTER_CHOICES = [0, 3600, 86400];
const DOWNLOAD_CHOICES = [1, 3, 5, 10, 20, 50];

const expiryText = (at: number | null) =>
  at === null ? "بدون محدودیت" : `${formatDuration(Math.max(0, at - now()))} دیگر`;
const afterText = (secs: number | null) =>
  secs === null ? "خاموش" : secs === 0 ? "بلافاصله بعد از دانلود" : `${formatDuration(secs)} بعد از دانلود`;
const mark = (on: boolean, text: string) => (on ? `✅ ${text}` : text);

/** How full the bot's own share of the disk is: what it holds, against that plus what it may still take. */
export function fillPercent(usedBytes: number, freeBytes: number, minFreeBytes: number): number {
  const total = usedBytes + Math.max(0, freeBytes - minFreeBytes);
  return total > 0 ? Math.round((usedBytes / total) * 100) : 0;
}

function chunk<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}

export class Views {
  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly receiver: Receiver,
  ) {}

  help(isAdmin: boolean): View {
    const expiry = this.config.defaultExpirySecs;
    const max = isAdmin ? 0 : this.config.maxExpirySecs;
    return view([
      "فایل را همین‌جا بفرست تا لینک دانلود مستقیم بگیری.",
      "",
      `حداکثر حجم هر فایل ${formatSize(this.config.maxFileBytes)} است.`,
      expiry
        ? `فایل‌ها بعد از ${formatDuration(expiry)} خودکار حذف می‌شوند و یک روز قبلش خبر می‌دهم تا اگر خواستی تمدید کنی.`
        : !max && "لینک‌ها به‌صورت پیش‌فرض محدودیت زمانی ندارند.",
      max > 0 && `هر فایل حداکثر ${formatDuration(max)} می‌ماند؛ تا قبل از حذف می‌شود دوباره تمدیدش کرد.`,
      "از دکمه‌های زیر هر فایل می‌شود برایش رمز یا سقف دانلود گذاشت، یا لینکش را عوض کرد.",
      "",
      "/files فایل‌های من (برای جستجو: /files بخشی از نام)",
      "/space فضای من و فایل‌های بزرگ",
      "/settings تنظیم پیش‌فرض فایل‌های جدید",
      isAdmin && "\n<b>مدیریت</b>\n/users کاربران و سهمیه‌ها\n/stats وضعیت دیسک\n/allow آیدی [گیگابایت]\n/block آیدی\n/quota آیدی گیگابایت",
    ]);
  }

  // ───── one file ─────

  receiving(file: FileRow): View {
    return view(
      [`⏳ در حال دریافت ${code(file.name)} (${formatSize(file.size)})`, "", "وقتی آماده شد لینکش را می‌فرستم."],
      [[button("لغو", `fx:${file.id}`)]],
    );
  }

  failed(file: FileRow): View {
    return view(
      [`⚠️ دریافت ${code(file.name)} انجام نشد.`],
      [[button("🔄 تلاش دوباره", `fr:${file.id}`), button("لغو", `fx:${file.id}`)]],
    );
  }

  file(file: FileRow): View {
    return view(
      [
        `📄 ${code(file.name)}`,
        `حجم: ${formatSize(file.size)}`,
        "",
        `🔗 ${this.config.publicBaseUrl}/d/${file.token}`,
        canPlay(file) !== null && `▶️ پخش آنلاین: ${this.config.publicBaseUrl}/v/${file.token}`,
        file.password !== null && `🔒 رمز: <code>${file.password}</code>`,
        "",
        `⏱ حذف خودکار: ${expiryText(file.expires_at)}`,
        file.after_dl_secs !== null && `📥 حذف بعد از دانلود: ${afterText(file.after_dl_secs)}`,
        file.downloads_left !== null &&
          (file.downloads_left ? `🔢 سقف: ${file.downloads_left} دانلود دیگر` : "🔢 سقف دانلود پر شده و لینک بسته است"),
        file.downloads > 0 && `دانلود کامل: ${file.downloads} بار`,
      ],
      [
        [button("⏱ زمان حذف", `fe:${file.id}`), button("📥 حذف بعد از دانلود", `fa:${file.id}`)],
        [button(`🔒 رمز: ${file.password === null ? "خاموش" : "روشن"}`, `fp:${file.id}`), button("🔢 سقف دانلود", `fl:${file.id}`)],
        [button(`🔔 خبر دانلود: ${file.notify ? "روشن" : "خاموش"}`, `fn:${file.id}`), button("♻️ لینک جدید", `fk:${file.id}`)],
        [button("🗑 حذف", `fd:${file.id}`)],
      ],
    );
  }

  confirmNewLink(file: FileRow): View {
    return view(
      [`♻️ برای ${code(file.name)} لینک جدید ساخته شود؟`, "", "لینک قبلی همان لحظه از کار می‌افتد. خود فایل و تنظیم‌هایش می‌مانند."],
      [[button("بله، لینک جدید", `fky:${file.id}`), button("نه", `f:${file.id}`)]],
    );
  }

  fileDownloadLimit(file: FileRow): View {
    return view(
      [
        `🔢 ${code(file.name)}`,
        "",
        `الان: ${file.downloads_left === null ? "بدون سقف" : `${file.downloads_left} دانلود دیگر`}`,
        "از همین لحظه، بعد از چند دانلود کامل لینک بسته شود؟ خود فایل حذف نمی‌شود.",
      ],
      [
        ...chunk(DOWNLOAD_CHOICES.map((count) => button(String(count), `fl:${file.id}:${count}`)), 3),
        [button(mark(file.downloads_left === null, "بدون سقف"), `fl:${file.id}:n`)],
        [button("« بازگشت", `f:${file.id}`)],
      ],
    );
  }

  limitReached(file: FileRow): View {
    return view(
      [`🔢 سقف دانلود ${code(file.name)} پر شد و لینکش بسته شد.`, "", "اگر دیگر لازمش نداری حذفش کن تا فضا آزاد شود."],
      [[button("🗑 حذف", `fd:${file.id}`), button("🔢 تغییر سقف", `fl:${file.id}`)]],
    );
  }

  // ───── files sent together ─────

  receivingAlbum(files: FileRow[]): View {
    const bytes = files.reduce((sum, file) => sum + file.size, 0);
    return view(
      [`⏳ در حال دریافت ${files.length} فایل (${formatSize(bytes)})`, "", "وقتی همه آماده شدند لینک‌ها را یک‌جا می‌فرستم."],
      [[button("لغو همه", `ax:${files[0]!.album}`)]],
    );
  }

  /** Telegram puts at most 10 files in an album, so this always fits in one message. */
  album(files: FileRow[]): View {
    const bytes = files.reduce((sum, file) => sum + file.size, 0);
    return view(
      [
        `📦 ${files.length} فایل آماده شد (${formatSize(bytes)})`,
        ...files.map((file, i) => `\n${i + 1}. ${code(short(file.name, 80))}\n${this.config.publicBaseUrl}/d/${file.token}`),
        "",
        `⏱ حذف خودکار: ${expiryText(files[0]!.expires_at)}`,
        "برای تنظیم هر فایل، شماره‌اش را بزن:",
      ],
      chunk(files.map((file, i) => button(String(i + 1), `n:${file.id}`)), 5),
    );
  }

  fileExpiry(file: FileRow): View {
    return view(
      [`⏱ ${code(file.name)}`, "", `الان: ${expiryText(file.expires_at)}`, "از همین لحظه، چه مدت بعد حذف شود؟"],
      [
        ...chunk(this.expiryChoices(file.owner_id).map((secs) => button(formatDuration(secs), `fe:${file.id}:${secs}`)), 3),
        [
          button("زمان دلخواه", `fe:${file.id}:c`),
          ...(this.receiver.maxExpiryOf(file.owner_id) === null ? [button("بدون محدودیت", `fe:${file.id}:0`)] : []),
        ],
        [button("« بازگشت", `f:${file.id}`)],
      ],
    );
  }

  private expiryChoices(userId: number): number[] {
    const max = this.receiver.maxExpiryOf(userId);
    if (max === null) return EXPIRY_CHOICES;
    return [...EXPIRY_CHOICES.filter((secs) => secs < max), max];
  }

  fileAfterDownload(file: FileRow): View {
    return view(
      [`📥 ${code(file.name)}`, "", "بعد از اولین دانلود کامل، فایل حذف شود؟"],
      [...this.afterRows(file.after_dl_secs, `fa:${file.id}`), [button("« بازگشت", `f:${file.id}`)]],
    );
  }

  private afterRows(current: number | null, prefix: string): Row[] {
    return [
      ...AFTER_CHOICES.map((secs) => [button(mark(current === secs, afterText(secs)), `${prefix}:${secs}`)]),
      [button(mark(current === null, "حذف نشود"), `${prefix}:n`)],
    ];
  }

  confirmDelete(file: FileRow, yes: string, back: string): View {
    return view(
      [`🗑 ${code(file.name)} (${formatSize(file.size)}) حذف شود؟`, "", "لینکش هم از کار می‌افتد و برگشت ندارد."],
      [[button("بله، حذف کن", yes), button("نه", back)]],
    );
  }

  // ───── lists and space ─────

  files(ownerId: number, sort: "new" | "big", page: number): View {
    const total = this.store.readyCount(ownerId);
    if (!total) return view(["هنوز فایلی نداری. یکی بفرست."]);
    const pages = Math.ceil(total / PAGE);
    const at = Math.min(Math.max(0, page), pages - 1);
    const files = this.store.readyFiles(ownerId, sort, PAGE, at * PAGE);
    const nav: Row = [];
    if (at > 0) nav.push(button("« قبلی", `l:${sort}:${at - 1}`));
    if (at < pages - 1) nav.push(button("بعدی »", `l:${sort}:${at + 1}`));
    return view(
      [`📁 ${total} فایل، ${sort === "big" ? "بزرگ‌ترین‌ها اول" : "جدیدترین‌ها اول"}`, pages > 1 && `صفحهٔ ${at + 1} از ${pages}`],
      [
        ...files.map((file) => [button(`${short(file.name)} · ${formatSize(file.size)}`, `f:${file.id}`)]),
        ...(nav.length ? [nav] : []),
        [sort === "big" ? button("مرتب بر اساس تاریخ", "l:new:0") : button("مرتب بر اساس حجم", "l:big:0"), button("🔎 جستجو", "q")],
      ],
    );
  }

  /** Every word has to be somewhere in the name, in any order. */
  search(ownerId: number, query: string, page: number): View {
    const words = foldText(query).split(" ").filter(Boolean);
    const found = this.store.readyFiles(ownerId, "new", -1).filter((file) => {
      const name = foldText(file.name);
      return words.every((word) => name.includes(word));
    });
    const foot = [button("🔎 جستجوی دیگر", "q"), button("📁 همهٔ فایل‌ها", "l:new:0")];
    if (!found.length) return view([`🔎 فایلی با «${escapeHtml(short(query, 60))}» پیدا نشد.`], [foot]);
    const pages = Math.ceil(found.length / PAGE);
    const at = Math.min(Math.max(0, page), pages - 1);
    const nav: Row = [];
    if (at > 0) nav.push(button("« قبلی", `q:${at - 1}`));
    if (at < pages - 1) nav.push(button("بعدی »", `q:${at + 1}`));
    return view(
      [`🔎 ${found.length} فایل با «${escapeHtml(short(query, 60))}»`, pages > 1 && `صفحهٔ ${at + 1} از ${pages}`],
      [
        ...found
          .slice(at * PAGE, (at + 1) * PAGE)
          .map((file) => [button(`${short(file.name)} · ${formatSize(file.size)}`, `f:${file.id}`)]),
        ...(nav.length ? [nav] : []),
        foot,
      ],
    );
  }

  private usageLine(userId: number): string {
    const { bytes, count } = this.store.usage(userId);
    const quota = this.receiver.quotaOf(userId);
    return quota
      ? `${formatSize(bytes)} از ${formatSize(quota)} پر است (${count} فایل)`
      : `${formatSize(bytes)} استفاده شده (${count} فایل)، بدون سقف`;
  }

  private bigRows(ownerId: number | null, context: BigContext): Row[] {
    return this.store
      .readyFiles(ownerId, "big", BIG)
      .map((file) => [button(`🗑 ${short(file.name)} · ${formatSize(file.size)}`, `bd:${context}:${file.id}`)]);
  }

  private cleanRow(userId: number): Row[] {
    const files = this.store.downloadedFiles(userId);
    const bytes = files.reduce((sum, file) => sum + file.size, 0);
    return files.length ? [[button(`🧹 حذف ${files.length} فایل دانلودشده (${formatSize(bytes)})`, "c")]] : [];
  }

  /** The button carries what was shown, so that a file downloaded meanwhile isn't deleted unseen. */
  confirmClean(userId: number): View {
    const files = this.store.downloadedFiles(userId);
    if (!files.length) return this.space(userId);
    const bytes = files.reduce((sum, file) => sum + file.size, 0);
    return view(
      [
        `🧹 این ${files.length} فایل دست‌کم یک بار کامل دانلود شده‌اند (${formatSize(bytes)}). همه حذف شوند؟`,
        "",
        ...files.slice(0, 15).map((file) => `• ${code(short(file.name, 60))}، ${file.downloads} بار`),
        files.length > 15 && `و ${files.length - 15} فایل دیگر`,
        "",
        "لینک‌هایشان هم از کار می‌افتد و برگشت ندارد.",
      ],
      [[button("بله، همه را حذف کن", `cy:${files.length}:${bytes}`), button("نه", "b:0")]],
    );
  }

  space(userId: number): View {
    const rows = this.bigRows(userId, "0");
    return view(
      [`💾 ${this.usageLine(userId)}`, rows.length > 0 && "\nبزرگ‌ترین فایل‌ها؛ برای حذف، روی هر کدام بزن:"],
      [...rows, ...this.cleanRow(userId)],
    );
  }

  /** Sent when the disk fills up; deleting from it leads on to the plain /space list. */
  spaceRequest(userId: number, percent: number): View {
    return view(
      [
        `🧹 ${percent}٪ فضای سرور پر شده است.`,
        `💾 ${this.usageLine(userId)}`,
        "",
        "اگر فایلی را دیگر لازم نداری، لطفا حذفش کن تا برای فایل‌های جدید جا بماند:",
      ],
      [...this.bigRows(userId, "0"), ...this.cleanRow(userId), [button("📁 همهٔ فایل‌های من", "l:new:0")]],
    );
  }

  /** Files that go within a day. Each press keeps one, and the list shrinks. */
  expiring(userId: number): View {
    const files = this.store.warnedFiles(userId);
    if (!files.length) return view(["✅ فایل دیگری در نوبت حذف نیست."]);
    const shown = files.slice(0, PAGE);
    return view(
      [
        "⏳ این فایل‌ها به‌زودی خودکار حذف می‌شوند:",
        ...shown.map((file) => `• ${code(file.name)}، ${expiryText(file.expires_at)}`),
        files.length > shown.length && `و ${files.length - shown.length} فایل دیگر`,
        "",
        `هر کدام را هنوز لازم داری بزن تا ${formatDuration(this.receiver.limitExpiry(userId, KEEP_SECS)!)} دیگر بماند. برای بقیه کاری لازم نیست.`,
      ],
      shown.map((file) => [button(`🔁 ${short(file.name)} · ${formatSize(file.size)}`, `k:${file.id}`)]),
    );
  }

  noRoom(file: FileRow, problem: NoRoom): View {
    const retry = [button("🔄 تلاش دوباره", `fr:${file.id}`), button("لغو", `fx:${file.id}`)];
    if (problem.reason === "api-disk") {
      // Deleting stored files frees another disk, so none are offered.
      return view(
        [`📦 سرور الان برای دریافت ${code(file.name)} (${formatSize(file.size)}) جا ندارد.`, "", "به ادمین خبر دادم. کمی بعد دوباره تلاش کن."],
        [retry],
      );
    }
    const rows = this.bigRows(file.owner_id, String(file.id));
    const why =
      problem.reason === "quota"
        ? [`📦 برای ${code(file.name)} (${formatSize(file.size)}) جا نداری.`, "", this.usageLine(file.owner_id)]
        : [`📦 دیسک سرور برای ${code(file.name)} (${formatSize(file.size)}) جا ندارد.`, ""];
    const todo = rows.length
      ? `باید ${formatSize(problem.missingBytes)} خالی شود. این‌ها بزرگ‌ترین فایل‌هایت هستند؛ روی هر کدام بزن تا حذف شود. همین که جا باز شد، دریافت خودش شروع می‌شود.`
      : problem.reason === "disk"
        ? "به ادمین خبر دادم. بعد از باز شدن جا دوباره تلاش کن."
        : `باید ${formatSize(problem.missingBytes)} خالی شود. کمی صبر کن تا فایل‌های در حال دریافت تمام شوند.`;
    return view(
      [...why, todo],
      [...rows, retry],
    );
  }

  // ───── defaults ─────

  settings(user: User): View {
    const expiry = this.receiver.expiryOf(user.id);
    return view(
      [
        "⚙️ تنظیم پیش‌فرض فایل‌های جدید",
        "",
        `⏱ حذف خودکار: ${expiry === null ? "بدون محدودیت" : `${formatDuration(expiry)} بعد`}`,
        `📥 حذف بعد از دانلود: ${afterText(user.def_after_dl_secs)}`,
        `🔔 خبر دانلود: ${user.def_notify ? "روشن" : "خاموش"}`,
        "",
        "فایل‌های قبلی تغییر نمی‌کنند. هر فایل را جدا هم می‌شود تنظیم کرد.",
      ],
      [
        [button("⏱ زمان حذف", "se"), button("📥 حذف بعد از دانلود", "sa")],
        [button(user.def_notify ? "🔕 خبر دانلود را خاموش کن" : "🔔 خبر دانلود را روشن کن", "sn")],
      ],
    );
  }

  settingsExpiry(user: User): View {
    const current = this.receiver.expiryOf(user.id);
    return view(
      ["⏱ فایل‌های جدید چه مدت بعد حذف شوند؟"],
      [
        ...chunk(this.expiryChoices(user.id).map((secs) => button(mark(current === secs, formatDuration(secs)), `se:${secs}`)), 3),
        [
          button("زمان دلخواه", "se:c"),
          ...(this.receiver.maxExpiryOf(user.id) === null ? [button(mark(current === null, "بدون محدودیت"), "se:0")] : []),
        ],
        [button("« بازگشت", "s")],
      ],
    );
  }

  settingsAfterDownload(user: User): View {
    return view(
      ["📥 فایل‌های جدید بعد از اولین دانلود کامل حذف شوند؟"],
      [...this.afterRows(user.def_after_dl_secs, "sa"), [button("« بازگشت", "s")]],
    );
  }

  // ───── admin ─────

  private static label(user: User): string {
    return user.username ? `${user.name} (@${user.username})` : user.name;
  }

  accessRequest(user: User): View {
    return view(
      [`👤 درخواست دسترسی: ${escapeHtml(Views.label(user))}`, `آیدی: <code>${user.id}</code>`],
      [[button("✅ اجازه بده", `ua:${user.id}`), button("⛔️ رد کن", `ub:${user.id}`)]],
    );
  }

  users(page: number): View {
    const total = this.store.userCount();
    const pages = Math.max(1, Math.ceil(total / PAGE));
    const at = Math.min(Math.max(0, page), pages - 1);
    const icon = { pending: "🕓", allowed: "✅", blocked: "⛔️" };
    const nav: Row = [];
    if (at > 0) nav.push(button("« قبلی", `u:${at - 1}`));
    if (at < pages - 1) nav.push(button("بعدی »", `u:${at + 1}`));
    return view(
      [`👥 ${total} کاربر`, "✅ مجاز   🕓 منتظر   ⛔️ مسدود"],
      [
        ...this.store
          .users(PAGE, at * PAGE)
          .map((user) => [
            button(
              `${icon[user.status]} ${short(user.name)} · ${formatSize(this.store.usage(user.id).bytes)}`,
              `uc:${user.id}`,
            ),
          ]),
        ...(nav.length ? [nav] : []),
      ],
    );
  }

  user(user: User): View {
    const isAdmin = this.config.adminIds.includes(user.id);
    const status = isAdmin ? "ادمین" : { pending: "منتظر اجازه", allowed: "مجاز", blocked: "مسدود" }[user.status];
    const quota = this.receiver.quotaOf(user.id);
    const choices = [5, 10, 20, 50, 0].map((gb) =>
      button(mark(quota === gb * GB, gb ? `${gb} GB` : "نامحدود"), `uq:${user.id}:${gb}`),
    );
    return view(
      [
        `👤 ${escapeHtml(Views.label(user))}`,
        `آیدی: <code>${user.id}</code>`,
        `وضعیت: ${status}`,
        `💾 ${this.usageLine(user.id)}`,
        "",
        `سهمیهٔ دلخواه: <code>/quota ${user.id} 15</code>`,
      ],
      [
        ...(isAdmin
          ? []
          : [[user.status === "allowed" ? button("⛔️ مسدود کن", `ub:${user.id}`) : button("✅ اجازه بده", `ua:${user.id}`)]]),
        choices,
        [button("🗑 حذف همهٔ فایل‌هایش", `ux:${user.id}`)],
        [button("« همهٔ کاربران", "u:0")],
      ],
    );
  }

  confirmWipe(user: User): View {
    const { bytes, count } = this.store.usage(user.id);
    return view(
      [`🗑 همهٔ فایل‌های ${escapeHtml(user.name)} حذف شود؟ (${count} فایل، ${formatSize(bytes)})`, "", "برگشت ندارد."],
      [[button("بله، حذف کن", `uy:${user.id}`), button("نه", `uc:${user.id}`)]],
    );
  }

  stats(freeBytes: number): View {
    const { bytes, count } = this.store.usage();
    return view(
      [
        `🖥 فضای خالی دیسک: ${formatSize(freeBytes)}`,
        `از این مقدار ${formatSize(this.config.minFreeDiskBytes)} همیشه خالی می‌ماند.`,
        `فایل‌های ربات: ${formatSize(bytes)} (${count} فایل)، ${fillPercent(bytes, freeBytes, this.config.minFreeDiskBytes)}٪ از سهم ربات`,
        count > 0 && "\nبزرگ‌ترین فایل‌های همهٔ کاربران؛ برای حذف، روی هر کدام بزن:",
      ],
      this.bigRows(null, "a"),
    );
  }
}
