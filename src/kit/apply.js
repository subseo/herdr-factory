// Write the managed files into a repo without ever overwriting a hand edit silently.
// factory/kit.lock.json remembers the hash of what was written; a file whose hash differs
// was changed by hand, so the new version goes beside it as <file>.kit-new.
import { createHash } from "node:crypto";
import { lstat, readFile, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { exists, readJson, readText, writeJsonAtomic, writeTextAtomic } from "../files.js";
import { kitFiles, render } from "./render.js";
import { FactoryError } from "../errors.js";

export const LOCK = "factory/kit.lock.json";
const sha = (/** @type {string} */ s) => createHash("sha256").update(s).digest("hex");
/** The kit's file names in a repo: a prefix ends in / or -, else the exact path. */
const KIT_NAMES = [".claude/agents/factory-", ".claude/hooks/factory-", ".claude/skills/factory/", ".claude/plugins/factory-band/", ".agents/skills/factory/",
  "factory/tools/", "factory/README.md", "factory/review-format.md", "factory/ui-tests.md", "factory/.gitignore", "factory/.gitattributes"];
/** @param {string} dest @returns {boolean} */
export const isKitName = (dest) => KIT_NAMES.some((name) => name.endsWith("/") || name.endsWith("-") ? dest.startsWith(name) : dest === name);

/**
 * Whether a path from kit.lock.json may be removed: agents can write factory/, so the lock may name any
 * path (factory/board.json, a secret). Only a plain relative path with a kit file name (KIT_NAMES: what
 * kitFiles maps templates/ to; a new kit folder goes there too), and only a regular file whose folder
 * really is inside REPO (no linked folder on the way).
 * @param {string} repo @param {string} dest
 */
async function removable(repo, dest) {
  if (isAbsolute(dest) || normalize(dest) !== dest || dest.split("/").includes("..")) return false;
  if (!isKitName(dest)) return false;
  const root = await realpath(repo);
  const folder = await realpath(dirname(join(repo, dest))).catch(() => null);
  if (!folder || !folder.startsWith(root + sep)) return false;
  return lstat(join(repo, dest)).then((st) => st.isFile(), () => false);
}

/**
 * @typedef {object} KitResult
 * @property {string[]} created
 * @property {string[]} updated
 * @property {string[]} unchanged
 * @property {string[]} removed
 * @property {{path: string, newPath: string|null}[]} conflicts  newPath null: a file the kit dropped, kept because it was edited
 * @property {string[]} edited  hand edits kept because the kit did not change those files (also in unchanged)
 */

/**
 * @param {import("../ctx.js").Ctx} _ctx @param {string} repo
 * @param {{templatesDir: string, vars: Record<string,string>, force?: boolean, dryRun?: boolean}} opts
 * @returns {Promise<KitResult>}
 */
export async function applyKit(_ctx, repo, { templatesDir, vars, force = false, dryRun = false }) {
  const old = await readJson(join(repo, LOCK), { files: {} });
  /** @type {Record<string,string>} */
  const oldFiles = old.files ?? {};
  /** @type {Record<string,string>} */
  const oldOffered = old.offered ?? {};
  /** @type {Record<string,string>} */
  const files = {};
  /** The hash of each version written as <file>.kit-new: once the human merged it and removed the
   * .kit-new, that version is the file's base, so the same kit version stays quiet.
   * @type {Record<string,string>} */
  const offered = {};
  /** @type {KitResult} */
  const r = { created: [], updated: [], unchanged: [], removed: [], conflicts: [], edited: [] };
  const write = (/** @type {string} */ p, /** @type {string} */ text) => dryRun ? null : writeTextAtomic(join(repo, p), text);

  const kit = await kitFiles(templatesDir);
  // An empty kit would read as "every managed file was dropped" and remove them all.
  if (!kit.length) throw new FactoryError(`no kit templates in ${templatesDir}: the CLI install is broken, reinstall it`);
  for (const { src, dest } of kit) {
    const text = render(await readFile(src, "utf8"), vars);
    const current = await readText(join(repo, dest));
    if (current === null) { await write(dest, text); r.created.push(dest); files[dest] = sha(text); }
    else if (current === text) { r.unchanged.push(dest); files[dest] = sha(text); }
    else if (force || sha(current) === oldFiles[dest]) { await write(dest, text); r.updated.push(dest); files[dest] = sha(text); }
    else if (oldFiles[dest] === sha(text)) { r.unchanged.push(dest); r.edited.push(dest); files[dest] = oldFiles[dest]; } // a hand edit of a file the kit didn't change
    else if (oldOffered[dest] === sha(text) && !(await exists(join(repo, `${dest}.kit-new`)))) { r.unchanged.push(dest); files[dest] = sha(text); }
    else {
      offered[dest] = sha(text);
      await write(`${dest}.kit-new`, text);
      r.conflicts.push({ path: dest, newPath: `${dest}.kit-new` });
      if (oldFiles[dest]) files[dest] = oldFiles[dest];
    }
  }
  for (const [dest, hash] of Object.entries(oldFiles)) {
    if (dest in files || r.conflicts.some((c) => c.path === dest)) continue;
    // rm never follows the last link; a folder swapped for a link right after removable() is a
    // window of microseconds that only an agent running during factory update could use.
    if (!(await removable(repo, dest))) continue;
    const current = await readText(join(repo, dest));
    if (current === null) continue;
    if (force || sha(current) === hash) { if (!dryRun) await rm(join(repo, dest)); r.removed.push(dest); }
    else r.conflicts.push({ path: dest, newPath: null });
  }
  if (!dryRun) await writeJsonAtomic(join(repo, LOCK), { kitVersion: vars.kitVersion, files, ...(Object.keys(offered).length ? { offered } : {}) });
  return r;
}
