// Where the check time of a repo went, from the result files in factory/jobs: the steps by minutes, what ran again on files that were green
// before, and what got much slower. For factory checks --spent and the hint of factory doctor. It only reads.
import { isCut, stepKey } from "./affected.js";
import { codeOf } from "./check-partial.js";
import { cut as short, isObject, oneLine } from "./files.js";
import { duration, MIN_RUNS } from "./step-queue.js";
import { median, resultSteps, wholeRun } from "./step-times.js";

/** @typedef {{component: string|null, kind: string, command: string}} StepName */
/** `minutes`: of all runs; `picked`: the runs of only some tests; `median`: seconds of the whole runs that were green or hit the time limit. @typedef {StepName & {minutes: number, runs: number, red: number, reused: number, picked: number, median: number|null}} SpentStep */
/** `full`: those of `minutes` in --full checks, which repeat everything on purpose. @typedef {{minutes: number, full: number}} Again */
/** `before`, `now`: the medians in seconds; `minutes`: what the whole runs of these days took longer. @typedef {StepName & {before: number, now: number, minutes: number}} Slower */
/** @typedef {{days: number, checks: number, minutes: number, steps: SpentStep[], again: Again & {steps: (StepName & Again)[]}, slower: Slower[]}} Spent */

const DAY_MS = 24 * 60 * 60_000;
/** A step is slower from MIN_RUNS on both sides, this factor and these lost minutes on: seconds more or less are noise. */
const FACTOR = 2, MIN_LOST = 10;
/** No step takes that many seconds: somebody wrote it. */
const ABSURD = 1e6;
/** So long may a name from a result file get. */
const MAX_NAME = 60;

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
  for await (const { at, path, result, step } of resultSteps(repo, { partial: true })) {
    const { component, kind, command, seconds, code } = step;
    if (typeof seconds !== "number" || !(seconds >= 0 && seconds < ABSURD)) continue;
    all.push({ name: { component, kind, command }, key: stepKey(step), path, age: (now - at) / DAY_MS, seconds, green: code === 0,
      // Not one that got green by repeating only what failed (as in check-reuse.js).
      all: code === 0 && !step.reused && !isCut(step) && (step.rerun === undefined || step.whole === true), reused: Boolean(step.reused), cut: isCut(step),
      whole: wholeRun(step), full: result.full === true, files: filesOf(result, step) });
  }
  /** @type {Map<string, {name: StepName, seconds: number, runs: number, red: number, reused: number, picked: number, again: number, full: number, now: number[], before: number[]}>} */
  const steps = new Map();
  /** The steps with the files they were green on. @type {Set<string>} */
  const green = new Set();
  const checks = new Set();
  // Oldest first: green before counts only what came before.
  for (const { name, key, path, age, seconds, reused, cut, whole, full, files, ...run } of all.reverse()) {
    const state = files === null ? null : JSON.stringify([key, files]), known = state !== null && green.has(state);
    if (state !== null && run.all) green.add(state);
    if (age > 2 * days) continue;
    const s = steps.get(key) ?? { name, seconds: 0, runs: 0, red: 0, reused: 0, picked: 0, again: 0, full: 0, now: [], before: [] };
    steps.set(key, s);
    if (age > days) {
      if (whole !== null) s.before.push(whole);
      continue;
    }
    checks.add(path);
    if (reused) {
      s.reused++;
      continue;
    }
    if (whole !== null) s.now.push(whole);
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
    steps: list.filter((s) => s.runs || s.reused).map((s) => ({ ...s.name, minutes: minutesOf(s.seconds), runs: s.runs, red: s.red, reused: s.reused, picked: s.picked, median: s.now.length ? median(s.now) : null })).sort(most),
    again: { minutes: sum("again"), full: sum("full"), steps: list.filter((s) => s.again).map((s) => ({ ...s.name, minutes: minutesOf(s.again), full: minutesOf(s.full) })).sort(most) },
    slower: list.flatMap((s) => {
      if (s.now.length < MIN_RUNS || s.before.length < MIN_RUNS) return [];
      const before = median(s.before), after = median(s.now), minutes = minutesOf((after - before) * s.now.length);
      return after >= FACTOR * before && minutes >= MIN_LOST ? [{ ...s.name, before, now: after, minutes }] : [];
    }).sort(most),
  };
}

/** `app test`, `repo gate`: on one line and not too long, whatever the file says. @param {{component: string|null, kind: string}} step */
export const stepName = ({ component, kind }) => short(oneLine(`${component ?? "repo"} ${kind}`), MAX_NAME);

/** What a slower step is called wherever it is told. @param {Slower} step @param {number} days */
export const slowerText = ({ before, now, minutes, ...step }, days) =>
  `${stepName(step)} takes ${duration(now)}, ${duration(before)} in the ${days === 1 ? "day" : `${days} days`} before: ${Math.round(minutes)} min more`;

/** Less is no hint of factory doctor. */
const HINT_MINUTES = 30, HINT_DAYS = 7;

/** The largest finding of the last days for factory doctor. What --full checks repeat is none: they do it on purpose.
 *  The manager reads it, and any agent can write a result file: only a step of today's config is named.
 *  @param {string} repo @param {StepName[]} known the steps of the config @param {number} now epoch ms @returns {Promise<string[]>} */
export async function spentHints(repo, known, now) {
  const keys = new Set(known.map(stepKey));
  const { again, slower } = await spentTime(repo, { days: HINT_DAYS, now }), other = again.minutes - again.full;
  const found = [...slower.filter((s) => keys.has(stepKey(s))).slice(0, 1).map((s) => ({ minutes: s.minutes, text: slowerText(s, HINT_DAYS) })),
    { minutes: other, text: `in the last ${HINT_DAYS} days checks ran ${Math.round(other)} min again on files that were green before` }]
    .filter((f) => f.minutes >= HINT_MINUTES).sort((a, b) => b.minutes - a.minutes);
  return found.slice(0, 1).map((f) => `hint: ${f.text}. factory checks --spent shows where the check time went`);
}
