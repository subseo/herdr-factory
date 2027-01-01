// The budget of a task's check: which of its test steps run now, and which are left for the job's check. By the usual time of each step, the
// quick ones first. A left-out step is always named: green without it says nothing about it.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { stepKey } from "./affected.js";
import { numbers, readResult } from "./check-partial.js";
import { runnerFound } from "./runner-state.js";
import { oneLine, readPlainText } from "./files.js";
import { parsePlanTasks } from "./plan.js";
import { duration } from "./step-queue.js";
import { namedSteps, usualTimes } from "./step-times.js";
import { stillBuilding } from "./ui-waits.js";

/** @typedef {import("./affected.js").Step} Step */
/** A step the job's check has to run. `usual`: seconds, null when nobody knows; `ran`: the smaller choice of its specs that did run;
 *  `waits`: the tasks that still build its component; `of`: the job's check left it, for that of this branch.
 *  @typedef {{component: string|null, kind: "test"|"e2e", command: string, usual: number|null, waits?: string[], ran?: {specs: number, of: number}, of?: string}} Later */

/** `share`: the cores of the pool for one of `maxParallel` tasks; `cores`: those a step gets; `counts`: the runs its usual time comes from.
 *  @typedef {{share: number, cores: (step: Step) => number, counts: import("./step-times.js").Counts}} VmBudget */

/** The steps that are red in the newest check of this prefix, by stepKey. Not one of which only a smaller choice ran: that choice runs again, and
 *  the whole step would not fit any better than before. @param {string} jobDir @param {string} prefix */
async function redSteps(jobDir, prefix) {
  const n = (await numbers(jobDir, prefix)).at(-1), result = n === undefined ? null : await readResult(join(jobDir, `${prefix}${n}.json`));
  const later = new Set(namedSteps(result?.later).map(stepKey));
  return namedSteps(result?.steps).filter((st) => st.code !== 0 && !later.has(stepKey(st))).map(stepKey);
}

/** What the runner found red, unless the job's own check has run it since. @param {string} jobDir */
async function redInRunner(jobDir) {
  const at = async (/** @type {string} */ prefix) => {
    const n = (await numbers(jobDir, prefix)).at(-1), file = join(jobDir, `${prefix}${n}.json`);
    return n === undefined ? null : { result: await readResult(file), time: await lstat(file).then((s) => s.mtimeMs, () => 0) };
  };
  const own = await at("check-"), last = await at("check-runner-");
  if (!last) return [];
  const since = own && own.time > last.time ? new Set(namedSteps(own.result?.steps).map(stepKey)) : new Set();
  return [...await runnerFound(jobDir)].flatMap(([key, { red }]) => red && !since.has(key) ? [key] : []);
}

/** What the config says about this step in a task's check. The component may be one that only a branch has.
 *  @param {import("./config.js").ProjectConfig} config REPO's @param {{component: string|null, kind: string}} step */
const ruleOf = (config, { component, kind }) => component !== null && Object.hasOwn(config.components, component) && (kind === "test" || kind === "e2e")
  ? config.components[component].inTask[kind] : undefined;

/**
 * The steps of a task's check within the budget. Nothing is left out when the job has only this task, because its check is as good as the job's,
 * or when nobody can read the plan. A step that is red in the newest check of the job or of this task runs too, unless it is `never` in a task's
 * check: somebody repairs it, and green without it would send the job into the same red check again. A UI step waits while other tasks build its
 * component, also when it was red in this task's own check: the job's check and the runner saw the component finished, this one did not.
 * @param {{repo: string, jobDir: string, task: string, config: import("./config.js").ProjectConfig, steps: Step[], reusable: (step: Step) => unknown,
 *   fewer: Map<string, (share: number, why?: string) => Step|null>, vm?: VmBudget}} check `config`: REPO's, so no branch can change its own budget; `fewer`: of chooseTests;
 *   `vm`: of a check in VMs, whose budget counts cores too
 * @returns {Promise<{steps: Step[], later: Later[]}>}
 */
export async function taskBudget({ repo, jobDir, task, config, steps, reusable, fewer, vm }) {
  const all = { steps, later: [] };
  if (config.taskBudget === 0) return all;
  try {
    const { length } = parsePlanTasks(await readPlainText(join(jobDir, "plan.md")) ?? "");
    // With staging the job's own check is no copy of this one: it goes by the job's level.
    if (length < (config.releaseBranch === null ? 2 : 1)) return all;
  } catch { return all; }
  const red = new Set([...await redSteps(jobDir, "check-"), ...await redInRunner(jobDir)]), ownRed = new Set(await redSteps(jobDir, `check-${task}-`)), usual = await usualTimes(repo, vm?.counts);
  const inTask = (/** @type {Step} */ step) => ruleOf(config, step), builds = await stillBuilding(jobDir, { task, tests: false });
  const waits = (/** @type {Step} */ step) => step.kind === "e2e" ? builds(step.component) : [];
  const isRed = (/** @type {Step} */ step) => red.has(stepKey(step)) || (ownRed.has(stepKey(step)) && !waits(step).length);
  return withinBudget(steps, { minutes: config.taskBudget * (vm?.share ?? 1), cores: vm?.cores, usual, inTask, waits, free: (step) => !!reusable(step) || (isRed(step) && inTask(step) !== "never"),
    fewer: (step, seconds, waiting) => {
      const choose = fewer.get(stepKey(step));
      return (waiting ? choose?.(0, "others still build it: only specs this task changed") : choose?.(seconds / (usual.get(stepKey(step)) || 1))) ?? null;
    } });
}

/**
 * The same for a job's own check in a project with staging: of what its diff does not need before the merge, the quick `test` steps run while they fit, and no UI step.
 * @param {{repo: string, needs: import("./needs.js").Needed[], config: import("./config.js").ProjectConfig, steps: Step[], reusable: (step: Step) => unknown, vm?: VmBudget}} check `config`: REPO's
 * @returns {Promise<{steps: Step[], later: Later[]}>}
 */
export async function jobBudget({ repo, needs, config, steps, reusable, vm }) {
  const open = new Set(needs.filter(({ need }) => need === "none").map(({ step }) => stepKey(step)));
  if (!open.size) return { steps, later: [] };
  // Without a budget no test step is open (needsOf).
  const { later, ...rest } = withinBudget(steps, { minutes: (config.taskBudget || 1) * (vm?.share ?? 1), cores: vm?.cores, usual: await usualTimes(repo, vm?.counts),
    inTask: ({ kind }) => kind === "e2e" ? "never" : undefined, free: (step) => !open.has(stepKey(step)) || !!reusable(step), fewer: () => null });
  return { ...rest, later: later.map((l) => ({ ...l, of: config.mainBranch })) };
}

/** What a check says about the steps it left out. @param {Later[]} later @param {import("./config.js").ProjectConfig} config REPO's */
export const laterLines = (later, config) => later.map(({ component, kind, usual, waits = [], ran, of }) => {
  const never = of === undefined && ruleOf(config, { component, kind }) === "never";
  const about = [...waits.length ? [`${waits.length > 1 ? `${waits.slice(0, -1).join(", ")} and ` : ""}${waits.at(-1)} still build${waits.length > 1 ? "" : "s"} it`] : [], ...usual === null ? [] : [`usually ${duration(usual)}`], ...never ? ["inTask: never"] : []].join(", ");
  return `  left for ${of === undefined ? "the job's check" : `the check of ${oneLine(of)}`}: ${oneLine(component ?? "repo")} ${kind}${about ? ` (${about})` : ""}${ran ? `, but for ${ran.specs} of ${ran.of} specs` : ""}`;
});

/**
 * @param {Step[]} steps
 * @param {{minutes: number, cores?: (step: Step) => number, usual: Map<string, number>, inTask: (step: Step) => "always"|"never"|undefined, free: (step: Step) => boolean,
 *   waits?: (step: Step) => string[], fewer: (step: Step, seconds: number, waiting?: boolean) => Step|null}} opts `minutes`: of one core, 0 is off; `cores`: how many a step uses at once, 1 when left out; `usual`: seconds by stepKey; `free`: runs whatever it takes and
 *   uses no room; `fewer`: a smaller choice of a step's tests for the seconds that are left, null when there is none; `waits`: the tasks that still build what it tests, `waiting`: it is for a step that waits for them
 * @returns {{steps: Step[], later: Later[]}} both in the order of the check
 */
export function withinBudget(steps, { minutes, cores = () => 1, usual, inTask, waits = () => [], free, fewer }) {
  if (minutes === 0) return { steps, later: [] };
  /** What becomes of the steps that do not simply run. @type {Map<Step, {step: Step|null, later: Later}>} */
  const left = new Map();
  /** @param {Step} step @param {Step|null} [small] */
  const leave = (step, small = null) => {
    const { component, command } = step, kind = /** @type {"test"|"e2e"} */ (step.kind);
    left.set(step, { step: small, later: { component, kind, command, usual: usual.get(stepKey(step)) ?? null, ...(waits(step).length ? { waits: waits(step) } : {}),
      ...(small?.picked ? { ran: { specs: small.picked.specs, of: small.picked.of } } : {}) } });
  };
  /** Its usual time, or the share of it for a choice of its specs. @param {Step} step @param {number} whole */
  const share = ({ picked }, whole) => picked && picked.of > 0 ? whole * picked.specs / picked.of : whole;
  let room = minutes * 60;
  /** `seconds`: of all its cores together. @type {{step: Step, whole: number, seconds: number}[]} */
  const timed = [];
  for (const step of steps) {
    if ((step.kind !== "test" && step.kind !== "e2e") || free(step)) continue;
    const rule = inTask(step), whole = usual.get(stepKey(step));
    if (rule === "never") leave(step);
    else if (rule !== "always" && waits(step).length) leave(step, fewer(step, 0, true));
    // Without a time nobody knows that it is too long: it runs, and then there is one.
    else if (rule !== "always" && whole !== undefined) timed.push({ step, whole, seconds: share(step, whole) * cores(step) });
  }
  for (const { step, whole, seconds } of timed.sort((a, b) => a.seconds - b.seconds)) {
    if (seconds <= room) {
      room -= seconds;
      continue;
    }
    const small = fewer(step, room / cores(step));
    leave(step, small);
    if (small) room = Math.max(0, room - share(small, whole) * cores(step));
  }
  return { steps: steps.flatMap((step) => { const l = left.get(step); return !l ? [step] : l.step ? [l.step] : []; }),
    later: steps.flatMap((step) => left.get(step)?.later ?? []) };
}
