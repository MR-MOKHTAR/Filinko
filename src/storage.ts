import { constants } from "node:fs";
import { access, chmod, copyFile, link, mkdir, readdir, rename, stat, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { FileRow } from "./db.ts";

const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException)?.code;

/** Where the Bot API server puts what users send, inside its folder for this bot. */
const INCOMING_DIRS = ["documents", "videos", "music", "voice", "video_notes", "animations", "photos"];

const can = (path: string, mode: number) => access(path, mode).then(() => true, () => false);

/**
 * Moving a file out needs write access to the folder that holds it, and to nothing above: the bot's
 * own folder and the data folder hold the server's state, so lacking write access there is right.
 * `missing` folders matter only then: the server will create them without access for this user.
 * Throws when the bot's folder can't be reached at all.
 */
export async function checkApiDirs(apiDir: string, token: string): Promise<{ closed: string[]; missing: string[] }> {
  const own = join(apiDir, token);
  await access(own, constants.X_OK);
  const ownsFolder = await can(own, constants.W_OK);
  const closed: string[] = [];
  const missing: string[] = [];
  for (const name of INCOMING_DIRS) {
    const dir = join(own, name);
    if (!(await can(dir, constants.F_OK))) {
      if (!ownsFolder) missing.push(name);
    } else if (!(await can(dir, constants.W_OK | constants.X_OK))) closed.push(name);
  }
  return { closed, missing };
}

/** The bot may see the file but not read or move it: the two services run as different users. */
export class NoAccessError extends Error {}
/** The path the Bot API server gave does not exist here. */
export class MissingFileError extends Error {}

export class Storage {
  constructor(readonly dir: string) {}

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await access(this.dir, constants.W_OK | constants.X_OK);
  }

  /** Files are kept under the row id. The user's file name never touches the disk. */
  path(file: Pick<FileRow, "id">): string {
    return join(this.dir, `${file.id}.bin`);
  }

  async freeBytes(): Promise<number> {
    const fs = await statfs(this.dir);
    return fs.bavail * fs.bsize;
  }

  /** Free room on the disk of `dir`, or null when that is the same disk as this storage. */
  async otherDiskFreeBytes(dir: string): Promise<number | null> {
    const [other, own, fs] = await Promise.all([stat(dir), stat(this.dir), statfs(dir)]);
    return other.dev === own.dev ? null : fs.bavail * fs.bsize;
  }

  /** Takes over a file from the Bot API server. On the same disk this is a rename, with no second copy. */
  async adopt(source: string, file: Pick<FileRow, "id">): Promise<number> {
    const target = this.path(file);
    try {
      await access(source, constants.R_OK);
      try {
        await rename(source, target);
      } catch (error) {
        if (code(error) !== "EXDEV") throw error;
        const partial = `${target}.part`;
        try {
          await copyFile(source, partial);
          await rename(partial, target);
        } finally {
          await unlink(partial).catch(() => {});
        }
        await unlink(source).catch(() => {});
      }
    } catch (error) {
      if (code(error) === "ENOENT") throw new MissingFileError(`فایل در این مسیر نیست: ${source}`);
      if (code(error) === "EACCES" || code(error) === "EPERM") throw new NoAccessError(source);
      throw error;
    }
    await chmod(target, 0o600).catch(() => {});
    return (await stat(target)).size;
  }

  /** The same Telegram file sent again: share the bytes on disk instead of downloading them twice. */
  async shareFrom(existing: Pick<FileRow, "id">, file: Pick<FileRow, "id">): Promise<boolean> {
    try {
      await link(this.path(existing), this.path(file));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Removes what a crash left behind: files whose row is gone, and half-made copies. Ids above
   * `lastId` were never given out by this database, so with a new or restored one nothing is touched.
   * Run it only while nothing is being received.
   */
  async removeOrphans(lastId: number, exists: (id: number) => boolean): Promise<number> {
    let removed = 0;
    for (const name of await readdir(this.dir)) {
      const match = /^(\d+)\.bin(\.part)?$/.exec(name);
      if (!match || Number(match[1]) > lastId || (!match[2] && exists(Number(match[1])))) continue;
      await unlink(join(this.dir, name));
      removed++;
    }
    return removed;
  }

  /** Downloads already running keep their open file and finish normally. */
  async remove(file: Pick<FileRow, "id">): Promise<void> {
    await unlink(this.path(file)).catch((error) => {
      if (code(error) !== "ENOENT") throw error;
    });
  }
}
