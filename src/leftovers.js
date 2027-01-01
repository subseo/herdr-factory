// The processes that a run of factory check, live or test started and that still run after it ended. They are known by FACTORY_RUN in their
// environment: other programs of the human run in the same folders. It ends none of them.
import { lstat, realpath } from "node:fs/promises";
import { normalize } from "node:path";
import { cut, isRegularFile, oneLine, someOf } from "./files.js";

/** @typedef {import("./running-checks.js").Entry} Entry */
/** One per run. `name`: the run's file name in JOB (`check-t1-3`); `minutes` since the run ended (its last line in the log); null: its log is gone.
 *  @typedef {{run: string, repo: string, job: string, name: string, processes: {pid: number, command: string}[], minutes: number|null}} Leftover */

/** A run with a result has ended, but what it started may take a while to end by itself. */
const ENDED_MS = 10 * 60_000;
/** Without a result it was stopped, or it still works: a setup step holds no slot, so nobody names its run, and it may print nothing until the
 *  time limit of `mid`, 20 min by default. */
const NO_RESULT_MS = 30 * 60_000;
const MAX_COMMAND = 80;

/** The parts of a run's path (runEnv in src/prepare.js); null when it is none: anybody can set FACTORY_RUN. @param {string} run */
export function partsOf(run) {
  // The checks of staging and of a release have a stand-in for the job (src/commit-check.js).
  const [, repo, job, staging, release, name] = /^(\/.+)\/factory\/(?:jobs\/([^/]+)|(staging)|release\/([^/]+))\/([^/]+)$/s.exec(run) ?? [];
  return repo && normalize(run) === run ? { repo, job: job ?? staging ?? `release-${release}`, name } : null;
}

/** The parts of a run's name: `check-t1-api-3` is check, t1-api, 3; `task` null: the job's own. @param {string} name */
export function runName(name) {
  const [, kind, task, n] = /^(check|live|test)-(?:(t\d+[\w-]*)-)?(\d+)$/.exec(name) ?? [];
  return kind ? { kind, task: task ?? null, n: Number(n) } : null;
}

/**
 * A command line for a text: the program and its first argument, up to the first option or value (`a=b`, `x://…`, `user:secret@host`),
 * without the folders of a path: `node …/vite.js`. The rest may hold a password, and the text goes to a model and into files; whoever wants
 * more has the pid.
 * @param {string} command
 */
function shortCommand(command) {
  const words = oneLine(command).trim().split(/\s+/).slice(0, 2);
  // The program of a login shell begins with a dash itself: `-bash`.
  const end = words.findIndex((word, i) => /=|:\/\/|:.*@/.test(word) || (i > 0 && word.startsWith("-")));
  const shown = (end < 0 ? words : words.slice(0, end)).map((word) => word.replace(/^\/.*\/(?=.)/, "…/")).join(" ");
  return cut(shown, MAX_COMMAND) || "?";
}

/** When a run wrote its log the last time, epoch ms; null when it is gone. A link is not its log, and is not followed. @param {string} run */
const lastWrite = (run) => lstat(`${run}.log`).then((s) => s.isFile() ? s.mtimeMs : null, () => null);

/**
 * What runs that ended at least 10 minutes ago (without a result: 30) left running on this machine.
 * @param {Pick<import("./ctx.js").Ctx, "now" | "factoryProcesses">} ctx
 * @param {{running: Entry[], waiting: Entry[]}} checks as machineChecks gives them: a run that one of them names has not ended
 * @returns {Promise<Leftover[]>}
 */
export async function leftovers(ctx, { running, waiting }) {
  const going = new Set([...running, ...waiting].map((e) => e.work?.run));
  /** @type {Map<string, Leftover["processes"]>} */
  const byRun = new Map();
  for (const { pid, run, command } of (await ctx.factoryProcesses()).toSorted((a, b) => a.pid - b.pid)) {
    if (going.has(run)) continue;
    byRun.set(run, [...byRun.get(run) ?? [], { pid, command: shortCommand(command) }]);
  }
  const now = ctx.now().getTime();
  /** @type {Leftover[]} */
  const left = [];
  for (const [run, processes] of byRun) {
    const parts = partsOf(run);
    if (!parts) continue;
    const at = await lastWrite(run);
    const enough = await isRegularFile(`${run}.json`) ? ENDED_MS : NO_RESULT_MS;
    if (at === null || now - at >= enough) left.push({ run, ...parts, processes, minutes: at === null ? null : Math.floor((now - at) / 60_000) });
  }
  return left;
}

/** So many processes of a run a text names. */
const MAX_NAMED = 3;
/** Those that processText names: a command beside it is about no other one. @param {Leftover["processes"]} processes */
export const namedProcesses = (processes) => processes.slice(0, MAX_NAMED);
/** `pid 123 (node …/vite.js), pid 124 (esbuild)`, and how many more there are. @param {Leftover["processes"]} processes */
export const processText = (processes) => someOf(processes.map(({ pid, command }) => `pid ${pid} (${command})`), MAX_NAMED);

/** @param {string} path a folder that is gone keeps its name */
const real = (path) => realpath(path).catch(() => path);

/**
 * The leftovers of one repo. A run's path names the repo as it was called, maybe by a link: so real paths are compared, and what this
 * returns has the real one as `repo`.
 * @param {Parameters<typeof leftovers>[0]} ctx @param {Parameters<typeof leftovers>[1]} checks the whole machine's @param {string} repo
 * @returns {Promise<Leftover[]>}
 */
export async function repoLeftovers(ctx, checks, repo) {
  const own = await real(repo);
  const left = await Promise.all((await leftovers(ctx, checks)).map(async (l) => ({ ...l, repo: await real(l.repo) })));
  return left.filter((l) => l.repo === own);
}

/** When the run of a leftover ended: `ended 14 min ago`, or with `at` in place of that; `has ended` when nobody knows.
 *  @param {Pick<Leftover, "minutes">} leftover @param {string} [at] */
export const endText = ({ minutes }, at = `${minutes} min ago`) => minutes === null ? "has ended" : `ended ${at}`;
