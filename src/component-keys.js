// A key per component: equal keys mean the component's files are the same, whatever else changed.
import { createHash, randomUUID } from "node:crypto";
import { lstat, readlink } from "node:fs/promises";
import { join } from "node:path";
import { componentsFor } from "./affected.js";
import { git } from "./repo.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */

const CHUNK = 500;

/** A value no other check has: the files it stands for give their components no reuse. */
const unique = () => `unknown ${randomUUID()}`;

/**
 * What the worktree has at these paths now, in their order: the blob sha git would give the file, null where nothing is, and
 * a unique value for a file git cannot hash and for a directory (a nested repo, a submodule on another commit).
 * @param {Ctx} ctx @param {string} dir the worktree root @param {string[]} paths @returns {Promise<Map<string, string|null>>}
 */
export async function pathBlobs(ctx, dir, paths) {
  /** @type {Map<string, string|null>} */
  const map = new Map(paths.map((path) => [path, null]));
  /** @type {string[]} */
  const files = [];
  for (const path of paths) {
    const st = await lstat(join(dir, path)).catch(() => null);
    if (!st) continue;
    // git stores a symlink as a blob of its target text; hash-object would follow it.
    if (st.isSymbolicLink()) map.set(path, await readlink(join(dir, path)).then(blobSha, unique));
    else if (st.isFile()) files.push(path);
    else map.set(path, unique());
  }
  for (let i = 0; i < files.length; i += CHUNK) {
    const chunk = files.slice(i, i + CHUNK);
    const shas = await git(ctx, ["hash-object", "--", ...chunk], dir).then((out) => out.trim().split("\n"), () => null);
    // hash-object stops at the first file it cannot read (or that vanished): then one by one.
    if (shas) chunk.forEach((path, j) => map.set(path, shas[j]));
    else for (const path of chunk) map.set(path, await git(ctx, ["hash-object", "--", path], dir).then((out) => out.trim(), unique));
  }
  return map;
}

/**
 * The worktree's current state as path → blob sha: the committed tree, then what `git status`
 * lists on top (edited and untracked files as pathBlobs gives them, deleted files dropped).
 * @param {Ctx} ctx @param {string} dir the worktree root
 */
async function blobs(ctx, dir) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const line of (await git(ctx, ["ls-tree", "-r", "-z", "--full-tree", "HEAD"], dir)).split("\0")) {
    const tab = line.indexOf("\t");
    if (tab > 0) map.set(line.slice(tab + 1), line.slice(0, tab).split(" ")[2]);
  }
  const status = await git(ctx, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], dir);
  for (const [path, sha] of await pathBlobs(ctx, dir, status.split("\0").filter(Boolean).map((e) => e.slice(3))))
    if (sha === null) map.delete(path);
    else map.set(path, sha);
  return map;
}

/** The sha1 git gives a blob of `text` (a repo in sha256 format only misses reuse, never gets a wrong one). @param {string} text */
const blobSha = (text) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");

/**
 * One sha256 per component of the sorted `path\0sha` lines of its files: its own paths plus every
 * file in no component that is not ignored (those count for all components, as in affected checks).
 * Never throws: when git cannot list the worktree there are no keys, and so no reuse by key.
 * @param {Ctx} ctx @param {ProjectConfig} config @param {string} dir the worktree root
 * @returns {Promise<Record<string, string>>}
 */
export async function componentKeys(ctx, config, dir) {
  const map = await blobs(ctx, dir).catch(() => null);
  return map ? keysOf(config, map) : {};
}

/** componentKeys of files that are known already. @param {ProjectConfig} config @param {Map<string, string>} map path → blob sha @returns {Record<string, string>} */
export function keysOf(config, map) {
  const names = Object.keys(config.components);
  /** @type {Record<string, string[]>} */
  const lines = Object.fromEntries(names.map((n) => [n, []]));
  for (const [path, sha] of map)
    for (const n of componentsFor(config, [path])) lines[n].push(`${path}\0${sha}`);
  return Object.fromEntries(names.map((n) => [n, createHash("sha256").update(lines[n].sort().join("\n")).digest("hex")]));
}

/**
 * The keys every one of `looks` has alike: of the components whose files were the same each time.
 * @param {Record<string, string>[]} looks at least one
 */
export const sameKeys = ([first, ...others]) => Object.fromEntries(Object.entries(first).filter(([name, key]) => others.every((look) => look[name] === key)));
