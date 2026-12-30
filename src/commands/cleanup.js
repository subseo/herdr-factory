// factory cleanup: end a job's terminals and remove its worktrees and branches – never by force.
// A worktree with uncommitted changes and a branch that isn't merged are kept and named.
import { join } from "node:path";
import { register } from "../cli.js";
import { findJob, readBoard } from "../board.js";
import { FactoryError } from "../errors.js";
import { exists } from "../files.js";
import { closeSpace } from "../herdr.js";
import { jobTerminals } from "../job-terminals.js";
import { assertManager } from "../manager.js";
import { cleanedLine, cleanJob, keptLines, notDeleted, pathLines, sweep } from "../old-data.js";
import { remove } from "../remove.js";
import { dirtyFiles, git, irregularJobDir, jobPaths, repoRoot, worktreeBase, worktrees } from "../repo.js";
import { writeStatus } from "../status-file.js";
import { saveTranscripts } from "../transcripts.js";
import { withoutOutputs } from "../code-state.js";
import { tempName, tempRoot } from "../temp-folder.js";

/** @typedef {import("../ctx.js").Ctx} Ctx */
/** @typedef {import("../old-data.js").Kept} Kept */

/**
 * @param {Ctx} ctx @param {{path: string, branch: string|null}} wt @param {string} branchCwd where `git branch -d` runs
 * @param {string[]} removed @param {Kept[]} kept @param {string} jobDir
 */
async function removeWorktree(ctx, wt, branchCwd, removed, kept, jobDir) {
  const dirty = await dirtyFiles(ctx, wt.path);
  if (dirty.length) {
    // Never by force: a real file a developer wrote while its check ran looks like check output.
    const only = !(await withoutOutputs(ctx, jobDir, wt.path, dirty)).length;
    kept.push({ path: wt.path, why: only
      ? `only files the checks left (${dirty.join(", ")}): check them, then remove the worktree with git worktree remove --force`
      : "uncommitted changes" });
    return;
  }
  // A folder git may not read (a container's user owns it) is only a warning, and the worktree looks clean. An ignored one gives none.
  const { stderr } = await ctx.run("env", ["LC_ALL=C", "git", "status", "--porcelain"], { cwd: wt.path });
  const unread = stderr.split("\n").find((l) => l.includes("could not open directory"));
  if (unread) { kept.push({ path: wt.path, why: `git cannot read all of it (${unread.trim()}): look at it, then delete it yourself` }); return; }
  const r = await ctx.run("git", ["worktree", "remove", wt.path], { cwd: branchCwd });
  // git looks whether it is clean, deletes, and forgets the worktree also when it could not delete all of it (files of a container's user).
  const left = r.code !== 0;
  if (left && (await worktrees(ctx, branchCwd)).some((w) => w.path === wt.path)) { kept.push({ path: wt.path, why: r.stderr.trim() }); return; }
  const failed = left ? await remove(ctx, wt.path) : null;
  if (failed) kept.push(notDeleted(wt.path, failed));
  else removed.push(wt.path);
  if (wt.branch && (await ctx.run("git", ["branch", "-d", wt.branch], { cwd: branchCwd })).code !== 0)
    kept.push({ path: wt.branch, why: "branch not merged" });
}

/**
 * End a job's terminals and remove its worktrees and branches (all: also the lead, the job worktree, the space and the temp folder).
 * @param {Ctx} ctx @param {string} repo @param {string} id @param {{all: boolean}} opts
 * @returns {Promise<{killed: string[], removedWorktrees: string[], cleaned: import("../old-data.js").Cleaned[], kept: Kept[], warnings: string[]}>}
 */
export async function cleanupJob(ctx, repo, id, { all: withLead }) {
  const job = findJob(await readBoard(repo), id);
  const jp = jobPaths(repo, await worktreeBase(ctx, repo), id);
  // Before the agents end: a killed agent never reaches the Stop that copies its transcript.
  // A linked factory/jobs or JOB would point the copies elsewhere.
  const irregular = await irregularJobDir(repo, id);
  /** @type {string[]} */
  const warnings = irregular ? [`transcripts not saved: ${irregular} is not a real folder`] : await saveTranscripts(ctx, join(jp.dir, "log"));
  /** @type {string[]} */
  const killed = [];
  let sure = true;
  for (const t of await jobTerminals(ctx, repo, job, { withLead })) {
    const name = /** @type {string} */ (t.name);
    sure = (await ctx.run("hc", ["kill", name])).code === 0 && sure;
    await ctx.run("hc", ["rm", name]);
    killed.push(name);
  }
  // One that did not end still works in the temp folder. Asked before the worktrees go: a terminal is known as the job's by its folder.
  const open = sure ? [] : await jobTerminals(ctx, repo, job, { withLead }).catch(() => [{ name: "a terminal" }]);

  await git(ctx, ["worktree", "prune"], repo); // folders deleted by hand
  const all = await worktrees(ctx, repo);
  /** @type {string[]} */
  const removedWorktrees = [];
  /** @type {Kept[]} */
  const kept = [];
  /** @type {import("../old-data.js").Cleaned[]} */
  let cleaned = [];
  const jobWtExists = await exists(jp.worktree);
  for (const wt of all.filter((w) => w.branch?.startsWith(`${job.branch}-`)))
    await removeWorktree(ctx, wt, jobWtExists ? jp.worktree : repo, removedWorktrees, kept, jp.dir);
  // Task branches whose worktree folder is gone.
  const inUse = new Set(all.map((w) => w.branch));
  const branches = (await git(ctx, ["branch", "--list", `${job.branch}-*`, "--format=%(refname:short)"], repo)).split("\n").filter(Boolean);
  for (const b of branches.filter((b) => !inUse.has(b)))
    if ((await ctx.run("git", ["branch", "-d", b], { cwd: jobWtExists ? jp.worktree : repo })).code !== 0) kept.push({ path: b, why: "branch not merged" });
  if (withLead) {
    const jobWt = all.find((w) => w.branch === job.branch);
    if (jobWt) await removeWorktree(ctx, jobWt, repo, removedWorktrees, kept, jp.dir);
    if (job.space) { const w = await closeSpace(ctx, job.space); if (w) warnings.push(w); }
    if (open.length) kept.push({ path: join(tempRoot(ctx.home), await tempName(ctx, repo, job)), why: `${open[0].name} is still open` });
    else await cleanJob(ctx, repo, job, { wait: true }).then((r) => { cleaned = r.cleaned; kept.push(...r.kept); },
      (e) => { warnings.push(`temp folder not deleted: ${e instanceof Error ? e.message : String(e)}`); });
  }
  // The lead's last status, set here so its size, type and tasks survive (agents tend to rewrite the whole file).
  // The job is done: a broken file gets only these fields.
  if (job.stage === "merged")
    await writeStatus(ctx, jp.dir, "lead", { stage: "merged", state: "done", doing: "", next: "" }, { onBroken: "replace" });
  return { killed, removedWorktrees, cleaned, kept, warnings };
}

/** The lines `factory cleanup` prints. @param {Awaited<ReturnType<typeof cleanupJob>>} r @returns {string[]} */
export const cleanupLines = (r) => [r.killed.length ? `ended ${r.killed.join(", ")}` : "no terminals to end",
  ...r.removedWorktrees.map((p) => `removed ${p}`), ...cleanedLine(r.cleaned), ...keptLines(r.kept), ...r.warnings];

const USAGE = "factory cleanup <job> [--all] | factory cleanup --old [--dry-run]";

register("cleanup", {
  summary: "End a job's developers, codex reviewers and test terminals, remove its task worktrees (--all: also lead, job worktree, space, temp folder); --old: delete what jobs that are done and killed checks left",
  usage: USAGE,
  options: { all: { type: "boolean" }, old: { type: "boolean" }, "dry-run": { type: "boolean" } },
  async run(ctx, { positionals: [id], values }) {
    const old = !!values.old, dryRun = !!values["dry-run"];
    if (old ? id || values.all : !id || dryRun) throw new FactoryError(`usage: ${USAGE}`, 2);
    const repo = await repoRoot(ctx);
    if (!old) {
      const r = await cleanupJob(ctx, repo, id, { all: !!values.all });
      return { data: r, text: cleanupLines(r).join("\n") };
    }
    await assertManager(ctx, repo, "factory cleanup --old");
    const r = await sweep(ctx, repo, { dryRun });
    const lines = [...cleanedLine(r.cleaned, dryRun ? "would clean" : undefined), ...pathLines(r.cleaned)];
    return { data: r, text: [...(lines.length ? lines : ["nothing to clean"]), ...keptLines(r.kept)].join("\n") };
  },
});
