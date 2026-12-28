// pi's trust file ~/.pi/agent/trust.json: pi loads a folder's project agents, hooks and skills only
// when the folder is trusted. The factory adds the exact worktree a pi agent runs in, never a
// parent, and never changes an entry the user wrote.
import { dirname, join } from "node:path";
import { FactoryError } from "./errors.js";
import { readText, writeJsonAtomic } from "./files.js";
import { withLock } from "./lock.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

export const TRUST_SHOWN = "~/.pi/agent/trust.json";
/** @param {Ctx} ctx */
export const trustPath = (ctx) => join(ctx.home, ".pi/agent/trust.json");

/**
 * The parsed file: {} when it is missing; exit 1 when it is not a JSON object of booleans
 * (then pi uses a shape we don't know, and the factory must not rewrite it).
 * @param {Ctx} ctx @returns {Promise<Record<string, boolean>>}
 */
async function readTrust(ctx) {
  const text = await readText(trustPath(ctx));
  if (text === null) return {};
  /** @type {unknown} */
  let raw;
  try { raw = JSON.parse(text); } catch (e) {
    throw new FactoryError(`${TRUST_SHOWN} is not valid JSON (${/** @type {Error} */ (e).message}): fix it, then run this again`, 1);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !Object.values(raw).every((v) => typeof v === "boolean"))
    throw new FactoryError(`${TRUST_SHOWN} is not a map of paths to true or false: fix it, then run this again`, 1);
  return /** @type {Record<string, boolean>} */ (raw);
}

/**
 * Adds `"<dir>": true` to ~/.pi/agent/trust.json unless the nearest entry (dir itself, else the
 * closest parent by path.dirname) is true; refuses when it is false. Read-check-write under
 * withLock(<home>/.cache/factory/locks/pi-trust.lock), so parallel starts don't lose an entry.
 * @param {Ctx} ctx @param {string} dir an absolute path @returns {Promise<boolean>} written
 */
export async function trustDir(ctx, dir) {
  const lock = join(ctx.home, ".cache/factory/locks/pi-trust.lock");
  return withLock(lock, async () => {
    const trust = await readTrust(ctx);
    // The parent walk only reads: a parent is never added, so trust stays as narrow as the worktree.
    for (let p = dir; ; p = dirname(p)) {
      if (Object.hasOwn(trust, p)) {
        if (trust[p]) return false;
        throw new FactoryError(`${TRUST_SHOWN} says false for ${p}: the factory does not change your decision; remove that entry or use a claude preset`, 3);
      }
      if (dirname(p) === p) break;
    }
    await writeJsonAtomic(trustPath(ctx), { ...trust, [dir]: true });
    return true;
  }, `${TRUST_SHOWN} is locked by another factory command (${lock})`);
}
