// The check of everything at one commit, without a job: of the staging branch (src/staging-check.js) or of a release (src/release.js). It is the check of a
// job (src/run-check.js) with a stand-in for the job, in a worktree of its own, and it takes nothing over from any earlier check: only the board knows what was green.
import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { readBoard, standIn } from "./board.js";
import { loadConfig } from "./config.js";
import { NOT_A_FOLDER } from "./design.js";
import { FactoryError } from "./errors.js";
import { blockedAt } from "./files.js";
import { cleanJob } from "./old-data.js";
import { guardPushes } from "./push-guard.js";
import { projectCode } from "./project-code.js";
import { git, worktreeBase, worktrees } from "./repo.js";
import { runCheck } from "./run-check.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** What a check says of itself (src/run-check.js). @typedef {{n: number, ok: boolean, clean: boolean, head: string, log: string, place?: "vm", steps: import("./run-check.js").StepResult[], notRun?: import("./vm-steps.js").NotRun[], waitedMs: number}} CheckData */

/** Repos with the same folder name have their worktrees in the same place: the code tells whose it is. @param {Ctx} ctx @param {string} repo @param {string} name */
const treeDir = async (ctx, repo, name) => join(await worktreeBase(ctx, repo), `factory-${name}-${await projectCode(ctx, repo)}`);

/** Removes the worktree of a check that was stopped, if it is there. @param {Ctx} ctx @param {string} repo @param {string} name */
export const dropTree = async (ctx, repo, name) => { await ctx.run("git", ["worktree", "remove", "--force", await treeDir(ctx, repo, name)], { cwd: repo }); };

/** The worktree at this commit: as git has it, but for what git ignores. `fresh`: without that too. @param {Ctx} ctx @param {string} repo @param {string} dir @param {string} sha @param {{fresh: boolean, command: string}} opts */
async function worktreeAt(ctx, repo, dir, sha, { fresh, command }) {
  const here = await lstat(dir).catch(() => null), parent = await realpath(dirname(dir)).catch(() => dirname(dir));
  // Below, everything in it goes. A link could lead to the human's checkout, and in a folder without a .git of its own git works on the repo around it.
  if (here && !(here.isDirectory() && (await worktrees(ctx, repo)).some((w) => w.path === dir || w.path === join(parent, basename(dir)))))
    throw new FactoryError(`${dir} is no worktree of this repo: look at it, move it away, then run ${command}`, 3);
  const drop = async () => {
    await ctx.run("git", ["worktree", "remove", "--force", "--force", dir], { cwd: repo });
    // Nothing of anybody's is in it: only this module writes there, and a half one stands in the way.
    await rm(dir, { recursive: true, force: true });
    await ctx.run("git", ["worktree", "prune"], { cwd: repo });
  };
  const top = here && !fresh ? (await ctx.run("git", ["rev-parse", "--show-toplevel"], { cwd: dir })).stdout.trim() : "";
  const there = top !== "" && await realpath(top) === await realpath(dir);
  const moved = there && (await ctx.run("git", ["checkout", "-q", "--force", "--detach", sha], { cwd: dir })).code === 0 && (await ctx.run("git", ["clean", "-ffdq"], { cwd: dir })).code === 0;
  if (moved) return;
  await drop();
  await git(ctx, ["worktree", "add", "-q", "--detach", dir, sha], repo);
}

/**
 * @param {Ctx} ctx
 * @param {{repo: string, name: string, folder: string, sha: string, command: string, steps?: import("./affected.js").Step[], fresh?: boolean}} what `name`: the stand-in's id, in slots and texts;
 *   `folder`: where its results go, relative to REPO; `command`: what starts it again; `steps`: what runs after the others; `fresh`: also without warm builds (a release)
 * @returns {Promise<CheckData>}
 */
export async function checkCommit(ctx, { repo, name, folder, sha, command, steps = [], fresh = false }) {
  const config = await loadConfig(repo), jobDir = join(repo, folder), dir = await treeDir(ctx, repo, name), job = standIn(name, config.mainBranch);
  await mkdir(jobDir, { recursive: true }).catch(() => {});
  const blocked = await blockedAt(repo, jobDir);
  if (blocked) throw new FactoryError(`${blocked} ${NOT_A_FOLDER}: replace it with a real folder, then run ${command}`, 3);
  // What a killed one left: a release starts from nothing.
  if (fresh) await cleanJob(ctx, repo, job).catch(() => {});
  await worktreeAt(ctx, repo, dir, sha, { fresh, command });
  await guardPushes(ctx, dir);
  try {
    const { data } = await runCheck(ctx, { repo, dir, jobDir, jobTree: dir, job, small: false, full: true, every: true, fixed: { steps, fresh }, command, board: await readBoard(repo), prefix: "check-",
      since: performance.timeOrigin + performance.now(), all: true });
    return /** @type {CheckData} */ (data);
  } finally {
    // Its temp folder and its layers are for nobody else.
    await cleanJob(ctx, repo, job).catch(() => {});
    if (fresh) await ctx.run("git", ["worktree", "remove", "--force", dir], { cwd: repo });
  }
}
