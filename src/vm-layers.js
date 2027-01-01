// The layers checks start their VMs from: snapshots of a VM's disk. `base` has the project's tools, main's code, every component's setup and a warm
// build; a job's and a task's have the build of their own code on top. One file per repo (layers.json) says what is there and who
// uses it; a layer goes when it is old and nobody does. The file is changed under its lock, a base is built outside of it: `building` says by whom.
import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mainConfigAt } from "./check-changes.js";
import { buildsOf } from "./config.js";
import { FactoryError } from "./errors.js";
import { exists, isObject, oneLine, readJson, writeJsonAtomic } from "./files.js";
import { withLock } from "./lock.js";
import { isGone, ownId } from "./process-id.js";
import { mainSha } from "./repo.js";
import { leastWhileRunning } from "./vm-limits.js";
import { VM_PREFIX, copiesInFull, createVm, endVm, freeForVms, layerKb, listLayers, newVmName, removeLayer, runInVm, saveLayer, sweepVms, vmHome } from "./vm.js";
import { changedInVm, bringIn, snapshotCode, sweepCode } from "./vm-code.js";
import { diskOf, fullText, installTools, setupKeys, vmRun } from "./vm-guest.js";
import { GaveWay, takeRoom, vmOfMachine } from "./vm-pool.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./config.js").VmSettings} VmSettings */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */
/**
 * `base`: the base it goes back to (its own name for a base); `system`: names the image and `vm.setup`; `locks`: only of a base, names main's lockfiles;
 * `main`: the commit of main a base has; `own`: the job it is for, nobody else starts from it; `setups`: a key per component whose setup it has (setupKeys); `usedKb`: how full its disk is;
 * `diskKb`: what it takes of this machine's disk with those it stands on, null: nobody can say; `ownKb`: of that what is not its parent's; `parent`: the layer its VM came from; `tree`: the code it was built for; `made`: when, epoch ms.
 * @typedef {{name: string, kind: "base"|"job"|"task", base: string, system: string, locks?: string, main?: string, job?: string, task?: string|null, tree?: string,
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

/** @param {{id: any, at: number}} user */
const isUsing = ({ id, at }) => !(isGone(id) ?? Date.now() - at > UNKNOWN_MS);

/** @param {string} file @param {string} repo @returns {Promise<State>} a broken file is an empty one: its layers go with the next sweep */
async function readState(file, repo) {
  const raw = await readJson(file, null).catch(() => null);
  const items = (Array.isArray(raw?.items) ? raw.items : []).filter((/** @type {any} */ i) => isObject(i) && typeof i.name === "string" && i.name.startsWith(VM_PREFIX) && isObject(i.setups));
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

/** What a layer shared with those made from it stays on the disk when it goes: the first of them counts it from now on. @param {Item[]} items @param {string} name */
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
    for (const name of gone) passOn(state.items, name);
    state.items = state.items.filter((i) => !gone.includes(i.name) || i.users.length);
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
 * @param {Ctx} ctx @param {string} repo @param {string} vmName @param {VmSettings} vm @param {Omit<Layer, "name"|"usedKb"|"base"> & {base?: string}} about @param {boolean} [passing] @param {Layer|null} [parent] the layer its VM came from @returns {Promise<Held>}
 */
async function save(ctx, repo, vmName, vm, about, passing = false, parent = null) {
  const name = `${VM_PREFIX}${layersOf(ctx, repo).id}-l${randomBytes(5).toString("hex")}`;
  const { usedKb, isFull } = await diskOf(ctx, vmName);
  // No VM would start from it.
  if (isFull) throw new FactoryError(fullText(vm), 3);
  await assertDisk(ctx, repo, { copyKb: usedKb, isStart: false });
  const held = await inState(ctx, repo, (state) => {
    /** @type {Item} */
    const item = { ...about, ...(parent ? { parent: parent.name } : {}), format: FORMAT, name, base: about.base ?? name, usedKb, made: Date.now(), ready: false, usedAt: Date.now(), users: [] };
    state.items.push(item);
    return hold(ctx, repo, item);
  });
  try { await saveLayer(ctx, vmName, name); }
  catch (e) {
    await held.release();
    throw e;
  }
  const diskKb = held.layer.diskKb = await layerKb(ctx, name);
  // So each part is some layer's own; passOn keeps that when the parent goes.
  const ownKb = diskKb === null ? null : Math.max(0, diskKb - (parent?.diskKb ?? 0));
  await inState(ctx, repo, (state) => {
    for (const i of state.items) {
      if (i.name === name) Object.assign(i, { ready: true, diskKb, ownKb }, passing ? { old: true } : {});
      else if (!passing && about.kind !== "base" && i.kind === about.kind && i.job === about.job && (i.task ?? null) === (about.task ?? null)) i.old = true;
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
 * Stops before a disk is full: first the layers nobody uses go, this repo's of other settings, its others, then those of other repos, their bases last.
 * @param {Ctx} ctx @param {string} repo @param {{copyKb: number, isStart?: boolean, system?: string}} next `copyKb`: the disk that is copied next, which takes room only where
 *   a copy is written in full; `isStart`: false for a check that runs, which may go down to where withSpace ends one; `system`: this project's now
 */
async function assertDisk(ctx, repo, { copyKb, isStart = true, system }) {
  const { minFreeDiskGb } = await vmOfMachine(ctx), stays = isStart ? minFreeDiskGb : leastWhileRunning(minFreeDiskGb);
  const copy = copyKb && await copiesInFull(ctx) ? Math.ceil(copyKb / 2 ** 20) : 0, least = stays + copy, free = async () => await freeForVms(ctx) ?? least;
  if (await free() >= least) return;
  const isBuild = (/** @type {Item} */ i) => i.kind !== "base", others = await otherRepos(ctx, repo);
  if (system) await collect(ctx, repo, (i) => i.system !== system);
  if (await free() >= least) return;
  await collect(ctx, repo, isBuild);
  for (const which of [isBuild, () => true]) for (const other of others) {
    if (await free() >= least) return;
    // Their list may be locked: that is no reason to stop here.
    await collect(ctx, other.repo, which).catch(() => {});
  }
  const left = await free();
  if (left < least) throw new FactoryError(`only ${Math.floor(left)} GB are free on the disk, and checks in VMs need ${least}${copy ? ` (${stays} that stay free, ${copy} for a copy of the VM's disk)` : ""} (factory settings --vm-free-disk): make room (factory cleanup, or factory vm clean), then run the command again`, 3);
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
  const { repo, vm, job, task, full } = wish, system = systemKey(vm);
  await assertDisk(ctx, repo, { system, copyKb: Math.max(0, ...(await allLayers(ctx, repo)).filter((i) => i.ready && !i.old && i.system === system && (i.kind === "base" || i.job === job)).map((i) => i.diskKb ?? 0)) });
  if (!full) await measure(ctx, repo, system);
  const own = full ? null : await inState(ctx, repo, ({ items }) => {
    const usable = items.filter((i) => i.ready && !i.old && i.system === system && i.job === job);
    const item = usable.find((i) => i.kind === "task" && i.task === task) ?? usable.find((i) => i.kind === "job");
    const base = items.find((i) => i.name === item?.base);
    return item && !(base?.diskKb && item.diskKb && item.diskKb > 2 * base.diskKb) ? hold(ctx, repo, item) : null;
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
      const item = state.items.findLast((i) => i.kind === "base" && i.ready && !i.old && i.system === system && i.locks === locks && i.own === own && (!own || i.main === main) && (!fresh || i.main === main));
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
    return await buildBase(ctx, wish, { system, locks, main, room });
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

/** @param {Ctx} ctx @param {Omit<Wish, "full">} wish @param {{system: string, locks: string, main: string, room: import("./vm-pool.js").Given|null}} about `room`: when it has some already @returns {Promise<Held>} */
async function buildBase(ctx, wish, { system, locks, main, room: given }) {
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
    await createVm(ctx, { name, room: room.token, from: { image: vm.image, diskGb: vm.diskGb }, cores: room.cores, memoryGb: room.memoryGb, minutes,
      network: vm.network === "off" ? "public" : vm.network, src: code.src, objects: code.objects });
    await installTools(ctx, name, vm, log);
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
    return await save(ctx, repo, name, vm, { kind: "base", system, locks, main, ...(wish.own ? { own: wish.job } : {}), setups });
  } finally {
    await endVm(ctx, name);
    await room.release();
    await code.dispose();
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
  // The snapshots first: one that comes meanwhile is in the list before it is there.
  const there = (await listLayers(ctx) ?? []).filter((name) => name.startsWith(`${VM_PREFIX}${id}-l`));
  const known = await inState(ctx, repo, (state) => {
    if (state.building && !isUsing(state.building)) state.building = null;
    return new Set(state.items.map((i) => i.name));
  });
  // One that fails now may go in the next round: again as long as one goes.
  for (let left = there.filter((name) => !known.has(name)), before = Infinity; left.length && left.length < before;) {
    const gone = await removeLayers(ctx, left);
    before = left.length;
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
  const inFull = await copiesInFull(ctx) !== null, partOf = (/** @type {Item} */ i, /** @type {Item[]} */ items) => inFull ? i.diskKb ?? 0 : i.ownKb ?? Math.max(0, (i.diskKb ?? 0) - (i.kind === "base" ? 0 : items.find((b) => b.name === i.base)?.diskKb ?? 0));
  const gb = (/** @type {Item[]} */ items) => items.reduce((n, i) => n + partOf(i, items), 0) / 2 ** 20;
  const own = gb(await allLayers(ctx, repo)), others = (await otherRepos(ctx, repo)).map((o) => gb(o.items));
  return { own: Math.round(own), all: Math.round(others.reduce((n, v) => n + v, own)) };
}

/** All layers of a repo as they are now, for factory vm and factory doctor. @param {Pick<Ctx, "home">} ctx @param {string} repo */
export const allLayers = async (ctx, repo) => { const { file, repo: path } = layersOf(ctx, repo); return (await readState(file, path)).items; };

/** Removes every layer nobody uses. @param {Ctx} ctx @param {string} repo */
export const clearLayers = (ctx, repo) => collect(ctx, repo, () => true);
