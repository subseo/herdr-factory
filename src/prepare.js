// Installs a component's dependencies outside a check: the `setup` commands of main's
// factory/project.json, run in REPO (after a merge, before a design render) or in a job worktree
// (before the human's manual check). Agents install nothing outside their worktree; this runs
// only from the manager's commands (`factory prepare`, `merge`, `hold … manual check`).
import { appendFile, lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { readBoard, updateBoard } from "./board.js";
import { tooMuchText } from "./ctx.js";
import { FactoryError } from "./errors.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** `why`: how it ended, when not by itself. @typedef {{component: string, code: number, why?: string, tail: string}} SetupFailure */

// Every factory check step and setup runs with CI=true: without a TTY, tools that would ask abort.
export const STEP_ENV = { CI: "true" };
/** What a check step, a test run or a live run starts inherits this: a process left running is known by its run, whatever its folder.
 *  @param {string} run the path of the run's log without `.log` */
export const runEnv = (run) => ({ FACTORY_RUN: run });
const TAIL = 5;

/** The time limit of a setup and of a design render: a step of `mid`. @param {import("./config.js").ProjectConfig} config */
const limitMinutes = (config) => config.queues.mid.minutes;

/**
 * Runs one of the project's commands that no check waits for (a setup, a design render), with a time limit: nobody would see that it hangs.
 * @param {Ctx} ctx @param {import("./config.js").ProjectConfig} config @param {string} command
 * @param {{cwd: string, log: string, env: Record<string, string>}} opts
 * @returns {Promise<import("./ctx.js").RunResult & {why?: string}>} `why`: how it ended, when not by itself
 */
export async function limitedRun(ctx, config, command, { cwd, log, env }) {
  const minutes = limitMinutes(config);
  const r = await ctx.sh(command, { cwd, logFile: log, timeoutMs: minutes * 60_000, env: { ...env, ...runEnv(log.replace(/\.log$/, "")) } });
  return r.timedOut ? { ...r, why: `stopped after ${minutes} min` } : r.tooMuch ? { ...r, why: `stopped after ${tooMuchText()}` } : r;
}

/**
 * Run the setup of `components` (those of `config` that have one, in that order) in `dir`. Every
 * component runs even when an earlier one fails. `log` is written anew.
 * @param {Ctx} ctx @param {import("./config.js").ProjectConfig} config main's config
 * @param {string} dir @param {string[]} components @param {string} log
 * @returns {Promise<{prepared: string[], failed: SetupFailure[]}>}
 */
export async function runSetups(ctx, config, dir, components, log) {
  await mkdir(dirname(log), { recursive: true });
  // A linked log folder would make the log (and the setup's output) land outside REPO.
  if (!(await lstat(dirname(log))).isDirectory())
    throw new FactoryError(`${dirname(log)} is not a real folder (a symlink, file or FIFO): replace it with a real folder, then run factory prepare again`, 3);
  // Remove first: writeFile would write through a planted symlink.
  await rm(log, { force: true });
  await writeFile(log, "");
  /** @type {string[]} */
  const prepared = [];
  /** @type {SetupFailure[]} */
  const failed = [];
  for (const component of components) {
    const setup = config.components[component]?.setup;
    if (!setup) continue;
    await appendFile(log, `\n$ ${setup}  [${component} setup]\n`);
    const r = await limitedRun(ctx, config, setup, { cwd: dir, log, env: STEP_ENV });
    if (r.code === 0) prepared.push(component);
    else failed.push({ component, code: r.code, ...(r.why ? { why: r.why } : {}), tail: (r.stdout + r.stderr).trimEnd().split("\n").slice(-TAIL).join("\n") });
  }
  return { prepared, failed };
}

/** One line per failure, for warnings and errors. @param {SetupFailure} f */
export const failureText = (f) => `prepare ${f.component} failed (${f.why ?? `exit ${f.code}`})${f.tail ? `: ${f.tail.split("\n").at(-1)}` : ""}`;

/** Components of `config` that have a setup. @param {import("./config.js").ProjectConfig} config */
export const withSetup = (config) => Object.keys(config.components).filter((c) => config.components[c].setup);

/** @typedef {import("./board.js").Board["pendingSetups"][number]} PendingSetup */

/**
 * Keeps board.pendingSetups (the merges' setups not run, for the human) in step: drops the
 * components whose setup ran in REPO (`ran`), then adds `added` (a merge's notRun), each replacing
 * an older entry of its component. Writes the board only when something changes.
 * @param {string} repo @param {string[]} ran @param {PendingSetup[]} [added]
 */
export async function settlePendingSetups(repo, ran, added = []) {
  const gone = new Set([...ran, ...added.map((a) => a.component)]);
  if (!added.length && !(await readBoard(repo)).pendingSetups.some((p) => gone.has(p.component))) return;
  await updateBoard(repo, (b) => { b.pendingSetups = [...b.pendingSetups.filter((p) => !gone.has(p.component)), ...added]; });
}
