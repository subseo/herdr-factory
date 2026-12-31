// The second runs of a check's red test and e2e steps that have a `rerun` command: only the tests that failed. Which ones the first run
// has to say in a folder that is new and empty for each step. A green step stands for all its tests, so the second run is `rerun` only when
// the first one's list is whole, of this run and about the code that is still there. In every other case the whole step runs again.
// What lies in the folders was written by project code: links in them, or in their place, are not followed.
import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { differing } from "./code-state.js";
import { NOT_A_FOLDER } from "./design.js";
import { blockedAt, copyPlainFile, filesBelow, readPlainText, someOf } from "./files.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** Looks at the tracked files while a step is not done: their stamp. Ends the check when a commit came. @typedef {() => Promise<string>} Look */
/** The files a list of failed tests depends on: the tracked ones that differ from HEAD, and the untracked ones that can be source.
 *  @typedef {{tracked: Map<string, string>, untracked: Map<string, number|null>}} Files */
/** Why screenshots are not in the reviewers' folder, or old ones still are: the errors of the files, one for each that is a link, and the
 *  errors of the folder itself. @typedef {{files: unknown[], links: unknown[], folder: unknown[]}} NotCopied */
/**
 * What a step with `rerun` needs for its two runs. `env`: for both of them.
 * @typedef {object} SecondRun
 * @property {Record<string, string>} env
 * @property {string} folder  the folder of the list
 * @property {(look: Look) => Promise<void>} open  right before the first run: makes the empty folder
 * @property {(code: number) => Promise<string|null>} unusable  after a first run that was red with `code`: why its list cannot be used, whatever
 *   the code is now. Sets its screenshots aside
 * @property {(why: string|null, changes: string) => Promise<{command: string, why?: undefined}|{why: string, command?: undefined}>} next
 *   right before the second run, with what `unusable` said and the stamp of the look there: the command for only what failed, or why the whole step runs again
 */

/** A folder itself, no link to one. @param {string} path */
const isFolder = (path) => lstat(path).then((s) => s.isDirectory(), () => false);
/** Two files that cannot both be there: the same name, or one is named like a folder the other lies in. @param {string} a @param {string} b */
const clash = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
/**
 * Playwright's list without a test: the run failed outside its tests, e.g. because its web server did not start. `--last-failed` finds no test
 * then and is red. Any other content, or none, is left to the command. @param {string} path
 */
const isEmptyList = async (path) => {
  try {
    const { failedTests } = JSON.parse(await readPlainText(path) ?? "");
    return Array.isArray(failedTests) && !failedTests.length;
  } catch { return false; }
};
/** @param {unknown} e */
const reason = (e) => /** @type {Error} */ (e).message.split("\n")[0];

/**
 * Makes place for the new file `path` below the real folder `root`: the folders it lies in, without an older file of its name. Throws when one
 * of them is a link or a file.
 * @param {string} root @param {string} path
 */
export async function freePlace(root, path) {
  const inTheWay = await blockedAt(root, dirname(path));
  if (inTheWay) throw new Error(`${inTheWay} ${NOT_A_FOLDER}`);
  await mkdir(dirname(path), { recursive: true });
  await rm(path, { force: true });
}

/** @param {Ctx} ctx @param {string} start of the folders' paths in JOB, this check's own: each step adds `-step<k>`, which no task id can bring in here */
export function secondRuns(ctx, start) {
  /** Every step has a folder of its own: one that cannot be removed must not be in the way of the next step. @type {string[]} */
  const folders = [];
  /** The folders with the screenshots of a first run whose second was `rerun`, the newest first. @type {string[]} */
  const kept = [];
  return {
    /**
     * @param {import("./affected.js").Step} step
     * @param {{files: () => Promise<Files>, keepShots: ((target: string) => Promise<unknown>)|null, whyWhole?: string}} opts `files`: reads them
     *   now; `keepShots`: copies the screenshots there are now into a folder, null when the reviewers get none of this step; `whyWhole`: why the
     *   whole step runs again whatever the first run leaves. It gets its folder all the same: its command may write there
     * @returns {SecondRun|undefined} undefined: a step without `rerun`
     */
    of(step, { files, keepShots, whyWhole }) {
      const { rerun } = step;
      if (!rerun) return undefined;
      const dir = `${start}-step${folders.length + 1}`;
      folders.push(dir);
      // Beside each other: the screenshots must not count as something the first run left.
      const list = join(dir, "list"), shots = join(dir, "screenshots"), playwright = join(list, "playwright-last-run.json");
      /** @type {Files & {changes: string}} */
      let before;
      /** Makes the folder of the list new and empty, also when the first run put something else in the place of the folders. */
      const newList = async () => {
        if (!await isFolder(dir)) {
          await rm(dir, { recursive: true, force: true });
          // Not recursive: whatever still lies there is an error, never a folder to go on with.
          await mkdir(dir);
        }
        // What cannot be removed (a container may have written it as root) is moved aside.
        await rm(list, { recursive: true, force: true }).catch(() => rename(list, join(dir, "unusable")));
        await mkdir(list);
      };
      /** Why the first run's list cannot be used, whatever the code is now. @param {number} code */
      const unusable = async (code) => {
        if (whyWhole !== undefined) return whyWhole;
        // It may have written half a list.
        if (code >= 128) return "the first run was ended by a signal";
        // It crashed before it wrote one, or its tool does not know the folder.
        if (!await isFolder(dir) || !await isFolder(list) || !(await filesBelow(list)).length) return "the first run left nothing in FACTORY_RERUN_DIR";
        if (await isEmptyList(playwright)) return "the first run failed outside its tests";
        // The second run may clear the tool's output folder (Playwright does), with the screenshots of the tests that passed.
        try {
          await rm(shots, { recursive: true, force: true });
          await keepShots?.(shots);
        } catch (e) { return `the screenshots of the first run could not be set aside (${reason(e)})`; }
        return null;
      };
      /** The tests that passed did not see code that came after them, and `rerun` leaves them out. @param {string} changes */
      const codeChanged = async (changes) => {
        const now = await files(), same = changes === before.changes;
        const changed = [...same ? [] : differing(before.tracked, now.tracked), ...differing(before.untracked, now.untracked)];
        return changed.length || !same ? `${changed.length ? someOf(changed, 3) : "tracked files"} changed during the first run` : null;
      };
      return {
        folder: list,
        env: { FACTORY_RERUN_DIR: list, PLAYWRIGHT_LAST_RUN_OUTPUT_FILE: playwright },
        open: async (look) => {
          await rm(dir, { recursive: true, force: true });
          await newList();
          before = { changes: await look(), ...await files() };
        },
        unusable,
        next: async (said, changes) => {
          const why = said ?? await codeChanged(changes);
          if (why !== null) {
            // A test command that goes by a list there itself must not find one that cannot be used.
            await newList();
            return { why };
          }
          kept.unshift(dir);
          return { command: rerun };
        },
      };
    },
    /**
     * Adds the screenshots only a first run had to those of the worktree: these win, also when a name is a file there and a folder here.
     * @param {string} target @param {string[]} have the names target has from the worktree @param {NotCopied} failed gets the error of each file that cannot be copied
     * @returns {Promise<number>} how many came along
     */
    async addKept(target, have, failed) {
      const names = [...have];
      for (const dir of kept) {
        const shots = join(dir, "screenshots");
        for (const f of await isFolder(dir) && await isFolder(shots) ? await filesBelow(shots) : []) {
          const name = relative(shots, f), to = join(target, name);
          if (names.some((n) => clash(n, name))) continue;
          try {
            await freePlace(target, to);
            if (!await copyPlainFile(f, to)) throw new Error(`${f} cannot be read or is no plain file`);
            names.push(name);
          } catch (e) { failed.files.push(e); }
        }
      }
      return names.length - have.length;
    },
    /** Tells about screenshots that could not be copied: no reason to end a check. @param {NotCopied} failed */
    tell({ files, links, folder }) {
      const lost = [...files, ...links];
      if (lost.length) ctx.err(lost.length === 1 ? `a screenshot could not be copied (${reason(lost[0])}): the reviewers do not get it`
        : `${lost.length} screenshots could not be copied (${reason(lost[0])}): the reviewers do not get them`);
      if (folder.length) ctx.err(`the folder of the screenshots could not be made or emptied (${reason(folder[0])}): what was there before stays`);
    },
    /** Removes the folders at the end of the check; only one that is killed leaves them. A folder that stays is no reason to lose the result. */
    async remove() {
      for (const dir of folders) await rm(dir, { recursive: true, force: true })
        .catch((e) => ctx.err(`the folder ${dir} could not be removed (${reason(e)}): it stays until you remove it`));
    },
  };
}
