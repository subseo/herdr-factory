// The merge queue: one job merges at a time, the next one starts when none does.
import { readBoard, updateBoard } from "./board.js";
import { loadConfig } from "./config.js";
import { pausedJobs, tellLead } from "./restart.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./board.js").Job} Job */

/**
 * No job merging and a job in the queue: the first one starts its rebase. A paused one is passed, so it does not stop the others. A send that still fails after its retries goes into `warnings`.
 * @param {Ctx} ctx @param {string} repo @param {string[]} [warnings] @returns {Promise<string|null>} the job now merging
 */
export async function advanceMergeQueue(ctx, repo, warnings = []) {
  const { mainBranch } = await loadConfig(repo);
  /** @type {Job|null} */
  let next = null;
  const paused = await pausedJobs(ctx, repo, await readBoard(repo));
  await updateBoard(repo, (b) => {
    next = null;
    if (b.jobs.some((j) => j.stage === "merging")) return;
    next = b.jobs.find((j) => j.id === b.mergeQueue.find((q) => b.jobs.some((j) => j.id === q && j.stage === "merge-queue" && !paused.has(q)))) ?? null;
    if (next) next.stage = "merging";
  });
  if (!next) return null;
  const job = /** @type {Job} */ (next);
  const w = await tellLead(ctx, repo, job.id, `rebase onto ${mainBranch} and rerun what changed`);
  if (w) warnings.push(w);
  return job.id;
}
