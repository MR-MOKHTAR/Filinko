import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { addRange, DownloadTracker, parseRange } from "../src/ranges.ts";
import { contentDisposition } from "../src/server.ts";
import { checkApiDirs } from "../src/storage.ts";
import { cleanFileName, foldText, formatDuration, formatSize, parseDuration, playableType } from "../src/text.ts";

test("parseRange", () => {
  expect(parseRange(null, 100)).toBeNull();
  expect(parseRange("bytes=0-", 100)).toEqual({ start: 0, end: 100 });
  expect(parseRange("bytes=10-19", 100)).toEqual({ start: 10, end: 20 });
  expect(parseRange("bytes=90-500", 100)).toEqual({ start: 90, end: 100 });
  expect(parseRange("bytes=-5", 100)).toEqual({ start: 95, end: 100 });
  expect(parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 100 });
  expect(parseRange("bytes=100-", 100)).toBe("invalid");
  expect(parseRange("bytes=-0", 100)).toBe("invalid");
  for (const ignored of ["bytes=20-10", "bytes=0-1,5-6", "items=0-1", "bytes=-", "bytes=a-b"]) {
    expect(parseRange(ignored, 100)).toBeNull();
  }
});

test("addRange joins neighbours and keeps gaps", () => {
  let ranges = addRange([], { start: 50, end: 60 });
  ranges = addRange(ranges, { start: 0, end: 10 });
  expect(ranges).toEqual([{ start: 0, end: 10 }, { start: 50, end: 60 }]);
  expect(addRange(ranges, { start: 10, end: 50 })).toEqual([{ start: 0, end: 60 }]);
  expect(addRange(ranges, { start: 5, end: 5 })).toBe(ranges);
});

describe("DownloadTracker", () => {
  test("parallel pieces from one client complete a file once", () => {
    const tracker = new DownloadTracker();
    expect(tracker.add("a", { start: 50, end: 100 }, 100)).toBe(false);
    expect(tracker.add("b", { start: 0, end: 50 }, 100)).toBe(false); // someone else
    expect(tracker.add("a", { start: 0, end: 49 }, 100)).toBe(false); // one byte short
    expect(tracker.add("a", { start: 40, end: 50 }, 100)).toBe(true);
    expect(tracker.add("a", { start: 0, end: 10 }, 100)).toBe(false); // starts over
  });
  test("forgets the oldest clients when there are too many", () => {
    const tracker = new DownloadTracker(1e9, 2);
    for (const key of ["a", "b", "c"]) tracker.add(key, { start: 0, end: 50 }, 100);
    expect(tracker.add("a", { start: 50, end: 100 }, 100)).toBe(false);
    expect(tracker.add("c", { start: 50, end: 100 }, 100)).toBe(true);
  });
});

test("parseDuration", () => {
  const cases: [string, number | null][] = [
    ["3", 10800], ["۳", 10800], ["1.5", 5400], ["3h", 10800], ["90 دقیقه", 5400], ["۹۰دقیقه", 5400],
    ["2 روز و 6 ساعت", 194400], ["۲ روز و ۶ ساعت", 194400], ["1 هفته", 604800], ["٢ ساعت", 7200],
    ["1d 2h", 93600], ["0", null], ["10 ثانیه", null], ["سلام", null], ["", null], ["400 روز", null], ["3h لطفا", null], ["-3", null],
  ];
  for (const [text, secs] of cases) expect([text, parseDuration(text)]).toEqual([text, secs]);
});

test("foldText", () => {
  expect(foldText("كتابِ_علي\u200cرضا.PDF ۱۲")).toBe("کتاب علی رضا pdf 12");
});

test("playableType", () => {
  const cases: [string, string, string | null][] = [
    ["a.mp4", "video/mp4", "video/mp4"], ["a.MP3", "application/octet-stream", "audio/mpeg"], ["a", "audio/x-m4a", "audio/mp4"],
    ["a.mkv", "video/x-matroska", null], ["a.html", "application/octet-stream", null], ["a.mp4", "text/html", null],
    ["a.svg", "image/svg+xml", null], ["constructor", "application/octet-stream", null],
  ];
  for (const [name, mime, type] of cases) expect([name, playableType(name, mime)]).toEqual([name, type]);
});

test("formatting", () => {
  expect(formatSize(2 * 1024 ** 3)).toBe("2 گیگابایت");
  expect(formatSize(1.5 * 1024 ** 2)).toBe("1.5 مگابایت");
  expect(formatDuration(194400)).toBe("2 روز و 6 ساعت");
});

test("cleanFileName", () => {
  expect(cleanFileName("../../etc/passwd", "x")).toBe("_.._etc_passwd");
  expect(cleanFileName("a\r\nb: c.txt", "x")).toBe("ab_ c.txt");
  expect(cleanFileName("عکس\u202egpj.exe", "x")).toBe("عکسgpj.exe");
  expect(cleanFileName(" .. ", "x")).toBe("x");
  expect(cleanFileName(undefined, "x")).toBe("x");
  const long = cleanFileName(`${"ب".repeat(300)}.pdf`, "x");
  expect(long.length).toBe(150);
  expect(long.endsWith(".pdf")).toBe(true);
});

test("contentDisposition can't be broken out of", () => {
  const header = contentDisposition(`a"b\\کتاب (1)'.pdf`);
  expect(header).toBe(
    `attachment; filename="a_b_____ (1)'.pdf"; filename*=UTF-8''a%22b%5C%DA%A9%D8%AA%D8%A7%D8%A8%20%281%29%27.pdf`,
  );
  expect(() => contentDisposition("bad\ud800.txt")).not.toThrow();
});

test("loadConfig names every missing or wrong setting", () => {
  expect(() => loadConfig({})).toThrow(/BOT_TOKEN[\s\S]*BOT_API_URL[\s\S]*PUBLIC_BASE_URL/);
  const good = { BOT_TOKEN: "1:a", BOT_API_URL: "http://127.0.0.1:8081/", ADMIN_IDS: "5, 6", PUBLIC_BASE_URL: "https://f.example.com/" };
  const config = loadConfig(good);
  expect(config.adminIds).toEqual([5, 6]);
  expect(config.publicBaseUrl).toBe("https://f.example.com");
  expect(() => loadConfig({ ...good, ADMIN_IDS: "@me" })).toThrow(/ADMIN_IDS/);
  expect(() => loadConfig({ ...good, DEFAULT_QUOTA_GB: "ten" })).toThrow(/DEFAULT_QUOTA_GB/);
  expect(() => loadConfig({ ...good, BOT_API_DIR_ON_HOST: "/x" })).toThrow(/BOT_API_DIR/);
});

// Root passes every permission check.
test.skipIf(process.getuid?.() === 0)("checkApiDirs asks for write access on the media folders only", async () => {
  const api = mkdtempSync(join(tmpdir(), "filinko-api-"));
  const own = join(api, "1:token");
  try {
    await expect(checkApiDirs(api, "1:token")).rejects.toThrow();
    for (const name of ["documents", "videos", "music", "voice", "video_notes", "animations"]) {
      mkdirSync(join(own, name), { recursive: true });
    }
    expect(await checkApiDirs(api, "1:token")).toEqual({ closed: [], missing: [] }); // can create the rest itself

    chmodSync(join(own, "videos"), 0o500);
    chmodSync(own, 0o500);
    chmodSync(api, 0o500);
    expect(await checkApiDirs(api, "1:token")).toEqual({ closed: ["videos"], missing: ["photos"] });
  } finally {
    for (const dir of [api, own]) chmodSync(dir, 0o700);
    chmodSync(join(own, "videos"), 0o700);
    rmSync(api, { recursive: true, force: true });
  }
});

test("a database from an older version is upgraded in place", () => {
  const dir = mkdtempSync(join(tmpdir(), "filinko-db-"));
  const path = join(dir, "bot.sqlite");
  try {
    const old = new Store(path);
    old.setStatus(7, "allowed");
    old.db.exec("ALTER TABLE users DROP COLUMN space_asked_at; ALTER TABLE files DROP COLUMN warn;");
    old.db.close();
    for (let i = 0; i < 2; i++) {
      const store = new Store(path);
      expect(store.user(7)).toMatchObject({ status: "allowed", space_asked_at: 0 });
      expect(store.takeWarnings()).toEqual([]);
      store.db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
