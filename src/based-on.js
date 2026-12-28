// A job that builds on another job's branch before that one is merged (the early start). `built` on the
// base: the commit its review started from, with a green check. `basedOn` on the waiting job: its branch
// holds that commit, code nobody approved yet. So while it is set, the job gets no review, no gate and no
// merge. Both are board fields the CLI sets inside the lock; nothing here trusts a file in JOB.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { findJob, readBoard, updateBoard } from "./board.js";
import { loadConfig } from "./config.js";
import { FactoryError } from "./errors.js";
import { jobNames } from "./names.js";
import { exists, isRegularFile, readJson } from "./files.js";
import { conflictFiles, git, jobPaths, mainSha, workingChanges, worktreeBase } from "./repo.js";

/** @typedef {import("./board.js").Board} Board */
/** @typedef {import("./board.js").Job} Job */
/** @typedef {{job: string, sha: string}} Base */

/** The job's last own check that ran at `head` (`check-<n>.json`, no task check) is green and ran without uncommitted changes.
 *  @param {string} jobDir @param {string} head @returns {Promise<boolean>} */
export async function greenCheckAt(jobDir, head) {
  const nums = (await readdir(jobDir).catch(() => [])).map((f) => /^check-(\d+)\.json$/.exec(f)?.[1]).filter(Boolean).map(Number);
  for (const n of nums.sort((a, b) => b - a)) {
    const path = join(jobDir, `check-${n}.json`);
    if (!(await isRegularFile(path))) return false;
    const c = await readJson(path, {}).catch(() => ({}));
    if (c?.head === head) return c.ok === true && c.clean === true;
  }
  return false;
}

/**
 * The files the job itself changed in `dir`, uncommitted ones too. Its branch also holds the base's commit and maybe
 * a newer main than the base has: a file counts only when it differs from both. The base's own changes were checked there.
 * @param {import("./ctx.js").Ctx} ctx @param {string} dir @param {Job} job @param {string} mainBranch @returns {Promise<string[]>}
 */
export async function ownChanges(ctx, dir, job, mainBranch) {
  const own = await workingChanges(ctx, dir, await mainSha(ctx, dir, mainBranch));
  if (!job.basedOn) return own;
  const since = new Set(await workingChanges(ctx, dir, job.basedOn.sha));
  return own.filter((f) => since.has(f));
}

/**
 * The commit the job's own work starts from: where it left main, or the merge that brought the base's commit in.
 * @param {import("./ctx.js").Ctx} ctx @param {string} dir @param {Job} job @param {string} mainBranch @returns {Promise<string>}
 */
export async function ownStart(ctx, dir, job, mainBranch) {
  const sha = job.basedOn?.sha;
  if (sha) {
    const merges = (await git(ctx, ["rev-list", "--first-parent", "--merges", "--parents", "HEAD", `^${sha}`], dir)).split("\n").map((l) => l.split(" "));
    const merge = merges.find((parents) => parents[2] === sha);
    if (merge) return merge[0];
  }
  return (await git(ctx, ["merge-base", await mainSha(ctx, dir, mainBranch), "HEAD"], dir)).trim();
}

/** The message for a job on a built base. @param {string} base */
export const goOnBase = (base) => `go – builds on ${base}, which is in review: its code is in your branch`;

/** The board's job a job builds on, null when it builds on none or that job is gone. @param {Pick<Board, "jobs">} board @param {Job} job */
const baseOf = (board, job) => board.jobs.find((j) => j.id === job.basedOn?.job) ?? null;

/** @param {Pick<Board, "jobs">} board @param {Job} job */
export const baseMerged = (board, job) => baseOf(board, job)?.stage === "merged";

/** Refuses (exit 3) while the job's branch may hold code of a job that is not merged. No-op without `basedOn`. @param {Board} board @param {Job} job */
export function assertBaseMerged(board, job) {
  if (!job.basedOn) return;
  const base = job.basedOn.job;
  throw new FactoryError(baseMerged(board, job)
    ? `${base} is merged: run factory job rebase ${job.id} first, then factory check ${job.id}`
    : `${job.id} builds on ${base}, which is not merged yet: it goes on after that merge`, 3, { basedOn: base });
}

/**
 * factory reviewers: refuses like assertBaseMerged; while the base is not merged the job also waits for it on the board,
 * so it holds no slot and the watch leaves it alone. The merge of the base wakes it (releaseBased in go.js).
 * @param {string} repo @param {string} id
 */
export async function assertReviewable(repo, id) {
  if (!findJob(await readBoard(repo), id).basedOn) return;
  /** @type {unknown} */ let refusal = null;
  await updateBoard(repo, (b) => {
    const job = findJob(b, id);
    refusal = null;
    try { assertBaseMerged(b, job); } catch (e) { refusal = e; }
    if (refusal && job.basedOn && !baseMerged(b, job)) {
      job.stage = "waiting";
      job.waitingFor = job.basedOn.job;
      refusal = new FactoryError(`${/** @type {Error} */ (refusal).message} – end your turn`, 3, { basedOn: job.basedOn.job, waitingFor: job.basedOn.job });
    }
  });
  if (refusal) throw refusal;
}

/** The commit is in the worktree's HEAD. @param {import("./ctx.js").Ctx} ctx @param {string} dir @param {string} sha a sha or a full ref */
export const inHead = async (ctx, dir, sha) => (await ctx.run("git", ["merge-base", "--is-ancestor", sha, "HEAD"], { cwd: dir })).code === 0;

/** A git merge there is not committed yet: somebody solves its conflicts. @param {import("./ctx.js").Ctx} ctx @param {string} dir */
export const mergeOpen = async (ctx, dir) => (await ctx.run("git", ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], { cwd: dir })).code === 0;

/**
 * Merges the base's built commit into the job branch, in the job worktree (its lead waits). Returns why it did not
 * work, null when it did. The board has `basedOn` already: a crash in between leaves a blocked job, never foreign code
 * without the mark. The caller takes the mark off for a returned reason, so that is only returned when the code is
 * surely not there; when that is unclear this throws and the mark stays.
 * @param {import("./ctx.js").Ctx} ctx @param {string} repo @param {string} id @param {Base} base @returns {Promise<string|null>}
 */
export async function mergeBuilt(ctx, repo, id, base) {
  const { worktree } = jobPaths(repo, await worktreeBase(ctx, repo), id);
  if (!(await exists(worktree))) return "it has no worktree";
  if (await mergeOpen(ctx, worktree)) return `a git merge is in progress in ${worktree}`;
  /** @type {string} */
  let problem;
  try {
    const r = await ctx.run("git", ["merge", "--no-ff", "--no-edit", "-m", `Merge ${base.job} (in review)`, base.sha], { cwd: worktree });
    if (r.code === 0) return null;
    const conflicts = await conflictFiles(ctx, worktree);
    await ctx.run("git", ["merge", "--abort"], { cwd: worktree });
    problem = conflicts.length ? `conflict in ${conflicts.join(", ")}` : r.stderr.trim() || "git merge failed";
  } catch (e) {
    problem = e instanceof Error ? e.message : String(e);
  }
  if (await inHead(ctx, worktree, base.sha)) return null;
  if (await mergeOpen(ctx, worktree)) throw new FactoryError(`${problem}; the merge of ${base.job} is still open in ${worktree}: run git merge --abort there, then factory go ${id} again`, 3);
  return problem;
}

/**
 * What to tell a job that has `basedOn` already and runs factory go again. Refuses when a crash left the base's code out.
 * @param {import("./ctx.js").Ctx} ctx @param {string} repo @param {Board} board @param {Job} job @returns {Promise<string>}
 */
export async function goAgain(ctx, repo, board, job) {
  const base = /** @type {Base} */ (job.basedOn);
  if (baseMerged(board, job)) return `go – factory job rebase ${job.id} first: ${base.job} is merged`;
  const { worktree } = jobPaths(repo, await worktreeBase(ctx, repo), job.id);
  if (!(await inHead(ctx, worktree, base.sha)))
    throw new FactoryError(`${job.id} builds on ${base.job}, but its code is not in the branch yet: run git merge --no-ff ${base.sha} in ${worktree}, then factory go ${job.id} again`, 3);
  return goOnBase(base.job);
}

/**
 * Takes `basedOn` off once the base is merged and main is in the job branch: from then on whatever is in the
 * branch and not in main shows in the job's own diff, and its review reads it (also a commit the base dropped before its merge). A job that waited for the base goes on to its review.
 * @param {import("./ctx.js").Ctx} ctx @param {string} repo @param {string} id @returns {Promise<boolean>} whether the job builds on nothing now
 */
export async function clearBase(ctx, repo, id) {
  const board = await readBoard(repo);
  const job = findJob(board, id);
  if (!job.basedOn) return true;
  if (!baseMerged(board, job)) return false;
  const main = await mainSha(ctx, repo, (await loadConfig(repo)).mainBranch);
  if ((await ctx.run("git", ["merge-base", "--is-ancestor", main, `refs/heads/${job.branch}`], { cwd: repo })).code !== 0) return false;
  await updateBoard(repo, (b) => {
    const j = findJob(b, id);
    if (j.stage === "waiting" && j.waitingFor === j.basedOn?.job) { j.stage = "review"; j.waitingFor = null; }
    delete j.basedOn;
  });
  return true;
}

/** Where the base stands, for status and the night report. @param {Pick<Board, "jobs">} board @param {Job} job @returns {string|null} */
export function baseLine(board, job) {
  if (!job.basedOn) return null;
  const base = baseOf(board, job);
  const where = !base ? "not on the board" : base.stage === "needs-human" ? (base.parked ? "is parked" : `waits in the ${base.waitingFor}`)
    : base.stage === "merged" ? "is merged" : `is in stage ${base.stage}`;
  return `builds on ${job.basedOn.job} (${where})`;
}

/** What to do about an open merge, for a message. */
export const FINISH_MERGE = "finish it (git commit) or drop it (git merge --abort), then";

/** Before the factory merges in a worktree: a failed merge is aborted, and that would throw away what somebody solves there.
 *  @param {import("./ctx.js").Ctx} ctx @param {string} dir */
export async function assertNoOpenMerge(ctx, dir) {
  if (await mergeOpen(ctx, dir)) throw new FactoryError(`a git merge is still open in ${dir}: ${FINISH_MERGE} run this again`, 3);
}

/**
 * A job that waits for another one is woken by that job's merge, hold or split. Null when that can still come; else (a crash in between, a
 * board changed by hand) why it cannot, and the command that wakes the job.
 * @param {Pick<Board, "jobs">} board @param {Job} job @returns {{why: string, run: string}|null}
 */
export function deadWait(board, job) {
  if (job.stage !== "waiting" || !job.waitingFor) return null;
  const other = board.jobs.find((j) => j.id === job.waitingFor);
  if (other && !["merged", "split"].includes(other.stage)) return null;
  const why = `${job.waitingFor} is ${other ? other.stage : "not on the board"}`;
  if (!job.basedOn) return { why, run: `factory go ${job.id}` };
  // It holds the other job's code. After the merge its lead brings main in; without a merge that code is nobody's any more.
  return { why, run: other?.stage === "merged" ? `hc send ${jobNames(job).lead} 'factory job rebase ${job.id} first: ${why}'`
    : `factory hold ${job.id} 'its base ${job.waitingFor} is gone', and ask the human` };
}
