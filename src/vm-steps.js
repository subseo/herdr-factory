// Runs the steps of a check in microVMs: setup, gate and build steps in one VM, whose disk becomes the layer of the job or task; then every test
// step in a VM of its own from that layer, side by side as far as the pool has room. No VM is held while another one is waited for.
import { appendFile, cp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { asWhole, stepKey } from "./affected.js";
import { buildsOf } from "./config.js";
import { exists, oneLine, someOf } from "./files.js";
import { placeOf } from "./queues.js";
import { runStep } from "./run-step.js";
import { GUEST, VM_USER, newVmName, removeVm, runInVm } from "./vm.js";
import { bringIn, changedInVm } from "./vm-code.js";
import { openVm, setupKeys, vmRun } from "./vm-guest.js";
import { keepLayer, layersOf, useLayer } from "./vm-layers.js";
import { bringOut } from "./vm-out.js";
import { sizeOf, takeRoom } from "./vm-pool.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./affected.js").Step} Step */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */
/** @typedef {import("./commands/check.js").StepResult} StepResult */
/** @typedef {import("./vm-layers.js").Held} Held */
/** @typedef {import("./vm-pool.js").Given} Given */
/** What a test step takes along. `ui`, `second`: see src/ui-run.js and src/rerun.js; `glob`: of its screenshots, null: none are wanted.
 *  @typedef {{ui?: import("./run-step.js").UiRun, second?: import("./run-step.js").SecondRun, whyWhole?: string, glob: string|null}} Extras */
/** A test step that did not run, and why. @typedef {{component: string|null, kind: string, command: string, why: string}} NotRun */
/**
 * `config`: the checked code's; `main`: REPO's, which says how long and in which size; `steps`: those to run, each setup and test step once; `run`: the
 * log's path without `.log`; `extras`: of a test step, asked once; its `files` names the folder with what the last run left; `done`: told of each result, one after the other; `files`: the folder with what the step left, null: none.
 * @typedef {{repo: string, config: ProjectConfig, main: ProjectConfig, vm: import("./config.js").VmSettings, code: import("./vm-code.js").CodeState, full: boolean, steps: Step[],
 *   owner: import("./vm-pool.js").Owner, log: string, run: string, extras: (step: Step, files: () => string) => Extras, done: (result: StepResult, files: string|null) => Promise<void>}} Plan
 */

/** How long a VM may live beyond the limits of its steps. */
const SPARE_MINUTES = 60;
const isTest = (/** @type {{kind: string}} */ st) => st.kind === "test" || st.kind === "e2e";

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
 * @returns {Promise<{results: Map<string, StepResult>, notRun: NotRun[], waitedMs: number}>} `results`: by stepKey, with those of the builds
 */
export async function runInVms(ctx, plan) {
  const { repo, config, main, vm, code, full, steps, owner, log, run } = plan;
  const wait = waiting(), oneByOne = inTurn(), id = layersOf(ctx, repo).id;
  /** @param {Pick<Step, "component"|"kind"|"command">} step @param {number} minutes */
  const who = (step, minutes) => ({ ...owner, work: { run, step: { component: step.component, kind: step.kind, command: step.command }, minutes } });
  const held = await useLayer(ctx, { repo, config, vm, job: owner.job, task: owner.task, full, log, rank: owner.rank, since: owner.since });
  const about = { place: /** @type {const} */ ("vm"), layer: held.layer.kind, base: held.layer.base, system: held.layer.system, queue: null };
  /** @type {Map<string, StepResult>} */
  const results = new Map();
  /** @type {Map<string, string>} why the tests of a component cannot run */
  const broken = new Map();
  const finish = (/** @type {StepResult} */ result, /** @type {string|null} */ files = null) => oneByOne(async () => {
    results.set(stepKey(result), result);
    await plan.done(result, files);
  });
  /** @param {string} layer @param {Given} room @param {number} minutes @param {string} log @param {"public"|"all"|"off"} network @param {(name: string) => Promise<void>} [before] */
  const open = async (layer, room, minutes, log, network, before) => {
    const name = newVmName(id);
    try {
      await before?.(name);
      await openVm(ctx, { name, from: { layer }, cores: room.cores, memoryGb: room.memoryGb, minutes: minutes + SPARE_MINUTES, network, src: code.src, objects: code.objects }, vm, log);
      await bringIn(ctx, name, code, { logFile: log });
      return name;
    } catch (e) {
      await removeVm(ctx, name);
      throw e;
    }
  };

  /** Everything before the tests. @returns {Promise<Held>} the layer they start from */
  const build = async () => {
    const keys = setupKeys(config, await code.files()), tests = new Set(steps.filter(isTest).map((st) => st.component));
    const asked = steps.filter((st) => st.kind === "setup"), gates = steps.filter((st) => st.kind === "gate");
    // The repo's gate may need the tools of every component, also of one the check has no step of.
    const setups = Object.entries(config.components).filter(([name, c]) => c.setup !== null && held.layer.setups[name] !== keys[name]
      && (gates.some((g) => g.component === null) || steps.some((st) => st.component === name)));
    for (const step of asked) if (!setups.some(([name]) => name === step.component)) await finish({ ...step, ...about, code: 0, seconds: 0, reused: "the layer" });
    const builds = [...tests].flatMap((name) => name === null ? [] : buildsOf(config.components[name]).map((command) => /** @type {Step} */ ({ component: name, kind: "build", command })));
    if (!setups.length && !gates.length && !builds.length) return held;
    const all = [...setups.map(([component, c]) => /** @type {Step} */ ({ component, kind: "setup", command: c.setup })), ...gates, ...builds];
    const minutes = all.reduce((n, st) => n + placeOf(main, st).minutes, 0);
    const room = await wait.take(ctx, { size: sizeOf(main, { component: null, kind: "build" }), owner: who(all[0], minutes), minutes: minutes + SPARE_MINUTES });
    let name = "";
    try {
      // Setup always has the internet: it is what loads things.
      name = await open(held.layer.name, room, minutes, log, vm.network === "off" ? "public" : vm.network);
      const done = { ...held.layer.setups };
      let whole = true;
      for (const step of all) {
        const component = String(step.component);
        if (step.kind === "build" && broken.has(component)) continue;
        const { last, ...ended } = await vmRun(ctx, name, step.command, { log, label: `${step.component ?? "repo"} ${step.kind}`, vm, timeoutMs: placeOf(main, step).minutes * 60_000 });
        const changed = await changedInVm(ctx, name);
        if (changed.length) {
          await appendFile(log, `# it changed ${someOf(changed, 20)}: taken back in the VM\n`);
          await bringIn(ctx, name, code, { logFile: log });
        }
        const red = ended.code !== 0 || changed.length > 0;
        whole &&= !changed.length && !ended.timedOut && !ended.tooMuch && !(red && step.kind !== "gate");
        if (step.kind === "setup" && !red) done[component] = keys[component];
        if (red && step.kind !== "gate") broken.set(component, `its ${step.kind} is red`);
        const result = { ...step, ...about, ...ended, code: ended.code || (changed.length ? 1 : 0), size: room.size, cores: room.cores, ...(changed.length ? { changed } : {}) };
        if (step.kind !== "setup" || asked.some((st) => st.component === step.component)) await finish(result);
        else if (red) ctx.err(`the setup of ${oneLine(component)} is red in the VM (${last}): log ${log}`);
      }
      if (whole || steps.some((st) => isTest(st) && !broken.has(String(st.component))))
        return await keepLayer(ctx, { repo, from: held.layer, vmName: name, job: owner.job, task: owner.task, setups: done, passing: !whole });
      return held;
    } finally {
      if (name) await removeVm(ctx, name);
      await room.release();
    }
  };

  /** @param {Step} step @param {number} nth @param {string} layer @param {string} part its own log */
  const runTest = async (step, nth, layer, part) => {
    let runs = 0, files = "";
    const { ui, second, whyWhole, glob } = plan.extras(step, () => files), { minutes } = placeOf(main, step);
    const size = sizeOf(main, step), room = await wait.take(ctx, { size, owner: who(step, minutes), minutes: 2 * (minutes + SPARE_MINUTES) });
    /** The folders of this machine the step's variables name, and their places in the VM. */
    const folders = [ui?.folder, second?.folder].flatMap((f) => f === undefined ? [] : [f]).map((here, i) => ({ here, name: `f${i}`, there: `${GUEST.out}/f${i}` }));
    try {
      const { noList, ...ended } = await runStep(step, { logFile: part, look: async () => "", nextRun: async () => {}, second, ui, whyWhole, runOnce: async (command, env) => {
        runs += 1;
        const token = `in-${nth}-${runs}`, given = join(code.src, token);
        const name = await open(layer, room, minutes, part, vm.network, async () => {
          for (const f of folders) if (await exists(f.here)) await cp(f.here, join(given, f.name), { recursive: true, preserveTimestamps: true });
        });
        try {
          if (folders.length) await runInVm(ctx, name, `rm -rf ${GUEST.out}/f?; cp -Rp ${GUEST.src}/${token}/. ${GUEST.out}/ && chown -R ${VM_USER.uid} ${GUEST.out}`, { root: true, logFile: part });
          const there = Object.fromEntries(Object.entries(env).map(([key, value]) => [key, folders.reduce((v, f) => v === f.here || v.startsWith(`${f.here}/`) ? f.there + v.slice(f.here.length) : v, value)]));
          const { last: _, ...ended } = await vmRun(ctx, name, command, { log: part, label: null, vm, env: there, timeoutMs: minutes * 60_000 });
          files = join(code.folder, `out-${nth}-${runs}`);
          const missing = folders.length || glob !== null ? await bringOut(ctx, name, files, { glob }) : null;
          if (missing) await appendFile(part, `# ${missing}\n`);
          for (const f of folders) {
            await rm(f.here, { recursive: true, force: true });
            await mkdir(f.here, { recursive: true });
            if (!missing && await exists(join(files, f.name))) await cp(join(files, f.name), f.here, { recursive: true, preserveTimestamps: true });
          }
          return ended;
        } finally {
          await removeVm(ctx, name);
          await rm(given, { recursive: true, force: true });
        }
      } });
      const ran = noList ? { ...asWhole(step), ...(step.leftOut ? { leftOut: step.leftOut, cut: step.cut } : {}) } : step;
      await finish({ ...ran, ...about, ...ended, size: room.size, cores: room.cores, waitedMs: room.waitedMs }, glob === null ? null : files);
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
    return { results, notRun, waitedMs: wait.ms };
  } finally {
    if (next && next !== held) await next.release();
    await held.release();
  }
}
