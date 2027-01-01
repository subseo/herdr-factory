// A job's size and type: the size from the board once factory status set or factory go fixed it
// there, else (jobs started before) from JOB/status/lead.json; the type the same way.
import { join } from "node:path";
import { findJob, readBoard } from "./board.js";
import { briefPath } from "./briefs.js";
import { capPath } from "./capabilities.js";
import { FactoryError } from "./errors.js";
import { typeOf } from "./job-label.js";
import { brokenMessage, readStatus } from "./status-file.js";
import { isTestTaskId } from "./test-tasks.js";

export const SIZES = ["S", "M", "L"];
/** Every size from small to big: a job's size only grows along it (factory status set). */
export const SIZE_ORDER = ["S", "M", "L", "XL"];

/** A broken lead.json exits 3 unless the board has the size: it must never turn an L job into an M job.
 *  @param {string} repo @param {string} id @returns {Promise<{size: "S"|"M"|"L", type: string}>} */
export async function jobMeta(repo, id) {
  const job = findJob(await readBoard(repo), id);
  const lead = await readStatus(join(repo, "factory/jobs", id), "lead");
  // XL means "split it": the manager splits the job, and until then it gets every L check (the
  // strictest size), so growing to XL never skips the spec check. The board's XL wins over
  // lead.json, which an agent can edit by hand.
  const board = job.size === "XL" ? "L" : typeof job.size === "string" && SIZES.includes(job.size) ? job.size : null;
  if (!board && lead.broken) throw new FactoryError(brokenMessage(id, "lead"), 3);
  const own = typeof lead.data.size === "string" && SIZES.includes(lead.data.size) ? lead.data.size : "M";
  const size = /** @type {"S"|"M"|"L"} */ (board ?? own);
  return { size, type: typeOf(job, lead.data) ?? "feature" };
}

/**
 * Does the task work in the job worktree, without a branch and a worktree of its own? In a small job, and for good once it
 * began there: the size may grow while it is built. Never the test-writer's. @param {string} repo @param {string} id @param {string} taskId
 */
export async function worksInJob(repo, id, taskId) {
  const here = findJob(await readBoard(repo), id).inJobWorktree?.includes(taskId) || (await jobMeta(repo, id)).size === "S";
  // plan.md is read last: a broken line in it must not stop the check of another task.
  return here && !(await isTestTaskId(join(repo, "factory/jobs", id), taskId));
}

/** A night run's questions with the human's answers. @param {string} repo @param {string} run */
export const nightFile = (repo, run) => join(repo, "factory/night", run, "questions.md");

/**
 * The lines of an agent's first message that name the documents the job was asked from, empty when it has none.
 * @param {string} repo @param {import("./board.js").Job} job @returns {string[]}
 */
export const sourceLines = (repo, job) => [
  ...(job.capability ? [`Capability: ${capPath(repo, job.capability)} (your feature: ### ${job.feature.split(" – ")[0]}).`] : []),
  ...(job.brief ? [`Brief: ${briefPath(repo, job.brief)}.`] : []),
  ...(job.night ? [`Night: ${nightFile(repo, job.night)}.`] : [])];
