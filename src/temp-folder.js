// The temp folder of a job, with one part per task: ~/.cache/factory/tmp/<code><job number>/<t<n>|job>. The CLI makes it and gives it to every
// run and agent as TMPDIR (test steps get one in RAM when there is room: src/ram-temp.js); src/old-data.js deletes it. On disk, because /tmp is
// often a tmpfs, so RAM; short, because a socket's path may have 107 characters, and browsers put sockets there.
import { chmod, lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { FactoryError, sandboxDenied } from "./errors.js";
import { blockedAt, oneLine, readPlainText, writeJsonAtomic } from "./files.js";
import { isName, jobNames, jobNumber } from "./names.js";
import { projectCode } from "./project-code.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {{id: string, lead?: string|null}} JobName */
/** @typedef {{repo: string, job: string}} Owner `repo`: its real path */

/** How texts show the folder of all jobs. */
export const TEMP_SHOWN = "~/.cache/factory/tmp";
/** The part of everybody who works in the job worktree. */
export const JOB_PART = "job";

/** @param {string} home */
export const tempRoot = (home) => join(home, ".cache/factory/tmp");
/** A task's part: its number. assertTaskNumbers (src/plan.js) refuses two tasks with the same one. @param {string} taskId */
export const taskPart = (taskId) => taskId.split("-")[0];

/** The job's folder name: the code and number of its terminal names; a job from before the codes gets the project's. @param {Ctx} ctx @param {string} repo @param {JobName} job */
export const tempName = async (ctx, repo, job) => `${jobNames(job).code ?? await projectCode(ctx, repo)}${jobNumber(job.id)}`;

/** Can a folder of this name be the job's? The code before the number may have changed. @param {string} name @param {string} jobId */
export const fitsJob = (name, jobId) => /^[a-z0-9]{2}/.test(name) && name.slice(2) === jobNumber(jobId);

/** Whose folder it is; null: it does not say. The name proves nothing: codes can be given anew. Any agent can write the file, and what it says
 *  goes into lines a model reads: so only what has the form of a path and of a job. @param {string} folder a job's @returns {Promise<Owner|null>} */
export async function readOwner(folder) {
  try {
    const { repo, job } = JSON.parse((await readPlainText(join(folder, "owner.json"))) ?? "null") ?? {};
    return typeof repo === "string" && repo === oneLine(repo) && typeof job === "string" && isName(job) ? { repo, job } : null;
  } catch { return null; }
}

/** Makes one folder for this user only, and refuses one that is there but is none, or is somebody else's. @param {string} path */
export async function makeOwn(path) {
  await mkdir(path, { mode: 0o700 }).catch((e) => { if (e.code !== "EEXIST") throw e; });
  const st = await lstat(path);
  if (!st.isDirectory() || st.uid !== (process.getuid?.() ?? st.uid))
    throw new FactoryError(`${path} is not a real folder of yours (a symlink, a file or another user's): remove it, then run the command again`, 3);
  if (st.mode & 0o077) await chmod(path, 0o700);
}

/**
 * The folder of a part of a job, made when it is missing.
 * @param {Ctx} ctx @param {string} repo @param {JobName} job @param {string} part taskPart or JOB_PART @returns {Promise<string>}
 */
export async function useTemp(ctx, repo, job, part) {
  const folder = join(tempRoot(ctx.home), await tempName(ctx, repo, job));
  try { return await makeTemp(ctx, repo, job, folder, part); }
  catch (e) {
    if (e instanceof FactoryError) throw e;
    const { code, message } = /** @type {NodeJS.ErrnoException} */ (e);
    throw sandboxDenied(e, folder) ?? new FactoryError(`the temp folder ${folder} cannot be made (${code ?? message})`, 1);
  }
}

/** @param {Ctx} ctx @param {string} repo @param {JobName} job @param {string} folder the job's @param {string} part */
async function makeTemp(ctx, repo, job, folder, part) {
  const root = tempRoot(ctx.home), path = join(folder, part);
  const cache = join(ctx.home, ".cache");
  // The user may have linked ~/.cache itself.
  const blocked = await blockedAt(cache, path);
  if (blocked) throw new FactoryError(`${blocked} is not a real folder (a symlink or a file): remove it, then run the command again`, 3);
  await mkdir(join(cache, "factory"), { recursive: true });
  await makeOwn(root);
  await makeOwn(folder);
  const own = { repo: await realpath(repo), job: job.id }, owner = await readOwner(folder);
  if (owner && (owner.repo !== own.repo || owner.job !== own.job))
    throw new FactoryError(`${folder} belongs to job ${owner.job} of ${owner.repo}: when that job is done, delete the folder, then run the command again`, 3, { folder, owner });
  // Two commands at once write the same.
  if (!owner) await writeJsonAtomic(join(folder, "owner.json"), own);
  await makeOwn(path);
  return path;
}

/** What a run gets. @param {string} dir */
export const tempEnv = (dir) => ({ TMPDIR: dir });
/** What a Claude agent gets: its scratchpad and its background output go below CLAUDE_CODE_TMPDIR. @param {string} dir */
export const agentTempEnv = (dir) => ({ ...tempEnv(dir), CLAUDE_CODE_TMPDIR: dir });

/** A longer path leaves too little for a socket in it. */
const MAX_PATH = 60;
/** factory doctor's hint; null: short enough. @param {string} home */
export function tempHint(home) {
  const longest = join(tempRoot(home), "xx999", "t99").length;
  return longest <= MAX_PATH ? null
    : `hint: the jobs' temp folder ${TEMP_SHOWN} is ${longest} characters long: a program that puts a socket there may fail (at most 107 characters for all)`;
}
