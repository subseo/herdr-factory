// factory check: the gate and the tests the diff needs (--full: everything), each step in a slot of
// its queue and with a time limit, with a log and a result file in JOB, and the UI tests'
// screenshots copied for the reviewers. It stops before the first step when main has changed a command it would run, and later when the
// code changes under it; the steps done before stay for the next check.
import { existsSync } from "node:fs";
import { appendFile, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { register } from "../cli.js";
import { asWhole, inComponent, stepKey } from "../affected.js";
import { uiRuns } from "../ui-run.js";
import { tasksBehind } from "../task-changes.js";
import { checkOutputs, lastFullCheck, reserveLog, writePartial, writeResult } from "../check-partial.js";
import { copyScreenshots, foundShots, reviewerShots } from "../check-shots.js";
import { chooseSteps, settleSteps } from "../check-steps.js";
import { stepLines } from "../check-text.js";
import { reusableSteps } from "../check-reuse.js";
import { CLEAN_TREE, NO_CHANGES, codeStamp, differing, fingerprint, otherLooks, trackedChanges, treeId, untrackedStamps, written } from "../code-state.js";
import { componentKeys, sameKeys } from "../component-keys.js";
import { ownStart } from "../based-on.js";
import { findJob, readBoard } from "../board.js";
import { slotRank } from "../night.js";
import { loadJobConfig, validateConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { someOf } from "../files.js";
import { assertWorktree, loggedRun } from "../job-command.js";
import { assertTaskId } from "../names.js";
import { jobMeta } from "../job-meta.js";
import { placeOf, readRepoConfig } from "../queues.js";
import { inSlot } from "../step-slot.js";
import { isTestTaskId } from "../test-tasks.js";
import { dirtyFiles, git, jobPaths, repoRoot, taskPaths, worktreeBase } from "../repo.js";
import { runEnv, STEP_ENV } from "../prepare.js";
import { JOB_PART, taskPart, tempEnv, useTemp } from "../temp-folder.js";
import { warmBuild } from "../seed.js";
import { secondRuns } from "../rerun.js";
import { stepTemp } from "../ram-temp.js";
import { muchTemp } from "../step-times.js";

/** @typedef {import("../ctx.js").Ctx} Ctx */
/** @typedef {import("../affected.js").Step} Step */
/** @typedef {import("../config.js").ProjectConfig} ProjectConfig */
/** How a step ended. `seconds`: all its runs; `runs`: each of them when it ran twice; `timedOut`: its last run was over the time limit; `tooMuch`: it printed too much;
 *  `tempGb`, `ramFull`, `movedToDisk`: its temp folder in RAM (RamUse in ram-temp.js);
 *  `retried`: the second run was red too; `firstCode`: the exit code of the first run when the second was over the limit.
 *  `whole`: only of a step with `rerun`: the run that counts was the whole step, not only what had failed (check-reuse.js goes by it).
 *  @typedef {{code: number, seconds: number, timedOut?: true, tooMuch?: true, flaky?: {code: number}, retried?: true, firstCode?: number, runs?: number[], whole?: boolean} & import("../ram-temp.js").RamUse} StepRun */
/** A step of the result: one that ran has `queue` (null: it took no slot) and `waitedMs`, one from an earlier check `reused`.
 *  @typedef {Step & StepRun & {queue?: import("../config.js").Queue|null, waitedMs?: number, reused?: string, byKey?: true}} StepResult */
/** @typedef {import("../check-partial.js").Code} Code */
/** @typedef {import("../rerun.js").SecondRun} SecondRun */
/** @typedef {NonNullable<ReturnType<ReturnType<typeof uiRuns>["of"]>>} UiRun */
/** @typedef {import("../ram-temp.js").StepTemp} StepTemp */

// Every step runs with CI=true (STEP_ENV): in a background terminal there is no TTY, and tools that
// would ask abort (pnpm: ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY); CI=true makes them run non-interactively.

/**
 * Runs a step. A red test or e2e step runs once more right away, with the full time limit again: a flake need not cost a
 * whole new check. With `rerun` (`second`) that is only what failed, when the first run's list can be used. A run over its limit is
 * not repeated: it would most likely hang again. Before every second run comes a `look` at the code: it may be green only for an edit
 * that is taken back before the step ends. When it needed too much RAM or left much there, the whole step runs again on disk; green after too much RAM, it is not called flaky.
 * A UI step (`ui`) may run only the tests of a list. Green without any of them says nothing: then it runs again without the list.
 * @param {Ctx} ctx @param {Step} step
 * @param {{cwd: string, logFile: string, timeoutMs: number, env: Record<string, string>, temp: Pick<StepTemp, "next"|"toDisk">,
 *   look: import("../rerun.js").Look, second?: SecondRun, ui?: UiRun, whyWhole?: string, nextRun: () => Promise<void>}} opts `whyWhole`: why a step without `rerun` runs again as a whole, for the log;
 *   `nextRun`: right before the second run @returns {Promise<StepRun & {noList?: true}>} `noList`: the last run was without its list
 */
async function runStep(ctx, step, { cwd, logFile, timeoutMs, env, temp, look, second, ui, whyWhole, nextRun }) {
  const run = (command = ui?.command ?? step.command) => {
    const { env: folder, endWhen } = temp.next();
    return loggedRun(ctx, command, { cwd, logFile, env: { ...env, ...folder, ...ui?.env, ...second?.env }, timeoutMs, endWhen });
  };
  await appendFile(logFile, `\n$ ${ui?.command ?? step.command}  [${step.component ?? "repo"} ${step.kind}]\n`);
  await ui?.open();
  await second?.open(look);
  const whole = (/** @type {boolean} */ is) => step.rerun === undefined ? {} : { whole: is };
  const first = await run();
  if (first.code === 0 && ui && await ui.foundNothing()) {
    await look();
    await appendFile(logFile, "\n# rerun: Playwright found no test of its list: without the list\n");
    await ui.nextRun();
    await nextRun();
    const again = await run(ui.again());
    return { ...again, ...whole(true), runs: [first.seconds, again.seconds], seconds: Math.round((first.seconds + again.seconds) * 10) / 10, noList: true };
  }
  if (first.code === 0 || first.timedOut || first.tooMuch || (step.kind !== "test" && step.kind !== "e2e")) return { ...first, ...whole(true) };
  const moved = await temp.toDisk();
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
    ...(again.code === 0 ? moved?.full ? {} : { flaky: { code: first.code } } : { retried: true, ...(again.timedOut ? { firstCode: first.code } : {}) }) };
}

const USAGE = "factory check <job> [--full] [--task <task> [--all]]";

register("check", {
  summary: "Run the gate and the tests the diff needs (--full: all of them); log and result in JOB",
  usage: USAGE,
  options: { full: { type: "boolean" }, task: { type: "string" }, all: { type: "boolean" } },
  async run(ctx, { positionals: [id], values }) {
    // Its place in the queues for all its steps: the check that started first goes first.
    const since = performance.timeOrigin + performance.now();
    const taskId = /** @type {string|undefined} */ (values.task);
    if (!id) throw new FactoryError(`usage: ${USAGE}`, 2);
    if (values.all && !taskId) throw new FactoryError(`--all is for the check of a task, that of a job leaves nothing out: ${USAGE}`, 2);
    if (taskId) assertTaskId(taskId);
    const full = !!values.full;
    const repo = await repoRoot(ctx);
    const board = await readBoard(repo);
    const job = findJob(board, id);
    const wtBase = await worktreeBase(ctx, repo);
    const jp = jobPaths(repo, wtBase, id);
    const small = (await jobMeta(repo, id)).size === "S" && !(taskId && await isTestTaskId(jp.dir, taskId));
    const dir = taskId && !small ? taskPaths(wtBase, id, taskId).worktree : jp.worktree;
    await assertWorktree(dir, id, taskId && !small ? taskId : null);
    const temp = await useTemp(ctx, repo, job, taskId && !small ? taskPart(taskId) : JOB_PART);
    await warmBuild(ctx, repo, jp.worktree, dir);
    // The code the check is about, read before anything else of it: every step must run on this commit (see lookAgain below).
    const started = await codeStamp(ctx, dir);
    let stamp = started;
    const { head } = started;
    // Before the steps: their own output (coverage, test results), now or from an earlier run that
    // left it, is not an uncommitted change.
    const untrackedBefore = await untrackedStamps(ctx, dir);
    // The checked code defines its commands; factory gate refuses a job that weakens main's.
    const config = await loadJobConfig(repo, dir);
    const prefix = taskId ? `check-${taskId}-` : "check-";
    const command = `factory check ${id}${taskId ? ` --task ${taskId}` : ""}${full ? " --full" : ""}${values.all ? " --all" : ""}`;

    const last = full ? await lastFullCheck(jp.dir, prefix) : null;
    // A check on uncommitted changes is never reused: factory merge does not take it.
    if (last?.ok && last.clean === true && last.head === head && last.tree === await fingerprint(ctx, dir))
      return { data: { skipped: `already checked at ${head.slice(0, 7)} (${prefix}${last.n}.json)`, head, ok: true },
        text: `already checked at ${head.slice(0, 7)}: ${prefix}${last.n}.json is green` };

    const check = { repo, dir, jobDir: jp.dir, job, taskId, small, full, config, command };
    const { picked, components, chosen, choices, fewer, whyWhole, players } = await chooseSteps(ctx, check);
    const before = await treeId(ctx, dir);
    // An older CLI also called files in a component's paths output.
    const outputs = new Set([...await checkOutputs(jp.dir, dir)].filter((f) => !inComponent(config, f)));
    const cleanBefore = (await fingerprint(ctx, dir, outputs)) === CLEAN_TREE;
    const dirtyBefore = cleanBefore ? [] : (await dirtyFiles(ctx, dir)).filter((f) => !(outputs.has(f) && untrackedBefore.has(f)));
    const keys = full ? {} : await componentKeys(ctx, config, dir);
    const readable = await readRepoConfig(ctx, repo, "this check"), repoConfig = readable ?? validateConfig({ version: 1 });
    const reusableOf = (/** @type {Step[]} */ steps) => reusableSteps(jp.dir, { steps, full, dir, treeId: before, keys, task: taskId });
    const { steps, later, reusable } = await settleSteps(ctx, check, { chosen, fewer, all: !!values.all, repoConfig: readable, defaults: repoConfig, reusableOf });
    const owner = { job: id, task: taskId, project: await realpath(repo).catch(() => repo), rank: slotRank(board, job, ctx.now()), since };
    await mkdir(jp.dir, { recursive: true });
    const { n, log, run } = await reserveLog(jp.dir, prefix);
    await appendFile(log, `# ${command} at ${head}\n`);
    /** Ends the check: no step may count as green for code it did not see. @returns {Promise<never>} */
    const codeChanged = async () => {
      await appendFile(log, "\n# the code changed: check stopped\n");
      throw new FactoryError(`the code changed while the check ran: run ${command} again`, 3);
    };
    let untracked = untrackedBefore;
    /** The untracked files somebody else wrote or removed: no output of this check. @type {Set<string>} */
    const foreign = new Set();
    /** The files that went while a step ran, were never committed and are no output. @type {Set<string>} */
    const lost = new Set();
    /**
     * Looks at the code again while no step runs. Tracked files that changed since the last look end the check. Untracked ones do not
     * (a log somebody writes there would end every check), but they are `foreign` from now on.
     * @returns {Promise<boolean>} true: what was read of the code since the last look is the code of that look
     */
    const lookAgain = async () => {
      const now = await codeStamp(ctx, dir);
      if (now.head !== head || now.changes !== stamp.changes) await codeChanged();
      const last = untracked;
      untracked = await untrackedStamps(ctx, dir);
      const others = differing(last, untracked);
      for (const f of others) foreign.add(f);
      return !others.length;
    };
    /** The untracked files written while the steps ran, until the last look. */
    const writtenNow = () => written(untrackedBefore, untracked).filter((f) => !foreign.has(f));
    /** Those that are output of the steps. */
    const leftNow = () => writtenNow().filter((f) => !inComponent(config, f));
    const others = otherLooks(ctx, dir, started.changes);
    /** Did every look since the last step began see the same tracked files, and the same untracked ones but for output? */
    let steady = true;
    /** The component keys at the last look before a step, then at each look in it that saw another code. A --full check reads none before its
     *  first step ({}). */
    let keysSeen = [keys];
    /** The look inside a step. @type {import("../rerun.js").Look} */
    const lookInStep = async () => {
      const { head: at, changes } = await codeStamp(ctx, dir);
      if (at !== head) await codeChanged();
      if (changes !== stamp.changes) {
        steady = false;
        keysSeen.push(await componentKeys(ctx, config, dir));
      }
      await others.add(changes);
      return changes;
    };
    const filesNow = async () => ({ tracked: await trackedChanges(ctx, dir),
      untracked: new Map([...await untrackedStamps(ctx, dir)].filter(([f]) => inComponent(config, f))) });
    let waitedMs = 0;
    const onDisk = { next: () => ({ env: tempEnv(temp) }), toDisk: async () => null };
    /** The steps that need too much room for the RAM, read when the first one asks. @type {Set<string>|undefined} */
    let much;
    /**
     * Runs a step in a slot of its queue, held only while it runs: a check never holds two, so checks cannot block each other for good.
     * @param {Step} step @param {SecondRun} [second] @param {UiRun} [ui]
     */
    const runInQueue = async (step, second, ui) => {
      const place = placeOf(repoConfig, step), { queue, minutes } = place;
      const work = { run, step: { component: step.component, kind: step.kind, command: step.command }, minutes };
      const opts = { place, minFreeGb: repoConfig.minFreeGb, owner: { ...owner, waited: waitedMs, work }, log };
      /** @type {StepTemp|undefined} */
      let inRam;
      const ran = await inSlot(ctx, opts, async ({ waitedMs: waited, nextRun }) => {
        waitedMs += waited;
        await lookAgain();
        // After the wait: the room counts that is there now.
        if (step.kind === "test" || step.kind === "e2e") inRam = await stepTemp(ctx, { disk: temp, log, on: repoConfig.tempInRam,
          much: async () => (much ??= await muchTemp(repo)).has(stepKey(step)) });
        steady = true;
        const result = await runStep(ctx, step, { cwd: dir, logFile: log, timeoutMs: minutes * 60_000, env: { ...STEP_ENV, ...runEnv(run) }, temp: inRam ?? onDisk,
          look: lookInStep, second, ui, whyWhole: whyWhole.get(stepKey(step)), nextRun });
        // The step may write tracked files itself (a formatter), but a commit is somebody else's.
        const { changes } = stamp;
        stamp = await codeStamp(ctx, dir);
        steady &&= stamp.changes === changes;
        if (stamp.head !== head) await codeChanged();
        const had = untracked;
        untracked = await untrackedStamps(ctx, dir);
        // The step may have been green only with a file that is gone now, or without one that is new. A report it replaced is output, and a
        // file added to git is an edit.
        for (const f of differing(had, untracked)) {
          const gone = !untracked.has(f) && !existsSync(join(dir, f)), own = inComponent(config, f);
          if (gone && !foreign.has(f) && (own || dirtyBefore.includes(f))) lost.add(f);
          if (own || (gone && (lost.has(f) || foreign.has(f)))) steady = false;
        }
        await others.add(stamp.changes);
        return { ...result, queue, waitedMs: waited };
      }).catch(async (e) => {
        await inRam?.end(false);
        throw e;
      });
      // Not in the slot: cleaning up holds nobody up.
      return { ...ran, ...await inRam?.end(ran.code !== 0) };
    };
    // Only a component the job changed: a full check also runs the others' e2e, and their screenshots
    // would land in every job (empty picked, e.g. only ignored files changed: none count).
    const ownE2e = (/** @type {Step} */ st) => st.kind === "e2e" && (!st.component || picked.includes(st.component));
    // What names the code now. After a step: its own output is part of it.
    const codeNow = async () => ({ treeId: await treeId(ctx, dir), componentKeys: await componentKeys(ctx, config, dir) });
    /** @type {StepResult[]} */
    const results = [];
    /** The code each of `results` ran on; null: not known. @type {(Code|null)[]} */
    const ranOn = [];
    /** The steps that ran, for the partial file. @type {(StepResult & Partial<Code> & {shots: string|null})[]} */
    const finished = [];
    const ui = uiRuns({ repo, jobDir: jp.dir, check: `${prefix}${n}`, head, players, choices, ofJob: !taskId });
    /** What is kept of a UI step is for later checks: no reason to lose this one. @param {Promise<void>|undefined} work */
    const keepOrTell = async (work) => { await work?.catch((e) => ctx.err(`what the UI tests used could not be kept (${/** @type {Error} */ (e).message.split("\n")[0]})`)); };
    const seconds = secondRuns(ctx, join(jp.dir, `rerun-${prefix}${n}`)), pictures = reviewerShots(ctx, jp.dir, taskId, seconds);
    try {
      for (const step of steps) {
        const source = reusable(step);
        if (source) {
          await appendFile(log, `\n$ ${step.command}  [${step.component ?? "repo"} ${step.kind}]\n→ reused from ${source.name}${source.byKey ? " (same component files)" : ""}\n`);
          if (!source.cut) await keepOrTell(ui.reused(step));
          results.push({ ...source.cut ? step : asWhole(step), code: 0, seconds: 0, reused: source.name, ...(source.byKey ? { byKey: true } : {}), ...(step.rerun === undefined ? {} : { whole: source.whole }), ...(source.flaky ? { flaky: source.flaky } : {}) });
          ranOn.push(source.code);
          continue;
        }
        const glob = ownE2e(step) ? config.screenshots : null;
        const second = seconds.of(step, { files: filesNow, whyWhole: whyWhole.get(stepKey(step)), keepShots: glob ? async (to) => {
          const { failed } = await copyScreenshots(await foundShots(dir, glob), to);
          // A link is left out here too: repeating the whole step would not make it a picture.
          const [why] = [...failed.folder, ...failed.files];
          if (why) throw why;
        } : null });
        const part = ui.of(step, second?.env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE), { noList, ...ended } = await runInQueue(step, second, part);
        const result = { ...noList ? { ...asWhole(step), ...(step.leftOut ? { leftOut: step.leftOut, cut: step.cut } : {}) } : step, ...ended };
        await keepOrTell(part?.done(result));
        results.push(result);
        if (glob) await pictures.fill(await foundShots(dir, glob));
        // On disk before the next step: a signal, a changed file or an error may end the check there.
        const now = await codeNow();
        // When a foreign file came just now, `now` may have it: the step has no code, and no later check reuses it. When a tracked file changed
        // during the step, its tests may have seen the old one: it counts only for the components whose files were the same at every look,
        // and with a foreign file for none, because no look says how long that one was there.
        /** @type {Code|null} */
        let code = null;
        if (await lookAgain()) {
          if (steady) code = now;
          else if (!foreign.size) code = { treeId: null, componentKeys: sameKeys([...keysSeen, now.componentKeys]) };
        }
        keysSeen = [now.componentKeys];
        ranOn.push(code);
        finished.push({ ...result, ...code, shots: pictures.now().shots });
        await writePartial(jp.dir, prefix, { n, dir, left: leftNow(), steps: finished });
      }
    } finally {
      await seconds.remove();
      await ui.remove();
    }
    const ok = results.every((r) => r.code === 0);
    await pictures.fromEarlier(results.filter((r) => r.reused && ownE2e(r)).map((r) => reusable(r)?.shots).find(Boolean));
    const { screenshots, shots } = pictures.now();
    const flaky = results.filter((r) => r.flaky).map((r) => r.command);
    const code = await codeNow(), tree = await fingerprint(ctx, dir);
    // The last look at the code: the tracked files changed only while a step ran, by the step or by somebody else.
    await lookAgain();
    // Then the steps after it did not run on HEAD: the check is not clean.
    const edited = stamp.changes !== started.changes;
    // The changes that were not committed when the check began are gone: it ends on HEAD.
    const dropped = edited && stamp.changes === NO_CHANGES;
    // The files that are back as they were, or as in HEAD: a green step may have run on the edit, so this check says nothing about the code
    // it ends on.
    const looked = edited && !dropped ? null : await others.back(dropped ? dirtyBefore.filter((f) => !untrackedBefore.has(f)) : []);
    // An untracked file that went is a dropped change too, but no look at the tracked files sees it.
    const back = edited && !dropped || !(looked || lost.size) ? null : [...new Set([...looked ?? [], ...lost])];
    /** Files in a component's paths that came or were written again while the steps ran: HEAD does not have them. */
    const came = writtenNow().filter((f) => inComponent(config, f));
    // With a foreign file the steps ran on different code: not clean either, and no later check may reuse a step by its code.
    const clean = cleanBefore && !edited && !back && !foreign.size && !came.length;
    const dirty = [...dirtyBefore, ...edited ? (await dirtyFiles(ctx, dir)).filter((f) => !untracked.has(f)) : [], ...came, ...lost, ...foreign];
    // A later step may have changed the code: a step that did not run on the result's code names its own. With `back` the result has none.
    // treeId null: it ran on no code that has a name. Without the field it would count for the result's.
    const stepsWithCode = results.map((r, i) => foreign.size || (!back && ranOn[i]?.treeId === code.treeId) ? r : { ...r, ...ranOn[i] ?? { treeId: null } });
    // A smaller choice that ran as a whole: Playwright found none of the chosen specs, so the whole step ran after all.
    const leftOver = later.filter((l) => !l.ran || results.some((r) => stepKey(r) === stepKey(l) && "picked" in r));
    /** @type {Map<string, string[]>} */
    const behind = taskId || ok ? new Map() : await tasksBehind(ctx, dir, { job: id, from: await ownStart(ctx, dir, job, config.mainBranch), config });
    const tasksOf = (/** @type {StepResult} */ r) => r.code !== 0 && r.component !== null && behind.get(r.component) || null;
    const data = { n, full, waitedMs, components, steps: stepsWithCode.map((r) => { const tasks = tasksOf(r); return tasks ? { ...r, tasks } : r; }), ...(leftOver.length ? { later: leftOver } : {}), ok, flaky, head, clean, left: leftNow(), tree, dir, ...(foreign.size || back ? {} : code), shots, log, screenshots };
    await writeResult(jp.dir, prefix, data);
    /** Up to five of the files, by name. @param {Iterable<string>} files */
    const named = (files) => {
      const all = [...new Set(files)].map((f) => (foreign.has(f) || lost.has(f)) && !untracked.has(f) ? `${f} (gone)` : f);
      return all.length ? ` (${someOf(all, 5)})` : "";
    };
    const one = back?.length === 1;
    /** Those of `lost` that a step may have written: they came during this check. */
    const passed = [...lost].filter((f) => !dirtyBefore.includes(f));
    const ignoreIt = "add what a step writes to .gitignore";
    const happened = back?.length && back.every((f) => passed.includes(f) && !untracked.has(f)) ? "came and went while the check ran"
      : dropped || [...lost].some((f) => !untracked.has(f)) ? `lost ${one ? "its" : "their"} uncommitted changes while the check ran`
        : `changed while the check ran and ${one ? "is" : "are"} back`;
    // Beside uncommitted changes the line of a --full check says to commit them: that comes first. Dropped ones nobody can commit.
    const stays = dirty.some((f) => untracked.has(f) || !(lost.has(f) || foreign.has(f)));
    const backLine = back && (dropped || !full || !stays) ? `  ${someOf(back, 5) || "tracked files"} ${happened}: `
      + `${full ? "factory merge does not take this check" : "this check does not count for HEAD"} – ${passed.length ? `${ignoreIt}, then ` : ""}run ${command} again` : null;
    // The next check no longer sees that they are new. The line of a --full check that says to commit names them itself.
    const isNew = full && !backLine ? [] : came.filter((f) => !untrackedBefore.has(f));
    const cameLine = isNew.length ? `  ${someOf(isNew, 5)} came while the steps ran: commit ${isNew.length === 1 ? "it" : "them"}, or ${ignoreIt}` : null;
    const reused = results.filter((r) => r.reused).length;
    const text = [`${prefix}${n}: ${ok ? "green" : "red"} (${results.length ? `${results.length} steps` : leftOver.length ? "no step ran" : "only ignored files changed: nothing to run"}${reused ? `, ${reused} reused` : ""}${screenshots ? `, ${screenshots} screenshots` : ""})`,
      ...stepLines({ results, choices, later: leftOver, config: repoConfig, tasksOf }),
      ...cameLine ? [cameLine] : [],
      ...backLine ? [backLine] : full && !clean ? [`  uncommitted changes in the worktree${named(dirty)}: factory merge does not take this check${foreign.size ? ", no later check reuses its steps" : ""} – commit them${came.length || passed.length ? `, or ${ignoreIt}` : ""}, then run factory check ${id} --full again`]
        : foreign.size ? [`  untracked files changed between the steps${named(foreign)}: no later check reuses its steps`] : [],
      `log: ${log}`];
    return { code: ok ? 0 : 1, data, text: text.join("\n") };
  },
});
