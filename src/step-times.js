// What the result files in factory/jobs say about the steps of this repo: how long each really takes (the median of its newest runs; factory
// doctor compares it with the step's queue), and which need much room for their temp files. Never throws for a file it cannot use.
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isCut, stepKey } from "./affected.js";
import { readResult } from "./check-partial.js";
import { LAST_RUNS, neededMuch } from "./ram-temp.js";

/** @typedef {{component: string|null, kind: string, command: string, median: number, runs: number}} StepTime */

/** How many of a step's newest runs count. */
const NEWEST = 20;

/** The files of this name in the folders, newest first. @param {string[]} dirs @param {RegExp} re @returns {Promise<{path: string, at: number}[]>} `at`: epoch ms */
async function newestFiles(dirs, re) {
  /** @type {{path: string, at: number}[]} */
  const files = [];
  for (const dir of dirs) for (const name of await readdir(dir).catch(() => /** @type {string[]} */ ([]))) {
    if (!re.test(name)) continue;
    const path = join(dir, name), at = await lstat(path).then((s) => s.mtimeMs, () => null);
    if (at !== null) files.push({ path, at });
  }
  return files.sort((a, b) => b.at - a.at);
}

/** The folders in one. isDirectory is false for a link: a linked JOB is not read. @param {string} dir @returns {Promise<string[]>} */
const foldersOf = async (dir) => !(await lstat(dir).then((s) => s.isDirectory(), () => false)) ? []
  : (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => join(dir, e.name));

/** The final results of jobs, tasks, staging and releases, newest file first; `partial`: also those of checks that were stopped or still run.
 *  @param {string} factory the folder of that name @param {boolean} partial */
async function resultFiles(factory, partial) {
  const dirs = [...await foldersOf(join(factory, "jobs")), ...(await foldersOf(factory)).filter((d) => basename(d) === "staging"), ...await foldersOf(join(factory, "release"))];
  const files = await newestFiles(dirs, partial ? /^(?:partial-)?check-.*\.json$/ : /^check-.*\.json$/);
  // A partial file that could not be removed beside its result has the same steps.
  const final = new Set(partial ? files.map((f) => f.path) : []);
  return files.filter((f) => !basename(f.path).startsWith("partial-") || !final.has(join(dirname(f.path), basename(f.path).slice("partial-".length))));
}

/** @param {number[]} values not empty */
export function median(values) {
  const sorted = [...values].sort((a, b) => a - b), half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}

/** The largest of the numbers; undefined when there is none, or something else among them. @param {unknown[]} values */
const longest = (values) => values.every((v) => typeof v === "number") ? [...values].sort((a, b) => b - a)[0] : undefined;

/** The results of all jobs, the newest first. Any agent can write there: what is in one is checked by who uses it.
 *  @param {string} repo @param {{partial?: boolean}} [opts] as for resultFiles @returns {AsyncGenerator<{path: string, at: number, result: Record<string, unknown>}>} */
export async function* results(repo, { partial = false } = {}) {
  // One file at a time: there are hundreds.
  for (const { path, at } of await resultFiles(join(repo, "factory"), partial)) {
    const result = await readResult(path);
    if (result) yield { path, at, result };
  }
}

/** The entries of a list in a result that name a step. @param {unknown} list @returns {({component: string|null, kind: string, command: string} & Record<string, unknown>)[]} */
export const namedSteps = (list) => (Array.isArray(list) ? list : []).flatMap((entry) => {
  if (!entry || typeof entry !== "object") return [];
  const { component, kind, command, ...rest } = /** @type {Record<string, unknown>} */ (entry);
  return typeof kind !== "string" || typeof command !== "string" || (component !== null && typeof component !== "string") ? [] : [{ ...rest, component, kind, command }];
});

/** The steps in the results of all jobs, the newest result first. @param {string} repo */
async function* resultSteps(repo) {
  for await (const { result } of results(repo)) for (const step of namedSteps(result.steps)) yield { step, result };
}

/**
 * How long a whole run of a step took, null when this one says nothing about that. Green runs and runs over the time limit count (a step that
 * always times out is the slowest one), reused and other red ones do not. Of a step that ran twice, the last run counts; with
 * `rerun` the longer one: the other may be only the tests that failed, and the step's queue has to fit the whole suite. So a run of only some
 * tests does not count at all.
 * @param {Record<string, unknown>} step @returns {number|null}
 */
export function wholeRun(step) {
  const { code, timedOut, reused, runs, seconds, rerun } = step;
  if (reused || isCut(step) || (code !== 0 && timedOut !== true)) return null;
  const time = !Array.isArray(runs) ? seconds : rerun ? longest(runs) : runs.at(-1);
  return typeof time === "number" && Number.isFinite(time) && time >= 0 ? time : null;
}

/** Which runs are measured together. @typedef {(step: Record<string, unknown> & {component: string|null, kind: string}, result: Record<string, unknown>) => boolean} Counts */
/** On this machine itself: a run in a VM takes another time. @type {Counts} */
const onHost = (step) => step.place !== "vm";
/** In a VM, by itself. @type {Counts} */
const inVm = (step) => step.place === "vm" && step.disturbed !== true;

/**
 * The median seconds of the newest 20 whole runs of each step.
 * @param {string} repo @param {{green?: boolean, vm?: boolean, counts?: Counts}} [opts] `green`: without the runs over the time limit; `vm`: those in VMs @returns {Promise<StepTime[]>}
 */
export async function stepTimes(repo, { green = false, vm = false, counts = vm ? inVm : onHost } = {}) {
  /** @type {Map<string, {component: string|null, kind: string, command: string, seconds: number[]}>} */
  const steps = new Map();
  for await (const { step, result } of resultSteps(repo)) {
    const { component, kind, command } = step, time = wholeRun(step);
    if (!counts(step, result) || time === null || (green && step.code !== 0)) continue;
    const key = stepKey(step), times = steps.get(key) ?? { component, kind, command, seconds: [] };
    steps.set(key, times);
    if (times.seconds.length < NEWEST) times.seconds.push(time);
  }
  return [...steps.values()].map(({ seconds, ...step }) => ({ ...step, median: median(seconds), runs: seconds.length }));
}

/**
 * What each step usually takes, seconds by stepKey, for the budget of a task's check (task-budget.js). Runs over the time limit do not count
 * here: a busy machine makes a quick step time out, and then the task checks would leave it out.
 * @param {string} repo @param {Counts} [counts] in VMs: those of the same size on this machine @returns {Promise<Map<string, number>>}
 */
export const usualTimes = async (repo, counts) => new Map((await stepTimes(repo, { green: true, ...(counts ? { counts } : {}) })).map((t) => [stepKey(t), t.median]));

/**
 * The steps that needed much RAM for their temp files in one of their newest 20 runs (stepKey). Every run counts, also one on disk: so after 20
 * of those a step is tried in RAM again. One of only some tests that needed little says nothing about the whole step.
 * @param {string} repo @returns {Promise<Set<string>>}
 */
export async function muchTemp(repo) {
  /** @type {Map<string, number>} */
  const seen = new Map();
  /** @type {Set<string>} */
  const much = new Set();
  for await (const { step } of resultSteps(repo)) {
    if (step.reused || (isCut(step) && !neededMuch(step))) continue;
    const key = stepKey(step), n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n <= LAST_RUNS && neededMuch(step)) much.add(key);
  }
  return much;
}

/** The same for a command of factory test: its last results in this job. @param {string} jobDir @param {string} command */
export async function testNeededMuch(jobDir, command) {
  const results = [];
  for (const { path } of await newestFiles([jobDir], /^test-.*\.json$/)) {
    const result = await readResult(path);
    if (result?.command === command) results.push(result);
  }
  return results.slice(0, LAST_RUNS).some(neededMuch);
}
