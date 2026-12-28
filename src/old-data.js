// Deletes what a job no longer needs: a merged task's temp files and build folders, an ended job's temp folder, and the screenshots of jobs merged
// two weeks ago. Only the board says that a job is done; what is in use, a link, somebody else's or not known to be ours stays. Nothing here
// fails its command: what cannot go is `kept` or a warning.
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { readBoard } from "./board.js";
import { blockedAt, oneLine, someOf } from "./files.js";
import { hcList, ownTerminal } from "./herdr.js";
import { jobTerminals } from "./job-terminals.js";
import { partsOf, runName } from "./leftovers.js";
import { jobNames } from "./names.js";
import { irregularJobDir, jobDirs, jobPaths, worktreeBase } from "./repo.js";
import { machineChecks } from "./running-checks.js";
import { readStatus } from "./status-file.js";
import { fitsJob, readOwner, taskPart, tempName, tempRoot } from "./temp-folder.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./board.js").Job} Job */
/** @typedef {{kind: "temp"|"build"|"screenshots", name: string, path: string, kb: number}} Cleaned `kb`: what du counts; blocks shared with other
 *   files do not come free */
/** @typedef {{path: string, why: string, failed?: true}} Kept `failed`: it should have gone */
/** @typedef {{cleaned: Cleaned[], kept: Kept[]}} Result */

const NOT_REAL = "a symlink or a file, not a real folder";
/** @param {string} path @param {string} reason @returns {Kept} */
export const notDeleted = (path, reason) => ({ path, why: `it cannot be deleted (${reason})`, failed: true });

/** @param {Ctx} ctx @param {string} path @returns {Promise<number>} */
async function sizeOf(ctx, path) {
  const { stdout } = await ctx.run("du", ["-skx", "--", path]);
  return Number.parseInt(stdout, 10) || 0;
}

/** Seconds podman gets: it has hung on this machine before, and a merge must not hang with it. */
const PODMAN_S = 600;
/** Where it did hang: the next path does not wait for it again. @type {WeakSet<Ctx>} */
const podmanHung = new WeakSet();

/** Deletes a path, never what a link in it points to. @param {Ctx} ctx @param {string} path an absolute one @returns {Promise<string|null>} why it is still there */
export async function remove(ctx, path) {
  const go = () => rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).then(() => null, (e) => String(e.code ?? e.message));
  let failed = await go();
  if (failed === null || !(await lstat(path).catch(() => null))?.isDirectory()) return failed;
  // A test may have left a folder nobody may write to. Only folders: a file may share its rights with one elsewhere (a hard link).
  await ctx.run("find", [path, "-xdev", "-type", "d", "!", "-perm", "-700", "-exec", "chmod", "u+rwx", "{}", ";"]);
  failed = await go();
  if (failed === null || podmanHung.has(ctx)) return failed;
  // What a container wrote belongs to a sub-uid of this user: only inside podman's user namespace may this user delete it. Whatever the error
  // is: node says ENOTDIR of a sticky folder.
  const { code } = await ctx.run("timeout", [String(PODMAN_S), "podman", "unshare", "rm", "-rf", "--one-file-system", "--", path]);
  if (code === 124) podmanHung.add(ctx);
  return lstat(path).then(() => failed, (e) => e.code === "ENOENT" ? null : failed);
}

/** Deletes a job's folder, its owner.json last: what cannot go (a container's user wrote it) is still known as the job's the next time.
 *  @param {Ctx} ctx @param {string} folder @returns {Promise<string|null>} */
async function removeOwned(ctx, folder) {
  /** @type {string|null} */
  let failed = null;
  for (const name of await readdir(folder)) if (name !== "owner.json") failed = await remove(ctx, join(folder, name)) ?? failed;
  return failed ?? remove(ctx, folder);
}

/** @param {string} dir @returns {Promise<string[]>} the real folders in it */
const foldersIn = async (dir) => (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => join(dir, e.name));

/** The folders a living Claude session writes to, and those above them: it does not make them again (seen on 2026-12-26). @param {string} part */
async function sessionFolders(part) {
  /** @type {Set<string>} */
  const stay = new Set();
  for (const claude of (await foldersIn(part)).filter((p) => /^claude-\d+$/.test(relative(part, p))))
    for (const project of await foldersIn(claude))
      for (const session of await foldersIn(project))
        for (const own of (await foldersIn(session)).filter((p) => ["scratchpad", "tasks"].includes(relative(session, p))))
          for (const p of [claude, project, session, own]) stay.add(p);
  return stay;
}

/** Empties a folder but for the folders in `stay`. @param {Ctx} ctx @param {string} dir @param {Set<string>} stay @returns {Promise<string|null>} */
async function empty(ctx, dir, stay) {
  /** @type {string|null} */
  let failed = null;
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    failed = (stay.has(path) ? await empty(ctx, path, stay) : await remove(ctx, path)) ?? failed;
  }
  return failed;
}

/**
 * The job's temp folder, when it is there. @param {Ctx} ctx @param {string} repo @param {Job} job @param {string} [name] the folder's, when it is known
 * @returns {Promise<{folder: string, name: string, why: string|null}|null>} `why`: it must stay
 */
async function jobFolder(ctx, repo, job, name) {
  name ??= await tempName(ctx, repo, job);
  const folder = join(tempRoot(ctx.home), name);
  const st = await lstat(folder).catch(() => null);
  if (!st) return null;
  const owner = await readOwner(folder);
  const why = await blockedAt(join(ctx.home, ".cache"), folder) ? NOT_REAL : st.uid !== (process.getuid?.() ?? st.uid) ? "another user's"
    : !owner ? "its owner.json does not say whose it is"
      : owner.repo !== await realpath(repo) || owner.job !== job.id ? `it belongs to job ${owner.job} of ${owner.repo}` : null;
  return { folder, name, why };
}

/**
 * The tasks the factory's runs of this job work for or wait with; null stands for the job itself. A waiting run has no process with FACTORY_RUN,
 * and a setup step holds no slot: so both are asked.
 * @param {Ctx} ctx @param {string} repo @param {string} id @returns {Promise<(string|null)[]>}
 */
async function runsOf(ctx, repo, id) {
  const own = await realpath(repo), { running, waiting } = await machineChecks(ctx, { usual: false });
  const held = [...running, ...waiting].filter((e) => e.project === own && e.job === id).map((e) => e.task ?? null);
  /** @type {(string|null)[]} */
  const left = [];
  for (const { run } of await ctx.factoryProcesses()) {
    const parts = partsOf(run);
    if (parts?.job === id && await realpath(parts.repo).catch(() => parts.repo) === own)
      left.push(runName(parts.name)?.task ?? null);
  }
  return [...held, ...left];
}

/** The folder one `seed` entry of project.json stands for: Cargo's whole target folder, else the entry itself. @param {string} dir */
function buildFolder(dir) {
  const parts = dir.split("/").filter((p) => p && p !== "."), target = parts.indexOf("target");
  return parts.slice(0, target < 0 ? undefined : target + 1).join("/");
}

/** Deletes the build folders of a task worktree. @param {Ctx} ctx @param {string} worktree @param {{dir: string}[]} entries @param {string} taskId @param {Result} result */
async function cleanBuild(ctx, worktree, entries, taskId, { cleaned, kept }) {
  for (const dir of new Set(entries.map((e) => buildFolder(e.dir)))) {
    const path = join(worktree, dir);
    if (!path.startsWith(worktree + sep) || !(await lstat(path).catch(() => null))) continue;
    const git = async (/** @type {string[]} */ ...args) => ctx.run("git", [...args, "--", dir], { cwd: worktree });
    const tracked = await git("ls-files");
    const why = await blockedAt(worktree, path) ? NOT_REAL
      : tracked.code !== 0 || tracked.stdout ? "git tracks files in it"
        : (await git("check-ignore", "-q")).code !== 0 ? "git does not ignore it" : null;
    if (why) { kept.push({ path, why }); continue; }
    const kb = await sizeOf(ctx, path), failed = await remove(ctx, path);
    if (failed) kept.push(notDeleted(path, failed));
    else cleaned.push({ kind: "build", name: `${dir} of ${taskPart(taskId)}`, path, kb });
  }
}

/** A lead merges on the developer's report, and the turn that sent it ends a moment later (0 to 10 s in 7 merges on 2026-12-26). */
const TURN_LOOKS = 15, TURN_LOOK_MS = 2000;

/**
 * After the merge of a task that has a worktree of its own: empties its temp folder and deletes its build folders. Its developer may get more work:
 * the worktree, the folder itself and the session's folders stay, and the next run copies the build folders again (warmBuild in src/seed.js).
 * @param {Ctx} ctx @param {string} repo @param {Job} job @param {string} taskId @param {{worktree: string, seed: {dir: string}[]}} opts @returns {Promise<Result>}
 */
export async function cleanTask(ctx, repo, job, taskId, { worktree, seed }) {
  /** @type {Result} */
  const result = { cleaned: [], kept: [] };
  const part = taskPart(taskId), names = jobNames(job);
  const terminals = [names.dev(taskId), names.testsOf(taskId)];
  const dirs = await jobDirs(ctx, repo, await worktreeBase(ctx, repo), job.id);
  if (!dirs.includes(worktree) || !(await lstat(worktree).catch(() => null))?.isDirectory())
    return { cleaned: [], kept: [{ path: worktree, why: `no worktree of ${job.id}` }] };
  const runs = async () => (await runsOf(ctx, repo, job.id)).some((t) => t !== null && taskPart(t) === part);
  const works = async () => (await hcList(ctx)).some((t) => t.status === "working" && terminals.some((name) => ownTerminal(t, name, dirs)));
  let looks = TURN_LOOKS;
  const busy = async (/** @type {string} */ what) => {
    let run = await runs(), working = !run && await works();
    for (; working && looks; looks--) {
      await ctx.sleep(TURN_LOOK_MS);
      run = await runs();
      working = !run && await works();
    }
    const why = run ? "a run of the factory uses it" : working ? "its developer is working" : null;
    if (why) result.kept.push({ path: worktree, why: `${what} stay until ${job.id} is done: ${why}` });
    return why !== null;
  };
  if (await busy("temp files and build folders")) return result;
  const own = await jobFolder(ctx, repo, job), path = own && join(own.folder, part);
  if (own && path && (await readdir(path).catch(() => [])).length) {
    const why = own.why ?? (await blockedAt(own.folder, path) ? NOT_REAL : null);
    if (why) result.kept.push({ path, why });
    else {
      const before = await sizeOf(ctx, path), failed = await empty(ctx, path, await sessionFolders(path));
      if (failed) result.kept.push(notDeleted(path, failed));
      result.cleaned.push({ kind: "temp", name: `${own.name}/${part}`, path, kb: Math.max(0, before - await sizeOf(ctx, path)) });
    }
  }
  // Emptying a big folder takes a moment, and a check may have begun in it.
  if (!(await busy("build folders"))) await cleanBuild(ctx, worktree, seed, taskId, result);
  return result;
}

/** The runs of agents that were just ended take a moment to end: so many looks, half a second apart. */
const LOOKS = 10;

/**
 * Deletes the temp folder of a job that has ended. @param {Ctx} ctx @param {string} repo @param {Job} job
 * @param {{wait?: boolean, dryRun?: boolean, name?: string}} [opts] `wait`: its terminals were ended just now; `name`: the folder's @returns {Promise<Result>}
 */
export async function cleanJob(ctx, repo, job, { wait = false, dryRun = false, name: known } = {}) {
  const own = await jobFolder(ctx, repo, job, known);
  if (!own) return { cleaned: [], kept: [] };
  const { folder: path, name } = own, stays = (/** @type {string} */ why) => ({ cleaned: [], kept: [{ path, why }] });
  if (own.why) return stays(own.why);
  for (let look = 1; (await runsOf(ctx, repo, job.id)).length; look++) {
    if (!wait || look > LOOKS) return stays("a run of the factory uses it: the next factory merge or factory cleanup --old looks again");
    await ctx.sleep(500);
  }
  const kb = await sizeOf(ctx, path), failed = dryRun ? null : await removeOwned(ctx, path);
  return failed ? { cleaned: [], kept: [notDeleted(path, failed)] } : { cleaned: [{ kind: "temp", name, path, kb }], kept: [] };
}

/** So long the screenshots of a merged job stay: the last ones a person looks at are those of a job merged just now. */
export const SCREENSHOT_DAYS = 14;

/** When a job was merged, epoch ms; NaN: not known. Before `mergedAt` only the cleanup after the merge wrote it down. @param {string} repo @param {Job} job */
async function mergedAt(repo, job) {
  if (job.mergedAt !== undefined) return Date.parse(job.mergedAt);
  const { data } = await readStatus(jobPaths(repo, "", job.id).dir, "lead");
  return data.stage === "merged" && typeof data.updated === "string" ? Date.parse(data.updated) : Number.NaN;
}

/** Deletes what the checks of a job left to look at, when it was merged long enough ago. @param {Ctx} ctx @param {string} repo @param {Job} job @param {boolean} dryRun @param {Result} result */
async function cleanScreenshots(ctx, repo, job, dryRun, { cleaned, kept }) {
  const { dir } = jobPaths(repo, "", job.id);
  if (!(ctx.now().getTime() - await mergedAt(repo, job) >= SCREENSHOT_DAYS * 24 * 60 * 60_000)) return;
  if (await irregularJobDir(repo, job.id)) { kept.push({ path: dir, why: NOT_REAL }); return; }
  let kb = 0, some = false;
  for (const name of (await readdir(dir).catch(() => [])).filter((n) => n === "screenshots" || n.startsWith("test-results-"))) {
    const path = join(dir, name);
    if (await blockedAt(dir, path)) { kept.push({ path, why: NOT_REAL }); continue; }
    kb += await sizeOf(ctx, path);
    const failed = dryRun ? null : await remove(ctx, path);
    if (failed) kept.push(notDeleted(path, failed));
    some ||= !failed;
  }
  if (some) cleaned.push({ kind: "screenshots", name: job.id, path: dir, kb });
}

/**
 * Deletes what the jobs of a repo that are done left: temp folders a crash or `merge --keep` left over, and old screenshots.
 * @param {Ctx} ctx @param {string} repo @param {{dryRun?: boolean}} [opts] `dryRun`: only say what would go @returns {Promise<Result>}
 */
export async function sweep(ctx, repo, { dryRun = false } = {}) {
  /** @type {Result} */
  const result = { cleaned: [], kept: [] };
  const root = tempRoot(ctx.home), own = await realpath(repo);
  // Before the board: a job made in between is not one the board does not know.
  const found = [];
  for (const path of (await foldersIn(root)).sort()) {
    const owner = await readOwner(path);
    if (!owner) result.kept.push({ path, why: "its owner.json does not say whose it is: delete the folder yourself when no job uses it" });
    // An agent can write owner.json: the name of the folder has the last word on the job.
    else if (owner.repo === own && !fitsJob(basename(path), owner.job)) result.kept.push({ path, why: `its owner.json names ${owner.job}, which has another number` });
    else if (owner.repo === own) found.push({ path, id: owner.job });
  }
  const { jobs } = await readBoard(repo);
  /** @type {import("./herdr.js").HcTerminal[]|string|null} */
  let live = null;
  for (const { path, id } of found) {
    const job = jobs.find((j) => j.id === id);
    if (!job) { result.kept.push({ path, why: `${id} is not on the board: delete the folder yourself when that job is done` }); continue; }
    if (job.stage !== "merged" && job.stage !== "split") continue;
    live ??= await hcList(ctx).catch((e) => /** @type {Error} */ (e).message);
    const open = typeof live === "string" ? [] : await jobTerminals(ctx, repo, job, { withLead: true, live });
    if (typeof live === "string" || open.length) {
      result.kept.push({ path, why: typeof live === "string" ? live : `${open[0].name} is still open` });
      continue;
    }
    const { cleaned, kept } = await cleanJob(ctx, repo, job, { dryRun, name: basename(path) });
    result.cleaned.push(...cleaned);
    result.kept.push(...kept);
  }
  for (const job of jobs) if (job.stage === "merged") await cleanScreenshots(ctx, repo, job, dryRun, result);
  return result;
}

/** The sweep beside another command: it never fails it, and names only what went and what should have.
 *  @param {Ctx} ctx @param {string} repo @param {{path: string}[]} [told] what the command names already
 *  @returns {Promise<{cleaned: Cleaned[], warnings: string[]}>} */
export async function sweepBeside(ctx, repo, told = []) {
  try {
    const { cleaned, kept } = await sweep(ctx, repo);
    return { cleaned, warnings: kept.filter((k) => k.failed && !told.some((t) => t.path === k.path)).map((k) => oneLine(`${k.path}: ${k.why}`)) };
  } catch (e) { return { cleaned: [], warnings: [`old data not cleaned: ${e instanceof Error ? e.message : String(e)}`] }; }
}

/** @param {number} kb */
const sizeText = (kb) => kb < 1024 ? "1 MB" : kb < 1024 ** 2 ? `${Math.round(kb / 1024)} MB` : `${(kb / 1024 ** 2).toFixed(kb < 10 * 1024 ** 2 ? 1 : 0)} GB`;

/** The one line about what went, none when nothing did. @param {Cleaned[]} cleaned @param {string} [verb] @returns {string[]} */
export function cleanedLine(cleaned, verb = "cleaned") {
  if (!cleaned.length) return [];
  const of = (/** @type {Cleaned["kind"]} */ kind) => cleaned.filter((c) => c.kind === kind).map((c) => c.name);
  const temp = of("temp"), build = of("build"), shots = of("screenshots");
  const parts = [...(temp.length ? [`temp folder${temp.length > 1 ? "s" : ""} ${someOf(temp, 3)}`] : []), ...(build.length ? [someOf(build, 3)] : []),
    ...(shots.length ? [`screenshots of ${shots.length === 1 ? shots[0] : `${shots.length} jobs`}`] : [])];
  return [oneLine(`${verb}: up to ${sizeText(cleaned.reduce((sum, c) => sum + c.kb, 0))} (${parts.join(", ")})`)];
}
/** One line per path, for factory cleanup --old. @param {Cleaned[]} cleaned */
export const pathLines = (cleaned) => cleaned.map((c) => oneLine(`  ${c.path}${c.kind === "screenshots" ? " (screenshots, test-results-*)" : ""}: ${sizeText(c.kb)}`));
/** Names of folders and entries are the agents' too, and the manager reads these lines: each stays one line. @param {Kept[]} kept */
export const keptLines = (kept) => kept.map((k) => oneLine(`kept ${k.path}: ${k.why}`));
