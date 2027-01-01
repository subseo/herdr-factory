// The merge queue: one job merges at a time, the next one starts when none does.
import { readBoard, updateBoard } from "./board.js";
import { loadConfig } from "./config.js";
import { goesBefore } from "./night.js";
import { pausedJobs, tellLead } from "./restart.js";
import { mayMerge } from "./staging.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./board.js").Job} Job */

/** Each merge costs the next job a rebase and a full check, so jobs that only fill a slot of a night run merge last. @param {import("./board.js").Board} b @param {Job} job */
export function enqueueMerge(b, job) {
  if (b.mergeQueue.includes(job.id)) return;
  const at = b.mergeQueue.findIndex((q) => b.jobs.some((j) => j.id === q && goesBefore(job, j) && j.stage === "merge-queue"));
  b.mergeQueue.splice(at < 0 ? b.mergeQueue.length : at, 0, job.id);
}

/**
 * No job merging and a job in the queue: the first one that may merge starts its rebase, a repair of staging before all others. A paused one is passed, so it does not stop the others.
 * While staging is red or waits for its check nobody else gets the turn: a rebase and a check now would be for nothing. A send that still fails after its retries goes into `warnings`.
 * @param {Ctx} ctx @param {string} repo @param {string[]} [warnings] @returns {Promise<string|null>} the job now merging
 */
export async function advanceMergeQueue(ctx, repo, warnings = []) {
  const config = await loadConfig(repo);
  /** @type {Job|null} */
  let next = null;
  const paused = await pausedJobs(ctx, repo, await readBoard(repo));
  await updateBoard(repo, (b) => {
    next = null;
    if (b.jobs.some((j) => j.stage === "merging")) return;
    const waiting = b.mergeQueue.flatMap((q) => b.jobs.filter((j) => j.id === q && j.stage === "merge-queue" && !paused.has(q) && mayMerge(b, config, j)));
    next = waiting.find((j) => j.repair) ?? waiting[0] ?? null;
    if (next) next.stage = "merging";
  });
  if (!next) return null;
  const job = /** @type {Job} */ (next);
  const w = await tellLead(ctx, repo, job.id, `rebase onto ${config.mainBranch} and rerun what changed`);
  if (w) warnings.push(w);
  return job.id;
}
