// The runner: what the checks of a job's tasks left out runs in the background for the job branch as it is now, while the lead goes on. It is a program,
// not a model, one per repo, in a terminal of its own; it starts with `factory task merge` and ends when nothing is left. It is a check like any other
// (src/vm-check.js), only last in line, and it gives its room back as soon as another check waits for one.
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { componentsFor, inComponent, stepKey } from "./affected.js";
import { mergeOpen } from "./based-on.js";
import { readBoard } from "./board.js";
import { numbers, readResult } from "./check-partial.js";
import { mainConfigAt } from "./check-changes.js";
import { buildsOf, jobVm, loadConfig, loadJobConfig } from "./config.js";
import { exists, oneLine, someOf } from "./files.js";
import { hcRun } from "./herdr.js";
import { ownId } from "./process-id.js";
import { projectCode } from "./project-code.js";
import { jobPaths, mainSha, worktreeBase } from "./repo.js";
import { AT_REST, pausedJobs, tellLead } from "./restart.js";
import { LOOK_MS, RUNNER, inState, lives, runnerFound, stateFile } from "./runner-state.js";
import { stepName } from "./time-spent.js";
import { namedSteps } from "./step-times.js";
import { stillBuilding } from "./ui-waits.js";
import { mergedTasks } from "./ui-run.js";
import { checkInVms } from "./vm-check.js";
import { allLayers, systemKey, useBase } from "./vm-layers.js";
import { waitingCopies } from "./vm-disk.js";
import { GaveWay, RUNNER_RANK, poolState } from "./vm-pool.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./board.js").Job} Job */
/** @typedef {import("./runner-state.js").OnFiles} OnFiles */
/** A base is made anew for a newer main only after this time: it takes minutes of many cores. */
const BASE_AGE_MS = 4 * 60 * 60_000;

/** A copy that waits longer than this has no room. */
const SURELY_WAITS_MS = 5000;

/** Nobody reads a result for a job in these stages any more. */
const OVER = new Set(["merged", "split"]);

/** What the newest checks of a job's merged tasks left out, by stepKey. Any agent can write those files: they only name steps, what runs is what the
 *  config says. A UI step waits until the last task of its component is merged, the test-writer's too.
 *  @param {Job} job @param {string} jobDir @returns {Promise<Set<string>>} */
async function leftOut(job, jobDir) {
  /** @type {Set<string>} */
  const left = new Set(), builds = await stillBuilding(jobDir, { tests: !job.codexOff });
  for (const task of await mergedTasks(jobDir)) {
    const n = (await numbers(jobDir, `check-${task}-`)).at(-1), result = n === undefined ? null : await readResult(join(jobDir, `check-${task}-${n}.json`));
    for (const step of namedSteps(result?.later)) if (step.kind !== "e2e" || !builds(step.component).length) left.add(stepKey(step));
  }
  return left;
}

/** Starts the runner in the background unless it runs; one that runs looks once more before it ends. Never throws: the job's own check runs
 *  everything too. @param {Ctx} ctx @param {string} repo @returns {Promise<string|null>} a warning */
export async function startRunner(ctx, repo) {
  try {
    const runs = await inState(ctx, repo, (state) => {
      state.asked += 1;
      return lives(state);
    });
    if (!runs) await hcRun(ctx, { name: `runner-${await projectCode(ctx, repo)}`, cwd: repo, noParent: true, rm: true, argv: ["factory", "runner"] });
    return null;
  } catch (e) {
    // hc names are unique: another start may have won the race for it.
    if (await inState(ctx, repo, lives).catch(() => false)) return null;
    return `the runner did not start (${oneLine(e instanceof Error ? e.message : String(e))}): the job's own check runs what the tasks left out`;
  }
}

/** After a task's merge: is there something for the runner? @param {Ctx} ctx @param {string} repo @param {Job} job @param {string} jobDir @returns {Promise<string|null>} a warning */
export async function runnerAfterTask(ctx, repo, job, jobDir) {
  const config = await loadConfig(repo).catch(() => null);
  return config?.vm && (await leftOut(job, jobDir)).size ? startRunner(ctx, repo) : null;
}

/** The commands a base is made with. @param {import("./config.js").ProjectConfig|null} config */
const warmedBy = (config) => config && JSON.stringify(Object.entries(config.components).map(([name, c]) => [name, c.setup, buildsOf(c)]));

/** The base to make anew: main has other code than the last one (not only docs or a backlog line), and that one is not too young. @param {Ctx} ctx @param {string} repo @param {import("./config.js").ProjectConfig|null} config REPO's */
async function isBaseDue(ctx, repo, config) {
  if (!config?.vm) return false;
  const system = systemKey(config.vm), base = (await allLayers(ctx, repo)).findLast((l) => l.kind === "base" && l.ready && !l.old && l.system === system);
  // Without one nobody has run a check in VMs yet: the first of them makes it.
  if (base === undefined || Date.now() - (base.made ?? 0) <= BASE_AGE_MS) return false;
  const main = await mainSha(ctx, repo, config.mainBranch);
  if (base.main === main) return false;
  const { code, stdout } = await ctx.run("git", ["diff", "--name-only", "--no-renames", "-z", "--end-of-options", String(base.main), main, "--"], { cwd: repo });
  // A commit git no longer knows: then nobody can say what has changed.
  if (code !== 0) return true;
  const files = stdout.split("\0").filter(Boolean);
  // What the factory itself commits (backlog, history) is in no build; of its settings, only the commands that make the base are.
  if (componentsFor(config, files.filter((f) => !f.startsWith("factory/") || inComponent(config, f))).length) return true;
  return files.includes("factory/project.json") && warmedBy(await mainConfigAt(ctx, repo, String(base.main))) !== warmedBy(config);
}

/** After a job's merge: main has moved. @param {Ctx} ctx @param {string} repo @returns {Promise<string|null>} a warning */
export const runnerAfterJob = async (ctx, repo) => await isBaseDue(ctx, repo, await loadConfig(repo).catch(() => null)) ? startRunner(ctx, repo) : null;

/** @typedef {{job: string, name: string, ok: boolean, red: string[]}} Ran */

/** Tells the lead what is red now and was not before. @param {Ctx} ctx @param {string} repo @param {string} id @param {any} data the check's @param {Map<string, {red: boolean}>} before */
async function tellRed(ctx, repo, id, data, before) {
  const red = [...data.steps.filter((/** @type {any} */ st) => st.code !== 0 && (st.kind === "test" || st.kind === "e2e")), ...data.notRun ?? []].filter((st) => !before.get(stepKey(st))?.red);
  if (!red.length) return;
  const of = (/** @type {any} */ st) => `${stepName(st)}${st.why ? ` (did not run: ${oneLine(st.why)})` : ""}${Array.isArray(st.tasks) ? `, changed by ${someOf(st.tasks, 5)}` : ""}`;
  const warning = await tellLead(ctx, repo, id, `Runner: red on the job branch at ${String(data.head).slice(0, 7)}: ${red.map(of).join("; ")}. The task checks had left ${red.length === 1 ? "it" : "them"} out. `
    + `Log: ${data.log}. Give it to the developer of that task or a fix task before factory gate; go on with the other tasks meanwhile.`);
  if (warning) ctx.err(warning);
}

/**
 * Runs what there is to do until nothing is left. @param {Ctx} ctx @param {string} repo
 * @returns {Promise<{already: true}|{ran: Ran[]}>} `already`: another one runs
 */
export async function runRunner(ctx, repo) {
  const claimed = await inState(ctx, repo, (state) => {
    if (lives(state)) return false;
    Object.assign(state, { id: ownId(), seen: Date.now(), job: null, system: null, running: [], wanted: false });
    return true;
  });
  if (!claimed) return { already: true };
  const project = await realpath(repo).catch(() => repo);
  /** @type {Ran[]} */
  const ran = [];
  /** What has run in this life, whatever the files say: nothing runs for ever. @type {Set<string>} */
  const done = new Set();
  /** @type {Set<string>} */
  const failed = new Set();
  let way = new AbortController();
  /** The job it runs something for. @type {string|null} */
  let at = null;
  /** That job is merged. */
  let isOver = false;
  let looks = false;
  /** The copies it has given its disk back for. @type {Set<string>} */
  const gaveFor = new Set();
  const stop = ctx.every(LOOK_MS, async () => {
    // One look at a time: on a busy machine they would pile up, and nobody else would get the file.
    if (looks) return;
    looks = true;
    // What it finds is for this round alone: the next one may have begun by then.
    const round = way, id = at;
    const { running, waiting } = await poolState(ctx).catch(() => ({ running: [], waiting: [] }));
    const copies = await waitingCopies(ctx);
    // One that waits for disk waits for the end of a VM: of the runner's too, unless that waits itself. Each copy stands there for a moment, also with
    // room enough, and once is enough for each: what the runner starts next is behind it.
    const forDisk = copies.some((c) => c.pid === process.pid) ? [] : copies.filter((c) => !c.isPatient && Date.now() - c.at > SURELY_WAITS_MS && !gaveFor.has(c.name));
    const isNeeded = running.some((h) => h.rank === RUNNER_RANK && h.project === project) && (forDisk.length > 0 || waiting.some((w) => w.rank !== RUNNER_RANK));
    const wanted = await inState(ctx, repo, (state) => {
      state.seen = Date.now();
      return state.wanted;
    }).catch(() => true);
    const hasEnded = id !== null && await readBoard(repo).then((board) => !board.jobs.some((j) => j.id === id && !OVER.has(j.stage)), () => false);
    looks = false;
    if (way !== round) return;
    isOver = hasEnded && at === id;
    if (!isOver && (!isNeeded || wanted)) return;
    for (const c of forDisk) gaveFor.add(c.name);
    way.abort();
  });

  /** The job's own check runs most of what the tasks left out too. Its end says what is left: until then the runner waits. Only that check: a `factory test`
   *  or a live run of the job runs no step for it. @param {Job} job */
  const isChecked = async (job) => {
    const { running, waiting } = await poolState(ctx);
    return [...running, ...waiting].some((h) => h.project === project && h.job === job.id && h.task === null && h.rank !== RUNNER_RANK && /\/check-\d+$/.test(h.work?.run ?? ""));
  };
  /** What it has run on the same files, green or red, the runner has nothing to add to. @param {string} jobDir @returns {Promise<(step: OnFiles) => boolean>} */
  const seenByCheck = async (jobDir) => {
    // In this order: a check writes its result before it removes the partial one.
    const all = [await runnerFound(jobDir, "partial-check-"), await runnerFound(jobDir, "check-")];
    return (s) => s.files !== undefined && all.some((found) => found.get(s.key)?.files === s.files);
  };

  /** @param {Job} job @returns {Promise<boolean>} was there something to run */
  const runJob = async (job) => {
    const jp = jobPaths(repo, await worktreeBase(ctx, repo), job.id), left = await leftOut(job, jp.dir);
    if (!left.size || !await exists(jp.worktree) || await mergeOpen(ctx, jp.worktree)) return false;
    const main = await loadConfig(repo), vm = main.vm && jobVm(main, await loadJobConfig(repo, jp.worktree));
    if (!vm) return false;
    const before = await runnerFound(jp.dir), isSeen = await seenByCheck(jp.dir), key = (/** @type {OnFiles} */ s) => JSON.stringify([job.id, s.key, s.files]);
    const signal = way.signal;
    at = job.id;
    await inState(ctx, repo, (state) => { Object.assign(state, { job: job.id, running: [], wanted: false }); });
    const result = await checkInVms(ctx, { repo, dir: jp.worktree, jobDir: jp.dir, job, small: false, full: false, every: false, vm, main, board: await readBoard(repo), prefix: RUNNER, since: Date.now(), all: true,
      command: "factory runner", runner: { signal,
        wants: (s) => left.has(s.key) && !done.has(key(s)) && !isSeen(s) && !(before.get(s.key)?.red && before.get(s.key)?.files === s.files),
        isTaken: async (s) => await isChecked(job) || (await seenByCheck(jp.dir))(s),
        begins: (system, step) => inState(ctx, repo, (state) => {
          state.system = system;
          state.running.push(step);
        }),
        ended: (s) => {
          done.add(key(s));
          return inState(ctx, repo, (state) => { state.running = state.running.filter((r) => r.key !== s.key); });
        } } });
    if (!result) {
      at = null;
      return false;
    }
    const data = /** @type {any} */ (result.data), red = data.steps.filter((/** @type {any} */ st) => st.code !== 0).map(stepName);
    ctx.err(result.text);
    ran.push({ job: job.id, name: `${RUNNER}${data.n}`, ok: data.ok, red });
    await tellRed(ctx, repo, job.id, data, before);
    return true;
  };

  const asks = () => inState(ctx, repo, (state) => state.asked);

  /** One thing to do. @returns {Promise<boolean>} was there one */
  const next = async () => {
    const board = await readBoard(repo), paused = await pausedJobs(ctx, repo, board);
    const asked = await asks();
    /** @type {Job[]} */
    const waits = [];
    for (const job of board.jobs) {
      if (AT_REST.has(job.stage) || paused.has(job.id) || failed.has(job.id)) continue;
      if (await isChecked(job)) {
        if ((await leftOut(job, jobPaths(repo, "", job.id).dir)).size) waits.push(job);
        continue;
      }
      try { if (await runJob(job)) return true; }
      catch (e) {
        if (e instanceof GaveWay) throw e;
        failed.add(job.id);
        ctx.err(`${job.id}: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (waits.length) {
      // Only this is asked again and again: a whole look at the other jobs runs git in the worktrees their agents work in.
      const areAll = async () => { for (const job of waits) if (!await isChecked(job)) return false; return true; };
      while (await asks() === asked && await areAll()) await ctx.sleep(LOOK_MS);
      return true;
    }
    const config = await loadConfig(repo);
    if (failed.has("base") || !config.vm || !await isBaseDue(ctx, repo, config)) return false;
    try { await (await useBase(ctx, { repo, config, vm: config.vm, job: "runner", task: null, log: join(dirname(stateFile(ctx, repo)), "base.log"), rank: RUNNER_RANK, signal: way.signal }, { fresh: true })).release(); }
    catch (e) {
      if (e instanceof GaveWay) throw e;
      ctx.err(`the base was not made anew: ${e instanceof Error ? e.message : e}`);
    }
    failed.add("base");
    return true;
  };

  /** @type {number|null} */
  let last = null;
  try {
    for (;;) {
      const asked = await asks();
      // Somebody has merged something since: what went wrong for a job may be over.
      if (asked !== last) for (const id of [...failed]) if (id !== "base") failed.delete(id);
      last = asked;
      way = new AbortController();
      let did = true;
      try { did = await next(); }
      catch (e) {
        if (!(e instanceof GaveWay)) throw e;
        ctx.err(isOver ? "the job has ended: its steps are stopped" : "another check needs the room: starting again when there is some");
      } finally {
        at = null;
        isOver = false;
        await inState(ctx, repo, (state) => { state.running = []; });
      }
      // Asked again meanwhile: whoever did that has started no other one.
      if (!did && await inState(ctx, repo, (state) => {
        if (state.asked !== asked) return false;
        state.id = null;
        return true;
      })) return { ran };
    }
  } finally {
    stop();
    await inState(ctx, repo, (state) => { if (state.id?.pid === process.pid) state.id = null; });
  }
}
