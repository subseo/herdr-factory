// Deletes a folder that tests or a container wrote, and says how big one is. For src/old-data.js, src/ram-temp.js and factory cleanup.
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/** In KB. @param {Ctx} ctx @param {string} path @returns {Promise<number>} */
export async function sizeOf(ctx, path) {
  const { stdout } = await ctx.run("du", ["-skx", "--", path]);
  return Number.parseInt(stdout, 10) || 0;
}

/** Seconds podman gets: it has hung on this machine before, and a merge must not hang with it. */
const PODMAN_S = 600;
/** Where it did hang: the next path does not wait for it again. @type {WeakSet<Ctx>} */
const podmanHung = new WeakSet();

/** Deletes a path, never what a link in it points to. @param {Ctx} ctx @param {string} path an absolute one
 *  @param {{quick?: boolean}} [opts] `quick`: without podman, which can take minutes @returns {Promise<string|null>} why it is still there */
export async function remove(ctx, path, { quick = false } = {}) {
  // Not rmSync: that one also deletes what is mounted below; this one stops there (EBUSY).
  const go = () => rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).then(() => null, (e) => String(e.code ?? e.message));
  let failed = await go();
  if (failed === null || !(await lstat(path).catch(() => null))?.isDirectory()) return failed;
  // A test may have left a folder nobody may write to. Only folders: a file may share its rights with one elsewhere (a hard link).
  await ctx.run("find", [path, "-xdev", "-type", "d", "!", "-perm", "-700", "-exec", "chmod", "u+rwx", "{}", ";"]);
  failed = await go();
  if (failed === null || quick || podmanHung.has(ctx)) return failed;
  // What a container wrote belongs to a sub-uid of this user: only inside podman's user namespace may this user delete it. Whatever the error
  // is: node says ENOTDIR of a sticky folder.
  const { code } = await ctx.run("timeout", [String(PODMAN_S), "podman", "unshare", "rm", "-rf", "--one-file-system", "--", path]);
  if (code === 124) podmanHung.add(ctx);
  return lstat(path).then(() => failed, (e) => e.code === "ENOENT" ? null : failed);
}

/** Deletes a folder, its owner.json last: what cannot go (a container's user wrote it), or a clean-up that is killed, still leaves a folder that
 *  says whose it is. One that is gone already is fine. @param {Ctx} ctx @param {string} folder @param {{quick?: boolean}} [opts] as for `remove`
 *  @returns {Promise<string|null>} why it is still there */
export async function removeOwned(ctx, folder, opts) {
  /** @type {string|null} */
  let failed = null;
  for (const name of await readdir(folder).catch(() => [])) if (name !== "owner.json") failed = await remove(ctx, join(folder, name), opts) ?? failed;
  return failed ?? remove(ctx, folder, opts);
}

/** @param {string} dir @returns {Promise<string[]>} the real folders in it */
export const foldersIn = async (dir) => (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
