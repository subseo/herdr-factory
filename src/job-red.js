// The test steps that are red in a job: in its own checks, those of its tasks and the runner's. Such a step runs before the merge at every level (src/needs.js):
// somebody may have repaired it, and green without it would say nothing. Any agent can write these files; what they say only ever adds to what runs.
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { isCut, stepKey } from "./affected.js";
import { isRegularFile } from "./files.js";
import { readResult } from "./check-partial.js";
import { namedSteps } from "./step-times.js";
import { stepRecordings } from "./test-map.js";

/** `specs`: the UI specs with the red tests; null: nobody knows, or it is no UI step. @typedef {{specs: Set<string>|null}} Red */

/** Did a job's own check run this part of the step? Its choice always has the specs that were red (chooseJobTests), a task's leaves out what is red since others.
 *  @param {Record<string, unknown>} step */
export const isJobCut = (step) => isCut(step) && typeof /** @type {{level?: unknown}|null|undefined} */ (step.cut)?.level === "string" && !("leftOut" in step);

/**
 * By stepKey, from the oldest result to the newest: a red run opens a step, a green one of all its tests, or of a job check's own choice, closes it.
 * @param {string} jobDir @returns {Promise<Map<string, Red>>}
 */
export async function redOpen(jobDir) {
  /** @type {{name: string, n: number, time: number}[]} */
  const files = [];
  for (const f of await readdir(jobDir).catch(() => /** @type {string[]} */ ([]))) {
    const [, name, n] = /^(?:partial-)?(check-(?:[\w-]*-)?(\d+))\.json$/.exec(f) ?? [];
    if (name && await isRegularFile(join(jobDir, f))) files.push({ name: f, n: Number(n), time: await lstat(join(jobDir, f)).then((s) => s.mtimeMs, () => 0) });
  }
  /** @type {Map<string, Red>} */
  const open = new Map();
  for (const { name } of files.sort((a, b) => a.time - b.time || a.n - b.n)) {
    const result = await readResult(join(jobDir, name)).catch(() => null), steps = namedSteps(result?.steps);
    for (const step of steps) {
      const key = stepKey(step);
      if (step.code === 0) {
        if (!isCut(step) || isJobCut(step)) open.delete(key);
      } else if (step.kind === "test" || step.kind === "e2e") {
        const specs = step.kind === "e2e" ? await redSpecs(jobDir, name.replace(/^partial-|\.json$/g, ""), step) : null, before = open.get(key);
        open.set(key, { specs: specs && (!before || before.specs) ? new Set([...before?.specs ?? [], ...specs]) : null });
      }
    }
  }
  return open;
}

/** The specs of the tests that were red in this run; null when its recording does not say which. @param {string} jobDir @param {string} check @param {object} step @returns {Promise<string[]|null>} */
async function redSpecs(jobDir, check, step) {
  const recording = (await stepRecordings(jobDir, check, [step]))[0]?.recording;
  const specs = recording?.red?.map((id) => recording.tests[id]?.spec);
  return specs?.length && specs.every((s) => s !== undefined) ? specs : null;
}
