// The temp folder of one test step in RAM (/dev/shm): tests that make many small files, git repos above all, take up to three times as long on a
// busy disk. Only for the time of the step, only when the machine has room, and only up to a size: agents' builds in RAM once filled it
// (src/temp-folder.js). Whatever goes wrong here gives the step the folder on disk, never an error.
import { appendFile, lstat, mkdir, mkdtemp } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { oneLine, readPlainText, writeJsonAtomic } from "./files.js";
import { isGone, ownId } from "./process-id.js";
import { foldersIn, remove, removeOwned, sizeOf } from "./remove.js";
import { makeOwn, tempEnv } from "./temp-folder.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {NonNullable<Awaited<ReturnType<Ctx["ramDir"]>>>} Ram */
/** What a step did with the RAM: `tempGb`: what its runs left there (none: it had the disk from the start); `ramFull`: it was too much, so one of
 *  its runs was red or ended; `movedToDisk`: the runs after that one had the disk. @typedef {{tempGb?: number, ramFull?: true, movedToDisk?: true}} RamUse */
/**
 * @typedef {object} StepTemp
 * @property {() => {env: {TMPDIR: string}, endWhen?: Promise<void>}} next  what the next run gets (Ctx.sh): `endWhen`: it needs too much
 * @property {() => Promise<void>} empty  between two runs that are to begin alike. Not while a process still works in the folder
 * @property {() => Promise<{why: string, full: boolean}|null>} toDisk  after a red run: when it needed too much RAM (`full`: it may be red because
 *   of that) or left much there, the next one gets the disk; null: it stays in RAM
 * @property {(red: boolean) => Promise<RamUse>} end  removes the folder in RAM. Call it whatever happened. `red`: the last run was
 */

/** So much must be free in /dev/shm: a step that uses more is ended. */
const ROOM_GB = 4;
/** A step that left more works on disk the next time. */
const MUCH_GB = 1;
/** With less room than this, a red run may be red because of it. */
const FULL_GB = 0.2;
/** So much memory must stay free beside ROOM_GB. With less, a step that uses more than MUCH_GB is ended. */
const LOW_MEMORY_GB = 2;
const LOOK_MS = 2000;
/** So many of its newest runs say how much a step needs (src/step-times.js). */
export const LAST_RUNS = 20;

/** For a step that is red, but not on disk. */
export const RAM_FULL = "it needed too much RAM for its temp files: run it again, it works on disk then";

/** Did this run need more RAM than a step may? What a file says, so anything. @param {Record<string, unknown>} run */
export const neededMuch = ({ tempGb, ramFull }) => ramFull === true || (typeof tempGb === "number" && tempGb > MUCH_GB);

/** Rounded down: "only 4.0 GB" would look like enough. @param {number} gb */
const gbText = (gb) => `${(Math.floor(gb * 10) / 10).toFixed(1)} GB`;

/** What this user may still write there. With quotas systemd gives a user 80 % of /dev/shm, and the free room does not show it. @param {Ram} ram */
export const roomOf = ({ options, sizeGb, freeGb }) => Math.max(0, options.includes("usrquota") ? freeGb - 0.2 * sizeGb : freeGb);

/**
 * Why a step works on disk; null: it can use the RAM.
 * @param {{on: boolean, much: boolean, ram: Ram|null, freeGb: number|null}} machine
 *   `on`: tempInRam; `much`: the step needed much in one of its last runs; `freeGb`: memory
 */
export function whyDisk({ on, much, ram, freeGb }) {
  if (!on) return "tempInRam is false in factory/project.json";
  if (much) return `one of its last ${LAST_RUNS} runs needed more than ${MUCH_GB} GB`;
  if (!ram) return "no /dev/shm";
  if (ram.type !== "tmpfs") return "/dev/shm is no RAM";
  if (ram.options.includes("noexec")) return "/dev/shm runs no programs";
  if (ram.options.includes("ro")) return "/dev/shm is read-only";
  if (roomOf(ram) < ROOM_GB) return `only ${gbText(roomOf(ram))} free in /dev/shm`;
  if (freeGb === null) return "nobody knows how much memory is free";
  return freeGb < ROOM_GB + LOW_MEMORY_GB ? `only ${gbText(freeGb)} of memory free, ${ROOM_GB + LOW_MEMORY_GB} GB needed` : null;
}

/** This user's folder in RAM. @param {string} path that of /dev/shm */
export const ramRoot = (path) => join(path, `factory-${process.getuid?.() ?? "user"}`);

/** Whose a folder in RAM is; null: it does not say. @param {string} folder @returns {Promise<{process: import("./process-id.js").ProcessId}|null>} */
export async function readRamOwner(folder) {
  try {
    const { process: id } = JSON.parse((await readPlainText(join(folder, "owner.json"))) ?? "null") ?? {};
    return id && typeof id === "object" ? { process: id } : null;
  } catch { return null; }
}

/** The process that still works in a folder: one that left its step's group, such as the daemon of a build tool. @param {Ctx} ctx @param {string} folder */
const userOf = async (ctx, folder) => (await ctx.factoryProcesses()).find((p) => p.temp?.startsWith(folder + sep))?.pid;

/**
 * Deletes the folders in RAM whose check is dead: it was killed, else it had removed them itself. Those of all repos.
 * @param {Ctx} ctx @param {{dryRun?: boolean, quick?: boolean}} [opts] `quick`: as for `remove`
 * @returns {Promise<{cleaned: {path: string, kb: number}[], kept: {path: string, why: string, failed?: string}[]}>} `failed`: it should have gone
 */
export async function sweepRam(ctx, { dryRun = false, quick = false } = {}) {
  /** @type {Awaited<ReturnType<typeof sweepRam>>} */
  const result = { cleaned: [], kept: [] };
  const ram = await ctx.ramDir();
  if (!ram) return result;
  const root = ramRoot(ram.path);
  const st = await lstat(root).catch(() => null);
  if (!st?.isDirectory() || st.uid !== (process.getuid?.() ?? st.uid)) return result;
  for (const path of (await foldersIn(root)).sort()) {
    const owner = await readRamOwner(path);
    if (!owner) { result.kept.push({ path, why: "its owner.json does not say whose it is: delete the folder yourself when no check runs" }); continue; }
    const gone = isGone(owner.process);
    if (gone === null) result.kept.push({ path, why: "nobody can tell from here whether its check still runs: delete the folder yourself when no check runs" });
    if (gone !== true) continue;
    const pid = await userOf(ctx, path);
    if (pid !== undefined) { result.kept.push({ path, why: `process ${pid} still works in it` }); continue; }
    const kb = await sizeOf(ctx, path), failed = dryRun ? null : await removeOwned(ctx, path, { quick });
    if (failed) result.kept.push({ path, why: "", failed });
    else result.cleaned.push({ path, kb });
  }
  return result;
}

/** Makes the folder. Beside `t`, which the step gets: a test may expect an empty one. @param {Ctx} ctx @param {string} root @param {string} name */
async function makeFolder(ctx, root, name) {
  await makeOwn(root);
  const folder = await mkdtemp(join(root, `${name}-`));
  try {
    await writeJsonAtomic(join(folder, "owner.json"), { process: ownId() });
    await mkdir(join(folder, "t"), { mode: 0o700 });
    return folder;
  } catch (e) {
    await remove(ctx, folder);
    throw e;
  }
}

/**
 * Opens the temp folder of a step that is about to run.
 * @param {Ctx} ctx @param {{disk: string, log: string, on: boolean, much: () => Promise<boolean>}} opts `disk`: the folder of the job or
 *   task (useTemp); `on`, `much`: see whyDisk @returns {Promise<StepTemp>}
 */
export async function stepTemp(ctx, { disk, log, on, much }) {
  // What a killed check left holds the memory this step asks for. Quick: the step has its slot already.
  if (on) await sweepRam(ctx, { quick: true }).catch(() => {});
  const ram = on ? await ctx.ramDir() : null;
  let why = whyDisk({ on, much: ram !== null && await much(), ram, freeGb: ram && await ctx.freeGb() });
  /** @type {string|null} */
  let folder = null;
  if (ram && why === null) {
    const root = ramRoot(ram.path);
    // Short: a socket's path may have 107 characters.
    try { folder = await makeFolder(ctx, root, `${basename(dirname(disk))}-${basename(disk)}`); }
    catch (e) {
      const { code, message } = /** @type {NodeJS.ErrnoException} */ (e);
      why = typeof code === "string" ? `${root} cannot be made (${code})` : oneLine(message);
    }
  }
  const tell = (/** @type {string} */ text) => appendFile(log, `\n# temp: ${text}\n`);
  if (!ram || folder === null) {
    await tell(`disk (${why})`);
    return { next: () => ({ env: tempEnv(disk) }), empty: async () => {}, toDisk: async () => null, end: async () => ({}) };
  }

  const mine = folder, inside = join(mine, "t");
  const keep = ctx.removeAtExit(inside, mine);
  let stop = () => {};
  /** @type {Promise<void>} */
  const tooMuch = new Promise((resolve) => { stop = resolve; });
  // The most room seen: others give theirs back while this step takes some.
  let full = false, tempGb = 0, left = false, room = roomOf(ram);
  const size = async () => await sizeOf(ctx, mine) / 1024 ** 2;
  /** One look at a time: du can take longer than the pause. @type {Promise<void>|null} */
  let looking = null;
  // While the step runs: a test may fill the RAM and delete its files before it ends. Files that are deleted but still open count for nobody:
  // only a full RAM shows them.
  const look = () => looking ??= lookNow().finally(() => { looking = null; });
  const lookNow = async () => {
    const now = await ctx.ramDir(), memory = await ctx.freeGb();
    if (left || !now) return;
    if (roomOf(now) < FULL_GB) full = true;
    room = Math.max(room, roomOf(now));
    const allowed = memory !== null && memory < LOW_MEMORY_GB ? MUCH_GB : ROOM_GB;
    // du reads every file: only when so much went at all.
    if (room - roomOf(now) <= allowed || await size() <= allowed || left) return;
    full = true;
    stop();
  };
  const looks = setInterval(() => { look().catch(() => {}); }, LOOK_MS);
  looks.unref();
  const leave = async () => {
    if (left) return;
    left = true;
    clearInterval(looks);
    try {
      tempGb = Math.round(await size() * 1000) / 1000;
      // One that is just ending gets a moment. After too much RAM nothing may keep it.
      let pid = full ? undefined : await userOf(ctx, mine);
      for (let i = 0; pid !== undefined && i < 4; i++) {
        await ctx.sleep(500);
        pid = await userOf(ctx, mine);
      }
      if (pid !== undefined) return void await tell(`process ${pid} still works in ${mine}: the folder goes after it`).catch(() => {});
      const failed = await removeOwned(ctx, mine);
      if (failed) ctx.err(`${mine} cannot be deleted (${failed}): it holds memory until you delete it or restart the machine`);
    } finally {
      // Last: a signal meanwhile takes what is still there.
      keep();
    }
  };
  try { await tell("RAM"); }
  catch (e) {
    await leave();
    throw e;
  }
  let moved = false;
  return {
    next: () => moved ? { env: tempEnv(disk) } : { env: tempEnv(inside), endWhen: tooMuch },
    empty: async () => {
      // A daemon of the run before may have its socket there.
      if (moved || await userOf(ctx, mine) !== undefined) return;
      await remove(ctx, inside);
      await mkdir(inside, { recursive: true, mode: 0o700 });
    },
    toDisk: async () => {
      if (moved) return null;
      await look();
      // Much, but not too much: with the files of the next run it could be.
      if (!full && await size() <= MUCH_GB) return null;
      moved = true;
      await leave();
      const why = full ? "it needed too much RAM for its temp files" : `it left more than ${MUCH_GB} GB in RAM`;
      await tell(`disk (${why})`);
      return { why, full };
    },
    end: async (red) => {
      if (!left && red) await look();
      await leave();
      return { tempGb, ...(full && (moved || red) ? { ramFull: true } : {}), ...(moved ? { movedToDisk: true } : {}) };
    },
  };
}
