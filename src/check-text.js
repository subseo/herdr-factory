// What a check says about its steps. The same for a check on this machine and one in VMs.
import { stepKey } from "./affected.js";
import { tooMuchText } from "./ctx.js";
import { oneLine, someOf } from "./files.js";
import { exitText } from "./job-command.js";
import { placeOf } from "./queues.js";
import { RAM_FULL } from "./ram-temp.js";
import { laterLines } from "./task-budget.js";
import { limitText } from "./vm-limits.js";

/** @typedef {import("./commands/check.js").StepResult} StepResult */

/** A step that ran longer than this is named in the check's text (see "Fast checks" in the kit README). */
export const SLOW_STEP_SECONDS = 300;

/** Lines for the steps that ran slowly, plus one pointer line. Reused steps cost nothing; one over its time limit has a line of its own.
 *  @param {{component?: string|null, kind: string, command: string, seconds: number, code?: number, reused?: string, timedOut?: true}[]} results */
export function slowLines(results) {
  const slow = results.filter((r) => !r.reused && !r.timedOut && r.seconds > SLOW_STEP_SECONDS);
  if (!slow.length) return [];
  return [...slow.map((r) => `  slow: ${r.component ?? "repo"} ${r.kind} took ${Math.round(r.seconds)}s: ${r.command}`),
    "  slow steps cost every check: see \"Fast checks\" in factory/README.md"];
}

/** @param {string} name of the check @param {{ok: boolean, results: StepResult[], later: unknown[], screenshots: number}} check */
export function firstLine(name, { ok, results, later, screenshots }) {
  const reused = results.filter((r) => r.reused).length;
  return `${name}: ${ok ? "green" : "red"} (${results.length ? `${results.length} steps` : later.length ? "no step ran" : "only ignored files changed: nothing to run"}${reused ? `, ${reused} reused` : ""}${screenshots ? `, ${screenshots} screenshots` : ""})`;
}

/** What is left for the job's check in the end. A smaller choice that ran as a whole is not: Playwright found none of the chosen specs, so the whole step ran after all.
 *  @param {import("./task-budget.js").Later[]} later @param {StepResult[]} results */
export const stillLater = (later, results) => later.filter((l) => !l.ran || results.some((r) => stepKey(r) === stepKey(l) && "picked" in r));

/**
 * @param {{results: StepResult[], choices: Map<string, {lines: string[]}>, later: import("./task-budget.js").Later[], config: import("./config.js").ProjectConfig,
 *   tasksOf: (step: StepResult) => string[]|null, notRun?: import("./vm-steps.js").NotRun[]}} check `config`: REPO's; `tasksOf`: the tasks that changed the files of a red step
 * @returns {string[]}
 */
export function stepLines({ results, choices, later, config, tasksOf, notRun = [] }) {
  const failed = results.filter((r) => r.code !== 0 && !r.timedOut && !r.tooMuch && !r.changed);
  return [
    ...results.filter((r) => r.flaky).map((r) => `  flaky: ${r.command} [${r.component ?? "repo"} ${r.kind}] failed with exit ${r.flaky?.code}, passed on rerun`),
    ...results.flatMap((r) => (!r.reused || r.cut) && choices.get(stepKey(r))?.lines || []).map((line) => `  ${line}`),
    ...laterLines(later, config),
    ...slowLines(results),
    ...results.filter((r) => r.timedOut).map((r) => `  time limit: ${r.command} [${r.component ?? "repo"} ${r.kind}] stopped ${limitText(r, placeOf(config, r).minutes)}: find out what hangs, do not just run it again${r.firstCode === undefined ? "" : ` (the first run failed with exit ${r.firstCode})`}`),
    ...results.filter((r) => r.tooMuch).map((r) => `  too much output: ${r.command} [${r.component ?? "repo"} ${r.kind}] stopped after ${tooMuchText()}: find out what prints so much`),
    ...results.flatMap((r) => r.changed ? [`  changed ${someOf(r.changed.map(oneLine), 5)}: ${r.command} [${r.component ?? "repo"} ${r.kind}] wrote tracked files, and the worktree does not have that – make the change there and commit it`] : []),
    ...notRun.map((r) => `  not run: ${oneLine(r.component ?? "repo")} ${r.kind}, because ${r.why}`),
    ...results.filter((r) => r.code !== 0 && r.outOfMemory).map((r) => `  out of memory: ${r.command} [${r.component ?? "repo"} ${r.kind}] had ${r.memoryGb} GB in its VM: it needs a larger size`),
    ...results.filter((r) => r.code !== 0 && r.diskFull).map((r) => `  disk full: ${oneLine(r.command)} [${oneLine(r.component ?? "repo")} ${r.kind}]: raise \`vm.diskGb\` in factory/project.json`),
    ...failed.map((r) => `  failed: ${r.command} [${r.component ?? "repo"} ${r.kind}] exit ${r.code}`),
    ...results.flatMap((r) => { const tasks = tasksOf(r); return tasks ? [`  ${oneLine(String(r.component))} ${r.kind} is red; its files were changed by ${tasks.join(", ")}`] : []; }),
    ...results.some((r) => r.code !== 0 && r.ramFull && !r.movedToDisk) ? [`  ${RAM_FULL}`] : [],
  ];
}

/** What a step in a VM wrote beside the code, which nothing else has. @param {import("./vm-run.js").Stray[]} stray @returns {string[]} */
export const strayLines = (stray) => stray.map(({ component, kind, command, files }) => `  new files ${someOf(files.map(oneLine), 5)}: ${oneLine(command)} [${oneLine(component ?? "repo")} ${kind}] wrote them and git does not ignore them, `
  + (kind === "test" || kind === "e2e" ? "so they are gone with the VM – make and commit them in the worktree if they belong to the code, else add them to .gitignore"
    : "so the tests did not have them – add them to .gitignore"));

/** Files of a red check that only the worktree has: the first suspects when a test is green outside a VM. @param {string[]} files @returns {string[]} */
export const ignoredLines = (files) => files.length ? [`  the VM did not have ${someOf(files.map(oneLine), 5)}: git ignores ${files.length === 1 ? "it" : "them"}. If a red step needs ${files.length === 1 ? "it" : "them"}, `
  + "write what it needs in the component's `setup`, or name the variables in `vm.env` (factory/project.json)"] : [];
