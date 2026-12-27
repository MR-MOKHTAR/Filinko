import { constants } from "node:fs";
import { access, chmod, copyFile, link, mkdir, rename, stat, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { FileRow } from "./db.ts";

const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException)?.code;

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

  /** Downloads already running keep their open file and finish normally. */
  async remove(file: Pick<FileRow, "id">): Promise<void> {
    await unlink(this.path(file)).catch((error) => {
      if (code(error) !== "ENOENT") throw error;
    });
  }
}
