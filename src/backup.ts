import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Store } from "./db.ts";

const NAME = /^filinko-\d{4}-\d{2}-\d{2}\.sqlite$/;

/**
 * Makes today's copy of the database unless there is one, and drops the oldest beyond `keep`.
 * Returns the path of a new copy, or null when today's was already made.
 */
export async function backupToday(store: Store, dir: string, keep: number, today = new Date()): Promise<string | null> {
  const path = join(dir, `filinko-${today.toISOString().slice(0, 10)}.sqlite`);
  if (existsSync(path)) return null;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const partial = `${path}.part`;
  await rm(partial, { force: true });
  store.copyTo(partial);
  await chmod(partial, 0o600); // links and link passwords are in there
  await rename(partial, path);
  const all = (await readdir(dir)).filter((name) => NAME.test(name)).sort();
  for (const old of all.slice(0, -keep)) await unlink(join(dir, old));
  return path;
}
