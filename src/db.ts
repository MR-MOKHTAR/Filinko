import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes, randomInt } from "node:crypto";

export type UserStatus = "pending" | "allowed" | "blocked";

export interface User {
  id: number;
  name: string;
  username: string | null;
  status: UserStatus;
  /** null = default from .env, 0 = unlimited */
  quota_bytes: number | null;
  /** Defaults for this user's new files. For the expiry, null = default from .env, 0 = no limit. */
  def_expiry_secs: number | null;
  def_after_dl_secs: number | null;
  def_notify: 0 | 1;
  /** When this person was last asked to free some room. */
  space_asked_at: number;
}

/**
 * waiting: not taken yet (no space, or Telegram failed) and can be retried
 * queued:  being fetched from Telegram; its size is already reserved
 * ready:   on disk, link works
 */
export type FileStatus = "waiting" | "queued" | "ready";

/** Owners hear a day ahead that a file will go, unless they gave it less than two days themselves. */
const WARN_AHEAD_SECS = 86400;
const WARN_FROM_SECS = 2 * 86400;

export interface FileRow {
  id: number;
  token: string;
  owner_id: number;
  chat_id: number;
  message_id: number;
  status_message_id: number | null;
  file_id: string;
  unique_id: string;
  name: string;
  mime: string;
  size: number;
  status: FileStatus;
  created_at: number;
  expires_at: number | null;
  after_dl_secs: number | null;
  notify: 0 | 1;
  downloads: number;
  /** Warning before deletion. 0: none needed, 1: still to be sent, 2: sent */
  warn: 0 | 1 | 2;
  /** Digits asked for before a download; null = open to whoever has the link. */
  password: string | null;
  /** Goes into the address once the password was right, so download managers can use it. */
  pass_key: string | null;
  /** Whole downloads still allowed; null = no limit, 0 = the link is closed. */
  downloads_left: number | null;
  /** Telegram's id for files sent together. They get one message between them. */
  album: string | null;
  album_told: 0 | 1;
}

export type NewFile = Pick<
  FileRow,
  "owner_id" | "chat_id" | "message_id" | "file_id" | "unique_id" | "name" | "mime" | "size" | "album"
>;

export const now = (): number => Math.floor(Date.now() / 1000);

const secret = (): string => randomBytes(18).toString("base64url");

export class Store {
  readonly db: Database;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        username TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        quota_bytes INTEGER,
        def_expiry_secs INTEGER,
        def_after_dl_secs INTEGER,
        def_notify INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token TEXT NOT NULL UNIQUE,
        owner_id INTEGER NOT NULL,
        chat_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        status_message_id INTEGER,
        file_id TEXT NOT NULL,
        unique_id TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        after_dl_secs INTEGER,
        notify INTEGER NOT NULL DEFAULT 0,
        downloads INTEGER NOT NULL DEFAULT 0,
        UNIQUE (chat_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS files_owner ON files (owner_id, status);
      CREATE INDEX IF NOT EXISTS files_expiry ON files (expires_at) WHERE expires_at IS NOT NULL;
    `);
    this.addColumn("users", "space_asked_at", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("files", "warn", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("files", "password", "TEXT");
    this.addColumn("files", "pass_key", "TEXT");
    this.addColumn("files", "downloads_left", "INTEGER");
    this.addColumn("files", "album", "TEXT");
    this.addColumn("files", "album_told", "INTEGER NOT NULL DEFAULT 0");
    this.db.exec("CREATE INDEX IF NOT EXISTS files_album ON files (chat_id, album) WHERE album IS NOT NULL");
  }

  /** For databases made by an older version. */
  private addColumn(table: string, name: string, definition: string): void {
    const columns = this.db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
    if (!columns.some((column) => column.name === name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }

  /** A complete, consistent copy, made while the bot keeps running. The path must not exist yet. */
  copyTo(path: string): void {
    this.db.query("VACUUM INTO ?").run(path);
  }

  // ───── users ─────

  user(id: number): User | null {
    return this.db.query<User, [number]>("SELECT * FROM users WHERE id = ?").get(id);
  }

  /** Records the person's current name; never changes an existing status. */
  touchUser(id: number, name: string, username: string | null): User {
    this.db
      .query(
        `INSERT INTO users (id, name, username) VALUES (?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, username = excluded.username`,
      )
      .run(id, name, username);
    return this.user(id)!;
  }

  setStatus(id: number, status: UserStatus): void {
    this.db
      .query(
        `INSERT INTO users (id, name, status) VALUES (?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET status = excluded.status`,
      )
      .run(id, String(id), status);
  }

  setQuota(id: number, bytes: number | null): void {
    this.db.query("UPDATE users SET quota_bytes = ? WHERE id = ?").run(bytes, id);
  }

  setDefaults(id: number, patch: Partial<Pick<User, "def_expiry_secs" | "def_after_dl_secs" | "def_notify">>): void {
    const user = { ...this.user(id)!, ...patch };
    this.db
      .query("UPDATE users SET def_expiry_secs = ?, def_after_dl_secs = ?, def_notify = ? WHERE id = ?")
      .run(user.def_expiry_secs, user.def_after_dl_secs, user.def_notify, id);
  }

  /** Allowed people holding at least `minBytes` who were not asked since `askedBefore`, biggest first. */
  spaceHolders(minBytes: number, askedBefore: number): User[] {
    return this.db
      .query<User, [number, number]>(
        `SELECT u.* FROM users u JOIN files f ON f.owner_id = u.id AND f.status = 'ready'
         WHERE u.status = 'allowed' AND u.space_asked_at <= ?
         GROUP BY u.id HAVING SUM(f.size) >= ? ORDER BY SUM(f.size) DESC`,
      )
      .all(askedBefore, minBytes);
  }

  markSpaceAsked(id: number): void {
    this.db.query("UPDATE users SET space_asked_at = ? WHERE id = ?").run(now(), id);
  }

  users(limit: number, offset: number): User[] {
    return this.db
      .query<User, [number, number]>(
        `SELECT * FROM users
         ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'allowed' THEN 1 ELSE 2 END, name, id
         LIMIT ? OFFSET ?`,
      )
      .all(limit, offset);
  }

  userCount(): number {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM users").get()!.n;
  }

  // ───── files ─────

  /** Returns null when this message was already recorded (Telegram can deliver an update twice). */
  addFile(file: NewFile): FileRow | null {
    return this.db
      .query<FileRow, (string | number | null)[]>(
        `INSERT INTO files (token, owner_id, chat_id, message_id, file_id, unique_id, name, mime, size, album, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?)
         ON CONFLICT (chat_id, message_id) DO NOTHING RETURNING *`,
      )
      .get(
        secret(),
        file.owner_id,
        file.chat_id,
        file.message_id,
        file.file_id,
        file.unique_id,
        file.name,
        file.mime,
        file.size,
        file.album,
        now(),
      );
  }

  file(id: number): FileRow | null {
    return this.db.query<FileRow, [number]>("SELECT * FROM files WHERE id = ?").get(id);
  }

  fileByToken(token: string): FileRow | null {
    return this.db.query<FileRow, [string]>("SELECT * FROM files WHERE token = ?").get(token);
  }

  readyTwin(uniqueId: string): FileRow | null {
    return this.db
      .query<FileRow, [string]>("SELECT * FROM files WHERE unique_id = ? AND status = 'ready' LIMIT 1")
      .get(uniqueId);
  }

  updateFile(
    id: number,
    patch: Partial<
      Pick<FileRow, "status" | "status_message_id" | "size" | "expires_at" | "after_dl_secs" | "notify" | "downloads_left" | "album">
    >,
  ): void {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    this.db
      .query(`UPDATE files SET ${keys.map((key) => `${key} = ?`).join(", ")} WHERE id = ?`)
      .run(...keys.map((key) => patch[key] ?? null), id);
  }

  /** The old address stops working; everything else stays as it was. */
  renewLink(id: number): void {
    this.db.query("UPDATE files SET token = ? WHERE id = ?").run(secret(), id);
  }

  /** Turning it on always makes new digits, and with them old unlocked addresses stop working. */
  setPassword(id: number, on: boolean): void {
    const digits = on ? String(randomInt(1e8)).padStart(8, "0") : null;
    this.db.query("UPDATE files SET password = ?, pass_key = ? WHERE id = ?").run(digits, on ? secret() : null, id);
  }

  albumFiles(chatId: number, album: string): FileRow[] {
    return this.db
      .query<FileRow, [number, string]>("SELECT * FROM files WHERE chat_id = ? AND album = ? ORDER BY message_id")
      .all(chatId, album);
  }

  /** The files of an album that are ready and not yet announced; marks them as announced. */
  takeAlbum(chatId: number, album: string): FileRow[] {
    return this.db
      .query<FileRow, [number, string]>(
        "UPDATE files SET album_told = 1 WHERE chat_id = ? AND album = ? AND status = 'ready' AND album_told = 0 RETURNING *",
      )
      .all(chatId, album)
      .sort((a, b) => a.message_id - b.message_id);
  }

  /** Files that at least one person has completely downloaded. */
  downloadedFiles(ownerId: number): FileRow[] {
    return this.db
      .query<FileRow, [number]>(
        "SELECT * FROM files WHERE owner_id = ? AND status = 'ready' AND downloads > 0 ORDER BY size DESC, id DESC",
      )
      .all(ownerId);
  }

  /** Deletion this many seconds from now; null = never. */
  setExpiry(id: number, secs: number | null): void {
    this.db
      .query("UPDATE files SET expires_at = ?, warn = ? WHERE id = ?")
      .run(secs === null ? null : now() + secs, secs !== null && secs >= WARN_FROM_SECS ? 1 : 0, id);
  }

  /** Marks the warnings that are due as sent, and returns whom to tell. */
  takeWarnings(): number[] {
    const rows = this.db
      .query<{ owner_id: number }, [number]>(
        "UPDATE files SET warn = 2 WHERE status = 'ready' AND warn = 1 AND expires_at <= ? RETURNING owner_id",
      )
      .all(now() + WARN_AHEAD_SECS);
    return [...new Set(rows.map((row) => row.owner_id))];
  }

  /** Files whose owner was warned and has not decided yet. */
  warnedFiles(ownerId: number): FileRow[] {
    return this.db
      .query<FileRow, [number]>("SELECT * FROM files WHERE owner_id = ? AND status = 'ready' AND warn = 2 ORDER BY expires_at, id")
      .all(ownerId);
  }

  /** The highest id ever given out, also when that file is long gone. */
  lastFileId(): number {
    return this.db.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name = 'files'").get()?.seq ?? 0;
  }

  /** Counts a finished download and, if asked for, brings the deletion time forward. */
  recordDownload(id: number, graceSecs: number): FileRow | null {
    return this.db
      .query<FileRow, [number, number, number]>(
        `UPDATE files SET downloads = downloads + 1,
           downloads_left = MAX(downloads_left - 1, 0),
           warn = CASE WHEN after_dl_secs IS NULL THEN warn ELSE 0 END,
           expires_at = CASE WHEN after_dl_secs IS NULL THEN expires_at
             ELSE MIN(COALESCE(expires_at, 9e15), ? + MAX(after_dl_secs, ?)) END
         WHERE id = ? RETURNING *`,
      )
      .get(now(), graceSecs, id);
  }

  removeFile(id: number): void {
    this.db.query("DELETE FROM files WHERE id = ?").run(id);
  }

  /** Bytes held by one user, or by everyone. Files still being fetched count too. */
  usage(ownerId?: number): { bytes: number; count: number } {
    const where = ownerId === undefined ? "" : "AND owner_id = ?";
    return this.db
      .query<{ bytes: number; count: number }, number[]>(
        `SELECT COALESCE(SUM(size), 0) bytes, COUNT(*) count FROM files WHERE status IN ('queued', 'ready') ${where}`,
      )
      .get(...(ownerId === undefined ? [] : [ownerId]))!;
  }

  queuedBytes(): number {
    return this.db
      .query<{ n: number }, []>("SELECT COALESCE(SUM(size), 0) n FROM files WHERE status = 'queued'")
      .get()!.n;
  }

  queued(): FileRow[] {
    return this.db.query<FileRow, []>("SELECT * FROM files WHERE status = 'queued' ORDER BY id").all();
  }

  readyFiles(ownerId: number | null, sort: "new" | "big", limit: number, offset = 0): FileRow[] {
    return this.db
      .query<FileRow, [number | null, number, number]>(
        `SELECT * FROM files WHERE status = 'ready' AND owner_id = COALESCE(?, owner_id)
         ORDER BY ${sort === "big" ? "size DESC, id DESC" : "id DESC"} LIMIT ? OFFSET ?`,
      )
      .all(ownerId, limit, offset);
  }

  readyCount(ownerId: number): number {
    return this.db
      .query<{ n: number }, [number]>("SELECT COUNT(*) n FROM files WHERE status = 'ready' AND owner_id = ?")
      .get(ownerId)!.n;
  }

  allOf(ownerId: number): FileRow[] {
    return this.db.query<FileRow, [number]>("SELECT * FROM files WHERE owner_id = ?").all(ownerId);
  }

  expired(): FileRow[] {
    return this.db
      .query<FileRow, [number]>("SELECT * FROM files WHERE status = 'ready' AND expires_at <= ? ORDER BY expires_at")
      .all(now());
  }

  dropStaleWaiting(olderThanSecs: number): void {
    this.db.query("DELETE FROM files WHERE status = 'waiting' AND created_at < ?").run(now() - olderThanSecs);
  }
}
