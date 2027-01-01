// Where things are: the main checkout (REPO), herdr's worktree folder (WT), job and task paths.
import { lstat, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { FactoryError } from "./errors.js";
import { readJson } from "./files.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/** @param {Ctx} ctx @param {string[]} args @param {string} cwd */
export async function git(ctx, args, cwd) {
  const r = await ctx.run("git", args, { cwd });
  if (r.code !== 0) throw new FactoryError(`git ${args.join(" ")} failed in ${cwd}:\n${r.stderr.trim()}`);
  return r.stdout;
}

/**
 * The commit of the main branch, resolved by its full name: a tag or `refs/<name>` called like the
 * branch (any worktree can create one) would win over the branch for the short name.
 * @param {Ctx} ctx @param {string} cwd @param {string} mainBranch @returns {Promise<string>}
 */
export async function mainSha(ctx, cwd, mainBranch) {
  const r = await ctx.run("git", ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${mainBranch}^{commit}`], { cwd });
  if (r.code !== 0) throw new FactoryError(`the main branch ${mainBranch} has no commit (refs/heads/${mainBranch}): check mainBranch in factory/project.json`, 3);
  return r.stdout.trim();
}

/** The main checkout, also when called from inside one of its worktrees. */
/** @param {Ctx} ctx @param {string} [cwd] */
export async function repoRoot(ctx, cwd = ctx.cwd) {
  const r = await ctx.run("git", ["worktree", "list", "--porcelain"], { cwd });
  const line = r.code === 0 ? r.stdout.split("\n").find((l) => l.startsWith("worktree ")) : undefined;
  if (!line) throw new FactoryError(`not a git repository: ${cwd}`, 2);
  return line.slice("worktree ".length);
}

/** @param {Ctx} ctx @param {string} repo */
export async function worktreeBase(ctx, repo) {
  const settings = await readJson(join(ctx.home, ".config/herdr-app/settings.json"), {});
  const dir = settings?.worktrees?.directory;
  const base = typeof dir === "string" && dir ? dir.replace(/^~(?=\/|$)/, ctx.home) : join(ctx.home, ".herdr/worktrees");
  return join(base, basename(repo));
}

/** @param {string} repo @param {string} wtBase @param {string} jobId */
export const jobPaths = (repo, wtBase, jobId) =>
  ({ dir: join(repo, "factory/jobs", jobId), worktree: join(wtBase, `factory-${jobId}`), branch: `factory/${jobId}` });

/**
 * The first of REPO/factory/jobs and JOB that exists but is not a real folder (lstat: a symlink,
 * even to a folder; a file; a FIFO), as "factory/jobs" or "JOB"; null when both are real
 * folders or missing. A linked folder would make every lstat of a file in it pass.
 * @param {string} repo @param {string} id @returns {Promise<"factory/jobs"|"JOB"|null>}
 */
export async function irregularJobDir(repo, id) {
  const job = jobPaths(repo, "", id).dir;
  for (const [name, path] of /** @type {const} */ ([["factory/jobs", join(repo, "factory/jobs")], ["JOB", job]])) {
    const st = await lstat(path).catch(() => null);
    if (st && !st.isDirectory()) return name;
  }
  return null;
}

/**
 * Who factory/jobs, JOB and JOB/design are (lstat device and inode, "-" when missing or not a folder).
 * Node has no openat: factory merge compares this before and after it copies from JOB, so a folder
 * swapped for a link (or another folder) in between is noticed.
 * @param {string} repo @param {string} id @returns {Promise<string>}
 */
export async function jobFolderIds(repo, id) {
  const job = jobPaths(repo, "", id).dir;
  const ids = await Promise.all([join(repo, "factory/jobs"), job, join(job, "design")].map((p) =>
    lstat(p).then((st) => st.isDirectory() ? `${st.dev}:${st.ino}` : "-", () => "-")));
  return ids.join(" ");
}

/** @param {string} wtBase @param {string} jobId @param {string} taskId */
export const taskPaths = (wtBase, jobId, taskId) =>
  ({ worktree: join(wtBase, `factory-${jobId}-${taskId}`), branch: `factory/${jobId}-${taskId}` });

/** What the branch changed since it left `base`. A moved file counts with both names: its old component changed too.
 * @param {Ctx} ctx @param {string} dir @param {string} base */
export async function changedFiles(ctx, dir, base) {
  const out = await git(ctx, ["-c", "core.quotePath=false", "diff", "--no-renames", "--ignore-submodules=none", "--name-only", "-z", `${base}...HEAD`], dir);
  return out.split("\0").filter(Boolean);
}

/** @param {Ctx} ctx @param {string} dir @param {string[]} [except] */
export async function dirtyFiles(ctx, dir, except = []) {
  const out = await git(ctx, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], dir);
  /** @type {string[]} */
  const files = [];
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    files.push(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") i++; // the next part is the old name
  }
  return files.filter((f) => !except.includes(f));
}

/** The untracked files git does not ignore, relative to the worktree. @param {Ctx} ctx @param {string} dir */
export async function untrackedFiles(ctx, dir) {
  const out = await git(ctx, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], dir);
  return out.split("\0").filter((e) => e.startsWith("?? ")).map((e) => e.slice(3));
}

/**
 * The changes of the tracked files since HEAD, as git's own diff: a diff program or text filter of the user could write
 * something else at every call. @param {Ctx} ctx @param {string} dir
 */
export const trackedDiff = (ctx, dir) => git(ctx, ["diff", "HEAD", "--binary", "--no-ext-diff", "--no-textconv"], dir);

/** @param {Ctx} ctx @param {string} dir */
export async function currentBranch(ctx, dir) {
  // From the full ref: --abbrev-ref says "heads/main" when a tag `main` exists too. Detached: "HEAD".
  const r = await ctx.run("git", ["symbolic-ref", "--quiet", "HEAD"], { cwd: dir });
  return r.code === 0 ? r.stdout.trim().replace(/^refs\/heads\//, "") : "HEAD";
}

/** @param {Ctx} ctx @param {string} dir @param {string} [ref] */
export const headSha = async (ctx, dir, ref = "HEAD") => (await git(ctx, ["rev-parse", ref], dir)).trim();

/** Files with merge conflicts right now. @param {Ctx} ctx @param {string} dir */
export const conflictFiles = async (ctx, dir) =>
  (await git(ctx, ["diff", "--name-only", "-z", "--diff-filter=U"], dir)).split("\0").filter(Boolean);

/** @param {Ctx} ctx @param {string} repo @returns {Promise<{path: string, branch: string|null}[]>} */
export async function worktrees(ctx, repo) {
  const out = await git(ctx, ["worktree", "list", "--porcelain"], repo);
  return out.split("\n\n").filter(Boolean).map((block) => {
    const path = /^worktree (.*)$/m.exec(block)?.[1] ?? "";
    const branch = /^branch refs\/heads\/(.*)$/m.exec(block)?.[1] ?? null;
    return { path, branch };
  });
}

/** The factory branch a worktree is for. During a rebase git names none: then its folder tells it (jobPaths, taskPaths). @param {{path: string, branch: string|null}} w */
export const factoryBranch = ({ path, branch }) => branch ?? (basename(path).startsWith("factory-") ? `factory/${basename(path).slice("factory-".length)}` : null);

/**
 * The folders a job's terminals start in: REPO, the job worktree and its task worktrees, as git lists
 * them for this repo (by branch, so a task id needs no lookup). Not the computed paths: two repos
 * with the same folder name share a worktree base (worktreeBase), so a path there may be another
 * repo's. `ownTerminal` (src/herdr.js) checks terminal names against them.
 * @param {Ctx} ctx @param {string} repo @param {string} wtBase @param {string} jobId @returns {Promise<string[]>}
 */
export async function jobDirs(ctx, repo, wtBase, jobId) {
  const { branch } = jobPaths(repo, wtBase, jobId);
  const dirs = [repo];
  for (const w of await worktrees(ctx, repo)) {
    const own = factoryBranch(w);
    if (!own || (own !== branch && !own.startsWith(`${branch}-`))) continue;
    dirs.push(w.path);
    // git lists the real path; hc may report the folder as factory named it below a symlinked base.
    const named = join(wtBase, `factory-${own.slice("factory/".length)}`);
    if (named !== w.path && await realpath(named).catch(() => null) === await realpath(w.path).catch(() => w.path)) dirs.push(named);
  }
  return dirs;
}

/** Files changed since the merge-base with `base`: committed, staged, unstaged and untracked; a moved one with both names. */
/** @param {Ctx} ctx @param {string} dir @param {string} base */
export async function workingChanges(ctx, dir, base) {
  const mb = (await git(ctx, ["merge-base", base, "HEAD"], dir)).trim();
  const tracked = await git(ctx, ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", mb], dir);
  const untracked = await git(ctx, ["ls-files", "--others", "--exclude-standard", "-z"], dir);
  return [...new Set(`${tracked}\0${untracked}`.split("\0").filter(Boolean))].sort();
}

/** False in a repo whose branch has no commit yet. @param {Ctx} ctx @param {string} dir */
export const hasCommits = async (ctx, dir) =>
  (await ctx.run("git", ["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: dir })).code === 0;

/** @param {Ctx} ctx @param {string} repo @param {string} path */
export const isTracked = async (ctx, repo, path) => (await ctx.run("git", ["ls-files", "--error-unmatch", "--", path], { cwd: repo })).code === 0;
/** What to do about a file of this machine that git tracks. @param {string} path */
export const untrack = (path) => `git tracks ${path}, which holds paths of this machine: run git rm --cached ${path} and commit`;
