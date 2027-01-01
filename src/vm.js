// The microVMs of the factory: the only module that calls `msb` (microsandbox). A VM starts from an image or from a layer (a snapshot of a
// VM's disk), runs commands and is removed; each has an owner file, so the VMs of a factory command that was killed can be found.
import { randomBytes } from "node:crypto";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { FactoryError } from "./errors.js";
import { isObject, oneLine, readJson, writeJsonAtomic } from "./files.js";
import { isGone, ownId } from "./process-id.js";
import { shWord } from "./send.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {"public"|"all"|"off"} Network */
/** `from`: an image with the size of its disk, or a layer. `minutes`: its longest life, whatever happens to its owner. `src`, `objects`: the folders of
 *  a CodeState (src/vm-code.js), which the VM can only read. `room`: the token of its room in the pool (src/vm-pool.js), which stays taken as long as the VM is there.
 *  @typedef {{name: string, room?: string, from: {image: string, diskGb: number}|{layer: string}, cores: number, memoryGb: number, minutes: number,
 *    network: Network, src: string, objects: string}} NewVm */

/** The folders in a VM: the repo, what a step leaves for the factory, the two of the code, and the home of the user the steps run as. */
export const GUEST = { root: "/fx", work: "/fx/work", out: "/fx/out", src: "/fx/src", objects: "/fx/objects", home: "/fx/home" };
/** The user of the steps in a VM; `vm.setup` runs as root. */
export const VM_USER = { name: "factory", uid: 1000 };
/** All VMs and layers of the factory begin like this. */
export const VM_PREFIX = "fx-";
/** The names the factory gives: those of newVmName, and of the layers (src/vm-layers.js). What the human has called fx-something is not its to remove. */
const OURS = /^fx-[0-9a-f]{8}-l?[0-9a-f]{10}$/;
/** The versions this was tried with. */
const VERSION = /^msb 0\.8\.\d+/;
const TOOL = "microsandbox 0.8";
const INSTALL = "https://docs.microsandbox.dev, then run factory doctor";
/** Agents share the weight of their programs (100), the desktop has 500: a VM gets its cores before the agents. The priority sits on the slice: a
 *  scope's own weight counts only against others in the same slice. No `-` in the name: systemd would put it below another slice. */
const SLICE = "factoryvms.slice", WEIGHT = 1000;
/** Every layer is a group with one member of this name. */
const MEMBER = "one";
/** An owner file is written before its VM: without one after this time, whoever made the VM is gone. */
const NO_OWNER_MS = 6 * 60 * 60_000;
/** A command may be killed while its VM starts: so long the VM may still come, and its owner file says whose it was. */
const STARTS_MS = 10 * 60_000;

/** @param {Pick<Ctx, "home">} ctx */
export const vmHome = (ctx) => join(ctx.home, ".cache/factory/vm");
/** @param {Pick<Ctx, "home">} ctx @param {string} name */
const ownerFile = (ctx, name) => join(vmHome(ctx), "vms", `${name}.json`);

/** @param {string} repoId the repo's (src/vm-layers.js) */
export const newVmName = (repoId) => `${VM_PREFIX}${repoId}-${randomBytes(5).toString("hex")}`;

/** What VMs need and this machine does not have, with what helps; null: nothing. @param {Ctx} ctx @returns {Promise<string|null>} */
export async function vmProblem(ctx) {
  const r = await ctx.run("msb", ["--version"]), version = r.stdout.trim();
  const why = r.code !== 0 ? `${TOOL} is not installed: install it (${INSTALL})`
    : !VERSION.test(version) ? `${oneLine(version) || "msb without a version"} is not ${TOOL}, the version the factory works with: install that (${INSTALL})`
      : !ctx.machine().kvm ? "/dev/kvm is missing or not yours: turn on virtualisation in the BIOS, and add your user to the group kvm (sudo usermod -aG kvm $USER, then log in again)" : null;
  return why;
}

/** Throws (exit 3) unless VMs can run here. A check never goes to the host instead: green would mean something else there. @param {Ctx} ctx */
export async function vmReady(ctx) {
  const why = await vmProblem(ctx);
  if (why) throw new FactoryError(`microVMs cannot run here: ${why}`, 3);
}

/** What went wrong, without the marks of a terminal. @param {import("./ctx.js").RunResult} r */
const reason = (r) => oneLine((r.stderr || r.stdout).trim().split("\n").filter((line) => !/^\s*→ run /.test(line)).at(-1) ?? "").replace(/^(error: |\s*→ )/, "") || `exit ${r.code}`;

/** Is there a systemd of this user that gives the VMs their priority? @param {Ctx} ctx */
const setPriority = async (ctx) => (await ctx.run("systemctl", ["--user", "set-property", "--runtime", SLICE, `CPUWeight=${WEIGHT}`])).code === 0;

/** msb's kernel hands out 4096 process numbers and starts again: a test that asks whether a process still lives then finds a stranger with its number.
 *  32768 is the most it takes. */
const MORE_PIDS = "f=/proc/sys/kernel/pid_max; [ \"$(cat $f)\" -ge 32768 ] || echo 32768 > $f || :";

/** Every fsync in a VM waits until this machine's disk has written it: 7 ms on an idle machine, 30 ms on a busy one, and a test with a database does it
 *  a thousand times. The VM is thrown away, so nothing in it has to survive a power cut. Only ext4 knows the word: elsewhere it stays as it was. */
const NO_DISK_WAIT = "mount -o remount,nobarrier / 2>/dev/null || :";
/** A layer has to survive one: this writes what is in the VM to the disk of this machine. */
const ON_DISK = "mount -o remount,barrier / 2>/dev/null; sync";

/** Starts a VM. @param {Ctx} ctx @param {NewVm} vm */
export async function createVm(ctx, { name, room, from, cores, memoryGb, minutes, network, src, objects }) {
  const start = ["create", "-q", ..."layer" in from ? ["--from-snapshot", from.layer, "--checkpoint", MEMBER] : [from.image, "--root-disk", `flat:${from.diskGb}G`],
    "--name", name, "-c", String(cores), "-m", `${memoryGb}G`, "--max-duration", `${Math.ceil(minutes)}m`, "--net", network === "off" ? "none" : network,
    "--mount-dir", `${src}:${GUEST.src}:ro`, "--mount-dir", `${objects}:${GUEST.objects}:ro`];
  await writeOwner(ctx, name, { ...ownId(), room });
  const r = await setPriority(ctx) ? await ctx.run("systemd-run", ["--user", "--scope", "-q", `--unit=${name}`, `--slice=${SLICE}`, "msb", ...start]) : await ctx.run("msb", start);
  if (r.code !== 0) {
    await endVm(ctx, name);
    throw new FactoryError(`the VM did not start: ${reason(r)} – run factory doctor`, 3);
  }
  await runInVm(ctx, name, `${MORE_PIDS}; ${NO_DISK_WAIT}`, { root: true, cwd: "/", timeoutMs: 60_000 });
}

/** `room`: see NewVm; `left`: its command is done with it, but it is still there. @typedef {import("./process-id.js").ProcessId & {room?: string, left?: true}} VmOwner */

/** @param {Ctx} ctx @param {string} name @param {VmOwner} owner */
async function writeOwner(ctx, name, owner) {
  await mkdir(join(vmHome(ctx), "vms"), { recursive: true });
  await writeJsonAtomic(ownerFile(ctx, name), owner);
}

/**
 * Runs a command in a VM, through `ctx.sh`: its log, its limits and what a signal does are those of every project command. The VM's own process
 * ends with it. @param {Ctx} ctx @param {string} name @param {string} command shell text
 * @param {Omit<Parameters<Ctx["sh"]>[1], "cwd"|"group"> & {cwd?: string, root?: boolean}} [opts] `cwd`: in the VM, the repo when left out; `env`: all it gets of
 *   the host's environment
 */
export const runInVm = async (ctx, name, command, { cwd = GUEST.work, root = false, env = {}, ...limits } = {}) =>
  ctx.sh(`exec ${execWords(name, command, { cwd, root, env })}`, { cwd: ctx.home, group: true, ...limits });

/** @param {string} name @param {string} command @param {{cwd: string, root: boolean, env: Record<string, string>}} opts */
const execWords = (name, command, { cwd, root, env }) => ["msb", "exec", "--stream", "-u", root ? "root" : String(VM_USER.uid), "-w", cwd,
  ...Object.entries(root ? env : { HOME: GUEST.home, ...env }).flatMap(([key, value]) => ["-e", `${key}=${value}`]), name, "--", "sh", "-lc", command].map(shWord).join(" ");

/** Writes what a command in a VM prints into a file here, byte for byte, up to `maxBytes`. @param {Ctx} ctx @param {string} name @param {string} command @param {string} file @param {number} maxBytes */
export const fileFromVm = (ctx, name, command, file, maxBytes) =>
  ctx.sh(`${execWords(name, command, { cwd: `${GUEST.root}/`, root: true, env: {} })} 2>/dev/null | head -c ${maxBytes} > ${shWord(file)}`, { cwd: ctx.home, timeoutMs: 10 * 60_000 });

/** Keeps the disk of a VM as a layer; the VM goes on. @param {Ctx} ctx @param {string} name @param {string} layer a name no layer has */
export async function saveLayer(ctx, name, layer) {
  const asRoot = { root: true, cwd: "/", timeoutMs: 10 * 60_000 };
  await runInVm(ctx, name, ON_DISK, asRoot);
  const r = await ctx.run("msb", ["snapshot", "create", layer, "--sandbox", name, "--name", MEMBER, "-q"]);
  await runInVm(ctx, name, NO_DISK_WAIT, asRoot);
  if (r.code !== 0) throw new FactoryError(`the VM could not be saved: ${reason(r)} – run factory doctor`, 3);
}

/** VMs that run from it go on, and so do layers made from it: each has a disk of its own. @param {Ctx} ctx @param {string} layer @returns {Promise<boolean>} is it gone */
export async function removeLayer(ctx, layer) {
  const all = async () => {
    const r = await ctx.run("msb", ["snapshot", "remove", "--all", layer]);
    return r.code === 0 || /not found|No such file/.test(r.stderr);
  };
  if (await all()) return true;
  // msb keeps a whole group while another layer came from it, but gives up its one member; what is left then is an empty group.
  return (await ctx.run("msb", ["snapshot", "remove", layer, "--checkpoint", MEMBER, "--force"])).code === 0 && all();
}

/** Where msb keeps its disks; the home folder as long as it has none. It may be a disk of its own. @param {Ctx} ctx */
async function disksOf(ctx) {
  const path = join(ctx.home, ".microsandbox");
  return await stat(path).then(() => true, () => false) ? path : ctx.home;
}

/** What is free for VMs, in GB: of the disk theirs are on and of the home folder's, the fuller one (that one may hold the other as a file).
 *  @param {Ctx} ctx @returns {Promise<number|null>} null: nobody can say */
export async function freeForVms(ctx) {
  const free = (await Promise.all([ctx.home, await disksOf(ctx)].map((path) => ctx.freeDiskGb(path)))).filter((gb) => gb !== null);
  return free.length ? Math.min(...free) : null;
}

/** A copy of a disk costs nothing on these. */
const COW = ["btrfs", "xfs", "apfs", "zfs", "bcachefs"];
/** The file system that writes every copy of a VM's disk in full, so each VM and each layer takes all its space; null: copies cost nothing, or nobody can say.
 *  @param {Ctx} ctx @returns {Promise<string|null>} */
export async function copiesInFull(ctx) {
  const { code, stdout } = await ctx.run("stat", ["-f", "-c", "%T", await disksOf(ctx)]), name = oneLine(stdout.trim());
  return code === 0 && name && !COW.includes(name) ? name : null;
}

/** What a layer takes of this machine's disk, with all it stands on; layers share that, so two of them take less than their sum.
 *  @param {Ctx} ctx @param {string} layer @returns {Promise<number|null>} in kB; null: nobody can say */
export async function layerKb(ctx, layer) {
  const r = await ctx.run("msb", ["snapshot", "ls", layer, "--format", "json"]);
  try {
    const path = JSON.parse(r.stdout)[0].artifact_path, kb = typeof path === "string" ? Number.parseInt((await ctx.run("du", ["-sk", "--", path])).stdout, 10) : NaN;
    return Number.isFinite(kb) ? kb : null;
  } catch { return null; }
}

/** One try. Never throws: a VM that stays goes at its longest life, and the next sweep looks for it. @param {Ctx} ctx @param {string} name @returns {Promise<boolean>} is it gone */
export async function removeVm(ctx, name) {
  const r = await ctx.run("msb", ["rm", "-f", name]), isGone = r.code === 0 || /not found/.test(r.stderr);
  if (isGone) await rm(ownerFile(ctx, name), { force: true }).catch(() => {});
  return isGone;
}

/** Removes a VM its command is done with. One that stays is given to the next sweep, and keeps its room in the pool until then. Never throws.
 *  @param {Ctx} ctx @param {string} name */
export async function endVm(ctx, name) {
  for (let tries = 1; !await removeVm(ctx, name); tries++) {
    if (tries < 3) {
      await ctx.sleep(2000);
      continue;
    }
    ctx.err(`the VM ${name} could not be removed, so its cores and memory stay taken: the next check tries again (by hand: msb rm -f ${name})`);
    const owner = await readJson(ownerFile(ctx, name), null).catch(() => null);
    return writeOwner(ctx, name, { ...ownId(), ...(isObject(owner) ? owner : {}), left: true }).catch(() => {});
  }
}

/** Does a VM still need this room of the pool? Only owner files say it, so it asks nobody. @param {Ctx} ctx @param {string} room */
export async function hasVm(ctx, room) {
  const dir = join(vmHome(ctx), "vms");
  for (const file of await readdir(dir).catch(() => /** @type {string[]} */ ([]))) if ((await readJson(join(dir, file), null).catch(() => null))?.room === room) return true;
  return false;
}

/** The names in a list `msb` gives as JSON. @param {Ctx} ctx @param {string[]} args @returns {Promise<{name: string, at: number}[]|null>} null: it gave none, which
 *  says nothing about what is there */
async function names(ctx, args) {
  const r = await ctx.run("msb", [...args, "--format", "json"]);
  if (r.code !== 0) return null;
  try {
    return JSON.parse(r.stdout).flatMap((/** @type {any} */ e) => typeof e?.name === "string" && OURS.test(e.name) ? [{ name: e.name, at: Date.parse(e.created_at) }] : []);
  } catch { return null; }
}
/** The factory's layers on this machine, of all projects; null: msb does not say. @param {Ctx} ctx */
export const listLayers = async (ctx) => (await names(ctx, ["snapshot", "ls"]))?.map((l) => l.name) ?? null;

/**
 * Removes the VMs whose factory command has ended, or is done with them: it was killed, the machine was started again, or msb did not remove them.
 * @param {Ctx} ctx @returns {Promise<{gone: string[], left: {name: string, room: string|null}[]|null}>} `left`: those that are still there, or may still come; null: msb does not say
 */
export async function sweepVms(ctx) {
  const dir = join(vmHome(ctx), "vms"), isOver = (/** @type {any} */ owner) => owner?.left === true || isGone(owner) === true;
  // The owner files first: a VM that comes meanwhile has one before it is in the list.
  const there = await names(ctx, ["ls"]);
  if (there === null) return { gone: [], left: null };
  /** @type {string[]} */
  const gone = [], /** @type {{name: string, room: string|null}[]} */ left = [];
  const roomOf = (/** @type {any} */ owner) => typeof owner?.room === "string" ? owner.room : null;
  for (const { name, at } of there) {
    const owner = await readJson(ownerFile(ctx, name), null);
    if (owner === null ? Date.now() - at <= NO_OWNER_MS : !isOver(owner)) continue;
    if (await removeVm(ctx, name)) gone.push(name);
    else left.push({ name, room: roomOf(owner) });
  }
  // Files whose VM never came.
  for (const file of await readdir(dir).catch(() => /** @type {string[]} */ ([]))) {
    const path = join(dir, file), name = file.replace(/\.json$/, ""), owner = await readJson(path, null);
    if (there.some((vm) => vm.name === name) || !isOver(owner)) continue;
    if (await stat(path).then((s) => Date.now() - s.mtimeMs > STARTS_MS, () => false)) await rm(path, { force: true }).catch(() => {});
    else left.push({ name, room: roomOf(owner) });
  }
  return { gone, left };
}
