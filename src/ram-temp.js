// The temp folder of one test step in RAM (/dev/shm): tests that make many small files, git repos above all, take up to three times as long on a
// busy disk. Only for the time of the step, and only when the machine has room: agents' builds in RAM once filled it (src/temp-folder.js).
// Whatever goes wrong here gives the step the folder on disk, never an error.
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { oneLine, readPlainText, writeJsonAtomic } from "./files.js";
import { ownId } from "./process-id.js";
import { remove, sizeOf } from "./remove.js";
import { makeOwn, tempEnv } from "./temp-folder.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** What a run left in RAM: `tempGb`, and whether the RAM ran full. @typedef {{tempGb?: number, ramFull?: true}} RamUse */
/**
 * @typedef {object} StepTemp
 * @property {() => {TMPDIR: string}} env  for the next run
 * @property {() => Promise<string|null>} leaveFull  after a red run: when the RAM ran full, the next one gets the disk; then why, else null
 * @property {() => Promise<RamUse>} end  removes the folder in RAM. Call it whatever happened
 */

/** So much must be free in /dev/shm, and so much memory beside `minFreeGb`. */
const ROOM_GB = 4;
/** A step that needed more works on disk. */
const MUCH_GB = 1;
/** With less room than this, a red run may be red because of it. */
const FULL_GB = 0.2;
const LOOK_MS = 2000;

/** Did this run need more RAM than a step may? What a file says, so anything. @param {Record<string, unknown>} run */
export const neededMuch = ({ tempGb, ramFull }) => ramFull === true || (typeof tempGb === "number" && tempGb > MUCH_GB);

/** Rounded down: "only 4.0 GB" would look like enough. @param {number} gb */
const gbText = (gb) => `${(Math.floor(gb * 10) / 10).toFixed(1)} GB`;

/**
 * Why a step works on disk; null: it can use the RAM.
 * @param {{on: boolean, much: boolean, ram: Awaited<ReturnType<Ctx["ramDir"]>>, freeGb: number|null, minFreeGb: number}} machine
 *   `on`: tempInRam; `much`: the step needed much in one of its last runs; `freeGb`: memory
 */
export function whyDisk({ on, much, ram, freeGb, minFreeGb }) {
  if (!on) return "tempInRam is false in factory/project.json";
  if (much) return `one of its last 20 runs needed more than ${MUCH_GB} GB`;
  if (!ram) return "no /dev/shm";
  if (ram.type !== "tmpfs") return "/dev/shm is no RAM";
  if (ram.options.includes("noexec")) return "/dev/shm runs no programs";
  if (ram.options.includes("ro")) return "/dev/shm is read-only";
  if (ram.freeGb < ROOM_GB) return `only ${gbText(ram.freeGb)} free in /dev/shm`;
  if (freeGb === null) return "nobody knows how much memory is free";
  return freeGb < minFreeGb + ROOM_GB ? `only ${gbText(freeGb)} of memory free, ${minFreeGb + ROOM_GB} GB needed` : null;
}

/** This user's folder in RAM. @param {string} path that of /dev/shm */
export const ramRoot = (path) => join(path, `factory-${process.getuid?.() ?? "user"}`);

/** Whose a folder in RAM is; null: it does not say. @param {string} folder @returns {Promise<{process: import("./process-id.js").ProcessId, run: string}|null>} */
export async function readRamOwner(folder) {
  try {
    const { process: id, run } = JSON.parse((await readPlainText(join(folder, "owner.json"))) ?? "null") ?? {};
    return id && typeof id === "object" && typeof run === "string" && run === oneLine(run) ? { process: id, run } : null;
  } catch { return null; }
}

/** Makes the folder. Beside `t`, which the step gets: a test may expect an empty one. @param {string} root @param {string} name @param {string} run */
async function makeFolder(root, name, run) {
  await makeOwn(root);
  const folder = await mkdtemp(join(root, `${name}-`));
  try {
    await writeJsonAtomic(join(folder, "owner.json"), { process: ownId(), run });
    await mkdir(join(folder, "t"), { mode: 0o700 });
    return folder;
  } catch (e) {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

/**
 * Opens the temp folder of a step that is about to run.
 * @param {Ctx} ctx @param {{disk: string, run: string, log: string, minFreeGb: number, on: boolean, much: () => Promise<boolean>}} opts `disk`: the folder of the
 *   job or task (useTemp); `run`: this run's name (reserveLog); `on`, `much`: see whyDisk @returns {Promise<StepTemp>}
 */
export async function stepTemp(ctx, { disk, run, log, minFreeGb, on, much }) {
  const ram = on ? await ctx.ramDir() : null;
  let why = whyDisk({ on, much: ram !== null && await much(), ram, freeGb: ram && await ctx.freeGb(), minFreeGb });
  /** @type {string|null} */
  let folder = null;
  if (ram && why === null) {
    const root = ramRoot(ram.path);
    // Short: a socket's path may have 107 characters.
    try { folder = await makeFolder(root, `${basename(dirname(disk))}-${basename(disk)}`, run); }
    catch (e) {
      const { code, message } = /** @type {NodeJS.ErrnoException} */ (e);
      why = typeof code === "string" ? `${root} cannot be made (${code})` : oneLine(message);
    }
  }
  const tell = (/** @type {string|null} */ reason) => appendFile(log, `\n# temp: ${reason === null ? "RAM" : `disk (${reason})`}\n`);
  await tell(why);
  if (folder === null) return { env: () => tempEnv(disk), leaveFull: async () => null, end: async () => ({}) };

  const keep = ctx.removeAtExit(folder);
  let least = Number.POSITIVE_INFINITY, tempGb = 0;
  const look = async () => { least = Math.min(least, (await ctx.ramDir())?.freeGb ?? least); };
  // A test may fill the RAM and delete its files before it ends.
  const looks = setInterval(() => { void look(); }, LOOK_MS);
  looks.unref();
  const leave = async () => {
    if (folder === null) return;
    const path = folder;
    folder = null;
    clearInterval(looks);
    tempGb = Math.round(await sizeOf(ctx, path) / 1024 ** 2 * 1000) / 1000;
    const failed = await remove(ctx, path);
    if (failed) ctx.err(`${path} cannot be deleted (${failed}): it holds memory until you delete it or restart the machine`);
    keep();
  };
  return {
    env: () => tempEnv(folder === null ? disk : join(folder, "t")),
    leaveFull: async () => {
      if (folder === null) return null;
      await look();
      if (least >= FULL_GB) return null;
      await leave();
      await tell("the RAM folder was full");
      return "the RAM folder was full";
    },
    end: async () => {
      if (folder !== null) await look();
      await leave();
      return { tempGb, ...(least < FULL_GB ? { ramFull: true } : {}) };
    },
  };
}
