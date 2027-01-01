// The manager of the VMs: which share of this machine they get, and who starts one when. One file (pool.json) under one lock has who holds room and
// who waits; every waiter looks itself, there is no daemon. The first in line is never overtaken, so a large VM gets its turn. What a
// killed command held is free again at the next look.
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { SIZE_KEYS } from "./config.js";
import { FactoryError } from "./errors.js";
import { isObject, oneLine, readJson, writeJsonAtomic } from "./files.js";
import { FILL_WAITS_MS } from "./slots.js";
import { withLock } from "./lock.js";
import { isGone, ownId } from "./process-id.js";
import { SETTINGS_SHOWN, readUserSettings } from "./user-settings.js";
import { hasVm, sweepVms, vmHome } from "./vm.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./config.js").Size} Size */
/** @typedef {import("./slots.js").Work} Work */
/** @typedef {{cores: number, memoryGb: number}} Room */
/** `rank`: 1 merging, 2 normal, 3 a fill job, 4 the runner; `since`: the start of its check, epoch ms.
 *  @typedef {{project: string|null, job: string, task: string|null, rank: number, since: number, work?: Work|null}} Owner */
/** `until`: when its VM is gone at the latest; `left`: its command is done, but not its VM. @typedef {Owner & Room & {left?: true, token: string, id: any, size: Size, quick?: boolean, began: number, until: number}} Holder */
/** `queued`: when this wait began; `seen`: its last look; `least`: the smallest room it takes, when that is less; `hasPlace`: the share is
 *  large enough to keep a place for single tests. @typedef {Owner & Room & {token: string, id: any, size: Size, quick: boolean, least?: Room, hasPlace?: boolean, queued: number, seen: number}} Waiter */
/** @typedef {{holders: Holder[], waiters: Waiter[]}} Pool */
/** Room that was given. `token`: names it, for the VM in it (NewVm); `size`: the real one; `nextRun`: another run begins in it now; `release`: a VM that is still there keeps
 *  it. @typedef {Room & {token: string, size: Size, waitedMs: number, nextRun: () => Promise<void>, release: () => Promise<void>}} Given */

/** @type {Record<Size, Room>} */
export const SIZES = { small: { cores: 2, memoryGb: 4 }, medium: { cores: 4, memoryGb: 8 }, large: { cores: 8, memoryGb: 12 } };
/** What stays for `factory test`: an agent that tries one test does not wait behind whole checks. Beyond it such a test waits as everybody does. */
const QUICK = SIZES.small;
/** A smaller share is too small to keep something back: there `factory test` comes right after merging jobs. */
const KEEPS_FROM = { cores: 8, memoryGb: 16 };
/** The rank of the runner (src/runner.js): last in line, and it gives back what it has when others wait. */
export const RUNNER_RANK = 4;
const POLL_MS = 2000;
/** A waiter nobody can judge (in a sandbox) that has not looked for so long is gone. */
const UNSEEN_MS = 2 * 60_000;
/** Does it wait for room nobody else wants: the runner, and a fill job until it has waited too long? @param {Pick<Waiter, "rank"|"queued">} waiter */
export const isPatient = ({ rank, queued }) => rank === RUNNER_RANK || (rank === 3 && Date.now() - queued <= FILL_WAITS_MS);

/** Free disk below which no check starts, when the settings say nothing. */
const MIN_FREE_DISK_GB = 20;
/** A VM takes its memory only as it uses it: so long what it was given counts as not taken yet. */
const SETTLES_MS = 2 * 60_000;

/** What the VMs get of this machine when nobody has said anything: two thirds of its cores and half of its memory. @param {Pick<Ctx, "machine">} ctx */
export function defaultsOf(ctx) {
  const { cores, memoryGb } = ctx.machine();
  return { cores: Math.max(1, Math.floor(cores * 2 / 3)), memoryGb: Math.max(1, Math.floor(memoryGb / 2)), minFreeDiskGb: MIN_FREE_DISK_GB };
}

/** Below this free disk a run in a VM is soon ended (src/vm-limits.js). */
const LEAST_FREE_DISK_GB = 10;
/** What the human can set, from and to: at least a small VM, at most the machine. @param {Pick<Ctx, "machine">} ctx
 *  @returns {Record<"cores"|"memoryGb"|"minFreeDiskGb", [number, number]>} */
export function boundsOf(ctx) {
  const { cores, memoryGb } = ctx.machine();
  return { cores: [SIZES.small.cores, cores], memoryGb: [SIZES.small.memoryGb, Math.floor(memoryGb)], minFreeDiskGb: [LEAST_FREE_DISK_GB, Infinity] };
}

/** The settings of this machine for its VMs, `vm` of settings.json, with the defaults; never more than there is. @param {Ctx} ctx @returns {Promise<Room & {minFreeDiskGb: number}>} */
export async function vmOfMachine(ctx) {
  const there = ctx.machine(), plain = defaultsOf(ctx), own = (await readUserSettings(ctx)).vm ?? {};
  if (!isObject(own)) throw new FactoryError(`${SETTINGS_SHOWN}: vm must be an object`, 1);
  for (const [key, v] of Object.entries(own)) {
    if (!Object.hasOwn(plain, key)) throw new FactoryError(`${SETTINGS_SHOWN}: vm has no "${oneLine(key)}" (use ${Object.keys(plain).join(", ")})`, 1);
    if (!(Number.isInteger(v) && Number(v) >= 1)) throw new FactoryError(`${SETTINGS_SHOWN}: vm.${key} must be a whole number from 1 on`, 1);
  }
  const all = { ...plain, .../** @type {Partial<typeof plain>} */ (own) };
  return { ...all, cores: Math.min(all.cores, there.cores), memoryGb: Math.min(all.memoryGb, Math.max(1, Math.floor(there.memoryGb))) };
}

/** What all VMs together may use of this machine. @param {Ctx} ctx @returns {Promise<Room>} */
export const machineShare = async (ctx) => { const { cores, memoryGb } = await vmOfMachine(ctx); return { cores, memoryGb }; };

/** Without what is kept for `factory test`. @param {Room} share @returns {Room} */
export const forChecks = (share) => share.cores >= KEEPS_FROM.cores && share.memoryGb >= KEEPS_FROM.memoryGb
  ? { cores: share.cores - QUICK.cores, memoryGb: share.memoryGb - QUICK.memoryGb } : share;

/** The room of a size on this machine: never more than a check can ever get. @param {Size} size @param {Room} share @returns {Room & {size: Size}} */
export function roomFor(size, share) {
  const most = forChecks(share), wants = SIZES[size];
  return { size, cores: Math.min(wants.cores, most.cores), memoryGb: Math.min(wants.memoryGb, most.memoryGb) };
}

/** `build`: the VM a check builds in, one size for the whole project. @param {import("./config.js").ProjectConfig} config @param {{component: string|null, kind: string}} step @returns {Size} */
export function sizeOf(config, { component, kind }) {
  if (kind === "build") return config.vm?.buildSize ?? "large";
  const own = component !== null && Object.hasOwn(config.components, component) ? config.components[component].size : {};
  return (kind === "test" || kind === "e2e" ? own[kind] : undefined) ?? "medium";
}

/** The runner has ended what it was at, because a check waits for the room. */
export class GaveWay extends Error {
  constructor() { super("it gave its room to a check that waits"); }
}

/** The budget of a task's check in VMs: its share of the cores checks can have. @param {Ctx} ctx @param {import("./config.js").ProjectConfig} config REPO's @returns {Promise<import("./task-budget.js").VmBudget>} */
export async function vmBudget(ctx, config) {
  const share = await machineShare(ctx), machine = machineKey(ctx.machine()), cores = (/** @type {{component: string|null, kind: string}} */ step) => roomFor(sizeOf(config, step), share).cores;
  return { share: share.cores / config.maxParallel, cores, counts: (step, result) => step.place === "vm" && step.disturbed !== true && step.cores === cores(step) && machineKey(result.machine) === machine };
}

/** Names a machine in a result, "" when it says none. @param {unknown} machine */
export const machineKey = (machine) => { const { cpu, cores } = /** @type {{cpu?: unknown, cores?: unknown}} */ (machine ?? {}); return typeof cpu === "string" ? `${cpu} ${cores}` : ""; };

/** @param {Pick<Ctx, "home">} ctx */
const poolFile = (ctx) => join(vmHome(ctx), "pool.json");

/** What the file says; a broken file is an empty pool. `dead`: who held room and is gone, but maybe not its VM. @param {Pick<Ctx, "home">} ctx @returns {Promise<Pool & {dead: Holder[]}>} */
async function readPool(ctx) {
  const now = Date.now(), raw = await readJson(poolFile(ctx), null).catch(() => null);
  const entries = (/** @type {unknown} */ list) => (Array.isArray(list) ? list : []).filter((e) => isObject(e) && typeof e.token === "string" && Number.isFinite(e.cores) && Number.isFinite(e.memoryGb));
  // The second half: of an entry whose process nobody can judge.
  const isOver = (/** @type {any} */ e) => e.left === true || (isGone(e.id) ?? !(e.until > now)), holders = entries(raw?.holders);
  return { holders: holders.filter((e) => !isOver(e)), dead: holders.filter(isOver), waiters: entries(raw?.waiters).filter((e) => !(isGone(e.id) ?? !(e.seen > now - UNSEEN_MS))) };
}

/** Changes the pool. Who is gone still holds its room, until its VM is gone too (`swept`: the tokens whose VMs are). @template T
 *  @param {Ctx} ctx @param {(pool: Pool) => T|Promise<T>} change @param {string[]} [swept] @returns {Promise<T>} */
const inPool = (ctx, change, swept = []) => withLock(`${poolFile(ctx)}.lock`, async () => {
  const { dead, ...live } = await readPool(ctx), pool = { ...live, holders: [...live.holders, ...dead.filter((h) => !swept.includes(h.token))] }, result = await change(pool);
  await writeJsonAtomic(poolFile(ctx), pool);
  return result;
}, "the pool of VMs stayed locked for 10 s: run the command again");

/** @param {Room[]} rooms @returns {Room} */
const sum = (rooms) => ({ cores: rooms.reduce((n, r) => n + r.cores, 0), memoryGb: rooms.reduce((n, r) => n + r.memoryGb, 0) });
/** @param {Room} room @param {Room} used @param {Room} limit */
const fits = (room, used, limit) => used.cores + room.cores <= limit.cores && used.memoryGb + room.memoryGb <= limit.memoryGb;

/** Does a single test fit in the place kept for it, beside those that run? Only then it is first in line: else one after the other they would hold up a merging job.
 *  @param {Holder[]} holders @param {Room} room */
const inKept = (holders, room) => fits(room, sum(holders.filter((h) => h.quick)), QUICK);

/** What counts for the checks: a test in the place kept for it takes nothing from them. @param {Holder[]} holders @param {boolean} hasPlace @returns {Room} */
function usedByChecks(holders, hasPlace) {
  const all = sum(holders), tests = sum(holders.filter((h) => h.quick));
  return hasPlace ? { cores: all.cores - Math.min(tests.cores, QUICK.cores), memoryGb: all.memoryGb - Math.min(tests.memoryGb, QUICK.memoryGb) } : all;
}

/** Who comes before whom. All waiters must agree. @param {Pool} pool */
function inOrder({ holders, waiters }) {
  const held = (/** @type {Waiter} */ w) => sum(holders.filter((h) => h.project === w.project)).cores;
  const rank = (/** @type {Waiter} */ w) => w.quick && !w.hasPlace ? Math.min(w.rank, 1.5) : w.quick && inKept(holders, w.least ?? w) ? 0 : w.rank === 3 && !isPatient(w) ? 2 : w.rank;
  // A lead waits for the check of its job, and with it all its tasks.
  const place = (/** @type {Waiter} */ w) => [rank(w), w.task === null ? 0 : 1, held(w), w.since, w.queued];
  return [...waiters].sort((a, b) => {
    const [x, y] = [place(a), place(b)], i = x.findIndex((v, k) => v !== y[k]);
    return i < 0 ? (a.token < b.token ? -1 : 1) : x[i] - y[i];
  });
}

/**
 * Waits until there is room for a VM and takes it. The memory must also be free on the machine now, unless no VM runs: agents and the human's
 * programs may keep it for good.
 * @param {Ctx} ctx @param {{size: Size, owner: Owner, minutes?: number, quick?: boolean, orSmall?: boolean, signal?: AbortSignal, onWait?: (holders: Holder[]) => void}} wish
 *   `minutes`: the longest life of the VM; `quick`: a single test, first in line and with a place of its own; `orSmall`: a small VM now is better
 *   than a larger one later; `signal`: its end ends the wait (GaveWay); `onWait`: told once, when it has to wait
 * @returns {Promise<Given>}
 */
export async function takeRoom(ctx, { size, owner, minutes = 24 * 60, quick = false, orSmall = false, signal, onWait }) {
  let share = await machineShare(ctx);
  const token = randomBytes(8).toString("hex"), queued = Date.now();
  const sizes = orSmall && size !== "small" ? [size, /** @type {const} */ ("small")] : [size];
  const { project, job, task, rank, since, work = null } = owner;
  const me = { token, id: ownId(), project, job, task, rank, since, work };
  await mkdir(vmHome(ctx), { recursive: true });
  let told = false, warned = false;
  try {
    for (;;) {
      if (signal?.aborted) throw new GaveWay();
      // The human may change it while somebody waits; a file that is broken for a moment changes nothing.
      share = await machineShare(ctx).catch(() => share);
      const { dead } = await readPool(ctx), free = await ctx.freeGb();
      // Only a room whose VM is gone is free. At the end of its longest life a VM is gone by itself.
      const left = dead.length ? await sweepVms(ctx).then((s) => s.left, () => null) : [], stays = dead.filter((h) => h.until > Date.now() && (left?.some((vm) => vm.room === h.token) ?? true));
      if (stays.length && !warned) {
        const names = (left ?? []).filter((vm) => stays.some((h) => h.token === vm.room)).map((vm) => vm.name).join(" ");
        ctx.err(`cores and memory of ${stays.length} ended commands stay taken: ${left ? `their VMs could not be removed (by hand: msb rm -f ${names})` : "msb does not say which VMs run (run factory doctor)"}`);
        warned = true;
      }
      const got = await inPool(ctx, (pool) => {
        const at = pool.waiters.find((w) => w.token === token);
        const rooms = sizes.map((s) => roomFor(s, share)), forAll = forChecks(share), hasPlace = forAll !== share, now = { ...rooms[0], least: rooms[rooms.length - 1], hasPlace, seen: Date.now() };
        if (at) Object.assign(at, now);
        else pool.waiters.push({ ...me, ...now, quick, queued });
        if (inOrder(pool)[0].token !== token) return null;
        const used = quick ? sum(pool.holders) : usedByChecks(pool.holders, hasPlace), limit = quick ? share : forAll, untouched = sum(pool.holders.filter((h) => Date.now() - h.began < SETTLES_MS)).memoryGb;
        // Before others that wait, a single test gets only the place that is kept for it.
        const others = quick && pool.waiters.some((w) => !w.quick && !isPatient(w));
        const room = rooms.find((r) => fits(r, used, limit) && (!others || r === rooms[rooms.length - 1]) && (free === null || !pool.holders.length || free - untouched >= r.memoryGb));
        if (!room) return pool.holders;
        pool.waiters = pool.waiters.filter((w) => w.token !== token);
        pool.holders.push({ ...me, ...room, ...(quick ? { quick } : {}), began: Date.now(), until: Date.now() + minutes * 60_000 });
        return room;
      }, dead.filter((h) => !stays.includes(h)).map((h) => h.token));
      if (got && !Array.isArray(got)) return { ...got, token, waitedMs: told ? Date.now() - queued : 0, nextRun: () => inPool(ctx, (pool) => { for (const h of pool.holders) if (h.token === token) h.began = Date.now(); }), release: () => leave(ctx, token) };
      if (!told) onWait?.(got ?? (await readPool(ctx)).holders);
      told = true;
      await ctx.sleep(POLL_MS);
    }
  } catch (e) {
    await leave(ctx, token).catch(() => {});
    throw e;
  }
}

/** Gives back what a token holds, or its place in line; a second time nothing happens. What a VM still has waits for the next sweep. @param {Ctx} ctx @param {string} token */
async function leave(ctx, token) {
  const isTaken = await hasVm(ctx, token);
  await inPool(ctx, (pool) => {
    if (isTaken) for (const h of pool.holders) { if (h.token === token) h.left = true; }
    else pool.holders = pool.holders.filter((h) => h.token !== token);
    pool.waiters = pool.waiters.filter((w) => w.token !== token);
  }, isTaken ? [] : [token]);
}

/** Who holds room and who waits, the next first; `left`: whose command is gone, but maybe not its VM: that room is taken too. It only looks.
 *  @param {Pick<Ctx, "home">} ctx @returns {Promise<{running: Holder[], waiting: Waiter[], left: Holder[]}>} */
export async function poolState(ctx) {
  const pool = await readPool(ctx);
  return { running: pool.holders, waiting: inOrder(pool), left: pool.dead };
}

/** Is it a size? @param {unknown} v @returns {v is Size} */
export const isSize = (v) => SIZE_KEYS.some((s) => s === v);
