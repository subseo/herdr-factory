// Briefs: factory/briefs/<slug>.md, the document a backlog line's (brief: <slug>) tag points to.
// Paths, a checked read, and the brief's acceptance criteria (B<n>) for the commands that use them.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { NOT_A_FOLDER } from "./design.js";
import { FactoryError } from "./errors.js";
import { readPlainBytes } from "./files.js";

/** @param {string} repo @param {string} slug */
export const briefPath = (repo, slug) => join(repo, "factory/briefs", `${slug}.md`);

/**
 * True when factory/briefs exists but is no real folder. O_NOFOLLOW covers only the file itself:
 * through a linked folder a brief from anywhere would be read.
 * @param {string} repo @returns {Promise<boolean>}
 */
export async function irregularBriefsDir(repo) {
  const st = await lstat(join(repo, "factory/briefs")).catch(() => null);
  return !!st && !st.isDirectory();
}

/**
 * The brief's text. Exit 3 when factory/briefs is no real folder, or the file is missing or not a
 * plain file (a symlink, hard link, folder or FIFO).
 * `missing` is what to do about a missing brief: the default fits a backlog line not yet started.
 * @param {string} repo @param {string} slug @param {string} [missing] @returns {Promise<string>}
 */
export async function readBrief(repo, slug, missing = `write the brief or remove (brief: ${slug}) from the line`) {
  if (await irregularBriefsDir(repo))
    throw new FactoryError(`factory/briefs ${NOT_A_FOLDER}: make it a real folder in REPO, then run the command again`, 3);
  const bytes = await readPlainBytes(briefPath(repo, slug));
  if (bytes === null) throw new FactoryError(`factory/briefs/${slug}.md is missing: ${missing}`, 3);
  if (bytes === false) throw new FactoryError(`factory/briefs/${slug}.md is not a plain file: replace it with a regular file`, 3);
  return bytes.toString("utf8");
}

/** The n of every `- B<n>` line under `## Acceptance` (until the next `## `), in order, no duplicates. @param {string} text @returns {number[]} */
export function briefAcs(text) {
  const out = /** @type {number[]} */ ([]);
  let inside = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^## /.test(line)) { inside = /^## Acceptance\s*$/.test(line); continue; }
    const m = inside && /^- B(\d+)\b/.exec(line);
    if (m && !out.includes(Number(m[1]))) out.push(Number(m[1]));
  }
  return out;
}
