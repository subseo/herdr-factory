// The screenshots of a check's UI tests for the reviewers: found by the project's glob, copied into JOB/screenshots (a task's into tasks/<task>).
import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { NOT_A_FOLDER } from "./design.js";
import { blockedAt, filesBelow, isRegularFile } from "./files.js";
import { globToRegExp } from "./glob.js";
import { freePlace } from "./rerun.js";

/** @typedef {import("./rerun.js").NotCopied} NotCopied */

/** A screenshot, and its name in the folder it is copied to. @typedef {{path: string, name: string}} Shot */

/**
 * The PNGs a glob finds in the worktree, named with their folders below the glob's fixed part (Playwright names every shot
 * test-finished-1.png), without failure shots.
 * @param {string} worktree @param {string} glob @returns {Promise<Shot[]>}
 */
export async function foundShots(worktree, glob) {
  const literal = glob.split("/").findIndex((part) => /[*?]/.test(part));
  const start = join(worktree, ...glob.split("/").slice(0, literal < 0 ? undefined : literal));
  const re = globToRegExp(glob);
  return (await filesBelow(start)).filter((f) => re.test(relative(worktree, f)) && !basename(f).startsWith("test-failed-"))
    .map((path) => ({ path, name: relative(start, path) }));
}

/**
 * Copies screenshots into the real folder `target`, in place of what is there. What goes wrong is in `failed` and ends nothing. Only regular
 * files: a link would bring in whatever it points to. One with a second hard link is copied: nothing of these folders goes into
 * git, and a tool may keep its pictures twice.
 * @param {Shot[]} shots @param {string} target @param {string[]} [keep] entries of target to leave
 * @returns {Promise<{names: string[], failed: NotCopied}>} `names`: what target got
 */
export async function copyScreenshots(shots, target, keep = []) {
  /** @type {NotCopied} */
  const failed = { files: [], links: [], folder: [] };
  /** @param {unknown} e @returns {string[]} */
  const inFolder = (e) => {
    failed.folder.push(e);
    return [];
  };
  const old = await mkdir(target, { recursive: true }).then(() => readdir(target)).catch(inFolder);
  for (const e of old) if (!keep.includes(e)) await rm(join(target, e), { recursive: true, force: true }).catch(inFolder);
  /** @type {string[]} */
  const names = [];
  for (const { path, name } of shots) {
    if (!await isRegularFile(path)) {
      failed.links.push(new Error(`${path} is a link or no file`));
      continue;
    }
    try {
      const to = join(target, name);
      await freePlace(target, to);
      await copyFile(path, to, constants.COPYFILE_EXCL);
      names.push(name);
    } catch (e) { failed.files.push(e); }
  }
  return { names, failed };
}

/**
 * The reviewers' folder of a check. @param {import("./ctx.js").Ctx} ctx @param {string} jobDir @param {string|undefined} taskId
 * @param {Pick<ReturnType<typeof import("./rerun.js").secondRuns>, "addKept"|"tell">} seconds has the pictures of the first runs
 */
export function reviewerShots(ctx, jobDir, taskId, seconds) {
  let screenshots = 0;
  /** @type {string|null} */
  let shots = null;
  // The reviewers' folder of a job check, which has those of the task checks in it.
  const jobShots = join(jobDir, "screenshots");
  const target = taskId ? join(jobShots, "tasks", taskId) : jobShots;
  const keep = taskId ? [] : ["tasks"];
  let told = false;
  /**
   * Is a reviewers' folder real, and everything on the way to it from JOB? Behind a link this check would empty or fill the folder it
   * points to. Not real is told once and never ends the check: its result is worth more than the pictures. Missing is fine.
   * @param {string} folder
   */
  const isReal = async (folder) => {
    const inTheWay = await blockedAt(jobDir, folder);
    if (inTheWay && !told) ctx.err(`${inTheWay} ${NOT_A_FOLDER}: the reviewers get no screenshots from this check. Make it a real folder`);
    told ||= inTheWay !== null;
    return inTheWay === null;
  };
  /** Puts screenshots into this check's folder for the reviewers, in place of what is there: the only way in. @param {Shot[]} pictures */
  const fillShots = async (pictures) => {
    if (!await isReal(target)) {
      screenshots = 0;
      shots = null;
      return;
    }
    const { names, failed } = await copyScreenshots(pictures, target, keep);
    // Those of the first runs of all steps before too: this copy has just removed them, and the worktree may not have them any more.
    screenshots = names.length + await seconds.addKept(target, names, failed);
    shots = target;
    seconds.tell(failed);
  };
  return {
    /** How many there are, and where; null: this check has none. */
    now: () => ({ screenshots, shots }),
    fill: fillShots,
    /** Only reused e2e steps: their screenshots come from the check that ran them. @param {string|null|undefined} from */
    async fromEarlier(from) {
      if (shots !== null || !from || !await isReal(from) || !existsSync(from)) return;
      const pictures = (await filesBelow(from)).map((path) => ({ path, name: relative(from, path) }))
        .filter(({ name }) => from !== jobShots || name.split("/")[0] !== "tasks");
      if (from !== target) await fillShots(pictures);
      else {
        screenshots = pictures.length;
        shots = target;
      }
    },
  };
}
