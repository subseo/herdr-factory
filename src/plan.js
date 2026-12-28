// The task list of a job's plan.md: "- t2-api | core | after: t1 | src/a.rs, src/b/*", with
// "| by: test-writer" at the end for the test-writer's task (src/test-tasks.js).
import { FactoryError } from "./errors.js";
import { taskPart } from "./temp-folder.js";

/** @typedef {{id: string, component: string, after: string[], files: string[], by?: "test-writer"}} PlanTask */

const LINE = /^\s*-\s*(t\d+[\w-]*)\s*\|\s*([\w-]+)\s*\|\s*after:\s*([^|]*)\|\s*(.*)$/;
const BY = /\s*\|\s*by:\s*([^|]*)$/;
const list = (/** @type {string} */ s) => s.split(",").map((x) => x.trim()).filter((x) => x && x !== "-");

/** @param {string} markdown @returns {PlanTask[]} */
export function parsePlanTasks(markdown) {
  return markdown.split(/\r?\n/).flatMap((line) => {
    const m = LINE.exec(line);
    if (!m) return [];
    const by = BY.exec(m[4])?.[1].trim();
    if (by !== undefined && by !== "test-writer") throw new FactoryError(`plan.md: ${m[1]}: "by: ${by}" is not known, use by: test-writer`, 3);
    return [{ id: m[1], component: m[2], after: list(m[3]), files: list(m[4].replace(BY, "")), ...(by ? { by } : {}) }];
  });
}

/** A task's number names its temp folder, which goes when the task is merged: two tasks must not share it. @param {PlanTask[]} tasks */
export function assertTaskNumbers(tasks) {
  for (const [i, task] of tasks.entries()) {
    const twin = tasks.slice(0, i).find((t) => t.id !== task.id && taskPart(t.id) === taskPart(task.id));
    if (twin) throw new FactoryError(`plan.md: ${twin.id} and ${task.id} have the same number: give each task its own`, 3);
  }
}

/** "t1" means the task whose id is t1 or starts with "t1-". @param {PlanTask[]} tasks @param {string} ref */
export const taskForRef = (tasks, ref) => tasks.find((t) => t.id === ref || t.id.startsWith(`${ref}-`));

/** What a task waits for, also through other tasks; a ref no task has stays as it is written.
 *  @param {PlanTask[]} tasks @param {PlanTask} task @returns {{ref: string, task: PlanTask|undefined}[]} */
export function waitsFor(tasks, task) {
  /** @type {Map<string, {ref: string, task: PlanTask|undefined}>} */
  const found = new Map();
  const add = (/** @type {PlanTask} */ from) => {
    for (const ref of from.after) {
      const t = taskForRef(tasks, ref);
      if (found.has(t?.id ?? ref)) continue;
      found.set(t?.id ?? ref, { ref: t?.id ?? ref, task: t });
      if (t) add(t);
    }
  };
  add(task);
  return [...found.values()];
}
