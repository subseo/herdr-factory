// One step of a check with its second run, on this machine or in a VM: how a command runs is the caller's.
import { appendFile, stat } from "node:fs/promises";
import { isCut } from "./affected.js";
import { testsInLog } from "./ui-count.js";

/** @typedef {import("./affected.js").Step} Step */
/** @typedef {import("./commands/check.js").StepRun} StepRun */
/** @typedef {import("./rerun.js").SecondRun} SecondRun */
/** @typedef {NonNullable<ReturnType<ReturnType<typeof import("./ui-run.js").uiRuns>["of"]>>} UiRun */
/** @typedef {import("./ram-temp.js").StepTemp} StepTemp */
/** In a VM also what it used. @typedef {{code: number, seconds: number, timedOut?: true, tooMuch?: true} & import("./vm-limits.js").Use} Ended */

/**
 * Runs a step with its second run. A red test or e2e step runs once more right away, with the full time limit again: a flake need not cost a
 * whole new check. With `rerun` (`second`) that is only what failed, when the first run's list can be used. A run over its limit is
 * not repeated: it would most likely hang again. Before every second run comes a `look` at the code: it may be green only for an edit
 * that is taken back before the step ends. When it needed too much RAM or left much there, the whole step runs again on disk; green after too much RAM, it is not called flaky.
 * A UI step (`ui`) may run only the tests of a list. Green without any of them says nothing: then it runs again without the list.
 * One that is green with all its tests says how many they are (`tests`).
 * @param {Step} step
 * @param {{logFile: string, runOnce: (command: string, env: Record<string, string>) => Promise<Ended>, toDisk?: StepTemp["toDisk"],
 *   look: import("./rerun.js").Look, second?: SecondRun, ui?: UiRun, whyWhole?: string, nextRun: () => Promise<void>}} opts `runOnce`: one run, with this environment on top; `whyWhole`: why a step without `rerun` runs again as a whole, for the log;
 *   `nextRun`: right before the second run @returns {Promise<StepRun & {noList?: true}>} `noList`: the last run was without its list
 */
export async function runStep(step, { logFile, runOnce, toDisk = async () => null, look, second, ui, whyWhole, nextRun }) {
  const run = (command = ui?.command ?? step.command) => runOnce(command, { ...ui?.env, ...second?.env });
  await appendFile(logFile, `\n$ ${ui?.command ?? step.command}  [${step.component ?? "repo"} ${step.kind}]\n`);
  await ui?.open();
  await second?.open(look);
  const whole = (/** @type {boolean} */ is) => step.rerun === undefined ? {} : { whole: is };
  const start = await stat(logFile).then((s) => s.size, () => 0);
  const first = await run();
  const counted = async () => {
    const tests = ui && !isCut(step) ? await testsInLog(logFile, start) : null;
    return tests === null ? {} : { tests };
  };
  if (first.code === 0 && ui && await ui.foundNothing()) {
    await look();
    await appendFile(logFile, "\n# rerun: Playwright found no test of its list: without the list\n");
    await ui.nextRun();
    await nextRun();
    const again = await run(ui.again());
    return { ...again, ...whole(true), runs: [first.seconds, again.seconds], seconds: Math.round((first.seconds + again.seconds) * 10) / 10, noList: true };
  }
  if (first.code === 0 || first.timedOut || first.tooMuch || (step.kind !== "test" && step.kind !== "e2e")) return { ...first, ...whole(true), ...first.code === 0 ? await counted() : {} };
  const moved = await toDisk();
  const why = moved?.why ?? await second?.unusable(first.code) ?? null;
  // With or without `rerun`, and after the screenshots are set aside, which takes time: a commit ends the check here.
  const changes = await look();
  const next = await second?.next(why, changes);
  const because = next ? next.why : moved?.why ?? whyWhole;
  const what = next?.command ? `, only what failed: ${next.command}` : because ? `, the whole step: ${because}` : "";
  await appendFile(logFile, `\n# rerun after exit ${first.code}${what}\n`);
  await ui?.nextRun();
  await nextRun();
  const again = await run(next?.command ?? ui?.again());
  return { ...again, ...whole(next?.command === undefined), runs: [first.seconds, again.seconds], seconds: Math.round((first.seconds + again.seconds) * 10) / 10,
    ...(again.code === 0 ? { ...await counted(), ...moved?.full ? {} : { flaky: { code: first.code } } } : { retried: true, ...(again.timedOut ? { firstCode: first.code } : {}) }) };
}
