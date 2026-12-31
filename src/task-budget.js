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

/** @typedef {import("./affected.js").Step} Step */
/** A step the job's check has to run. `usual`: seconds, null when nobody knows; `ran`: the smaller choice of its specs that did run.
 *  @typedef {{component: string|null, kind: "test"|"e2e", command: string, usual: number|null, ran?: {specs: number, of: number}}} Later */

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
 * check: somebody repairs it, and green without it would send the job into the same red check again.
 * @param {{repo: string, jobDir: string, task: string, config: import("./config.js").ProjectConfig, steps: Step[], reusable: (step: Step) => unknown,
 *   fewer: Map<string, (share: number) => Step|null>, vm?: VmBudget}} check `config`: REPO's, so no branch can change its own budget; `fewer`: of chooseTests;
 *   `vm`: of a check in VMs, whose budget counts cores too
 * @returns {Promise<{steps: Step[], later: Later[]}>}
 */
export async function taskBudget({ repo, jobDir, task, config, steps, reusable, fewer, vm }) {
  const all = { steps, later: [] };
  if (config.taskBudget === 0) return all;
  try {
    if (parsePlanTasks(await readPlainText(join(jobDir, "plan.md")) ?? "").length < 2) return all;
  } catch { return all; }
  const red = new Set([...await redSteps(jobDir, "check-"), ...await redSteps(jobDir, `check-${task}-`), ...await redInRunner(jobDir)]), usual = await usualTimes(repo, vm?.counts);
  const inTask = (/** @type {Step} */ step) => ruleOf(config, step);
  return withinBudget(steps, { minutes: config.taskBudget * (vm?.share ?? 1), cores: vm?.cores, usual, inTask, free: (step) => !!reusable(step) || (red.has(stepKey(step)) && inTask(step) !== "never"),
    fewer: (step, seconds) => fewer.get(stepKey(step))?.(seconds / (usual.get(stepKey(step)) || 1)) ?? null });
}

/** What a check says about the steps it left out. @param {Later[]} later @param {import("./config.js").ProjectConfig} config REPO's */
export const laterLines = (later, config) => later.map(({ component, kind, usual, ran }) => {
  const never = ruleOf(config, { component, kind }) === "never";
  const about = [...usual === null ? [] : [`usually ${duration(usual)}`], ...never ? ["inTask: never"] : []].join(", ");
  return `  left for the job's check: ${oneLine(component ?? "repo")} ${kind}${about ? ` (${about})` : ""}${ran ? `, but for ${ran.specs} of ${ran.of} specs` : ""}`;
});

/**
 * @param {Step[]} steps
 * @param {{minutes: number, cores?: (step: Step) => number, usual: Map<string, number>, inTask: (step: Step) => "always"|"never"|undefined, free: (step: Step) => boolean,
 *   fewer: (step: Step, seconds: number) => Step|null}} opts `minutes`: of one core, 0 is off; `cores`: how many a step uses at once, 1 when left out; `usual`: seconds by stepKey; `free`: runs whatever it takes and
 *   uses no room; `fewer`: a smaller choice of a step's tests for the seconds that are left, null when there is none
 * @returns {{steps: Step[], later: Later[]}} both in the order of the check
 */
export function withinBudget(steps, { minutes, cores = () => 1, usual, inTask, free, fewer }) {
  if (minutes === 0) return { steps, later: [] };
  /** What becomes of the steps that do not simply run. @type {Map<Step, {step: Step|null, later: Later}>} */
  const left = new Map();
  /** @param {Step} step @param {Step|null} [small] */
  const leave = (step, small = null) => {
    const { component, command } = step, kind = /** @type {"test"|"e2e"} */ (step.kind);
    left.set(step, { step: small, later: { component, kind, command, usual: usual.get(stepKey(step)) ?? null,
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
