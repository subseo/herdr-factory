// The check of everything at one commit, without a job: of the staging branch (src/staging-check.js) or of a release (src/release-check.js). It is the check of a
// job (src/run-check.js) with a stand-in for the job, in a worktree of its own, and it takes nothing over from any earlier check: only the board knows what was green.
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readBoard, standIn } from "./board.js";
import { loadConfig } from "./config.js";
import { NOT_A_FOLDER } from "./design.js";
import { FactoryError } from "./errors.js";
import { blockedAt, exists } from "./files.js";
import { cleanJob } from "./old-data.js";
import { guardPushes } from "./push-guard.js";
import { git, worktreeBase } from "./repo.js";
import { runCheck } from "./run-check.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** What a check says of itself (src/run-check.js). @typedef {{n: number, ok: boolean, clean: boolean, head: string, log: string, steps: import("./run-check.js").StepResult[], notRun?: import("./vm-steps.js").NotRun[], waitedMs: number}} CheckData */

/** The worktree at this commit: as git has it, but for what git ignores. `fresh`: without that too. @param {Ctx} ctx @param {string} repo @param {string} dir @param {string} sha @param {boolean} fresh */
async function worktreeAt(ctx, repo, dir, sha, fresh) {
  const drop = async () => {
    await ctx.run("git", ["worktree", "remove", "--force", "--force", dir], { cwd: repo });
    // Nothing of anybody's is in it: only this module writes there, and a half one stands in the way.
    await rm(dir, { recursive: true, force: true });
    await ctx.run("git", ["worktree", "prune"], { cwd: repo });
  };
  const there = !fresh && await exists(dir);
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
  const config = await loadConfig(repo), jobDir = join(repo, folder), dir = join(await worktreeBase(ctx, repo), `factory-${name}`), job = standIn(name, config.mainBranch);
  await mkdir(jobDir, { recursive: true }).catch(() => {});
  const blocked = await blockedAt(repo, jobDir);
  if (blocked) throw new FactoryError(`${blocked} ${NOT_A_FOLDER}: replace it with a real folder, then run ${command}`, 3);
  await worktreeAt(ctx, repo, dir, sha, fresh);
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

/** What is red in it, a step that did not run too. @param {Pick<CheckData, "steps"|"notRun">} data @returns {import("./board.js").Red["steps"]} */
export const redSteps = ({ steps, notRun = [] }) => [...steps.filter((st) => st.code !== 0), ...notRun].map(({ component, kind, command }) => ({ component, kind, command }));
