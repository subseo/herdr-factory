// Who still builds a part of the UI: a UI step says little about a part other tasks of the job are still building, so the check of a task
// (src/task-budget.js) leaves it to the job's check, and the runner (src/runner.js) runs it only once the last of them is merged.
// It reads what agents write, plan.md and lead.json: it may shorten a task's check, never one that the gate or the merge reads.
import { join } from "node:path";
import { readPlainText } from "./files.js";
import { parsePlanTasks } from "./plan.js";
import { readLeadTasks } from "./status-file.js";
import { isTestTask } from "./test-tasks.js";

/**
 * The tasks of plan.md for a component that are not merged yet. Nobody builds anything when plan.md or lead.json cannot be read: then the step runs.
 * @param {string} jobDir @param {{task?: string, tests: boolean}} opts `task`: the one that asks, it does not count; `tests`: do the test-writer's tasks count
 * @returns {Promise<(component: string|null) => string[]>} their ids, in the order of the plan
 */
export async function stillBuilding(jobDir, { task, tests }) {
  try {
    const state = await readLeadTasks(jobDir);
    const open = parsePlanTasks(await readPlainText(join(jobDir, "plan.md")) ?? "").filter((t) => t.id !== task && state[t.id] !== "merged" && (tests || !isTestTask(t)));
    return (component) => open.filter((t) => t.component === component).map((t) => t.id);
  } catch { return () => []; }
}
