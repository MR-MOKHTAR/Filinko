import { Markup } from "telegraf";
import type { InlineKeyboardButton, InlineKeyboardMarkup } from "telegraf/types";
import { GB, type Config } from "./config.ts";
import { now, type FileRow, type Store, type User } from "./db.ts";
import type { NoRoom, Receiver } from "./receiver.ts";
import { escapeHtml, formatDuration, formatSize } from "./text.ts";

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
const AFTER_CHOICES = [0, 3600, 86400];

const expiryText = (at: number | null) =>
  at === null ? "بدون محدودیت" : `${formatDuration(Math.max(0, at - now()))} دیگر`;
const afterText = (secs: number | null) =>
  secs === null ? "خاموش" : secs === 0 ? "بلافاصله بعد از دانلود" : `${formatDuration(secs)} بعد از دانلود`;
const mark = (on: boolean, text: string) => (on ? `✅ ${text}` : text);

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
    return view([
      "فایل را همین‌جا بفرست تا لینک دانلود مستقیم بگیری.",
      "",
      `حداکثر حجم هر فایل ${formatSize(this.config.maxFileBytes)} است و لینک‌ها به‌صورت پیش‌فرض محدودیت زمانی ندارند.`,
      "",
      "/files فایل‌های من",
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
        "",
        `⏱ حذف خودکار: ${expiryText(file.expires_at)}`,
        file.after_dl_secs !== null && `📥 حذف بعد از دانلود: ${afterText(file.after_dl_secs)}`,
        file.downloads > 0 && `دانلود کامل: ${file.downloads} بار`,
      ],
      [
        [button("⏱ زمان حذف", `fe:${file.id}`), button("📥 حذف بعد از دانلود", `fa:${file.id}`)],
        [button(`🔔 خبر دانلود: ${file.notify ? "روشن" : "خاموش"}`, `fn:${file.id}`), button("🗑 حذف", `fd:${file.id}`)],
      ],
    );
  }

  fileExpiry(file: FileRow): View {
    return view(
      [`⏱ ${code(file.name)}`, "", `الان: ${expiryText(file.expires_at)}`, "از همین لحظه، چه مدت بعد حذف شود؟"],
      [
        ...chunk(EXPIRY_CHOICES.map((secs) => button(formatDuration(secs), `fe:${file.id}:${secs}`)), 3),
        [button("زمان دلخواه", `fe:${file.id}:c`), button("بدون محدودیت", `fe:${file.id}:0`)],
        [button("« بازگشت", `f:${file.id}`)],
      ],
    );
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
        [sort === "big" ? button("مرتب بر اساس تاریخ", "l:new:0") : button("مرتب بر اساس حجم", "l:big:0")],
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

  space(userId: number): View {
    const rows = this.bigRows(userId, "0");
    return view(
      [`💾 ${this.usageLine(userId)}`, rows.length > 0 && "\nبزرگ‌ترین فایل‌ها؛ برای حذف، روی هر کدام بزن:"],
      rows,
    );
  }

  noRoom(file: FileRow, problem: NoRoom): View {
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
      [...rows, [button("🔄 تلاش دوباره", `fr:${file.id}`), button("لغو", `fx:${file.id}`)]],
    );
  }

  // ───── defaults ─────

  settings(user: User): View {
    return view(
      [
        "⚙️ تنظیم پیش‌فرض فایل‌های جدید",
        "",
        `⏱ حذف خودکار: ${user.def_expiry_secs === null ? "بدون محدودیت" : `${formatDuration(user.def_expiry_secs)} بعد`}`,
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
    const current = user.def_expiry_secs;
    return view(
      ["⏱ فایل‌های جدید چه مدت بعد حذف شوند؟"],
      [
        ...chunk(EXPIRY_CHOICES.map((secs) => button(mark(current === secs, formatDuration(secs)), `se:${secs}`)), 3),
        [button("زمان دلخواه", "se:c"), button(mark(current === null, "بدون محدودیت"), "se:0")],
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
        `فایل‌های ربات: ${formatSize(bytes)} (${count} فایل)`,
        count > 0 && "\nبزرگ‌ترین فایل‌های همهٔ کاربران؛ برای حذف، روی هر کدام بزن:",
      ],
      this.bigRows(null, "a"),
    );
  }
}
