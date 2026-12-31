// Which tasks of a job changed a component, so a red step of the job's check has names to it. It goes by the merges factory task merge made,
// not by the plan's lines: those say what a task was meant to change.
import { componentsFor } from "./affected.js";
import { isTaskId } from "./names.js";
import { git } from "./repo.js";

/** The subject of the merge commit of a task. @param {string} task @param {string} job */
export const mergeSubject = (task, job) => `Merge ${task} (factory job ${job})`;

/** The task of such a subject; null: no merge of a task of this job. Only what can be a task's id: anybody can write a commit's subject, and
 *  factory check prints the name. @param {string} subject @param {string} job */
export function mergedTask(subject, job) {
  const end = ` (factory job ${job})`;
  const task = subject.startsWith("Merge ") && subject.endsWith(end) ? subject.slice("Merge ".length, -end.length) : "";
  return isTaskId(task) ? task : null;
}

/**
 * The tasks that changed each component, the one merged first at the front.
 * @param {import("./ctx.js").Ctx} ctx @param {string} dir the job worktree
 * @param {{job: string, from: string, config: import("./config.js").ProjectConfig}} opts `from`: the commit the job's own work starts from
 * @returns {Promise<Map<string, string[]>>}
 */
export async function tasksBehind(ctx, dir, { job, from, config }) {
  /** @type {Map<string, string[]>} */
  const behind = new Map();
  const merges = (await git(ctx, ["log", "--first-parent", "--merges", "--reverse", "--format=%H %s", `${from}..HEAD`], dir)).split("\n").filter(Boolean);
  for (const line of merges) {
    const sha = line.slice(0, line.indexOf(" ")), task = mergedTask(line.slice(sha.length + 1), job);
    if (task === null) continue;
    // Without renames: a file that moved to another component is a change of both.
    const files = (await git(ctx, ["diff", "--name-only", "--no-renames", "-z", `${sha}^1`, sha], dir)).split("\0").filter(Boolean);
    for (const component of componentsFor(config, files)) {
      const tasks = behind.get(component) ?? [];
      if (!tasks.includes(task)) behind.set(component, [...tasks, task]);
    }
  }
  return behind;
}
