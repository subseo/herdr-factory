// factory check: whose check it is, and how much of it runs. The check itself is in src/run-check.js.
import { findJob, readBoard } from "../board.js";
import { register } from "../cli.js";
import { loadConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { assertWorktree } from "../job-command.js";
import { jobMeta, worksInJob } from "../job-meta.js";
import { assertTaskId } from "../names.js";
import { jobPaths, repoRoot, taskPaths, worktreeBase } from "../repo.js";
import { runCheck } from "../run-check.js";
import { isStaging } from "../staging.js";

const USAGE = "factory check <job> [--full | --merge] [--task <task> [--all]]";

register("check", {
  summary: "Run the gate and the tests the diff needs (--full: all of them; --merge: before a merge into the staging branch, as much as the risk of the diff and the mode ask for); log and result in JOB",
  usage: USAGE,
  options: { full: { type: "boolean" }, merge: { type: "boolean" }, task: { type: "string" }, all: { type: "boolean" } },
  async run(ctx, { positionals: [id], values }) {
    // Its place in the queues for all its steps: the check that started first goes first.
    const since = performance.timeOrigin + performance.now();
    const taskId = /** @type {string|undefined} */ (values.task);
    if (!id) throw new FactoryError(`usage: ${USAGE}`, 2);
    if (values.all && !taskId) throw new FactoryError(`--all is for the check of a task, that of a job leaves nothing out: ${USAGE}`, 2);
    if (taskId) assertTaskId(taskId);
    if (values.merge && (taskId || values.full)) throw new FactoryError(`--merge is for the job's own check before its merge, without --task and --full: ${USAGE}`, 2);
    const repo = await repoRoot(ctx);
    const board = await readBoard(repo);
    const job = findJob(board, id);
    const wtBase = await worktreeBase(ctx, repo);
    const jp = jobPaths(repo, wtBase, id);
    const small = taskId ? await worksInJob(repo, id, taskId) : (await jobMeta(repo, id)).size === "S";
    const dir = taskId && !small ? taskPaths(wtBase, id, taskId).worktree : jp.worktree;
    await assertWorktree(dir, id, taskId && !small ? taskId : null);
    const prefix = taskId ? `check-${taskId}-` : "check-";
    if (values.merge && !isStaging(await loadConfig(repo))) throw new FactoryError(`--merge is for a project with a staging branch (factory staging on): run factory check ${id} --full`, 2);
    const command = `factory check ${id}${taskId ? ` --task ${taskId}` : ""}${values.merge ? " --merge" : values.full ? " --full" : ""}${values.all ? " --all" : ""}`;
    return runCheck(ctx, { repo, dir, jobDir: jp.dir, jobTree: jp.worktree, job, taskId, small, full: !!(values.full || values.merge), every: !!values.full, command, board, prefix, since, all: !!values.all });
  },
});
