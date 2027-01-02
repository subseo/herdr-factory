// Runs the steps of a check in microVMs: setup, gate and build steps in one VM, whose disk becomes the layer of the job or task; then every test
// step in a VM of its own from that layer, side by side as far as the pool has room. No VM is held while another one is waited for.
import { appendFile, cp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { asWhole, stepKey } from "./affected.js";
import { exists, oneLine, someOf } from "./files.js";
import { placeOf } from "./queues.js";
import { runStep } from "./run-step.js";
import { GUEST } from "./vm.js";
import { setupKeys, vmRun } from "./vm-guest.js";
import { changedInVm } from "./vm-code.js";
import { longest } from "./vm-limits.js";
import { SPARE_MINUTES, buildSteps, inVm, minutesOf, runBefore, staleSetups } from "./vm-run.js";
import { keepLayer, layersOf, useLayer } from "./vm-layers.js";
import { bringOut } from "./vm-out.js";
import { GaveWay, sizeOf, takeRoom } from "./vm-pool.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./affected.js").Step} Step */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */
/** @typedef {import("./run-check.js").StepResult} StepResult */
/** @typedef {import("./vm-layers.js").Held} Held */
/** @typedef {import("./vm-pool.js").Given} Given */
/** What a test step takes along. `ui`, `second`: see src/ui-run.js and src/rerun.js; `glob`: of its screenshots, null: none are wanted.
 *  @typedef {{ui?: import("./run-step.js").UiRun, second?: import("./run-step.js").SecondRun, whyWhole?: string, glob: string|null}} Extras */
/** A test step that did not run, and why. @typedef {{component: string|null, kind: string, command: string, why: string}} NotRun */
/**
 * `config`: the checked code's; `main`: REPO's, which says how long and in which size; `steps`: those to run, each setup and test step once; `run`: the
 * log's path without `.log`; `extras`: of a test step, asked once; its `files` names the folder with what the last run left; `signal`: ends all of it (GaveWay); `own`: see Wish in src/vm-layers.js; `begins`: told when a test step has its room; `isTaken`: of the runner, asked then: a test step somebody else has run or is at is left out, and when that are all, it gives way (GaveWay); `done`: told of each result, one after the other; `files`: the folder with what the step left, null: none.
 * @typedef {{repo: string, config: ProjectConfig, main: ProjectConfig, vm: import("./config.js").VmSettings, code: import("./vm-code.js").CodeState, full: boolean, own?: string, steps: Step[],
 *   owner: import("./vm-pool.js").Owner, log: string, run: string, extras: (step: Step, files: () => string) => Extras, done: (result: StepResult, files: string|null) => Promise<void>, signal?: AbortSignal, begins?: (step: Step) => Promise<void>, isTaken?: (step: Step) => Promise<boolean>}} Plan
 */

const isTest = (/** @type {{kind: string}} */ st) => st.kind === "test" || st.kind === "e2e";

/** @param {Given} room */
const roomOf = ({ size, cores, memoryGb }) => ({ size, cores, memoryGb });

/** The time in which a check had no VM at all, only waited for one. */
function waiting() {
  let running = 0, since = Date.now(), waitedMs = 0;
  return {
    /** @param {Ctx} ctx @param {Parameters<typeof takeRoom>[1]} wish @returns {Promise<Given>} */
    async take(ctx, wish) {
      if (!running) since = Date.now();
      const room = await takeRoom(ctx, wish);
      if (!running && room.waitedMs) waitedMs += Date.now() - since;
      running += 1;
      return { ...room, release: async () => {
        running -= 1;
        since = Date.now();
        await room.release();
      } };
    },
    get ms() { return waitedMs; },
  };
}

/** One after the other, in the order they came. */
function inTurn() {
  /** @type {Promise<unknown>} */
  let last = Promise.resolve();
  /** @template T @param {() => Promise<T>} work @returns {Promise<T>} */
  return (work) => {
    const now = last.then(work);
    last = now.catch(() => {});
    return now;
  };
}

/**
 * @param {Ctx} ctx @param {Plan} plan
 * @returns {Promise<{results: Map<string, StepResult>, notRun: NotRun[], stray: import("./vm-run.js").Stray[], waitedMs: number}>} `results`: by stepKey, with those of the builds
 */
export async function runInVms(ctx, plan) {
  const { repo, config, main, vm, code, full, steps, owner, log, run, signal } = plan;
  const wait = waiting(), oneByOne = inTurn(), id = layersOf(ctx, repo).id;
  /** @param {{component: string|null, kind: string, command: string}} step @param {number} minutes */
  const who = (step, minutes) => ({ ...owner, work: { run, step: { component: step.component, kind: step.kind, command: step.command }, minutes } });
  const held = await useLayer(ctx, { repo, config, vm, job: owner.job, task: owner.task, full, log, rank: owner.rank, since: owner.since, signal, ...(plan.own ? { own: plan.own } : {}) });
  const about = { place: /** @type {const} */ ("vm"), layer: held.layer.kind, base: held.layer.base, system: held.layer.system, ...(full ? { allSetups: /** @type {const} */ (true) } : {}), queue: null };
  /** @type {Map<string, StepResult>} */
  const results = new Map();
  /** Why the tests of a component cannot run. @type {Map<string, string>} */
  let broken = new Map();
  /** @type {import("./vm-run.js").Stray[]} */
  const stray = [];
  const finish = (/** @type {StepResult} */ result, /** @type {string|null} */ files = null) => oneByOne(async () => {
    results.set(stepKey(result), result);
    await plan.done(result, files);
  });
  const areTaken = async (/** @type {Step[]} */ tests) => {
    for (const step of tests) if (!await plan.isTaken?.(step)) return false;
    return plan.isTaken !== undefined;
  };
  /** Everything before the tests. @returns {Promise<Held>} the layer they start from */
  const build = async () => {
    const keys = setupKeys(config, await code.files()), has = full ? {} : held.layer.setups, asked = steps.filter((st) => st.kind === "setup"), gates = steps.filter((st) => st.kind === "gate");
    // The repo's gate may need the tools of every component, also of one the check has no step of.
    const setups = staleSetups(config, has, keys).filter((st) => full || gates.some((g) => g.component === null) || steps.some((own) => own.component === st.component));
    for (const step of asked) if (!setups.some((st) => st.component === step.component)) await finish({ ...step, ...about, code: 0, seconds: 0, reused: "the layer" });
    const all = [...setups, ...gates, ...buildSteps(config, steps.filter(isTest).map((st) => st.component))];
    if (!all.length) return held;
    const minutes = minutesOf(main, all);
    const room = await wait.take(ctx, { size: sizeOf(main, { component: null, kind: "build" }), owner: who({ component: null, kind: "setup, gate and build", command: "" }, minutes), minutes: minutes + SPARE_MINUTES, signal });
    try {
      // Never go on without the build: a test that is free again a moment later would run on old code.
      if (await areTaken(steps.filter(isTest))) throw new GaveWay();
      // Setup always has the internet: it is what loads things.
      return await inVm(ctx, { id, layer: held.layer.name, room, minutes, vm, network: vm.network === "off" ? "public" : vm.network, code, log, signal }, async (name) => {
        const ran = await runBefore(ctx, { name, cores: room.cores, vm, main, code, log, keys, setups: has, signal }, all, async (step, ended, last) => {
          if (step.kind !== "setup" || asked.some((st) => st.component === step.component)) await finish({ ...step, ...about, ...ended, ...roomOf(room) });
          else if (ended.code !== 0) ctx.err(`the setup of ${oneLine(String(step.component))} is red in the VM (${last}): log ${log}`);
        });
        broken = ran.broken;
        stray.push(...ran.stray);
        return ran.whole || steps.some((st) => isTest(st) && !broken.has(String(st.component)))
          ? await keepLayer(ctx, { repo, vm, from: held.layer, vmName: name, job: owner.job, task: owner.task, setups: ran.setups, tree: code.tree, passing: !ran.whole }) : held;
      });
    } finally { await room.release(); }
  };

  /** @param {Step} step @param {number} nth @param {string} layer @param {string} part its own log */
  const runTest = async (step, nth, layer, part) => {
    let runs = 0, files = "";
    /** Tracked files its runs wrote, and new ones git does not ignore. */
    const [wrote, fresh] = [/** @type {Set<string>} */ (new Set()), /** @type {Set<string>} */ (new Set())];
    const { ui, second, whyWhole, glob } = plan.extras(step, () => files), { minutes } = placeOf(main, step);
    const room = await wait.take(ctx, { size: sizeOf(main, step), owner: who(step, minutes), minutes: 2 * (longest(minutes) + SPARE_MINUTES), signal });
    /** The folders of this machine the step's variables name, and their places in the VM. */
    const folders = [ui?.folder, second?.folder].flatMap((f) => f === undefined ? [] : [f]).map((here, i) => ({ here, name: `f${i}`, there: `${GUEST.out}/f${i}` }));
    const thereOf = (/** @type {string} */ value) => folders.reduce((v, f) => v === f.here || v.startsWith(`${f.here}/`) ? f.there + v.slice(f.here.length) : v, value);
    /** One run, in a VM of its own. @param {string} command @param {Record<string, string>} env */
    const runOnce = (command, env) => inVm(ctx, { id, layer, room, minutes: longest(minutes), vm, code, log: part, files: folders.map((f) => ({ from: f.here, to: f.there })), signal }, async (name) => {
      const { last: _, ...ended } = await vmRun(ctx, name, command, { log: part, told: log, label: null, vm, limit: { cores: room.cores, minutes, signal },
        env: Object.fromEntries(Object.entries({ ...step.env, ...env }).map(([key, value]) => [key, thereOf(value)])) });
      runs += 1;
      const left = await changedInVm(ctx, name).catch((e) => {
        // Its limit may have left the VM without an answer.
        if (ended.code !== 0) return { changed: [], stray: [] };
        throw e;
      });
      for (const f of left.changed) wrote.add(f);
      for (const f of left.stray) fresh.add(f);
      files = join(code.folder, `out-${nth}-${runs}`);
      const missing = folders.length || glob !== null ? await bringOut(ctx, name, files, { glob }) : null;
      if (missing) await appendFile(part, `# ${missing}\n`);
      for (const f of folders) {
        await rm(f.here, { recursive: true, force: true });
        await mkdir(f.here, { recursive: true });
        if (!missing && await exists(join(files, f.name))) await cp(join(files, f.name), f.here, { recursive: true, preserveTimestamps: true });
      }
      return ended;
    });
    try {
      if (await areTaken([step])) return;
      await plan.begins?.(step);
      await oneByOne(() => appendFile(log, `\n# ${oneLine(String(step.component))} ${step.kind} has begun: until it has ended, its output is in ${part}\n`));
      const { noList, ...ended } = await runStep(step, { logFile: part, runOnce, look: async () => "", nextRun: room.nextRun, second, ui, whyWhole });
      const ran = noList ? { ...asWhole(step), ...(step.leftOut ? { leftOut: step.leftOut, cut: step.cut } : {}) } : step;
      // The worktree does not have what it wrote, so green would be said of other code.
      const changed = ended.code === 0 && wrote.size ? { code: 1, changed: [...wrote].sort() } : {};
      if (changed.changed) await appendFile(part, `# it changed ${someOf(changed.changed.map(oneLine), 20)}, and the worktree does not have that\n`);
      if (fresh.size) stray.push({ component: step.component, kind: step.kind, command: step.command, files: [...fresh].sort() });
      await finish({ ...ran, ...about, ...ended, ...changed, ...roomOf(room), waitedMs: room.waitedMs }, glob === null ? null : files);
    } finally { await room.release(); }
  };

  /** @type {Held|null} */
  let next = null;
  try {
    next = await build();
    const tests = steps.filter(isTest), able = tests.filter((st) => !broken.has(String(st.component))), { name } = next.layer;
    /** The steps write at the same time: each has a file of its own until those before it are in the log. */
    const parts = able.map((_, i) => `${run}-step${i + 1}.log`), ended = able.map(() => false);
    const collect = () => oneByOne(async () => {
      for (const [i, part] of parts.entries()) {
        if (!ended[i]) return;
        if (!part) continue;
        await appendFile(log, await readFile(part).catch(() => ""));
        await rm(part, { force: true });
        parts[i] = "";
      }
    });
    const all = await Promise.allSettled(able.map((step, i) => runTest(step, i + 1, name, parts[i]).finally(async () => {
      ended[i] = true;
      await collect();
    })));
    for (const r of all) if (r.status === "rejected") throw r.reason;
    const notRun = tests.filter((st) => broken.has(String(st.component))).map(({ component, kind, command }) => ({ component, kind, command, why: String(broken.get(String(component))) }));
    return { results, notRun, stray, waitedMs: wait.ms };
  } finally {
    if (next && next !== held) await next.release();
    await held.release();
  }
}
