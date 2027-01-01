// Which steps a check runs, before the first one does: what the change concerns, the UI tests a task needs, what earlier checks settled already and
// the task's budget. The same for a check on this machine and one in VMs.
import { join } from "node:path";
import { componentsFor, stepKey, stepsFor } from "./affected.js";
import { inHead, ownChanges, ownStart } from "./based-on.js";
import { outdatedSteps, stepKeysAt } from "./check-changes.js";
import { FactoryError } from "./errors.js";
import { readPlainText } from "./files.js";
import { withReruns } from "./last-failed.js";
import { parsePlanTasks } from "./plan.js";
import { git, mainSha, workingChanges } from "./repo.js";
import { isStaging } from "./staging.js";
import { jobBudget, taskBudget } from "./task-budget.js";
import { isTestTaskId } from "./test-tasks.js";
import { chooseTests } from "./ui-run.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./affected.js").Step} Step */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */
/** Whose check it is and what it reads. `dir`: the worktree; `small`: a small job's task works in the job worktree; `command`: this check's own.
 *  `full`: good enough for a merge: whole steps, green only from a run on exactly this code; `every`: of all components (--full), not only of those of the change, at its level (--merge).
 *  `fixed`: of a commit of staging, with a stand-in for the job (src/commit-check.js): nothing of an earlier check counts, its own commands do; `steps`: what runs after the others; `fresh`: from nothing (a release).
 *  `judged`: what the job's diff needs before a merge into staging (src/needs.js); null: the rules of a project without staging, or a check of everything.
 *  @typedef {{judged?: import("./needs.js").Judged|null, repo: string, dir: string, jobDir: string, job: import("./board.js").Job, taskId?: string, small: boolean, full: boolean, every: boolean, fixed?: {steps: Step[], fresh: boolean}, config: ProjectConfig, command: string}} Check */
/** For a check that takes nothing over. */
export const NOTHING = async () => () => undefined;
/** What a result says about how much was checked: `merge`: one for a merge into staging; whether it is enough says src/needs.js. @param {Pick<Check, "full"|"every">} check @returns {{full: boolean, merge?: true}} */
export const gradeOf = ({ full, every }) => ({ full: full && every, ...(full && !every ? { merge: /** @type {const} */ (true) } : {}) });

/**
 * Stops the check (exit 3) when a step it would run has a command main has changed since: the old one may be slow or broken.
 * It only says what to do: agents may be editing in that worktree. main comes in only through the job branch, because a task
 * that merged main itself would count all of main's changes as its own.
 * @param {Ctx} ctx @param {Step[]} steps the steps that would run
 * @param {{dir: string, jobDir: string, job: import("./board.js").Job, taskId?: string, small: boolean, mainBranch: string, command: string}} check
 *   `mainBranch`: REPO's, the one factory job rebase merges: the checked project.json may name another, and then the rebase would never
 *   end the stop; `command`: this check's own; `small`: a small job's task works in the job worktree too
 */
async function assertCurrent(ctx, steps, { dir, jobDir, job, taskId, small, mainBranch, command }) {
  const outdated = await outdatedSteps(ctx, dir, steps, await mainSha(ctx, dir, mainBranch));
  if (!outdated.length) return;
  const rebase = `run factory job rebase ${job.id}`, merge = `run git merge ${job.branch}`;
  // Before the lead has done it, the rest changes nothing.
  const overTheLead = `commit, tell your lead to ${rebase}, wait for its answer`;
  const next = async () => {
    if (!taskId) return `${rebase}, then ${command}`;
    // The test-writer works blind until its tests are merged: the job branch would show it the developers' code. The board also
    // knows a test task whose line has left the plan.
    const tests = job.testTasks?.[taskId];
    if (!tests?.merged && (tests || await isTestTaskId(jobDir, taskId))) return "no check is asked of you before your tests are merged: commit and report";
    if (small) return `${overTheLead}, then ${command}`;
    // Merging the job branch helps only when it brings something and has none of the old commands. Already in HEAD, it changes nothing
    // and this message would come again for ever. Without a valid config there, the lead has to look at it first.
    const branch = `refs/heads/${job.branch}`;
    const onJob = await inHead(ctx, dir, branch) ? null : await stepKeysAt(ctx, dir, branch);
    return onJob && !outdated.some((st) => onJob.has(stepKey(st))) ? `commit, ${merge}, then ${command}`
      : `${overTheLead}, then ${merge} and ${command}`;
  };
  const labels = new Set(outdated.map((st) => `${st.component ?? "repo"} ${st.kind}`));
  throw new FactoryError(`${mainBranch} changed the command of ${[...labels].join(", ")}: ${await next()}`, 3,
    { outdated: outdated.map(({ component, kind, command: old }) => ({ component, kind, command: old })) });
}

/** What the change of a check concerns, and every step for it. @param {Ctx} ctx @param {Check} check */
export async function chooseSteps(ctx, { repo, dir, jobDir, job, taskId, small, full, every, fixed, judged, config }) {
  // Nothing changed means nothing to choose by: run everything rather than a green check with no tests.
  // Only ignored files changed (docs): no component, just the repo gate.
  const changed = fixed ? [] : taskId && !small ? await workingChanges(ctx, dir, job.branch) : await ownChanges(ctx, dir, job, config.mainBranch);
  const picked = componentsFor(config, changed);
  const components = every || (!picked.length && !changed.length) ? Object.keys(config.components) : picked;
  const { steps: whole, why: whyWhole, players } = await withReruns(dir, config, judged ? judged.needs.map(({ step }) => step) : stepsFor(config, components, { full: every }), full);
  // Only a task's check runs a part of the UI tests, and with staging the job's own where its level allows that: a --full check looks at everything.
  const { steps: chosen, choices, fewer } = !judged && (!taskId || full) ? { steps: whole, choices: new Map(), fewer: new Map() } : await chooseTests(ctx, { repo, dir, jobDir: jobDir, config, steps: whole, players, changed,
    base: async () => small || !taskId ? ownStart(ctx, dir, job, config.mainBranch) : (await git(ctx, ["merge-base", job.branch, "HEAD"], dir)).trim(),
    ...judged ? { needs: new Map(judged.needs.map((n) => [stepKey(n.step), n])) } : {},
    task: taskId === undefined ? null : { id: taskId, files: async () => parsePlanTasks(await readPlainText(join(jobDir, "plan.md")) ?? "").find((t) => t.id === taskId)?.files ?? [] } });
  if (!chosen.length && !Object.keys(config.components).length) throw new FactoryError("nothing to run: factory/project.json has no components or gate – add them (the walking skeleton job does)", 3);
  return { changed, picked, components, chosen: fixed ? [...chosen, ...fixed.steps] : chosen, choices, fewer, whyWhole, players };
}

/**
 * What of them runs: without what the budget leaves for the job's check. Stops (exit 3) when main has changed a command that would run.
 * @template S @param {Ctx} ctx @param {Check} check
 * @param {{chosen: Step[], fewer: Map<string, (share: number, why?: string) => Step|null>, all: boolean, repoConfig: ProjectConfig|null, defaults: ProjectConfig, vm?: import("./task-budget.js").VmBudget,
 *   reusableOf: (steps: Step[]) => Promise<(step: Step) => S|undefined>}} opts `repoConfig`: REPO's; null: it cannot be read, then `defaults`
 */
export async function settleSteps(ctx, { repo, dir, jobDir, job, taskId, small, full, fixed, judged, command }, { chosen, fewer, all, repoConfig, defaults, vm, reusableOf }) {
  const ofAll = await reusableOf(chosen);
  const rules = repoConfig ?? defaults;
  // The check of a small job's task is that of the job. With staging the job's own goes by its level, so the task's has a budget like any other.
  const { steps, later } = judged ? await jobBudget({ repo, needs: judged.needs, config: rules, steps: chosen, reusable: ofAll, vm })
    : !taskId || full || (small && !isStaging(rules)) || all ? { steps: chosen, later: [] }
    : await taskBudget({ repo, jobDir: jobDir, task: taskId, config: rules, steps: chosen, reusable: ofAll, fewer, vm });
  // Which setup is needed, and which run of some UI tests counts, depends on what is left.
  const reusable = later.length ? await reusableOf(steps) : ofAll;
  // Without REPO's config factory job rebase fails too: a stop would send the agent into a dead end.
  if (repoConfig && !fixed) await assertCurrent(ctx, steps.filter((st) => !reusable(st)),
    { dir, jobDir: jobDir, job, taskId, small, mainBranch: repoConfig.mainBranch, command });
  return { steps, later, reusable };
}
