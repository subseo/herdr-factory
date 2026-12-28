// How long each check step of this repo really takes: the median of its newest runs, from the result files of factory check
// in factory/jobs. factory doctor compares it with the step's queue. Never throws for a file it cannot use.
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { stepKey } from "./affected.js";
import { readResult } from "./check-partial.js";

/** @typedef {{component: string|null, kind: string, command: string, median: number, runs: number}} StepTime */

/** How many of a step's newest runs count. */
const NEWEST = 20;

/** The final results of jobs and tasks (partial-check-*.json is none), newest file first. @param {string} jobs @returns {Promise<string[]>} */
async function resultFiles(jobs) {
  if (!(await lstat(jobs).then((s) => s.isDirectory(), () => false))) return [];
  /** @type {{path: string, at: number}[]} */
  const files = [];
  // isDirectory is false for a link: a linked JOB is not read.
  for (const job of await readdir(jobs, { withFileTypes: true }).catch(() => [])) {
    if (!job.isDirectory()) continue;
    for (const name of await readdir(join(jobs, job.name)).catch(() => /** @type {string[]} */ ([]))) {
      if (!/^check-.*\.json$/.test(name)) continue;
      const path = join(jobs, job.name, name);
      const at = await lstat(path).then((s) => s.mtimeMs, () => null);
      if (at !== null) files.push({ path, at });
    }
  }
  return files.sort((a, b) => b.at - a.at).map((f) => f.path);
}

/** @param {number[]} values not empty */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b), half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}

/** The largest of the numbers; undefined when there is none, or something else among them. @param {unknown[]} values */
const longest = (values) => values.every((v) => typeof v === "number") ? [...values].sort((a, b) => b - a)[0] : undefined;

/**
 * The median seconds of the newest 20 runs of each step. Green runs and runs over the time limit count (a step that
 * always times out is the slowest one), reused and other red ones do not. Of a step that ran twice, the last run counts; with
 * `rerun` the longer one: the other may be only the tests that failed, and the step's queue has to fit the whole suite.
 * @param {string} repo @returns {Promise<StepTime[]>}
 */
export async function stepTimes(repo) {
  /** @type {Map<string, {component: string|null, kind: string, command: string, seconds: number[]}>} */
  const steps = new Map();
  // One file at a time, and only the numbers are kept: there are hundreds.
  for (const path of await resultFiles(join(repo, "factory/jobs"))) {
    const result = await readResult(path);
    for (const entry of Array.isArray(result?.steps) ? result.steps : []) {
      if (!entry || typeof entry !== "object") continue;
      const { component, kind, command, code, timedOut, reused, runs, seconds, rerun } = /** @type {Record<string, unknown>} */ (entry);
      if (typeof kind !== "string" || typeof command !== "string" || (component !== null && typeof component !== "string")) continue;
      if (reused || (code !== 0 && timedOut !== true)) continue;
      const time = !Array.isArray(runs) ? seconds : rerun ? longest(runs) : runs.at(-1);
      if (typeof time !== "number" || !Number.isFinite(time)) continue;
      const key = stepKey({ component, kind, command });
      const step = steps.get(key) ?? { component, kind, command, seconds: [] };
      steps.set(key, step);
      if (step.seconds.length < NEWEST) step.seconds.push(time);
    }
  }
  return [...steps.values()].map(({ seconds, ...step }) => ({ ...step, median: median(seconds), runs: seconds.length }));
}
