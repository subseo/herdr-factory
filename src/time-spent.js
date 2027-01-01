// Where the check time of a repo went, from the result files in factory/jobs: the steps by minutes, and what ran again on files that were
// green before. For factory checks --spent and the hint of factory doctor. It only reads.
import { basename, dirname } from "node:path";
import { isCut, stepKey } from "./affected.js";
import { codeOf } from "./check-partial.js";
import { cut as short, isObject, oneLine } from "./files.js";
import { median, namedSteps, results, wholeRun } from "./step-times.js";
import { isCount } from "./ui-count.js";
import { machineKey } from "./vm-pool.js";

/** @typedef {{component: string|null, kind: string, command: string}} StepName */
/** `minutes`: of all runs; `picked`: the runs of only some tests; `later`: the task checks that left it out (task-budget.js), `redLater`: how often the
 *  job's own check found it red right after that; `median`: seconds of the whole runs that were green or hit the time limit; `tests`: the UI tests of the newest whole run. @typedef {StepName & {minutes: number, runs: number, red: number, reused: number, picked: number, later: number, redLater: number, median: number|null, tests?: number}} SpentStep */
/** `full`: those of `minutes` in --full checks, which repeat everything on purpose. @typedef {{minutes: number, full: number}} Again */
/** @typedef {{days: number, checks: number, minutes: number, steps: SpentStep[], again: Again & {steps: (StepName & Again)[]}}} Spent */

const DAY_MS = 24 * 60 * 60_000;
/** No step takes that many seconds: somebody wrote it. */
const ABSURD = 1e6;
/** So long may a name from a result file get. */
const MAX_NAME = 60;

/** The job's own checks, also --full ones, those that were stopped and the runner's; the others are of a task. */
const OWN = /^(?:partial-)?check-(?:runner-)?\d+\.json$/;

/** To one decimal. @param {number} seconds */
const minutesOf = (seconds) => Math.round(seconds / 6) / 10;

/** What names the files a step ran on: those of its component, for a step of the repo the whole tree; null: nobody knows, or a setup, which every worktree needs.
 *  @param {Record<string, unknown>} result @param {StepName & Record<string, unknown>} step */
function filesOf(result, step) {
  if (step.kind === "setup") return null;
  const { treeId, componentKeys } = codeOf(result, step);
  const files = step.component === null ? treeId : isObject(componentKeys) && Object.hasOwn(componentKeys, step.component) ? componentKeys[step.component] : null;
  return typeof files === "string" ? files : null;
}

/**
 * The last `days` days until `now` (epoch ms), by the time of the result files. The finished steps of a check that was stopped count too.
 * @param {string} repo @param {{days: number, now: number}} opts @returns {Promise<Spent>}
 */
export async function spentTime(repo, { days, now }) {
  const all = [];
  for await (const { at, path, result } of results(repo, { partial: true })) for (const [left, step] of [
    ...namedSteps(result.steps).map((st) => /** @type {const} */ ([false, st])), // What a job's own check leaves is for the check of staging: it says nothing about the budget of a task.
    ...(OWN.test(basename(path)) ? [] : namedSteps(result.later)).map((st) => /** @type {const} */ ([true, st]))]) {
    const { component, kind, command, code } = step, seconds = left ? 0 : step.seconds;
    if (typeof seconds !== "number" || !(seconds >= 0 && seconds < ABSURD)) continue;
    all.push({ name: { component, kind, command }, key: stepKey(step), path, age: (now - at) / DAY_MS, seconds, green: code === 0, left,
      own: OWN.test(basename(path)), ended: step.timedOut === true || step.tooMuch === true,
      // Not one that got green by repeating only what failed (as in check-reuse.js).
      all: code === 0 && !step.reused && !isCut(step) && (step.rerun === undefined || step.whole === true), reused: Boolean(step.reused), cut: isCut(step),
      whole: wholeRun(step), full: result.full === true || result.merge === true, files: filesOf(result, step), tests: isCount(step.tests) ? step.tests : null });
  }
  /** @type {Map<string, {name: StepName, seconds: number, runs: number, red: number, reused: number, picked: number, later: number, redLater: number, again: number, full: number, whole: number[], tests: number|null}>} */
  const steps = new Map();
  /** The steps with the files they were green on. @type {Set<string>} */
  const green = new Set();
  const checks = new Set();
  /** What a task's check left out and no own check of the job has run since: by job and step. @type {Set<string>} */
  const open = new Set();
  // Oldest first: green before counts only what came before.
  for (const { name, key, path, age, seconds, reused, cut, whole, full, files, tests, ...run } of all.reverse()) {
    const ofJob = JSON.stringify([dirname(path), key]);
    if (run.left) open.add(ofJob);
    // A run over its limit found nothing: the next one does.
    const redLater = !run.left && run.own && !run.ended && open.delete(ofJob) && !run.green;
    const state = run.left || files === null ? null : JSON.stringify([key, files]), known = state !== null && green.has(state);
    if (state !== null && run.all) green.add(state);
    if (age > days) continue;
    const s = steps.get(key) ?? { name, seconds: 0, runs: 0, red: 0, reused: 0, picked: 0, later: 0, redLater: 0, again: 0, full: 0, whole: [], tests: null };
    steps.set(key, s);
    s.tests = tests ?? s.tests;
    checks.add(path);
    if (run.left) {
      s.later++;
      continue;
    }
    if (redLater) s.redLater++;
    if (reused) {
      s.reused++;
      continue;
    }
    if (whole !== null) s.whole.push(whole);
    s.seconds += seconds;
    s.runs++;
    if (!run.green) s.red++;
    if (cut) s.picked++;
    if (known) s.again += seconds;
    if (known && full) s.full += seconds;
  }
  const list = [...steps.values()], sum = (/** @type {"seconds"|"again"|"full"} */ what) => minutesOf(list.reduce((n, s) => n + s[what], 0));
  const most = (/** @type {{minutes: number}} */ a, /** @type {{minutes: number}} */ b) => b.minutes - a.minutes;
  return {
    days, checks: checks.size, minutes: sum("seconds"),
    steps: list.map((s) => ({ ...s.name, minutes: minutesOf(s.seconds), runs: s.runs, red: s.red, reused: s.reused, picked: s.picked, later: s.later, redLater: s.redLater, median: s.whole.length ? median(s.whole) : null, ...(s.tests === null ? {} : { tests: s.tests }) })).sort(most),
    again: { minutes: sum("again"), full: sum("full"), steps: list.filter((s) => s.again).map((s) => ({ ...s.name, minutes: minutesOf(s.again), full: minutesOf(s.full) })).sort(most) },
  };
}

/** A step that ran more than once on the same files, in the same size on the same machine; seconds of its whole green runs. `quiet`: of those the machine did not disturb.
 *  @typedef {StepName & {cores: number, memoryGb: number, machine: string, runs: number, disturbed: number, fastest: number, median: number, slowest: number, quiet: {fastest: number, slowest: number}|null}} SameStep */

/**
 * What did not change between runs: only those say how even the times are. Runs of different code are never compared.
 * @param {string} repo @param {{days: number, now: number}} opts @returns {Promise<SameStep[]>} the most uneven first
 */
export async function sameRuns(repo, { days, now }) {
  /** @type {Map<string, {name: StepName, cores: number, memoryGb: number, machine: string, runs: {seconds: number, disturbed: boolean}[]}>} */
  const groups = new Map();
  for await (const { at, result } of results(repo, { partial: true })) for (const step of namedSteps(result.steps)) {
    const files = filesOf(result, step), seconds = wholeRun(step), { component, kind, command, cores, memoryGb } = step, machine = machineKey(result.machine);
    if (step.place !== "vm" || files === null || !machine || seconds === null || step.code !== 0 || (now - at) / DAY_MS > days || typeof cores !== "number" || typeof memoryGb !== "number") continue;
    const key = JSON.stringify([stepKey(step), files, cores, memoryGb, machine]), group = groups.get(key) ?? { name: { component, kind, command }, cores, memoryGb, machine, runs: [] };
    groups.set(key, group);
    group.runs.push({ seconds, disturbed: step.disturbed === true });
  }
  const ends = (/** @type {number[]} */ all) => ({ fastest: Math.min(...all), slowest: Math.max(...all) });
  return [...groups.values()].filter((g) => g.runs.length > 1).map(({ name, runs, ...g }) => {
    const all = runs.map((r) => r.seconds), quiet = runs.filter((r) => !r.disturbed).map((r) => r.seconds);
    return { ...name, ...g, runs: runs.length, disturbed: runs.length - quiet.length, ...ends(all), median: median(all), quiet: quiet.length > 1 ? ends(quiet) : null };
  }).sort((a, b) => b.slowest / Math.max(b.fastest, 0.1) - a.slowest / Math.max(a.fastest, 0.1));
}

/** `app test`, `repo gate`: on one line and not too long, whatever the file says. @param {{component: string|null, kind: string}} step */
export const stepName = ({ component, kind }) => short(oneLine(`${component ?? "repo"} ${kind}`), MAX_NAME);

/** Less is no hint of factory doctor. */
const HINT_MINUTES = 30, HINT_DAYS = 7;

/** For factory doctor: what ran again for nothing in the last days. What --full checks repeat does not count: they do it on purpose.
 *  The manager reads it, and any agent can write a result file: so it holds only a number. @param {string} repo @param {number} now epoch ms @returns {Promise<string[]>} */
export async function spentHints(repo, now) {
  const { again } = await spentTime(repo, { days: HINT_DAYS, now }), minutes = again.minutes - again.full;
  return minutes < HINT_MINUTES ? []
    : [`hint: in the last ${HINT_DAYS} days checks ran ${Math.round(minutes)} min again on files that were green before. factory checks --spent shows where the check time went`];
}
