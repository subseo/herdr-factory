// A lock folder for files that several factory commands write at once: board.json, backlog.md, status files, pi's trust.json,
// the codex trust in ~/.codex/config.toml, ~/.config/factory/codes.json, a slot pool's waiting line and factory/project.json.
//
// The holder is a file in it, named by the holder's token. Every step is one that the file system does as a whole:
// - take: a private folder with that file is renamed onto the lock, which works only when the lock is missing or empty;
// - take over: only the file of the owner that was found dead is removed. When the lock has changed hands meanwhile, that file is gone
//   and nothing happens to the new holder;
// - free: the own file goes, then the folder, when nobody has taken it in between.
import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { FactoryError } from "./errors.js";
import { isGone, ownId } from "./process-id.js";

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
/** How old the lock of a holder is that nobody can judge (an older CLI's, or one in a sandbox) before it counts as left over. */
const UNKNOWN_MS = 60_000;
const BUSY_MS = 10_000;

/** @param {unknown} e @param {string[]} codes */
const is = (e, codes) => codes.includes(/** @type {NodeJS.ErrnoException} */ (e).code ?? "");

/**
 * Who holds the lock: the file, and the process it names (null: it names none). Null when nobody does.
 * @param {string} lockDir @returns {Promise<{file: string, id: any}|null>}
 */
async function holderOf(lockDir) {
  const name = (await readdir(lockDir).catch(() => []))[0];
  if (!name) return null;
  const file = join(lockDir, name);
  const text = await readFile(file, "utf8").catch(() => null);
  let id = null;
  try { id = JSON.parse(text ?? "null"); } catch { /* the token of an older CLI */ }
  return { file, id };
}

/** Is it left over? @param {string} lockDir @param {any} id */
async function isLeft(lockDir, id) {
  return isGone(id) ?? await stat(lockDir).then((s) => Date.now() - s.mtimeMs > UNKNOWN_MS, () => false);
}

/**
 * Runs fn while holding the lock folder `lockDir`. A holder that still runs never loses it; the lock of one that ended is taken over at once.
 * @template T @param {string} lockDir @param {() => Promise<T>} fn
 * @param {string} busyMessage the FactoryError text after 10 s @returns {Promise<T>}
 */
export async function withLock(lockDir, fn, busyMessage) {
  const token = randomBytes(8).toString("hex");
  await mkdir(dirname(lockDir), { recursive: true });
  // Beside the lock and with its ending, so that git ignores it too.
  const own = join(dirname(lockDir), `.${token}.${basename(lockDir)}`);
  await mkdir(own);
  try {
    await writeFile(join(own, token), JSON.stringify(ownId()));
    const start = Date.now();
    for (;;) {
      try { await rename(own, lockDir); break; }
      catch (e) { if (!is(e, ["ENOTEMPTY", "EEXIST"])) throw e; }
      const holder = await holderOf(lockDir);
      /** Why a left-over lock is still there. @type {string|null} */
      let stuck = null;
      if (holder && await isLeft(lockDir, holder.id)) {
        stuck = await unlink(holder.file).then(() => null, (e) => is(e, ["ENOENT"]) ? null : String(e.code));
        if (stuck === null) continue;
      }
      // Nothing above may skip this: a lock that cannot be read or removed (another user's) would be tried without end.
      if (Date.now() - start > BUSY_MS) {
        if (stuck) throw new FactoryError(`${busyMessage}: it is left over, but cannot be removed (${stuck}): delete the folder ${lockDir}`);
        throw new FactoryError(Number.isInteger(holder?.id?.pid) ? `${busyMessage} (process ${holder?.id.pid} holds it)` : busyMessage);
      }
      await sleep(25);
    }
  } catch (e) {
    await rm(own, { recursive: true, force: true });
    throw e;
  }
  try { return await fn(); }
  finally {
    await unlink(join(lockDir, token)).catch(() => {});
    await rmdir(lockDir).catch(() => {});
  }
}
