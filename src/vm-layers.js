// The layers checks start their VMs from: snapshots of a VM's disk. `tools` has what `vm.setup` installs, and only a new base starts from it. `base` has the project's tools, main's code, every component's setup and a warm
// build; a job's and a task's have the build of their own code on top. One file per repo (layers.json) says what is there and who
// uses it; a layer goes when it is old and nobody does. The file is changed under its lock, a base is built outside of it: `building` says by whom.
import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { mainConfigAt } from "./check-changes.js";
import { buildsOf, loadConfig } from "./config.js";
import { FactoryError } from "./errors.js";
import { exists, isObject, oneLine, readJson, writeJsonAtomic } from "./files.js";
import { withLock } from "./lock.js";
import { isGone, ownId } from "./process-id.js";
import { mainSha } from "./repo.js";
import { VM_PREFIX, createVm, endVm, isLayerOf, layerKb, listLayers, newVmName, removeLayer, runInVm, saveLayer, sweepVms, vmHome } from "./vm.js";
import { changedInVm, bringIn, snapshotCode, sweepCode } from "./vm-code.js";
import { copiesInFull, gbOf, leastWhileRunning, noRoom, shortOf, startNeeds, whileCopying } from "./vm-disk.js";
import { diskOf, fullText, installTools, openVm, setupKeys, startServices, vmRun } from "./vm-guest.js";
import { GaveWay, takeRoom, vmOfMachine } from "./vm-pool.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./config.js").VmSettings} VmSettings */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */
/**
 * `base`: the base it goes back to (its own name for a base and for tools); `system`: names the image and `vm.setup` (systemKey, for tools toolsKey); `locks`: only of a base, names main's lockfiles;
 * `main`: the commit of main a base has; `own`: the job it is for, nobody else starts from it; `setups`: a key per component whose setup it has (setupKeys); `usedKb`: how full its disk is;
 * `diskKb`: what it takes of this machine's disk with those it stands on, null: nobody can say; `ownKb`: of that what is not its parent's; `parent`: the layer its VM came from; `tree`: the code it was built for; `made`: when, epoch ms.
 * @typedef {{name: string, kind: "tools"|"base"|"job"|"task", base: string, system: string, locks?: string, main?: string, job?: string, task?: string|null, tree?: string,
 *   own?: string, setups: Record<string, string>, usedKb: number, diskKb?: number|null, ownKb?: number|null, parent?: string, made?: number}} Layer
 */
/** `format`: FORMAT of the factory that made it; `ready`: its snapshot is whole; `old`: there is a newer one. @typedef {Layer & {format?: number, ready: boolean, old?: true, usedAt: number, users: {token: string, id: any, at: number}[]}} Item */
/** @typedef {{repo: string, items: Item[], building: {key: string, id: any, at: number}|null}} State */
/** A layer that stays until `release`. @typedef {{layer: Layer, release: () => Promise<void>}} Held */
/** `job`, `task`, `rank`, `since`: whose check it is, for the line at the pool (src/vm-pool.js); `signal`: ends the build of a base (GaveWay).
 *  @typedef {{repo: string, config: ProjectConfig, vm: VmSettings, job: string, task: string|null, full: boolean, log: string, rank?: number, since?: number, signal?: AbortSignal, own?: string}} Wish
 *  `own`: a base that is made at this commit for this job alone and goes with it (a release: nothing of an earlier build is in it). */

const LOCKFILES = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|gradle\.lockfile|requirements[\w.-]*\.txt|Gemfile\.lock|composer\.lock)$/;
/** A layer that nobody used for so long goes: of an older job, of other settings, of a project that rests. */
const IDLE_MS = 3 * 24 * 60 * 60_000;
/** Who holds a layer and cannot be judged (in a sandbox) is gone after this time. */
const UNKNOWN_MS = 24 * 60 * 60_000;
const BUILD_MS = 60 * 60_000;
/** For want of room a base of settings that neither this check nor main has goes early only when nobody used it for so long: an open job may still have them. */
const RESTS_MS = 24 * 60 * 60_000;
/** Tools that are older are installed anew with the next base that is made ahead of need: the packages of the image's distribution go on. */
const TOOLS_AGE_MS = 7 * 24 * 60 * 60_000;

const hash = (/** @type {unknown} */ v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const real = (/** @type {string} */ path) => { try { return realpathSync(path); } catch { return path; } };

/** Where the layers of a repo are kept in mind. @param {Pick<Ctx, "home">} ctx @param {string} repo */
export function layersOf(ctx, repo) {
  const path = real(repo), id = hash(path).slice(0, 8);
  return { repo: path, id, file: join(vmHome(ctx), "repos", id, "layers.json") };
}

/** Another number: what an older factory has put into a layer, or says about it, is no longer enough. Its layers go, and its results count no more. */
const FORMAT = 3;
/** What decides which system is in a VM. `start` too: it runs as root before the base is saved, so what it writes is in there. The rest of `vm` counts at each start.
 *  @param {VmSettings} vm */
export const systemKey = ({ image, setup, start, diskGb }) => hash([FORMAT, image, setup, start, diskGb]);

/** What decides which tools are in a layer: `start` runs again in each VM. @param {VmSettings} vm */
const toolsKey = ({ image, setup, diskGb }) => hash([FORMAT, "tools", image, setup, diskGb]);

/** @param {{id: any, at: number}} user */
const isUsing = ({ id, at }) => !(isGone(id) ?? Date.now() - at > UNKNOWN_MS);

/** @param {string} file @param {string} repo @returns {Promise<State>} a broken file is an empty one: its layers go with the next sweep */
async function readState(file, repo) {
  const raw = await readJson(file, null).catch(() => null), id = basename(dirname(file));
  const items = (Array.isArray(raw?.items) ? raw.items : []).filter((/** @type {any} */ i) => isObject(i) && typeof i.name === "string" && isLayerOf(i.name, id) && isObject(i.setups));
  return { repo, items: items.map((/** @type {any} */ i) => ({ ...i, users: (Array.isArray(i.users) ? i.users : []).filter(isUsing) })), building: raw?.building ?? null };
}

/** @template T @param {Ctx} ctx @param {string} repo @param {(state: State) => T|Promise<T>} change @returns {Promise<T>} */
async function inState(ctx, repo, change) {
  const { file, repo: path } = layersOf(ctx, repo);
  await mkdir(dirname(file), { recursive: true });
  return withLock(`${file}.lock`, async () => {
    const state = await readState(file, path), result = await change(state);
    await writeJsonAtomic(file, state);
    return result;
  }, "the list of layers stayed locked for 10 s: run the command again");
}

/** Can it go? @param {Item} item @param {Item[]} all */
function isOver(item, all) {
  if (item.users.length) return false;
  if (!item.ready || item.old || item.format !== FORMAT) return true;
  // The next base starts from the tools of this one.
  if (item.kind === "tools" && all.some((o) => o.kind === "base" && o.parent === item.name && !isOver(o, all))) return false;
  if (item.kind !== "base") return Date.now() - item.usedAt > IDLE_MS;
  return all.some((o) => o !== item && o.kind === "base" && !o.own && !item.own && o.ready && !o.old && o.system === item.system && o.usedAt > item.usedAt)
    ? !all.some((o) => o !== item && o.base === item.name) : Date.now() - item.usedAt > IDLE_MS;
}

/** Removes layers, the newest first. @param {Ctx} ctx @param {string[]} names in the order they were made @returns {Promise<string[]>} those that are gone */
async function removeLayers(ctx, names) {
  /** @type {string[]} */
  const gone = [];
  for (const name of names.toReversed()) if (await removeLayer(ctx, name)) gone.push(name);
  return gone;
}

/** What a layer shared with those made from it stays on the disk when it goes: the first of them counts it from now on. @param {Item[]} items those that stay, and this one @param {string} name */
function passOn(items, name) {
  const from = items.find((i) => i.name === name), [heir, ...rest] = items.filter((i) => i.parent === name);
  if (!from || !heir) return;
  if (heir.ownKb != null) heir.ownKb = Math.min(heir.diskKb ?? Infinity, heir.ownKb + (from.ownKb ?? 0));
  heir.parent = from.parent;
  for (const i of rest) i.parent = heir.name;
}

/** Removes the layers that are over, and those `also` names when nobody uses them. @param {Ctx} ctx @param {string} repo @param {(item: Item) => boolean} [also] */
async function collect(ctx, repo, also = () => false) {
  const over = await inState(ctx, repo, (state) => {
    const all = state.items.filter((i) => !i.users.length && (isOver(i, state.items) || also(i)));
    // A base another layer comes from stays: without it the next job would build a new one.
    const over = all.filter((i) => i.old || i.kind !== "base" || !state.items.some((o) => o.base === i.name && !all.includes(o) && o !== i));
    // From here on nobody takes them; one that is killed now leaves them to the next look.
    for (const i of over) i.old = true;
    return over.map((i) => i.name);
  });
  if (!over.length) return;
  // One that is still there stays on the list, and the next look tries again.
  const gone = await removeLayers(ctx, over);
  if (gone.length) await inState(ctx, repo, (state) => {
    // The newest first, so what it had goes on to those that stay, whatever else goes with it.
    for (const name of gone) {
      passOn(state.items, name);
      state.items = state.items.filter((i) => i.name !== name || i.users.length);
    }
  });
}

/** @param {Ctx} ctx @param {string} repo @param {Item} item part of the state that is written now @returns {Held} */
function hold(ctx, repo, item) {
  const token = randomBytes(8).toString("hex");
  item.users.push({ token, id: ownId(), at: Date.now() });
  item.usedAt = Date.now();
  const { format: _____, ready: _, old: __, users: ___, usedAt: ____, ...layer } = item;
  return { layer, release: async () => {
    await inState(ctx, repo, (state) => { for (const i of state.items) i.users = i.users.filter((u) => u.token !== token); });
    await collect(ctx, repo);
  } };
}

/**
 * Saves a VM as a layer and holds it. It is in the list before the snapshot is made, so one that is killed meanwhile leaves nothing unknown.
 * @param {Ctx} ctx @param {string} repo @param {string} vmName @param {VmSettings} vm @param {Omit<Layer, "name"|"usedKb"|"base"> & {base?: string}} about @param {boolean} [passing] @param {Layer|null} [parent] the layer its VM came from @param {boolean} [keeps] no layer goes to make room for it @returns {Promise<Held>}
 */
async function save(ctx, repo, vmName, vm, about, passing = false, parent = null, keeps = false) {
  const name = `${VM_PREFIX}${layersOf(ctx, repo).id}-l${randomBytes(5).toString("hex")}`;
  const { usedKb, isFull } = await diskOf(ctx, vmName);
  // No VM would start from it.
  if (isFull) throw new FactoryError(fullText(vm), 3);
  // The file here keeps all that was ever written in the VM, also what is deleted there.
  const copyGb = gbOf(Math.max(usedKb, parent?.diskKb ?? 0));
  await assertDisk(ctx, repo, { copyGb: () => copyGb, isStart: false, system: about.system, keeps });
  const held = await inState(ctx, repo, (state) => {
    // The tools may just have gone to make room.
    const from = parent && state.items.some((i) => i.name === parent.name) ? parent : null;
    /** @type {Item} */
    const item = { ...about, ...(from ? { parent: from.name } : {}), format: FORMAT, name, base: about.base ?? name, usedKb, made: Date.now(), ready: false, usedAt: Date.now(), users: [] };
    state.items.push(item);
    return hold(ctx, repo, item);
  });
  try { await whileCopying(ctx, { name, gb: async () => copyGb, holdsVm: true }, () => saveLayer(ctx, vmName, name)); }
  catch (e) {
    await held.release();
    throw e;
  }
  const diskKb = held.layer.diskKb = await layerKb(ctx, name);
  await inState(ctx, repo, (state) => {
    // So each part is some layer's own; passOn keeps that when the parent goes, which the tools may have done meanwhile.
    const now = state.items.find((i) => i.name === name)?.parent, ownKb = diskKb === null ? null : Math.max(0, diskKb - (state.items.find((i) => i.name === now)?.diskKb ?? 0));
    for (const i of state.items) {
      if (i.name === name) Object.assign(i, { ready: true, diskKb, ownKb }, passing ? { old: true } : {});
      else if (about.kind === "tools" && i.kind === "tools" && i.system === about.system) i.old = true;
      else if (!passing && about.kind !== "tools" && about.kind !== "base" && i.kind === about.kind && i.job === about.job && (i.task ?? null) === (about.task ?? null)) i.old = true;
    }
  });
  return held;
}

/** The layer of a job or task after its build. @param {Ctx} ctx
 *  @param {{repo: string, vm: VmSettings, from: Layer, vmName: string, job: string, task: string|null, setups: Record<string, string>, tree: string, passing?: boolean}} built
 *   `passing`: only for the tests of this check, nobody else starts from it @returns {Promise<Held>} */
export async function keepLayer(ctx, { repo, vm, from, vmName, job, task, setups, tree, passing = false }) {
  const held = await save(ctx, repo, vmName, vm, { kind: task === null ? "job" : "task", base: from.base, system: from.system, job, task, setups, tree }, passing, from);
  await collect(ctx, repo);
  return held;
}

/** The other repos of this machine that have layers. @param {Ctx} ctx @param {string} repo @returns {Promise<{repo: string, items: Item[]}[]>} */
async function otherRepos(ctx, repo) {
  const own = layersOf(ctx, repo).id, all = [];
  for (const id of await readdir(join(vmHome(ctx), "repos")).catch(() => /** @type {string[]} */ ([]))) {
    const raw = id === own ? null : await readJson(join(vmHome(ctx), "repos", id, "layers.json"), null).catch(() => null);
    if (typeof raw?.repo === "string" && layersOf(ctx, raw.repo).id === id) all.push({ repo: raw.repo, items: await allLayers(ctx, raw.repo) });
  }
  return all;
}

/**
 * Stops before a disk is full. First the layers nobody uses go, one kind after the other until there is room: this repo's that rest, of settings that neither this check nor
 * main has, its job and task layers, its tools, those of other repos, their bases, and last this repo's bases of other settings: the next job may need them.
 * @param {Ctx} ctx @param {string} repo @param {{copyGb: (items: Item[]) => number, isStart?: boolean, system: string, keeps?: boolean}} next `copyGb`: the disk that is copied
 *   next, by the layers that are left; `isStart`: false for a check that runs, which may go down to where withSpace ends one; `system`: this check's; `keeps`: nothing is removed
 */
async function assertDisk(ctx, repo, { copyGb, isStart = true, system, keeps = false }) {
  const { minFreeDiskGb } = await vmOfMachine(ctx), inFull = await copiesInFull(ctx) !== null;
  const look = async () => {
    const copy = inFull ? copyGb(await allLayers(ctx, repo)) : 0, needs = isStart ? startNeeds(minFreeDiskGb, copy) : { stays: leastWhileRunning(minFreeDiskGb), copies: copy };
    const short = await shortOf(ctx, needs);
    return short && { needs, short };
  };
  let now = await look();
  if (!now) return;
  const main = await loadConfig(repo).then((c) => c.vm && systemKey(c.vm), () => null), others = await otherRepos(ctx, repo);
  const isBuild = (/** @type {Item} */ i) => i.kind === "job" || i.kind === "task", isTools = (/** @type {Item} */ i) => i.kind === "tools";
  const rounds = [() => collect(ctx, repo, (i) => !isTools(i) && i.system !== system && i.system !== main && Date.now() - i.usedAt > RESTS_MS), () => collect(ctx, repo, isBuild), () => collect(ctx, repo, isTools),
    // Their list may be locked: that is no reason to stop here.
    ...[isBuild, isTools, () => true].flatMap((which) => others.map((other) => () => collect(ctx, other.repo, which).catch(() => {}))), () => collect(ctx, repo, (i) => i.system !== system)];
  for (const round of rounds) {
    // Layers that go make no room on another disk.
    if (keeps || !now.short.ofVms) break;
    await round();
    now = await look();
    if (!now) return;
  }
  throw noRoom(now.short, now.needs);
}

/** The layer a check goes on from, null: the base. @param {Item[]} items @param {{job: string, task: string|null, full: boolean}} wish @param {string} system */
function ownLayer(items, { job, task, full }, system) {
  const usable = full ? [] : items.filter((i) => i.ready && !i.old && i.system === system && i.job === job);
  const item = usable.find((i) => i.kind === "task" && i.task === task) ?? usable.find((i) => i.kind === "job"), base = items.find((i) => i.name === item?.base);
  return item && !(base?.diskKb && item.diskKb && item.diskKb > 2 * base.diskKb) ? item : null;
}

/** How big the base is, or will be: the newest of these settings, else of any. @param {Item[]} items @param {string} system */
function baseGb(items, system) {
  const bases = items.filter((i) => i.kind === "base" && i.ready && !i.old);
  return gbOf((bases.findLast((i) => i.system === system) ?? bases.at(-1))?.diskKb);
}

/** Once nobody could say what a layer takes of the disk: without that it could grow without end. @param {Ctx} ctx @param {string} repo @param {string} system */
async function measure(ctx, repo, system) {
  const sizes = new Map();
  for (const i of await allLayers(ctx, repo)) if (i.ready && !i.old && i.system === system && i.diskKb == null) sizes.set(i.name, await layerKb(ctx, i.name));
  if (sizes.size) await inState(ctx, repo, (state) => { for (const i of state.items) i.diskKb ??= sizes.get(i.name); });
}

/**
 * The layer a check starts from, held until its `release`: the task's own, else its job's, else the base; with `full` always the base. A layer with
 * another system in it (the image or the setup has changed) is not taken, and neither is one that takes over twice the base's space of this disk: each
 * keeps all that was ever written in those before it.
 * @param {Ctx} ctx @param {Wish} wish @returns {Promise<Held>}
 */
export async function useLayer(ctx, wish) {
  const { repo, vm } = wish, system = systemKey(vm);
  await measure(ctx, repo, system);
  await assertDisk(ctx, repo, { system, copyGb: (items) => gbOf(ownLayer(items, wish, system)?.diskKb) || baseGb(items, system) });
  const own = await inState(ctx, repo, ({ items }) => {
    const item = ownLayer(items, wish, system);
    return item && hold(ctx, repo, item);
  });
  return own ?? useBase(ctx, wish);
}

/**
 * The base for these settings and main's lockfiles; built when there is none, by one command for all that wait for it.
 * @param {Ctx} ctx @param {Omit<Wish, "full">} wish @param {{fresh?: boolean}} [opts] `fresh`: with main as it is now (the runner makes one when nobody waits)
 * @returns {Promise<Held>}
 */
export async function useBase(ctx, wish, { fresh = false } = {}) {
  const { repo, vm, config, job } = wish, system = systemKey(vm), main = wish.own ?? await mainSha(ctx, repo, config.mainBranch), own = wish.own ? job : undefined;
  const listed = (await ctx.run("git", ["ls-tree", "-r", "-z", "--full-tree", main], { cwd: repo })).stdout.split("\0").filter(Boolean);
  const locks = hash(listed.filter((l) => LOCKFILES.test(l.slice(l.indexOf("\t") + 1)))), key = hash([system, locks]);
  /** @type {import("./vm-pool.js").Given|null} */
  let room = null;
  for (let told = false; ;) {
    // Whoever gives way waits for room first: nobody waits for a build that is last in line.
    if (wish.signal) room ??= await baseRoom(ctx, wish);
    const got = await inState(ctx, repo, (state) => {
      const item = state.items.findLast((i) => i.kind === "base" && i.ready && !i.old && i.system === system && i.locks === locks && i.own === own && (!own || i.main === main) && (!fresh || (i.main === main && !isAged(toolsOf(state.items, vm)))));
      if (item) return hold(ctx, repo, item);
      if (state.building && isUsing(state.building)) return "wait";
      state.building = { key, id: ownId(), at: Date.now() };
      return "build";
    }).catch(async (e) => {
      await room?.release();
      throw e;
    });
    if (got === "build") break;
    await room?.release();
    room = null;
    if (got !== "wait") return got;
    if (!told) ctx.err("another command builds the base of this project's VMs: waiting for it");
    told = true;
    await ctx.sleep(2000);
  }
  try {
    // Whoever gives way builds ahead of need: for that nothing goes that a check may start from.
    await assertDisk(ctx, repo, { system, copyGb: (items) => baseGb(items, system), keeps: wish.signal !== undefined }).catch(async (e) => {
      await room?.release();
      throw e;
    });
    return await buildBase(ctx, wish, { system, locks, main, room, renews: fresh });
  } finally {
    await inState(ctx, repo, (state) => { state.building = null; });
    await collect(ctx, repo);
  }
}

/** How long the build of a base may take. */
const BASE_MINUTES = 180;

/** @param {Ctx} ctx @param {Omit<Wish, "full">} wish */
const baseRoom = (ctx, { repo, vm, job, task, log, rank = 2, since = Date.now(), signal }) => takeRoom(ctx, { size: vm.buildSize, minutes: BASE_MINUTES, signal, owner: { project: real(repo), job, task, rank, since,
  work: { run: log.replace(/\.log$/, ""), step: { component: null, kind: "vm base", command: "factory vm build" }, minutes: BASE_MINUTES } } });

/** @param {Ctx} ctx @param {Omit<Wish, "full">} wish @param {{system: string, locks: string, main: string, room: import("./vm-pool.js").Given|null, renews: boolean}} about `room`: when it has some already; `renews`: nobody waits for it, so old tools are installed anew @returns {Promise<Held>} */
async function buildBase(ctx, wish, { system, locks, main, room: given, renews }) {
  const { repo, vm, config: jobConfig, log, signal } = wish, minutes = BASE_MINUTES;
  ctx.err(`building the base of this project's VMs (${oneLine(vm.image)}): this takes a few minutes, once`);
  const room = given ?? await baseRoom(ctx, wish);
  const name = newVmName(layersOf(ctx, repo).id), endWhen = signal && new Promise((resolve) => { signal.addEventListener("abort", resolve, { once: true }); });
  const goOn = () => { if (signal?.aborted) throw new GaveWay(); };
  const { config, code } = await (async () => {
    // What it warms up is main's.
    const config = await mainConfigAt(ctx, repo, main) ?? jobConfig;
    return { config, code: await snapshotCode(ctx, repo, { branch: config.mainBranch, mainBranch: config.mainBranch, commit: main }) };
  })().catch(async (e) => {
    await room.release();
    throw e;
  });
  try {
    const start = { name, room: room.token, cores: room.cores, memoryGb: room.memoryGb, minutes, network: vm.network === "off" ? "public" : vm.network, src: code.src, objects: code.objects };
    // A release takes nothing of an earlier build.
    const held = wish.own ? null : await heldTools(ctx, repo, vm, renews);
    let tools = held?.layer ?? null;
    if (held) {
      try { await openVm(ctx, { ...start, from: { layer: held.layer.name } }, vm, log, signal); }
      finally { await held.release(); }
    } else {
      await createVm(ctx, { ...start, from: { image: vm.image, diskGb: vm.diskGb } });
      await installTools(ctx, name, vm, log, { endWhen, goOn });
      if (!wish.own && vm.setup.length) tools = await keepTools(ctx, repo, name, vm);
      await startServices(ctx, name, vm, log);
    }
    goOn();
    await bringIn(ctx, name, code, { logFile: log });
    const keys = setupKeys(config, await code.files());
    /** @type {Record<string, string>} */
    const setups = {};
    const warm = async (/** @type {string} */ command, /** @type {string} */ label) => {
      const { code, diskFull } = await vmRun(ctx, name, command, { log, label, vm, timeoutMs: BUILD_MS, endWhen });
      if (diskFull) throw new FactoryError(`${fullText(vm)} – log: ${log}`, 3);
      return code === 0;
    };
    for (const [component, { setup, ...c }] of Object.entries(config.components)) {
      goOn();
      const red = setup !== null && !await warm(setup, `${component} setup`);
      goOn();
      if (red) {
        // A check runs it itself then, and says so.
        ctx.err(`the setup of ${oneLine(component)} is red on ${oneLine(config.mainBranch)} in the VM: log ${log}`);
        continue;
      }
      // Files git does not ignore are gone when the next code comes in: a check runs that setup again and says so.
      const { stray } = setup === null ? { stray: [] } : await changedInVm(ctx, name);
      if (setup !== null && !stray.length) setups[component] = keys[component];
      for (const build of buildsOf(c)) {
        await warm(build, `${component} build`);
        goOn();
      }
    }
    return await save(ctx, repo, name, vm, { kind: "base", system, locks, main, ...(wish.own ? { own: wish.job } : {}), setups }, false, tools, signal !== undefined);
  } finally {
    await endVm(ctx, name);
    await room.release();
    await code.dispose();
  }
}

/** The tools a new base starts from. @param {Ctx} ctx @param {string} repo @param {VmSettings} vm @param {boolean} renews old ones do not count @returns {Promise<Held|null>} */
const heldTools = (ctx, repo, vm, renews) => inState(ctx, repo, (state) => {
  const item = toolsOf(state.items, vm);
  return item && !(renews && isAged(item)) ? hold(ctx, repo, item) : null;
});
/** @param {Item[]} items @param {VmSettings} vm */
const toolsOf = (items, vm) => items.findLast((i) => i.kind === "tools" && i.ready && !i.old && i.format === FORMAT && i.system === toolsKey(vm));
/** @param {Item|undefined} tools */
const isAged = (tools) => tools !== undefined && Date.now() - (tools.made ?? 0) > TOOLS_AGE_MS;

/** Keeps the tools for the next base. They only save time, so nothing goes to make room for them, and without room the base is made all the same.
 *  @param {Ctx} ctx @param {string} repo @param {string} vmName @param {VmSettings} vm @returns {Promise<Layer|null>} */
async function keepTools(ctx, repo, vmName, vm) {
  try {
    const held = await save(ctx, repo, vmName, vm, { kind: "tools", system: toolsKey(vm), setups: {} }, false, null, true);
    await held.release();
    return held.layer;
  } catch (e) {
    if (!(e instanceof FactoryError)) throw e;
    ctx.err(`the tools of the VMs were not kept, the next base installs them again: ${e.message}`);
    return null;
  }
}

/** Removes the layers of a job, or of one of its tasks: it is done. One that is in use goes after that. @param {Ctx} ctx @param {string} repo @param {{job: string, task?: string}} of */
export async function dropLayers(ctx, repo, { job, task }) {
  if (!(await readJson(layersOf(ctx, repo).file, null).catch(() => null))) return;
  await inState(ctx, repo, (state) => { for (const i of state.items) if (i.kind === "base" ? i.own === job : i.job === job && (task === undefined || i.task === task)) i.old = true; });
  await collect(ctx, repo);
}

/**
 * Clears what killed commands left: VMs, folders with code, half layers, holds, layers in no list. A machine without VMs has nothing to clear.
 * @param {Ctx} ctx @param {string} repo
 */
export async function sweepLayers(ctx, repo) {
  if (!(await readdir(vmHome(ctx)).catch(() => [])).length) return;
  await sweepVms(ctx);
  await sweepCode(ctx);
  const { id } = layersOf(ctx, repo);
  const before = new Set((await allLayers(ctx, repo)).filter((i) => i.ready).map((i) => i.name));
  // The snapshots first: one that comes meanwhile is in the list before it is there.
  const all = await listLayers(ctx), there = (all ?? []).filter((name) => name.startsWith(`${VM_PREFIX}${id}-l`));
  const known = await inState(ctx, repo, (state) => {
    if (state.building && !isUsing(state.building)) state.building = null;
    // Removed by hand, or its disk is gone: no VM can start from it, and every check would try.
    if (all) state.items = state.items.filter((i) => !before.has(i.name) || there.includes(i.name) || i.users.some(isUsing));
    return new Set(state.items.map((i) => i.name));
  });
  // One that fails now may go in the next round: again as long as one goes.
  for (let left = there.filter((name) => !known.has(name)), last = Infinity; left.length && left.length < last;) {
    const gone = await removeLayers(ctx, left);
    last = left.length;
    left = left.filter((name) => !gone.includes(name));
  }
  await collect(ctx, repo);
  // A project nobody works on, or that is gone, has nobody else to clear up after it.
  for (const other of await otherRepos(ctx, repo)) {
    const isThere = await exists(other.repo);
    if (other.items.some((i) => !i.users.length && (!isThere || isOver(i, other.items)))) await collect(ctx, other.repo, () => !isThere).catch(() => {});
  }
}

/** What the layers take of this machine's disk, in GB: `own` of this repo, `all` of every one. @param {Ctx} ctx @param {string} repo */
export async function layersGb(ctx, repo) {
  // Nobody noted the own part of an older one: then it is what it takes beyond its base.
  const inFull = await copiesInFull(ctx) !== null, partOf = (/** @type {Item} */ i, /** @type {Item[]} */ items) => inFull ? i.diskKb ?? 0 : i.ownKb ?? Math.max(0, (i.diskKb ?? 0) - (i.base === i.name ? 0 : items.find((b) => b.name === i.base)?.diskKb ?? 0));
  const gb = (/** @type {Item[]} */ items) => items.reduce((n, i) => n + partOf(i, items), 0) / 2 ** 20;
  const own = gb(await allLayers(ctx, repo)), others = (await otherRepos(ctx, repo)).map((o) => gb(o.items));
  return { own: Math.round(own), all: Math.round(others.reduce((n, v) => n + v, own)) };
}

/** All layers of a repo as they are now, for factory vm and factory doctor. @param {Pick<Ctx, "home">} ctx @param {string} repo */
export const allLayers = async (ctx, repo) => { const { file, repo: path } = layersOf(ctx, repo); return (await readState(file, path)).items; };

/** Removes every layer nobody uses. @param {Ctx} ctx @param {string} repo */
export const clearLayers = (ctx, repo) => collect(ctx, repo, () => true);
