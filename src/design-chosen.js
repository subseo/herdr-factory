// The picked artboard after the design check: the job's pick state (factory reviewers,
// factory gate) and keeping chosen.* in the history (factory merge). design-pick.js writes the pick.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ARTBOARD } from "./design.js";
import { isRegularFile, readPlainBytes } from "./files.js";

/** The files factory approve --design writes and factory merge keeps, in this order. */
export const CHOSEN = ["chosen.html", "chosen.png", "chosen.md"];

/** @typedef {"picked"|"waived"|"missing"} PickState */

/**
 * The pick of a design job, decided only here and only from the board: null when job.design is
 * not true; designPick "none" → waived, an artboard letter → picked, anything else → missing.
 * JOB/design/chosen.md never counts: any agent can write it.
 * @param {import("./board.js").Job} job @returns {PickState|null}
 */
export function pickState(job) {
  if (job.design !== true) return null;
  const pick = job.designPick;
  if (pick === "none") return "waived";
  return typeof pick === "string" && ARTBOARD.test(pick) ? "picked" : "missing";
}

/** True when dir/chosen.md is a regular file (lstat: not a symlink, folder or FIFO). @param {string} dir @returns {Promise<boolean>} */
export async function hasChosen(dir) {
  // A symlink, folder or FIFO is never read as the pick: it could point outside JOB.
  return isRegularFile(join(dir, "chosen.md"));
}

/**
 * Copies the plain files among CHOSEN from dir into dest (created only when one is copied): they go into git.
 * skipped: names that exist in dir but are not plain files (lstat: a symlink, hard link, folder or FIFO), never copied.
 * @param {string} dir @param {string} dest @returns {Promise<{kept: string[], skipped: string[]}>}
 */
export async function keepChosen(dir, dest) {
  /** @type {string[]} */
  const kept = [];
  /** @type {string[]} */
  const skipped = [];
  for (const name of CHOSEN) {
    const bytes = await readPlainBytes(join(dir, name));
    if (bytes === null) continue;
    if (!bytes) { skipped.push(name); continue; }
    await mkdir(dest, { recursive: true });
    await writeFile(join(dest, name), bytes, { flag: "wx" });
    kept.push(name);
  }
  return { kept, skipped };
}
