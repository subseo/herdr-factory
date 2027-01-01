// The look: while the human is there (modes manual and supervised, src/mode.js), a job that changed what somebody sees waits for them before its merge. They see more than
// a UI test does, and the lead still has the job open, so a wish is a rework and no follow-up job. factory approve asks the branch itself, whatever the job's files say.
import { TEST_FILES } from "./affected.js";
import { readBoard, updateBoard } from "./board.js";
import { loadConfig } from "./config.js";
import { matchesAny } from "./glob.js";
import { advanceMergeQueue, enqueueMerge } from "./merge-queue.js";
import { hasHuman, jobMode } from "./mode.js";
import { MANUAL_CHECK, manualLines } from "./questions.js";
import { readPlainText } from "./files.js";
import { irregularJobDir, mainSha } from "./repo.js";
import { pausedJobs } from "./restart.js";
import { diffFiles } from "./staging.js";
import { join } from "node:path";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./board.js").Job} Job */

/** The files somebody sees the result of: those the ui or ux reviewer's paths name, but no tests. Also for a small job, which has no such reviewer. @param {import("./config.js").ProjectConfig} config @param {string[]} files */
export const visibleFiles = ({ reviewers }, files) => files.filter((f) => matchesAny(f, [...reviewers.ui?.paths ?? [], ...reviewers.ux?.paths ?? []]) && !matchesAny(f, TEST_FILES));

/** The commit at the end of a job's branch. @param {Ctx} ctx @param {string} repo @param {Job} job */
export const tipOf = async (ctx, repo, job) => (await ctx.run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${job.branch}^{commit}`], { cwd: repo })).stdout.trim() || null;

/** The files the human has to look at before this job merges; none: they have, are not there, or there is nothing to see. @param {Ctx} ctx @param {string} repo @param {import("./board.js").Board} board @param {Job} job */
export async function lookFiles(ctx, repo, board, job) {
  return hasHuman(jobMode(board, job, ctx.now())) ? visibleSince(ctx, repo, job, job.lookedAt) : [];
}

/** What the job changed that somebody sees: all of it, or what is another way now than at the commit they saw. @param {Ctx} ctx @param {string} repo @param {Job} job @param {string|undefined} seen */
export async function visibleSince(ctx, repo, job, seen) {
  const config = await loadConfig(repo), tip = await tipOf(ctx, repo, job);
  if (!tip || seen === tip) return [];
  const files = visibleFiles(config, await diffFiles(ctx, repo, await mainSha(ctx, repo, config.mainBranch), tip));
  // A commit nobody has any more says nothing about what they saw.
  const since = seen && files.length ? await diffFiles(ctx, repo, seen, tip).catch(() => null) : null;
  return since ? files.filter((f) => since.includes(f)) : files;
}

/** Inside the board's lock: whether the job still waits for the look, for who lets it go and for the release's report. @param {Job} job @param {string[]} files of lookFiles */
export function markLook(job, files) {
  if (files.length) job.lookDue = true;
  else delete job.lookDue;
  delete job.lookAt;
}

/**
 * The human does not look at each job any more: those that wait only for that go on to their merge. Not one whose approver wants something tried by hand.
 * @param {Ctx} ctx @param {string} repo @returns {Promise<{gone: string[], warnings: string[]}>}
 */
export async function letLooksGo(ctx, repo) {
  const board = await readBoard(repo), paused = await pausedJobs(ctx, repo, board);
  const waits = (/** @type {Job} */ j) => j.stage === "needs-human" && j.waitingFor === MANUAL_CHECK && j.lookDue === true && !j.parked;
  /** @type {Map<string, string>} */
  const free = new Map();
  for (const job of board.jobs.filter((j) => waits(j) && !paused.has(j.id) && !hasHuman(jobMode(board, j, ctx.now())))) {
    const tip = await tipOf(ctx, repo, job);
    // Nobody can read what the approver wants: then the human does.
    const decision = await irregularJobDir(repo, job.id) ? null : await readPlainText(join(repo, "factory/jobs", job.id, "decision.md")).catch(() => null);
    if (tip && job.gatePassed === tip && decision !== null && !manualLines(decision).length) free.set(job.id, tip);
  }
  /** @type {string[]} */
  let gone = [];
  /** @type {string[]} */
  const warnings = [];
  if (!free.size) return { gone, warnings };
  await updateBoard(repo, (b) => {
    gone = [];
    for (const job of b.jobs) {
      if (!free.has(job.id) || !waits(job) || job.gatePassed !== free.get(job.id)) continue;
      job.stage = "merge-queue";
      job.waitingFor = null;
      enqueueMerge(b, job);
      gone.push(job.id);
    }
  });
  if (gone.length) await advanceMergeQueue(ctx, repo, warnings);
  return { gone, warnings };
}

/** For the text of the command that did it. @param {string[]} gone */
export const goneLine = (gone) => gone.length ? [`without the human's look to the merge: ${gone.join(", ")}`] : [];
