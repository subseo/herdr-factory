// The shape every stack module has, and helpers they share.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { exists } from "../files.js";

/**
 * @typedef {object} Found  what a stack module reports for one folder
 * @property {string|null} setup
 * @property {string[]} gate
 * @property {string|null} test
 * @property {string|null} e2e
 * @property {boolean} [ui]
 * @property {import("../config.js").SeedEntry[]} [seed]
 * @property {string} [screenshots]
 */
/**
 * @typedef {object} Stack
 * @property {string} name
 * @property {string[]} manifests        any of these files marks a folder of this stack
 * @property {string[]} ownFiles         root files that belong to it (lockfiles, manifests)
 * @property {(dir: string) => Promise<boolean>} coversNested  manifests below it belong to it
 * @property {(dir: string, ctx: {repo: string, rel: string, cd: string}) => Promise<Found>} found
 *   `cd` is "" at the root, otherwise "cd <rel> && " to put before each command
 */

/** @param {string} path */
export const readMaybe = (path) => readFile(path, "utf8").catch(() => "");

/** @param {string} dir @param {string[]} names */
export async function firstExisting(dir, names) {
  for (const n of names) if (await exists(join(dir, n))) return n;
  return null;
}
