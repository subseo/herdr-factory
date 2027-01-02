// What a check, factory test and the design render do alike in their VMs: opening one with the code and some files in it, and the setup, gate and
// build steps before the tests.
import { appendFile, cp, lstat, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { buildsOf } from "./config.js";
import { exists, oneLine, someOf } from "./files.js";
import { placeOf } from "./queues.js";
import { shWord } from "./send.js";
import { GUEST, VM_USER, endVm, newVmName, runInVm } from "./vm.js";
import { bringIn, changedInVm } from "./vm-code.js";
import { openVm, vmRun } from "./vm-guest.js";
import { longest } from "./vm-limits.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./affected.js").Step} Step */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */
/** @typedef {import("./config.js").VmSettings} VmSettings */
/** @typedef {import("./vm-code.js").CodeState} CodeState */

/** How long a VM may live beyond the limits of what runs in it. */
export const SPARE_MINUTES = 60;

/**
 * Starts a VM from a layer with exactly this code, and removes it when `fn` is done.
 * @template T @param {Ctx} ctx
 * @param {{id: string, layer: string, room: {token: string, cores: number, memoryGb: number}, minutes: number, vm: VmSettings, network?: import("./vm.js").Network, code: CodeState, log: string,
 *   files?: {from: string, to: string}[], signal?: AbortSignal}} opts `id`: the repo's (layersOf); `files`: folders of this machine and where they go in the VM
 * @param {(name: string) => Promise<T>} fn @returns {Promise<T>}
 */
export async function inVm(ctx, { id, layer, room, minutes, vm, network = vm.network, code, log, files = [], signal }, fn) {
  // In the folder the VM reads its code from: nothing else of this machine is there.
  const name = newVmName(id), token = `in-${randomBytes(4).toString("hex")}`, given = join(code.src, token);
  try {
    /** @type {string[]} */
    const copies = [];
    for (const [i, { from, to }] of files.entries()) {
      if (!await exists(from)) continue;
      // Agents may have written it: no link, and no pipe that never ends.
      await cp(from, join(given, String(i)), { recursive: true, preserveTimestamps: true, filter: (path) => lstat(path).then((s) => s.isDirectory() || s.isFile()) });
      copies.push(`mkdir -p ${shWord(to)} && cp -Rp ${GUEST.src}/${token}/${i}/. ${shWord(to)}/ && chown -R ${VM_USER.uid} ${shWord(to)}`);
    }
    await openVm(ctx, { name, room: room.token, from: { layer }, cores: room.cores, memoryGb: room.memoryGb, minutes: minutes + SPARE_MINUTES, network, src: code.src, objects: code.objects }, vm, log, signal);
    await bringIn(ctx, name, code, { logFile: log });
    // What a build step left there is no step's result.
    await runInVm(ctx, name, [`find ${GUEST.out}/ -mindepth 1 -delete`, ...copies].join("\n"), { root: true, cwd: `${GUEST.root}/`, logFile: log });
    return await fn(name);
  } finally {
    await endVm(ctx, name);
    await rm(given, { recursive: true, force: true });
  }
}

/** The setups a layer does not have as this code needs them. @param {ProjectConfig} config @param {Record<string, string>} has the layer's @param {Record<string, string>} keys setupKeys @returns {Step[]} */
export const staleSetups = (config, has, keys) => Object.entries(config.components).flatMap(([component, { setup }]) =>
  setup === null || has[component] === keys[component] ? [] : [{ component, kind: /** @type {const} */ ("setup"), command: setup }]);

/** What compiles the tests of these components. @param {ProjectConfig} config @param {Iterable<string|null>} components @returns {Step[]} */
export const buildSteps = (config, components) => [...new Set(components)].flatMap((component) => component === null ? []
  : buildsOf(config.components[component]).map((command) => ({ component, kind: /** @type {const} */ ("build"), command })));

/** How long these steps may take together, on the clock. @param {ProjectConfig} main @param {Step[]} steps */
export const minutesOf = (main, steps) => steps.reduce((n, st) => n + longest(placeOf(main, st).minutes), 0);

/** New files of a step that git does not ignore: no other step has them. @typedef {{component: string|null, kind: string, command: string, files: string[]}} Stray */
/** How a step before the tests ended. `changed`: the tracked files it wrote.
 *  @typedef {{code: number, seconds: number, timedOut?: true, tooMuch?: true, changed?: string[]} & import("./vm-limits.js").Use} Before */

/**
 * Runs setup, gate and build steps one after the other in one VM. A step that writes tracked files is red: the worktree does not have what it wrote,
 * so the VM gets the worktree's code back. A setup whose files git does not ignore is not done: they are gone before the tests.
 * @param {Ctx} ctx @param {{name: string, cores: number, vm: VmSettings, main: ProjectConfig, code: CodeState, log: string, keys: Record<string, string>, setups: Record<string, string>, signal?: AbortSignal}} at
 *   `keys`: setupKeys of the code; `setups`: those of the layer the VM came from
 * @param {Step[]} steps @param {(step: Step, ended: Before, last: string) => Promise<void>} done
 * @returns {Promise<{whole: boolean, broken: Map<string, string>, setups: Record<string, string>, stray: Stray[]}>} `whole`: the disk can be a layer for later runs;
 *   `broken`: why the tests of a component cannot run
 */
export async function runBefore(ctx, { name, cores, vm, main, code, log, keys, setups, signal }, steps, done) {
  const has = { ...setups };
  /** @type {Map<string, string>} */
  const broken = new Map();
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Stray[]} */
  const stray = [];
  let whole = true;
  for (const step of steps) {
    const component = String(step.component);
    if (step.kind === "build" && broken.has(component)) continue;
    const { last, ...ended } = await vmRun(ctx, name, step.command, { log, label: `${step.component ?? "repo"} ${step.kind}`, vm, limit: { cores, minutes: placeOf(main, step).minutes, signal } });
    const { changed, stray: there } = await changedInVm(ctx, name), files = there.filter((f) => !seen.has(f));
    for (const f of files) seen.add(f);
    if (files.length) stray.push({ component: step.component, kind: step.kind, command: step.command, files });
    if (changed.length) {
      await appendFile(log, `# it changed ${someOf(changed.map(oneLine), 20)}: taken back in the VM\n`);
      await bringIn(ctx, name, code, { logFile: log });
    }
    const red = ended.code !== 0 || changed.length > 0;
    if (changed.length || ended.timedOut || ended.tooMuch || ended.diskFull || (red && step.kind !== "gate")) whole = false;
    if (step.kind === "setup" && !red && !files.length) has[component] = keys[component];
    if (red && step.kind !== "gate") broken.set(component, `its ${step.kind} is red`);
    await done(step, { ...ended, code: ended.code || (changed.length ? 1 : 0), ...(changed.length ? { changed } : {}) }, last);
  }
  return { whole, broken, setups: has, stray };
}
