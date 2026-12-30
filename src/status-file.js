// The agents' status files JOB/status/<agent>.json: one reader that tells a broken file from a
// missing one, and writes inside a lock. A broken file (not a JSON object) is never overwritten
// by a merge: agents edit these files by hand, and a sed that broke lead.json once made the CLI
// rewrite it with only its new fields, so the job's size and tasks were gone.
import { basename, join } from "node:path";
import { constants } from "node:fs";
import { open, rename } from "node:fs/promises";
import { FactoryError } from "./errors.js";
import { writeJsonAtomic } from "./files.js";
import { withLock } from "./lock.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {{exists: boolean, broken: boolean, data: Record<string, unknown>}} Status */
/** @typedef {"throw"|"skip"|"replace"|"move"} OnBroken */

/** What `factory status set` accepts (the other fields belong to the CLI: tasks, pendingReport, terminal, updated). */
export const STATUS_KEYS = ["stage", "round", "size", "type", "sizeWhy", "state", "done", "doing", "next"];
export const STAGES = ["diagnose", "spec", "audit", "plan", "waiting", "build", "integrate", "review", "polish", "approve",
  "merge-queue", "merging", "needs-human", "merged", "split"];
export const AGENT_STATES = ["queued", "working", "blocked", "done"];

/** The charset of an agent name (as in factory status set): no "/" or "..", so a path stays inside JOB/status. */
export const AGENT_NAME = /^[a-z0-9-]+$/;

/** @param {string} jobDir @param {string} agent */
function statusPath(jobDir, agent) {
  if (!AGENT_NAME.test(agent)) throw new FactoryError(`agent "${agent}" is not a status file name: use a-z, 0-9 and -`, 2);
  return join(jobDir, "status", `${agent}.json`);
}

/** The exit-3 text for a broken status file. @param {string} jobId @param {string} agent */
export const brokenMessage = (jobId, agent) => `JOB/status/${agent}.json is not valid JSON: factory status set ${jobId} ${agent} `
  + "--reset <key>=<value>… (then set stage, round, size, type again)";

/**
 * A missing file is empty; text that does not parse, JSON that is not an object ([], "x", null),
 * and a path that is not a regular file (a link, folder or FIFO) are broken with empty data. The
 * file is opened without following a link (O_NOFOLLOW; O_NONBLOCK so a FIFO does not block) and
 * the open file is checked, so nothing is ever read through a link an agent put there.
 * @param {string} jobDir @param {string} agent @returns {Promise<Status>}
 */
export async function readStatus(jobDir, agent) {
  const path = statusPath(jobDir, agent);
  const broken = { exists: true, broken: true, data: {} };
  let fh;
  try { fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { exists: false, broken: false, data: {} };
    if (code === "ELOOP" || code === "EMLINK") return broken;
    throw e;
  }
  let text;
  try {
    if (!(await fh.stat()).isFile()) return broken;
    text = await fh.readFile("utf8");
  } finally { await fh.close(); }
  /** @type {unknown} */
  let data;
  try { data = JSON.parse(text); } catch { data = null; }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return broken;
  return { exists: true, broken: false, data: /** @type {Record<string, unknown>} */ (data) };
}

/** Exit 3 when the file is broken. @param {string} jobDir @param {string} jobId @param {string} agent */
export async function assertStatusReadable(jobDir, jobId, agent) {
  if ((await readStatus(jobDir, agent)).broken) throw new FactoryError(brokenMessage(jobId, agent), 3);
}

/** A read that decides a step: a broken file refuses. @param {string} jobDir @param {string} agent */
async function readValid(jobDir, agent) {
  const s = await readStatus(jobDir, agent);
  if (s.broken) throw new FactoryError(brokenMessage(basename(jobDir), agent), 3);
  return s.data;
}

/**
 * Reads and writes the file inside its lock. `change` gets the current fields (empty for a
 * missing or broken file) and returns the fields to set, or null to write nothing.
 * @param {Ctx} ctx @param {string} jobDir @param {string} agent
 * @param {(old: Record<string, unknown>) => Record<string, unknown>|null} change @param {OnBroken} onBroken
 * @returns {Promise<{written: boolean, warning: string|null}>}
 */
async function updateStatus(ctx, jobDir, agent, change, onBroken) {
  const path = statusPath(jobDir, agent);
  const jobId = basename(jobDir);
  return withLock(`${path}.lock`, async () => {
    const old = await readStatus(jobDir, agent);
    if (old.broken && onBroken === "throw") throw new FactoryError(brokenMessage(jobId, agent), 3);
    // "move" is --reset: only a broken file may be moved aside (to <file>.broken, replacing an older one).
    if (onBroken === "move") {
      if (!old.broken) throw new FactoryError(`JOB/status/${agent}.json of ${jobId} is not broken: run factory status set ${jobId} ${agent} <key>=<value>… without --reset`, 2);
      await rename(path, `${path}.broken`);
    }
    if (old.broken && onBroken === "skip")
      return { written: false, warning: `status/${agent}.json of ${jobId} is not valid JSON: left as it is` };
    const fields = change(old.data);
    if (!fields) return { written: false, warning: null };
    await writeJsonAtomic(path, { ...old.data, ...fields, updated: ctx.now().toISOString() });
    return { written: true, warning: null };
  }, `JOB/status/${agent}.json of ${jobId} is locked by another factory command (${path}.lock)`);
}

/**
 * Sets `fields` and `updated`, keeping every other field. A broken file: "throw" (default) exits
 * 3, "skip" leaves it and returns a warning, "replace" writes only `fields` and `updated`, "move"
 * (--reset) first moves the broken file to `<file>.broken` and exits 2 when the file is not broken.
 * @param {Ctx} ctx @param {string} jobDir @param {string} agent @param {Record<string, unknown>} fields
 * @param {{onBroken?: OnBroken}} [opts] @returns {Promise<{written: boolean, warning: string|null}>}
 */
export const writeStatus = (ctx, jobDir, agent, fields, { onBroken = "throw" } = {}) =>
  updateStatus(ctx, jobDir, agent, () => fields, onBroken);

/** Stages the manager's commands set on the board: the lead's own file is behind then. */
const MANAGER_STAGES = ["merge-queue", "merging", "needs-human", "merged"];
/** The lead still says it waits, but the board let the job go on. @param {{waitingFor?: string|null}} job @param {Record<string, any>} lead its status file */
export const isStaleWait = (job, lead) => lead.stage === "waiting" && !job.waitingFor;
/** The stage to show: the lead's file is finer than the board. @param {{stage: string, waitingFor?: string|null}} job @param {Record<string, any>} lead its status file @returns {string} */
export const shownStage = (job, lead) => MANAGER_STAGES.includes(job.stage) || isStaleWait(job, lead) ? job.stage : lead.stage ?? job.stage;

/**
 * A report `factory report` could not deliver. The lead's stays in status/lead.json until a later
 * report is delivered or the manager answers it (hold, approve, rework); a developer's stays in
 * status/developer-<task>.json until its next delivered report or `factory task merge`.
 * @typedef {{text: string, to: string|null, since: string, tries: number, error: string}} PendingReport
 */

/** Exit 3 on a broken file. @param {string} jobDir @param {string} [agent] "lead" (default) or "developer-<task>" @returns {Promise<PendingReport|null>} */
export const readPendingReport = async (jobDir, agent = "lead") =>
  /** @type {PendingReport|null} */ ((await readValid(jobDir, agent)).pendingReport ?? null);

/**
 * Sets pendingReport to null when it is set; writes nothing otherwise. A broken file is left as
 * it is: the warning comes back for the command's output.
 * @param {Ctx} ctx @param {string} jobDir @param {string} [agent] @returns {Promise<string|null>}
 */
export const clearPendingReport = async (ctx, jobDir, agent = "lead") =>
  (await updateStatus(ctx, jobDir, agent, (old) => (old.pendingReport ? { pendingReport: null } : null), "skip")).warning;

/** Exit 3 on a broken lead.json. @param {string} jobDir @returns {Promise<Record<string,string>>} */
export const readLeadTasks = async (jobDir) => /** @type {Record<string,string>} */ ((await readValid(jobDir, "lead")).tasks ?? {});

/** The read and the write of `tasks` in one lock; exit 3 on a broken lead.json.
 *  @param {Ctx} ctx @param {string} jobDir @param {string} taskId @param {string} state */
export async function setLeadTask(ctx, jobDir, taskId, state) {
  await updateStatus(ctx, jobDir, "lead",
    (old) => ({ tasks: { .../** @type {Record<string,string>} */ (old.tasks ?? {}), [taskId]: state } }), "throw");
}
