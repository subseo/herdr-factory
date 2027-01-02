// What the runner (src/runner.js) is at and what it found, for the checks beside it. runner.json beside the repo's layers says what runs: a check that
// needs the same step on the same files waits for that instead of doing it twice.
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stepKey } from "./affected.js";
import { codeOf, numbers, readResult } from "./check-partial.js";
import { exists, isObject, readJson, writeJsonAtomic } from "./files.js";
import { withLock } from "./lock.js";
import { isGone } from "./process-id.js";
import { namedSteps } from "./step-times.js";
import { layersOf } from "./vm-layers.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** A step and the files of its component. @typedef {{key: string, files: string}} OnFiles */
/** `asked`: grows with each start; `seen`: when it last said that it lives; `wanted`: a check waits for what runs.
 *  @typedef {{id: any, asked: number, seen: number, job: string|null, system: string|null, running: OnFiles[], wanted: boolean}} State */

/** The names of its result files in JOB. */
export const RUNNER = "check-runner-";
export const LOOK_MS = 2000;
/** One nobody can judge (from a sandbox) that has said nothing for so long is gone. */
const UNSEEN_MS = 2 * 60_000;
/** @param {Pick<Ctx, "home">} ctx @param {string} repo */
export const stateFile = (ctx, repo) => join(dirname(layersOf(ctx, repo).file), "runner.json");

/** @param {any} raw @returns {State} */
const stateOf = (raw) => ({ id: raw?.id ?? null, asked: Number(raw?.asked) || 0, seen: Number(raw?.seen) || 0, job: raw?.job ?? null, system: raw?.system ?? null,
  running: (Array.isArray(raw?.running) ? raw.running : []).filter(isObject), wanted: raw?.wanted === true });

/** @template T @param {Pick<Ctx, "home">} ctx @param {string} repo @param {(state: State) => T} change @returns {Promise<T>} */
export async function inState(ctx, repo, change) {
  const file = stateFile(ctx, repo);
  await mkdir(dirname(file), { recursive: true });
  return withLock(`${file}.lock`, async () => {
    const state = stateOf(await readJson(file, null).catch(() => null)), result = change(state);
    await writeJsonAtomic(file, state);
    return result;
  }, "the runner's file stayed locked for 10 s: run the command again");
}
/** @param {State} state */
export const lives = ({ id, seen }) => id !== null && !(isGone(id) ?? Date.now() - seen > UNSEEN_MS);

/**
 * Waits as long as the runner is at one of these steps on the same files. While somebody waits it does not give way.
 * @param {Ctx} ctx @param {string} repo @param {{job: string, system: string, steps: OnFiles[]}} check @returns {Promise<boolean>} did it wait
 */
export async function waitForRunner(ctx, repo, { job, system, steps }) {
  if (!steps.length || !await exists(stateFile(ctx, repo))) return false;
  for (let waited = false; ; waited = true) {
    const same = await inState(ctx, repo, (state) => {
      const both = lives(state) && state.job === job && state.system === system && state.running.some((r) => steps.some((s) => s.key === r.key && s.files === r.files));
      if (both) state.wanted = true;
      return both;
    });
    if (!same) return waited;
    if (!waited) ctx.err("the runner is at a step of this check already: waiting for its result");
    await ctx.sleep(LOOK_MS);
  }
}

/** What the runner found, by stepKey, its newest word on each: red, and on which files. @param {string} jobDir @param {string} [prefix] of other checks than its own @returns {Promise<Map<string, {red: boolean, files: unknown}>>} */
export async function runnerFound(jobDir, prefix = RUNNER) {
  /** @type {Map<string, {red: boolean, files: unknown}>} */
  const found = new Map();
  for (const n of await numbers(jobDir, prefix)) {
    const result = await readResult(join(jobDir, `${prefix}${n}.json`));
    if (result) for (const step of [...namedSteps(result.steps), ...namedSteps(result.notRun)]) {
      const { componentKeys } = codeOf(result, step);
      found.set(stepKey(step), { red: step.code !== 0, files: isObject(componentKeys) && step.component !== null ? componentKeys[step.component] : undefined });
    }
  }
  return found;
}
