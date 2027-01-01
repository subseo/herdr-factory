// What factory live and factory test share: a command an agent gives, run in the worktree of its job or task, with its log in JOB.
// The steps of factory check run through loggedRun too.
import { appendFile, mkdir, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { findJob, readBoard } from "./board.js";
import { vmOfJob } from "./check-changes.js";
import { loadJobConfig } from "./config.js";
import { tooMuchText } from "./ctx.js";
import { NOT_A_FOLDER } from "./design.js";
import { FactoryError } from "./errors.js";
import { jobMeta } from "./job-meta.js";
import { assertTaskId } from "./names.js";
import { readRepoConfig } from "./queues.js";
import { oneLine } from "./files.js";
import { git, irregularJobDir, jobPaths, repoRoot, taskPaths, worktreeBase } from "./repo.js";
import { warmBuild } from "./seed.js";
import { shWord } from "./send.js";
import { JOB_PART, taskPart, useTemp } from "./temp-folder.js";
import { isTestTaskId } from "./test-tasks.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/** Before anything is made for a run: without its worktree there is nothing to run in. @param {string} dir @param {string} id @param {string|null} task */
export async function assertWorktree(dir, id, task) {
  if ((await stat(dir).catch(() => null))?.isDirectory()) return;
  throw new FactoryError(task ? `${task}: no worktree at ${dir} – factory task start ${id} ${task}` : `${id}: no worktree at ${dir} – factory job start ${id}`, 3);
}

/** A worktree without a branch, which somebody made to try something: the ones of jobs and tasks have one. @param {Ctx} ctx @param {string} repo @param {string} path */
async function throwaway(ctx, repo, path) {
  const dir = await realpath(resolve(ctx.cwd, path)).catch(() => null);
  const lists = (await git(ctx, ["worktree", "list", "--porcelain"], repo)).split("\n\n").map((w) => w.split("\n"));
  if (dir === null || !lists.some((w) => w[0] === `worktree ${dir}` && w.includes("detached")))
    throw new FactoryError(`--dir takes a worktree without a branch (git worktree add --detach <folder> HEAD), not ${oneLine(path)}`, 2);
  return dir;
}

/**
 * Finds what a command line names: the job, its folder (made when it is missing), the worktree to run in and the command.
 * @param {Ctx} ctx
 * @param {{id: string|undefined, task: string|undefined, words: string[], usage: string, who: string, isInVm: (main: import("./config.js").ProjectConfig|null) => boolean, elsewhere?: string}} args
 *   `elsewhere`: another worktree of the repo to run in, only in VMs; `words`: what stands behind the job; `who`: "this test run", for a warning; `isInVm`: does this command run in VMs when the job's checks do?
 * @returns {Promise<{repo: string, board: import("./board.js").Board, job: import("./board.js").Job, jobDir: string, dir: string, small: boolean, command: string,
 *   temp: string, prefix: (kind: string) => string, main: import("./config.js").ProjectConfig|null, vm: import("./config.js").VmSettings|null}>} `small`: the task of a small job
 *   works in the job worktree; `main`: REPO's config; `vm`: it runs in VMs, and `temp` is ""; else `temp`: the temp folder of the job or task; `prefix`: how the names of this job's or task's
 *   logs of a kind begin (`live-`, `live-t1-`)
 */
export async function jobCommand(ctx, { id, task, words, usage, who, isInVm, elsewhere }) {
  // One word is shell text (`-- "pnpm e2e && x"`); several are an argv: a word with spaces or
  // shell characters is quoted, so `-- node "my script.js"` stays two words.
  const command = (words.length === 1 ? words[0] : words.map(shWord).join(" ")).trim();
  if (!id || !command) throw new FactoryError(`usage: ${usage}`, 2);
  const repo = await repoRoot(ctx);
  if (task) assertTaskId(task);
  const board = await readBoard(repo);
  const job = findJob(board, id);
  // Agents write JOB: below a link the log and the result would land somewhere else.
  const folder = await irregularJobDir(repo, id);
  if (folder) throw new FactoryError(`${folder} ${NOT_A_FOLDER}: replace it with a real folder, then run the command again`, 3);
  const wtBase = await worktreeBase(ctx, repo);
  const jp = jobPaths(repo, wtBase, id);
  const small = (await jobMeta(repo, id)).size === "S" && !(task && await isTestTaskId(jp.dir, task));
  const inTask = task && !small;
  const own = inTask ? taskPaths(wtBase, id, task).worktree : jp.worktree, dir = elsewhere === undefined ? own : await throwaway(ctx, repo, elsewhere);
  await assertWorktree(own, id, inTask ? task : null);
  await mkdir(jp.dir, { recursive: true });
  // A broken project.json stops only a project that has moved: before, it was none of this command's business.
  const main = await readRepoConfig(ctx, repo, who), config = await loadJobConfig(repo, dir).catch((e) => { if (main?.vm) throw e; return null; });
  const vm = config && isInVm(main) ? await vmOfJob(ctx, { dir, main, config, job }) : null, temp = vm ? "" : await useTemp(ctx, repo, job, inTask ? taskPart(task) : JOB_PART);
  if (elsewhere !== undefined && !vm) throw new FactoryError("--dir is for a project whose checks run in VMs (`vm` in factory/project.json): here run the command in that folder itself", 2);
  if (!vm) await warmBuild(ctx, repo, jp.worktree, dir);
  return { repo, board, job, jobDir: jp.dir, dir, small, main, vm, command, temp, prefix: (kind) => task ? `${kind}-${task}-` : `${kind}-` };
}

/** The seconds since `t0` (epoch ms), to a tenth. @param {number} t0 */
export const secondsSince = (t0) => Math.round((Date.now() - t0) / 100) / 10;

/**
 * Runs a command once, and ends its output in the log with the line that says how it ended.
 * @param {Ctx} ctx @param {string} command @param {Parameters<Ctx["sh"]>[1] & {logFile: string}} opts
 * @param {Ctx["sh"]} [run] where: on this machine, or in a VM
 * @returns {Promise<{code: number, seconds: number, timedOut?: true, tooMuch?: true}>} `opts.endWhen` leaves only its `code`: who gave it knows why
 */
export async function loggedRun(ctx, command, opts, run = ctx.sh) {
  const t0 = Date.now();
  const { code, timedOut, tooMuch, ended } = await run(command, opts);
  const seconds = secondsSince(t0);
  await appendFile(opts.logFile, `→ ${timedOut ? "time limit, " : ended ? "ended, " : ""}exit ${code} (${seconds}s)\n`);
  return { code, seconds, ...(timedOut ? { timedOut } : {}), ...(tooMuch ? { tooMuch } : {}) };
}

/** How a run ended, for a line of text: `exit 1`. @param {{code?: number, tooMuch?: true}} [run] */
export const exitText = (run) => `exit ${run?.code}${run?.tooMuch ? `, ${tooMuchText()}` : ""}`;
