import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

export type UserStatus = "pending" | "allowed" | "blocked";

export interface User {
  id: number;
  name: string;
  username: string | null;
  status: UserStatus;
  /** null = default from .env, 0 = unlimited */
  quota_bytes: number | null;
  /** Defaults for this user's new files. null = no limit. */
  def_expiry_secs: number | null;
  def_after_dl_secs: number | null;
  def_notify: 0 | 1;
}

/**
 * waiting: not taken yet (no space, or Telegram failed) and can be retried
 * queued:  being fetched from Telegram; its size is already reserved
 * ready:   on disk, link works
 */
export type FileStatus = "waiting" | "queued" | "ready";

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
}

export type NewFile = Pick<
  FileRow,
  "owner_id" | "chat_id" | "message_id" | "file_id" | "unique_id" | "name" | "mime" | "size"
>;

export const now = (): number => Math.floor(Date.now() / 1000);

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
      .query<FileRow, (string | number)[]>(
        `INSERT INTO files (token, owner_id, chat_id, message_id, file_id, unique_id, name, mime, size, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?)
         ON CONFLICT (chat_id, message_id) DO NOTHING RETURNING *`,
      )
      .get(
        randomBytes(18).toString("base64url"),
        file.owner_id,
        file.chat_id,
        file.message_id,
        file.file_id,
        file.unique_id,
        file.name,
        file.mime,
        file.size,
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
      Pick<FileRow, "status" | "status_message_id" | "size" | "expires_at" | "after_dl_secs" | "notify">
    >,
  ): void {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    this.db
      .query(`UPDATE files SET ${keys.map((key) => `${key} = ?`).join(", ")} WHERE id = ?`)
      .run(...keys.map((key) => patch[key] ?? null), id);
  }

  /** Counts a finished download and, if asked for, brings the deletion time forward. */
  recordDownload(id: number, graceSecs: number): FileRow | null {
    return this.db
      .query<FileRow, [number, number, number]>(
        `UPDATE files SET downloads = downloads + 1,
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
