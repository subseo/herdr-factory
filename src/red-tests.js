// The UI tests that are red in the job branch, each with the task that left it red (JOB/red-tests.json): a check of another task leaves them
// out, so a red one there is the task's own. Only `factory task merge` and the job's own check change the list; a task's check reads it.
// Any agent can write the file: it decides what a task check leaves out, never what the job's check runs.
import { join } from "node:path";
import { isName } from "./test-map.js";
import { isObject, readPlainText, writeJsonAtomic } from "./files.js";
import { matchesAny } from "./glob.js";
import { withLock } from "./lock.js";

/** @typedef {import("./test-map.js").TestName} TestName */
/** `id`: Playwright's own; `since`: the task that left it red, or the job's check that found it (`check-3`). @typedef {TestName & {id: string, since: string}} RedTest */

export const RED_TESTS = "red-tests.json";

/** A task, or a check of the job: agents read it in other tasks' checks. */
const SINCE = /^(?:t\d+(?:-[a-z0-9]+)*|check-(?:runner-)?\d+)$/;
/** @param {unknown} v @returns {v is RedTest} */
const isRed = (v) => isObject(v) && typeof v.id === "string" && isName(v) && typeof v.since === "string" && SINCE.test(v.since) && v.since.length <= 20;

/** By component. What is no list counts as an empty one: then nothing is left out. @param {string} jobDir @returns {Promise<Map<string, RedTest[]>>} */
export async function readRed(jobDir) {
  /** @type {unknown} */
  let all;
  try { all = JSON.parse(await readPlainText(join(jobDir, RED_TESTS)) ?? ""); } catch { return new Map(); }
  return new Map(Object.entries(isObject(all) ? all : {}).filter(([, list]) => Array.isArray(list)).map(([c, list]) => [c, list.filter(isRed)]));
}

/** Changes the list of one component. @param {string} jobDir @param {string} component @param {(old: RedTest[]) => RedTest[]} fn */
export async function updateRed(jobDir, component, fn) {
  const file = join(jobDir, RED_TESTS);
  await withLock(`${file}.lock`, async () => {
    const all = await readRed(jobDir), old = all.get(component) ?? [], now = fn(old);
    if (JSON.stringify(now) !== JSON.stringify(old)) await writeJsonAtomic(file, Object.fromEntries(all.set(component, now)));
  }, `another factory command is changing ${RED_TESTS}: run this again`);
}

/**
 * The list after a run. Without the names of the red ones (`red` null: it ended early or failed outside its tests) it stays as it is.
 * @param {RedTest[]} old @param {{whole: boolean, ran: string[], red: string[]|null, names: Map<string, TestName>}} run
 *   `whole`: every test ran; else `ran` says which @param {string} since for those that are new on it @returns {RedTest[]}
 */
export function nextRed(old, { whole, ran, red, names }, since) {
  if (red === null) return old;
  const stay = old.filter((t) => red.includes(t.id) || !(whole || ran.includes(t.id)));
  const more = red.filter((id) => !old.some((t) => t.id === id)).flatMap((id) => {
    const name = names.get(id);
    return name ? [{ id, ...name, since }] : [];
  });
  return [...stay, ...more].sort((a, b) => a.id < b.id ? -1 : 1);
}

/** What a task's check leaves out: red since another task that is in the job branch, in a spec the task neither names nor
 *  changed. What the job's check found is nobody's yet: left out, the developer who has to repair it would get a green check without it.
 *  @param {RedTest[]} red @param {{task: string, planFiles: string[], changed: string[], merged: string[]}} task @returns {RedTest[]} */
export const leftOut = (red, { task, planFiles, changed, merged }) =>
  red.filter((t) => t.since !== task && merged.includes(t.since) && !matchesAny(t.spec, planFiles) && !changed.includes(t.spec));
