// What VMs may take of this machine's disk. Where a file system copies a disk in full, each VM from a layer and each saved layer takes the whole size again: such a
// copy begins only when it has room, and those that begin meanwhile see each other.
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { FactoryError } from "./errors.js";
import { oneLine, readJson, writeJsonAtomic } from "./files.js";
import { withLock } from "./lock.js";
import { isGone, ownId } from "./process-id.js";
import { runningVms, vmHome } from "./vm.js";
import { GaveWay, vmOfMachine } from "./vm-pool.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** In GB: `stays` is to be free afterwards, `copies` is what gets written next. @typedef {{stays: number, copies: number}} Needs */
/** `ofVms`: the disk the VMs are on is short, so removing layers helps; `need`: what has to be free there. @typedef {{ofVms: boolean, left: number, need: number, where: string}} Short */

/** With less free disk than half of what is to stay free (minFreeDiskGb), and never under this, what runs in a VM ends: else everything on the
 *  machine stands still. Several builds write some GB between two looks. */
const STOP_GB = 5;
/** @param {number} minFreeDiskGb @returns {number} in GB */
export const leastWhileRunning = (minFreeDiskGb) => Math.max(STOP_GB, minFreeDiskGb / 2);

/** What a build writes in its VM before its state is saved, in GB: nobody knows it before, so a share of the disk. @param {number} copyGb */
const growsBy = (copyGb) => Math.ceil(copyGb / 8);

/** What has to be free before a check starts: what the human wants, and room for its first VM; and for the state it saves beside that VM, or its build was for nothing.
 *  @param {number} minFreeDiskGb @param {number} copyGb the disk it copies, 0 where that costs nothing @returns {Needs} */
export function startNeeds(minFreeDiskGb, copyGb) {
  const first = { stays: minFreeDiskGb, copies: copyGb }, both = { stays: leastWhileRunning(minFreeDiskGb), copies: 2 * copyGb + growsBy(copyGb) };
  return both.stays + both.copies > first.stays + first.copies ? both : first;
}

/** Where msb keeps its disks; the home folder as long as it has none. It may be a disk of its own. @param {Ctx} ctx */
async function disksOf(ctx) {
  const path = join(ctx.home, ".microsandbox");
  return await stat(path).then(() => true, () => false) ? path : ctx.home;
}

/** @param {Ctx} ctx @returns {Promise<{home: number|null, vms: number|null}>} in GB; null: nobody can say */
async function freeOf(ctx) {
  const [home, vms] = await Promise.all([ctx.home, await disksOf(ctx)].map((path) => ctx.freeDiskGb(path)));
  return { home, vms };
}

/** What is free for what runs in VMs, in GB: of the disk theirs are on and of the home folder's, the fuller one. @param {Ctx} ctx @returns {Promise<number|null>} null: nobody can say */
export async function freeForVms(ctx) {
  const free = Object.values(await freeOf(ctx)).filter((gb) => gb !== null);
  return free.length ? Math.min(...free) : null;
}

/** Is there too little? The copies go to the disk of the VMs; the home folder's only has to stay free. @param {Ctx} ctx @param {Needs} needs @returns {Promise<Short|null>} */
export async function shortOf(ctx, { stays, copies }) {
  const { home, vms } = await freeOf(ctx), need = stays + copies;
  if (vms !== null && vms < need) return { ofVms: true, left: vms, need, where: home === vms ? "the disk" : "the disk of ~/.microsandbox" };
  return home !== null && home < stays ? { ofVms: false, left: home, need: stays, where: "the disk of your home folder" } : null;
}

/** @param {Short} short @param {Needs} needs */
export const noRoom = ({ ofVms, left, need, where }, { stays, copies }) => new FactoryError(`only ${Math.floor(left)} GB are free on ${where}, and checks in VMs need ${need}${
  ofVms && copies ? ` (${stays} that stay free, ${copies} for copies of the VM's disk and what is written there)` : ""} (factory settings --vm-free-disk): make room (factory cleanup${ofVms ? ", or factory vm clean" : ""}), then run the command again`, 3);

/** A copy of a disk costs nothing on these. */
const COW = ["btrfs", "xfs", "apfs", "zfs", "bcachefs"];
/** The file system that writes every copy of a VM's disk in full, so each VM and each layer takes all its space; null: copies cost nothing, or nobody can say.
 *  @param {Ctx} ctx @returns {Promise<string|null>} */
export async function copiesInFull(ctx) {
  const { code, stdout } = await ctx.run("stat", ["-f", "-c", "%T", await disksOf(ctx)]), name = oneLine(stdout.trim());
  return code === 0 && name && !COW.includes(name) ? name : null;
}

/** @param {number|null|undefined} kb @returns {number} whole GB */
export const gbOf = (kb) => Math.ceil((kb ?? 0) / 2 ** 20);

const LOOK_AGAIN_MS = 3000;
/** So long a VM waits for others to end and give their disk back. */
const WAITS_MS = 60 * 60_000;
/** One copy that is being written or waits for room; `isPatient`: of the runner, which lets every other one go first.
 *  @typedef {import("./process-id.js").ProcessId & {name: string, gb: number, at: number, isWriting: boolean, isPatient?: boolean}} Copy */

/** Those of other commands and steps that are still at it. @param {string} dir @param {string} name @returns {Promise<Copy[]>} */
async function otherCopies(dir, name) {
  const all = [];
  for (const file of await readdir(dir)) {
    const c = file === `${name}.json` || !file.endsWith(".json") ? null : await readJson(join(dir, file), null).catch(() => null);
    if (typeof c?.gb !== "number") continue;
    // Who works in a sandbox cannot be judged from here: then its age says it.
    if (isGone(c) ?? Date.now() - c.at > 2 * WAITS_MS) await rm(join(dir, file), { force: true });
    else all.push(c);
  }
  return all;
}

/** The copies that wait for room now. @param {Ctx} ctx @returns {Promise<Copy[]>} */
export const waitingCopies = async (ctx) => (await otherCopies(join(vmHome(ctx), "copies"), "").catch(() => [])).filter((c) => !c.isWriting);

/**
 * Writes a copy of a VM's disk once it has room; where copies cost nothing, at once. What others write just now counts as taken. Without room it waits, first come
 * first served, as long as VMs run that give theirs back; when none does, it is an error (exit 3), no red step. Beside other VMs it leaves all the human wants free: they still
 * write, and are ended when too little is left.
 * @template T @param {Ctx} ctx @param {{name: string, gb: () => Promise<number>, holdsVm?: boolean, signal?: AbortSignal}} copy `holdsVm`: the command keeps a VM meanwhile, so it waits for no other's end; `signal`: of the runner, ends the waiting (GaveWay)
 * @param {() => Promise<T>} write @returns {Promise<T>}
 */
export async function whileCopying(ctx, { name, gb, holdsVm = false, signal }, write) {
  const size = await copiesInFull(ctx) ? await gb() : 0;
  if (!size) return write();
  const dir = join(vmHome(ctx), "copies"), file = join(dir, `${name}.json`), { minFreeDiskGb } = await vmOfMachine(ctx);
  /** @type {Copy} */
  const own = { ...ownId(), name, gb: size, at: Date.now(), isWriting: false, ...(signal ? { isPatient: true } : {}) };
  const isBefore = (/** @type {Copy} */ c) => !c.isPatient !== !own.isPatient ? !c.isPatient : c.at < own.at || (c.at === own.at && c.name < name);
  await mkdir(dir, { recursive: true });
  try {
    await writeJsonAtomic(file, own);
    for (let waited = 0; ; waited += LOOK_AGAIN_MS) {
      if (signal?.aborted) throw new GaveWay();
      const isLast = waited >= WAITS_MS;
      // One looks and begins at a time: two would both take the same room.
      const begins = await withLock(join(dir, "look.lock"), async () => {
        const others = await otherCopies(dir, name), writing = others.filter((c) => c.isWriting), running = holdsVm ? [] : await runningVms(ctx);
        const isNext = holdsVm || isLast || !others.some((c) => !c.isWriting && isBefore(c));
        const stays = running.length || (writing.length && !holdsVm) ? minFreeDiskGb : leastWhileRunning(minFreeDiskGb);
        const needs = { stays, copies: size + writing.reduce((n, c) => n + c.gb, 0) }, short = await shortOf(ctx, needs);
        if (short && (isLast || !(writing.length || running.length || !isNext))) throw noRoom(short, needs);
        if (isNext && !short) await writeJsonAtomic(file, { ...own, isWriting: true });
        return isNext && !short;
      }, "the list of copies stayed locked for 10 s: run the command again");
      if (begins) break;
      if (!waited) ctx.err(`a VM needs ${size} GB of disk for its copy: waiting until there is room`);
      await ctx.sleep(LOOK_AGAIN_MS);
    }
    return await write();
  } finally { await rm(file, { force: true }); }
}
