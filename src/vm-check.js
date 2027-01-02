// factory check in microVMs, for a project with `vm`. The check is about the worktree as it is at its start, copied into a git tree of its own
// (src/vm-code.js): what somebody edits meanwhile changes nothing about it, and no step writes into the worktree.
import { redThereToo } from "./staging.js";
import { appendFile, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { asWhole, inComponent, stepKey } from "./affected.js";
import { ownStart } from "./based-on.js";
import { checkOutputs, lastFullCheck, lastMergeCheck, reserveLog, writePartial, writeResult } from "./check-partial.js";
import { reusableSteps } from "./check-reuse.js";
import { waitForRunner } from "./runner-state.js";
import { copyScreenshots, foundShots, reviewerShots } from "./check-shots.js";
import { NOTHING, chooseSteps, gradeOf, settleSteps } from "./check-steps.js";
import { firstLine, ignoredLines, stepLines, stillLater, strayLines } from "./check-text.js";
import { CLEAN_TREE, fingerprint } from "./code-state.js";
import { keysOf } from "./component-keys.js";
import { loadJobConfig, validateConfig } from "./config.js";
import { NOT_A_FOLDER } from "./design.js";
import { FactoryError } from "./errors.js";
import { someOf } from "./files.js";
import { levelLine } from "./level.js";
import { isEnough, levelOfResult } from "./needs.js";
import { slotRank } from "./night.js";
import { dirtyFiles, git, headSha, irregularJobDir } from "./repo.js";
import { secondRuns } from "./rerun.js";
import { tasksBehind } from "./task-changes.js";
import { uiRuns } from "./ui-run.js";
import { vmReady } from "./vm.js";
import { readCode } from "./vm-code.js";
import { sweepLayers, systemKey } from "./vm-layers.js";
import { GaveWay, RUNNER_RANK, vmBudget } from "./vm-pool.js";
import { runInVms } from "./vm-steps.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./run-check.js").StepResult} StepResult */
/** @typedef {import("./check-steps.js").Check} Check */

/** @typedef {import("./runner-state.js").OnFiles} OnFiles */
/** Files git ignores that say nothing about a red step: logs, and what the factory and the agents' programs put there. */
const NO_SUSPECT = /\.(log|pid|tsbuildinfo)$|(^|\/)\.DS_Store$|^(factory|\.claude|\.pi|\.codex|\.agents)\//;
/** The ignored files of a worktree, which no VM has; whole folders (builds, packages) are not among them. @param {Ctx} ctx @param {string} dir */
const onlyHere = async (ctx, dir) => (await git(ctx, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], dir)).split("\0").filter((f) => f && !f.endsWith("/") && !NO_SUSPECT.test(f));

/** `wants`: which of the steps nobody has run yet; `isTaken`: asked again once it has its room, as it may have waited behind the very check that runs them; `signal`: ends the check (GaveWay); `begins`, `ended`: told of each step that has its room, and of each that is done.
 *  @typedef {{wants: (step: OnFiles) => boolean, isTaken: (step: OnFiles) => Promise<boolean>, signal: AbortSignal, begins: (system: string, step: OnFiles) => Promise<void>, ended: (step: OnFiles) => Promise<void>}} Background */

/** @param {Pick<import("./affected.js").Step, "component"|"kind"|"command">} step @param {Record<string, string>} keys of the components' files @returns {OnFiles} */
const onFiles = (step, keys) => ({ key: stepKey(step), files: step.component === null ? "" : keys[step.component] ?? "" });

/**
 * @param {Ctx} ctx
 * @param {Omit<Check, "config"> & {vm: import("./config.js").VmSettings, main: import("./config.js").ProjectConfig|null, board: import("./board.js").Board, prefix: string, since: number, all: boolean, runner?: Background}} opts
 *   `main`: REPO's config; `since`: when the check began, its place in line; `runner`: it is a check of the runner
 * @returns {Promise<{code: number, data: object, text: string}|null>} null: the runner has nothing to run here
 */
export async function checkInVms(ctx, { vm, main: readable, board, prefix, since, all, runner, ...about }) {
  const { repo, dir, jobDir, job, taskId, full, every, fixed, judged = null, command } = about, id = job.id;
  // Agents write JOB: below a link the log and the result would land somewhere else.
  const folder = fixed ? null : await irregularJobDir(repo, id);
  if (folder) throw new FactoryError(`${folder} ${NOT_A_FOLDER}: replace it with a real folder, then run the command again`, 3);
  await vmReady(ctx);
  await sweepLayers(ctx, repo);
  const repoConfig = readable ?? validateConfig({ version: 1 }), system = systemKey(vm);
  const last = full && !fixed ? await (every ? lastFullCheck : lastMergeCheck)(jobDir, prefix) : null, now = await headSha(ctx, dir);
  if (last?.ok && last.place === "vm" && last.clean === true && last.head === now && last.system === system && last.tree === await fingerprint(ctx, dir) && isEnough(judged, last))
    return { code: 0, data: { skipped: `already checked at ${now.slice(0, 7)} (${prefix}${last.n}.json)`, head: now, ok: true }, text: `already checked at ${now.slice(0, 7)}: ${prefix}${last.n}.json is green` };
  const { code, read } = await readCode(ctx, dir, { branch: job.branch, mainBranch: repoConfig.mainBranch }, async (code) => {
    const config = await loadJobConfig(repo, dir), check = { ...about, config }, chosen = await chooseSteps(ctx, check);
    // What a live run left in the worktree is no uncommitted change.
    const outputs = new Set([...fixed ? [] : await checkOutputs(jobDir, dir)].filter((f) => !inComponent(config, f)));
    const clean = await fingerprint(ctx, dir, outputs) === CLEAN_TREE;
    const keys = keysOf(config, await code.files());
    const settled = await settleSteps(ctx, check, { chosen: chosen.chosen, fewer: chosen.fewer, all, repoConfig: readable, defaults: repoConfig, vm: await vmBudget(ctx, repoConfig),
      reusableOf: (steps) => fixed ? NOTHING() : reusableSteps(jobDir, { steps, full, dir, treeId: code.tree, keys: full ? {} : keys, task: taskId, system }) });
    const steps = runner ? settled.steps.filter((st) => (st.kind === "test" || st.kind === "e2e") && !settled.reusable(st) && runner.wants(onFiles(st, keys))) : settled.steps;
    return { config, ...chosen, ...settled, steps, keys, clean, tree: await fingerprint(ctx, dir), dirty: clean ? [] : (await dirtyFiles(ctx, dir)).filter((f) => !outputs.has(f)) };
  });
  try {
    const { config, components, picked, choices, players, whyWhole, steps, later, keys, clean, tree, dirty } = read, { head } = code;
    if (runner && (!steps.length || !clean)) return null;
    let { reusable } = read;
    // What the runner is at would run twice. A --full check takes nothing of its results.
    // It may also have ended since the results were read: so they are read again in any case.
    const open = runner || full ? [] : steps.filter((st) => !reusable(st));
    if (open.length) {
      await waitForRunner(ctx, repo, { job: id, system, steps: open.map((st) => onFiles(st, keys)) });
      reusable = await reusableSteps(jobDir, { steps, full, dir, treeId: code.tree, keys, task: taskId, system });
    }
    await mkdir(jobDir, { recursive: true });
    const { n, log, run } = await reserveLog(jobDir, prefix), ofCode = { treeId: code.tree, componentKeys: keys };
    await appendFile(log, `# ${command} at ${head}\n${judged ? `# ${levelLine(judged)}\n` : ""}`);
    const ui = uiRuns({ repo, jobDir, check: `${prefix}${n}`, head, players, choices, ofJob: !taskId });
    const seconds = secondRuns(ctx, join(jobDir, `rerun-${prefix}${n}`)), pictures = reviewerShots(ctx, jobDir, runner ? "runner" : taskId, seconds);
    const keepOrTell = async (/** @type {Promise<void>|undefined} */ work) => {
      await work?.catch((e) => ctx.err(`what the UI tests used could not be kept (${/** @type {Error} */ (e).message.split("\n")[0]})`));
    };
    const ownE2e = (/** @type {{component: string|null, kind: string}} */ st) => st.kind === "e2e" && (!st.component || picked.includes(st.component));

    /** @type {Map<string, StepResult>} */
    const reused = new Map();
    for (const step of steps) {
      const source = reusable(step);
      if (!source) continue;
      await appendFile(log, `\n$ ${step.command}  [${step.component ?? "repo"} ${step.kind}]\n→ reused from ${source.name}${source.byKey ? " (same component files)" : ""}\n`);
      if (!source.cut) await keepOrTell(ui.reused(step));
      reused.set(stepKey(step), { ...source.cut ? step : asWhole(step), place: "vm", layer: /** @type {StepResult["layer"]} */ (source.layer), ...(source.allSetups ? { allSetups: source.allSetups } : {}), system, code: 0, seconds: 0, reused: source.name, ...(source.byKey ? { byKey: true } : {}),
        ...(step.rerun === undefined ? {} : { whole: source.whole }), ...(source.tests ? { tests: source.tests } : {}), ...(source.flaky ? { flaky: source.flaky } : {}), ...source.code });
    }
    // A setup is needed only for what still runs of its component; before a merge for all that runs, as another component may read what it makes.
    const isOpen = (/** @type {(typeof steps)[number]} */ st) => st.kind !== "setup" && !reused.has(stepKey(st));
    for (const step of full && steps.some(isOpen) ? [] : steps.filter((st) => st.kind === "setup")) {
      const others = steps.filter((st) => st.component === step.component && st.kind !== "setup").map((st) => reused.get(stepKey(st)));
      if (others.length && others.every(Boolean)) reused.set(stepKey(step), { ...step, place: "vm", code: 0, seconds: 0, reused: String(others[0]?.reused) });
    }
    const toRun = steps.filter((st) => !reused.has(stepKey(st)));

    /** By stepKey, of the test steps that run: what keeps their recordings, and the folder with what their last run left.
     *  @type {Map<string, ReturnType<typeof ui.of>>} */
    const parts = new Map();
    /** @type {Map<string, string>} */
    const left = new Map();
    /** @type {import("./vm-steps.js").Plan["extras"]} */
    const extras = (step, files) => {
      const key = stepKey(step), glob = ownE2e(step) ? config.screenshots : null, why = whyWhole.get(key);
      const second = seconds.of(step, { files: async () => ({ tracked: new Map(), untracked: new Map() }), whyWhole: why, keepShots: glob ? async (to) => {
        const { failed } = await copyScreenshots(await foundShots(join(files(), "work"), glob), to), [error] = [...failed.folder, ...failed.files];
        if (error) throw error;
      } : null });
      parts.set(key, ui.of(step, second?.env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE));
      return { ui: parts.get(key), second, whyWhole: why, glob };
    };
    /** All of this check's so far: each fill takes the place of the last one. @param {string} glob */
    const fillShots = async (glob) => {
      const shots = (await Promise.all([...left.values()].map((folder) => foundShots(join(folder, "work"), glob)))).flat();
      await pictures.fill([...new Map(shots.map((shot) => [shot.name, shot])).values()]);
    };
    /** @type {object[]} */
    const finished = [];
    const owner = { job: id, task: taskId ?? null, project: await realpath(repo).catch(() => repo), rank: runner ? RUNNER_RANK : slotRank(board, job, ctx.now()), since };
    /** @type {Awaited<ReturnType<typeof runInVms>>} */
    let ran = { results: new Map(), notRun: [], stray: [], waitedMs: 0 };
    try {
      if (toRun.length) ran = await runInVms(ctx, { repo, config, main: repoConfig, vm, code, full, ...(fixed?.fresh ? { own: now } : {}), steps: toRun, owner, log, run, extras, signal: runner?.signal, ...(runner ? { isTaken: (step) => runner.isTaken(onFiles(step, keys)) } : {}), begins: async (step) => { await runner?.begins(system, onFiles(step, keys)); }, done: async (result, files) => {
        await keepOrTell(parts.get(stepKey(result))?.done(result));
        if (files !== null && config.screenshots) {
          left.set(stepKey(result), files);
          await fillShots(config.screenshots);
        }
        finished.push({ ...result, ...ofCode, shots: pictures.now().shots });
        await writePartial(jobDir, prefix, { n, dir, left: [], steps: finished });
        await runner?.ended(onFiles(result, keys));
      } });
    } finally {
      await seconds.remove();
      await ui.remove();
    }
    const isTest = (/** @type {{kind: string}} */ st) => st.kind === "test" || st.kind === "e2e";
    const results = steps.flatMap((step) => {
      // The builds of a component stand before its first test.
      const isFirst = isTest(step) && steps.find((st) => isTest(st) && st.component === step.component) === step;
      return [...isFirst ? [...ran.results.values()].filter((r) => r.kind === "build" && r.component === step.component) : [], reused.get(stepKey(step)) ?? ran.results.get(stepKey(step)) ?? []].flat();
    });
    // All were taken: the next look says what is left.
    if (runner && !results.some(isTest) && !ran.notRun.length) throw new GaveWay();
    const ok = results.every((r) => r.code === 0) && !ran.notRun.length;
    await pictures.fromEarlier(results.filter((r) => r.reused && ownE2e(r)).map((r) => reusable(r)?.shots).find(Boolean));
    const { screenshots, shots } = pictures.now(), leftOver = stillLater(later, results);
    const behind = taskId || ok || fixed ? new Map() : await tasksBehind(ctx, dir, { job: id, from: await ownStart(ctx, dir, job, config.mainBranch), config });
    const tasksOf = (/** @type {StepResult} */ r) => r.code !== 0 && r.component !== null && behind.get(r.component) || null;
    const { cpu, cores } = ctx.machine(), data = { n, place: "vm", system, machine: { cpu, cores }, ...gradeOf(about), ...levelOfResult(judged), waitedMs: ran.waitedMs, components, steps: results.map((r) => { const tasks = tasksOf(r); return tasks ? { ...r, tasks } : r; }), ...(leftOver.length ? { later: leftOver } : {}),
      ...(ran.notRun.length ? { notRun: ran.notRun } : {}), ...(ran.stray.length ? { stray: ran.stray } : {}), ok, flaky: results.filter((r) => r.flaky).map((r) => r.command), head, clean, left: [], tree, dir, ...ofCode, shots, log, screenshots };
    await writeResult(jobDir, prefix, data);
    const text = [firstLine(`${prefix}${n}`, { ok, results, later: leftOver, screenshots }), ...stepLines({ results, choices, later: leftOver, config: repoConfig, tasksOf, notRun: ran.notRun }), ...fixed ? [] : redThereToo(board, repoConfig, job, data), ...strayLines(ran.stray), ...ok ? [] : ignoredLines(await onlyHere(ctx, dir)),
      ...full && !clean ? [`  uncommitted changes in the worktree${dirty.length ? ` (${someOf(dirty, 5)})` : ""}: factory merge does not take this check – commit them, then run ${command} again`] : [],
      `log: ${log}`];
    return { code: ok ? 0 : 1, data, text: text.join("\n") };
  } finally { await code.dispose(); }
}
