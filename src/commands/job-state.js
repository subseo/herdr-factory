// factory job state: what a restart cut off in a job, and what its agents do first. It changes nothing.
import { register } from "../cli.js";
import { findJob, readBoard } from "../board.js";
import { loadConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { jobOfBranch, jobState, jobStateText } from "../job-state.js";
import { assertTaskId } from "../names.js";
import { currentBranch, factoryBranch, git, repoRoot } from "../repo.js";

const USAGE = "factory job state [<job>] [--task <task>]";

/** The branch of the worktree this runs in, also during a rebase. @param {import("../ctx.js").Ctx} ctx */
async function branchHere(ctx) {
  const branch = await currentBranch(ctx, ctx.cwd);
  return branch !== "HEAD" ? branch : factoryBranch({ path: (await git(ctx, ["rev-parse", "--show-toplevel"], ctx.cwd)).trim(), branch: null }) ?? "";
}

register("job state", {
  summary: "What a restart cut off in a job or task (changed files, runs without a result, messages that did not arrive) and what to do first; changes nothing",
  usage: USAGE,
  options: { task: { type: "string" } },
  async run(ctx, { positionals: [id, ...extra], values }) {
    if (extra.length || (!id && values.task !== undefined)) throw new FactoryError(`usage: ${USAGE}`, 2);
    const repo = await repoRoot(ctx);
    const board = await readBoard(repo);
    const own = id ? { job: findJob(board, id), task: values.task === undefined ? null : String(values.task) } : jobOfBranch(await branchHere(ctx), board);
    if (own.task !== null) assertTaskId(own.task);
    const state = await jobState(ctx, repo, board, own.job, own.task);
    return { data: state, text: jobStateText(state, (await loadConfig(repo)).mainBranch, own.task) };
  },
});
