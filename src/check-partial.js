// The files factory check writes in JOB and reads again: the final results (check-<n>.json), and the partial file of a check
// that is not done (partial-check-<n>.json), which keeps its finished steps for the next check when it ends early.
// reserveLog also gives factory live and factory test the number and the log of a run.
// Agents can write in JOB: only regular files are read, whatever their content, and a partial file counts no more than a final one.
import { readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRegularFile, readJson, writeJsonAtomic } from "./files.js";

/** @typedef {import("./affected.js").Step} Step */
/** The code a step ran on, as it was right after it. `treeId` null: a tracked file changed while it ran. Then `componentKeys` has only
 *  the components whose files were the same all the time. @typedef {{treeId: string|null, componentKeys: Record<string, unknown>}} Code */
/**
 * A step that passed, with the code it ran on. `name`: the check that ran it; `dir`: the worktree.
 * @typedef {Code & {name: string, dir: string|null, shots: string|null,
 *   step: Step & {code: 0, place?: unknown, system?: unknown, layer?: unknown, allSetups?: unknown, reused?: unknown, byKey?: unknown, whole?: unknown, tests?: unknown, flaky?: {code?: unknown}|null}}} GreenStep
 */

/** @param {unknown} v @returns {string|null} */
const text = (v) => typeof v === "string" ? v : null;
/** @param {unknown} v @returns {Record<string, unknown>|null} */
const object = (v) => v && typeof v === "object" && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : null;
/** What a result file holds; null when it is no regular file or no JSON object. @param {string} path */
export const readResult = async (path) => await isRegularFile(path) ? object(await readJson(path, null)) : null;
/** @param {string} jobDir @param {RegExp} re */
const filesIn = async (jobDir, re) => (await readdir(jobDir).catch(() => /** @type {string[]} */ ([]))).filter((f) => re.test(f)).sort();

/** The code a step ran on: one that ran on other code than its check ended on names its own. @param {Record<string, unknown>} result @param {Record<string, unknown>} step
 *  @returns {{treeId?: unknown, componentKeys?: unknown}} */
export const codeOf = (result, step) => "treeId" in step ? step : result;

/** @param {string} dir @param {string} prefix e.g. "check-" or "check-t1-a-" */
export async function numbers(dir, prefix) {
  const re = new RegExp(`^${prefix.replace(/[-]/g, "\\-")}(\\d+)\\.json$`);
  return (await readdir(dir).catch(() => [])).map((f) => re.exec(f)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
}

/**
 * Takes the next number by creating its log: the result comes only at the end, and another run of this job may go on beside this one.
 * @param {string} jobDir @param {string} prefix as for `numbers`
 * @returns {Promise<{n: number, log: string, run: string}>} `run`: the log's path without `.log`, the name of this run in its slots and in the
 *   environment of what it starts
 */
export async function reserveLog(jobDir, prefix) {
  for (let n = ((await numbers(jobDir, prefix)).at(-1) ?? 0) + 1; ; n++) {
    const run = join(jobDir, `${prefix}${n}`), log = `${run}.log`;
    try {
      await writeFile(log, "", { flag: "wx" });
      return { n, log, run };
    } catch (e) { if (/** @type {NodeJS.ErrnoException} */ (e).code !== "EEXIST") throw e; }
  }
}

/** @param {string} jobDir @param {string} prefix as for `numbers` @param {number} n */
export const partialFile = (jobDir, prefix, n) => join(jobDir, `partial-${prefix}${n}.json`);

/** @param {string} jobDir @param {string} prefix @param {{n: number, dir: string, left: string[], steps: object[]}} partial */
export const writePartial = (jobDir, prefix, partial) => writeJsonAtomic(partialFile(jobDir, prefix, partial.n), partial);

/** Writes the final result in place of the partial file. @param {string} jobDir @param {string} prefix @param {{n: number}} result */
export async function writeResult(jobDir, prefix, result) {
  await writeJsonAtomic(join(jobDir, `${prefix}${result.n}.json`), result);
  // One that cannot be removed says nothing else than the result: no reason to fail.
  await rm(partialFile(jobDir, prefix, result.n), { force: true }).catch(() => {});
}

/** @param {string} jobDir @param {string} prefix @param {(result: Record<string, unknown>) => unknown} fits @returns {Promise<Record<string, unknown> & {n: number}|null>} */
async function lastOf(jobDir, prefix, fits) {
  for (const n of (await numbers(jobDir, prefix)).reverse()) {
    const result = await readResult(join(jobDir, `${prefix}${n}.json`));
    if (result && fits(result)) return { ...result, n };
  }
  return null;
}
/** The newest result of a --full check; null without one. @param {string} jobDir @param {string} prefix */
export const lastFullCheck = (jobDir, prefix) => lastOf(jobDir, prefix, (r) => r.full);
/** The newest result a merge may go by: of a --full check or, with staging, a --merge one. @param {string} jobDir @param {string} prefix */
export const lastMergeCheck = (jobDir, prefix) => lastOf(jobDir, prefix, (r) => r.full || r.merge);

/**
 * The steps that passed in any check of the job, by file name, each with the code it ran on: its own `treeId` and
 * `componentKeys`, or, when it has none, those of its result. Without a `treeId` a step counts only by its keys, and without keys for nothing.
 * @param {string} jobDir @returns {Promise<GreenStep[]>}
 */
export async function greenSteps(jobDir) {
  /** @type {GreenStep[]} */
  const out = [];
  for (const f of await filesIn(jobDir, /^(partial-)?check-.*\.json$/)) {
    const result = await readResult(join(jobDir, f));
    for (const entry of Array.isArray(result?.steps) ? result.steps : []) {
      const step = object(entry);
      if (step?.code !== 0 || typeof step.command !== "string") continue;
      const { treeId, componentKeys } = codeOf(result ?? {}, step);
      const keys = object(componentKeys) ?? {};
      if (typeof treeId !== "string" && (treeId !== null || !Object.keys(keys).length)) continue;
      out.push({ name: text(step.reused) ?? f.slice(0, -".json".length), dir: text(result?.dir), treeId, componentKeys: keys,
        shots: text("shots" in step ? step.shots : result?.shots), step: /** @type {GreenStep["step"]} */ (/** @type {unknown} */ (step)) });
    }
  }
  return out;
}

/**
 * The untracked files the job's check and live runs in worktree `dir` (without: in any of the job's
 * worktrees) left (`left` in check-*.json, partial-check-*.json, live-*.json).
 * @param {string} jobDir @param {string} [dir] @returns {Promise<Set<string>>}
 */
export async function checkOutputs(jobDir, dir) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const f of await filesIn(jobDir, /^((partial-)?check|live)-.*\.json$/)) {
    const run = await readResult(join(jobDir, f));
    if (!run || (dir !== undefined && run.dir !== dir) || !Array.isArray(run.left)) continue;
    for (const p of run.left) if (typeof p === "string") out.add(p);
  }
  return out;
}
