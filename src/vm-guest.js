// What a VM gets before the steps run in it: the user, the tools (`vm.setup`), the services (`vm.start`) and each component's setup.
import { createHash } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { posix } from "node:path";
import { componentsFor } from "./affected.js";
import { isManifest } from "./config.js";
import { FactoryError } from "./errors.js";
import { oneLine } from "./files.js";
import { loggedRun } from "./job-command.js";
import { STEP_ENV } from "./prepare.js";
import { GUEST, VM_USER, createVm, layerKb, runInVm } from "./vm.js";
import { gbOf, whileCopying } from "./vm-disk.js";
import { limitText, withLimits, withSpace } from "./vm-limits.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./config.js").VmSettings} VmSettings */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */

/** A setup may load a whole browser. */
const SETUP_MS = 60 * 60_000;
/** Files beside the manifests that say what a setup installs. */
const TOOL_FILES = /(^|\/)(requirements[\w.-]*\.txt|Gemfile(\.lock)?|composer\.(json|lock)|rust-toolchain(\.toml)?|\.nvmrc|\.node-version|\.python-version|\.tool-versions|mise\.toml|pnpm-workspace\.yaml|\.npmrc|gradle\.lockfile)$/;

/** The user, the folders and git's settings. The image has perhaps a user with this id: then that one it is. */
const PREPARE = `set -e
mkdir -p ${GUEST.work} ${GUEST.out} ${GUEST.home}
getent passwd ${VM_USER.uid} >/dev/null 2>&1 || useradd -u ${VM_USER.uid} -d ${GUEST.home} -M ${VM_USER.name} || adduser -D -H -u ${VM_USER.uid} -h ${GUEST.home} ${VM_USER.name}
printf '[safe]\\n\\tdirectory = *\\n[user]\\n\\tname = factory\\n\\temail = factory@localhost\\n[init]\\n\\tdefaultBranch = main\\n' > ${GUEST.home}/.gitconfig
chown -R ${VM_USER.uid} ${GUEST.work} ${GUEST.out} ${GUEST.home}`;

/** What a step has in its environment, and nothing else of this machine's. @param {Pick<Ctx, "env">} ctx @param {VmSettings} vm @returns {Record<string, string>} */
export const guestEnv = (ctx, vm) => ({ HOME: GUEST.home, ...STEP_ENV, FACTORY_RUN: `${GUEST.out}/run`,
  ...Object.fromEntries(vm.env.flatMap((name) => { const value = ctx.env[name]; return value === undefined ? [] : [[name, value]]; })) });

/** Less than this is a full disk. */
const FULL_KB = 100 * 1024;
/** How full the disk of a VM is; `isFull`: false too when nobody can say. @param {Ctx} ctx @param {string} name @returns {Promise<{usedKb: number, isFull: boolean}>} */
export async function diskOf(ctx, name) {
  const df = await runInVm(ctx, name, "sync; df -Pk /", { root: true, cwd: "/", timeoutMs: 5 * 60_000 }), [, , used, free] = (df.stdout.trim().split("\n").at(-1) ?? "").split(/\s+/);
  return { usedKb: Number(used) || 0, isFull: Number(free) < FULL_KB };
}
/** @param {VmSettings} vm */
export const fullText = (vm) => `the disk of the VM is full (${vm.diskGb} GB): raise \`vm.diskGb\` in factory/project.json`;

/**
 * Runs a command in a VM with its output and its end in the log. @param {Ctx} ctx @param {string} name @param {string} command
 * @param {{log: string, told?: string, label: string|null, vm: VmSettings, root?: boolean, limit?: Parameters<typeof withLimits>[2] & {together?: number}} & Omit<NonNullable<Parameters<typeof runInVm>[3]>, "root"|"logFile">} opts `told`: the log a message names, when `log` goes into it later; `limit.together`: the minutes were for several runs, so many; `label`: "core setup"; null: the log names the command already; `limit`: its room and time (src/vm-limits.js), and the result says what it used
 */
export async function vmRun(ctx, name, command, { log, told = log, label, vm, root = vm.user === "root", env, limit, ...opts }) {
  if (label !== null) await appendFile(log, `\n$ ${command}  [${label}]\n`);
  let last = "";
  const run = (/** @type {{timeoutMs?: number, endWhen?: Promise<unknown>}} */ limits = {}) => withSpace(ctx, limits.endWhen ?? opts.endWhen, (endWhen) => loggedRun(ctx, command, { cwd: GUEST.work, logFile: log, env: { ...guestEnv(ctx, vm), ...env }, ...opts, ...limits, endWhen }, async (c, o) => {
    const r = await runInVm(ctx, name, c, { ...o, root });
    last = oneLine((r.stderr.trim() || r.stdout.trim()).split("\n").at(-1) ?? "").slice(0, 300);
    return r;
  }), told);
  /** @type {Awaited<ReturnType<typeof run>> & import("./vm-limits.js").Use} */
  const ended = limit ? await withLimits(ctx, name, limit, run) : await run();
  if (ended.limit) await appendFile(log, `# time limit: ended ${limitText({ limit: ended.limit, cores: limit?.cores }, limit?.together ?? limit?.minutes ?? 0, limit?.together !== undefined)}\n`);
  if (ended.code !== 0 && (await diskOf(ctx, name)).isFull) {
    ended.diskFull = true;
    await appendFile(log, `# ${fullText(vm)}\n`);
  }
  return { ...ended, last };
}

/** Starts a VM with its services. @param {Ctx} ctx @param {import("./vm.js").NewVm} start @param {VmSettings} vm @param {string} log
 *  @param {AbortSignal} [signal] ends the wait for room on the disk (GaveWay) */
export async function openVm(ctx, start, vm, log, signal) {
  const { from } = start;
  if ("layer" in from) await whileCopying(ctx, { name: start.name, gb: async () => gbOf(await layerKb(ctx, from.layer)), signal }, () => createVm(ctx, start));
  else await createVm(ctx, start);
  if (!("image" in start.from)) await startServices(ctx, start.name, vm, log);
}

/** Each command must end: a service goes to the background. @param {Ctx} ctx @param {string} name @param {VmSettings} vm @param {string} log */
export async function startServices(ctx, name, vm, log) {
  for (const command of vm.start) {
    const r = await vmRun(ctx, name, command, { log, label: "vm start", vm, root: true, cwd: GUEST.root + "/", timeoutMs: 5 * 60_000 });
    if (r.code !== 0) throw new FactoryError(`vm.start failed (${r.timedOut ? "still running after 5 min: put a service in the background with &" : `exit ${r.code}`}): ${r.last} – log: ${log}`, 3);
  }
}

/** Makes a fresh image ready: user and `vm.setup`; the services start after it (startServices). @param {Ctx} ctx @param {string} name @param {VmSettings} vm @param {string} log
 *  @param {{endWhen?: Promise<unknown>, goOn?: () => void}} [stop] `endWhen`: ends the command that runs; `goOn`: throws when nothing more is to run */
export async function installTools(ctx, name, vm, log, { endWhen, goOn = () => {} } = {}) {
  const cwd = GUEST.root + "/", made = await runInVm(ctx, name, PREPARE, { root: true, cwd: "/", logFile: log });
  if (made.code !== 0) throw new FactoryError(`the image ${vm.image} could not be prepared: ${oneLine(made.stderr.trim()).slice(-300)}`, 3);
  for (const command of vm.setup) {
    goOn();
    const r = await vmRun(ctx, name, command, { log, label: "vm setup", vm, root: true, cwd, timeoutMs: SETUP_MS, endWhen });
    goOn();
    if (r.diskFull) throw new FactoryError(`${fullText(vm)} – log: ${log}`, 3);
    if (r.code !== 0) throw new FactoryError(`vm.setup failed (${r.timedOut ? "over 60 min" : `exit ${r.code}`}): ${r.last} – log: ${log}`, 3);
  }
  // They run as root, but with the home of the steps' user: what they left there is theirs.
  if (vm.setup.length) await runInVm(ctx, name, `chown -R ${VM_USER.uid} ${GUEST.home}`, { root: true, cwd, logFile: log });
  if ((await runInVm(ctx, name, "git --version", { root: true, cwd })).code !== 0) throw new FactoryError("there is no git in the VM: add its installation to vm.setup in factory/project.json", 3);
}

/**
 * A key per component with a setup: its command and the files that say what it installs: manifests, and those the command names, such as its script.
 * Equal: what it installed is most likely still right. It may read others too, so a --full check runs every setup.
 * @param {ProjectConfig} config @param {Map<string, string>} files of the code @returns {Record<string, string>}
 */
export function setupKeys(config, files) {
  const all = [...files].sort(([a], [b]) => a < b ? -1 : 1), told = all.filter(([path]) => isManifest(path) || TOOL_FILES.test(path));
  // `install` in "pnpm install" is no file, `setup` in "sh bin/setup" is one.
  const words = (/** @type {string} */ command) => new Set(command.split(/[\s"'`=;|&()<>]+/).filter((word) => /[./]/.test(word) || files.has(word)).map((word) => posix.basename(word)));
  // Wherever it lies: a script may belong to no component.
  const named = (/** @type {string} */ setup) => { const names = words(setup); return all.filter(([path]) => names.has(posix.basename(path))); };
  return Object.fromEntries(Object.entries(config.components).flatMap(([name, { setup }]) => setup === null ? []
    : [[name, createHash("sha256").update(JSON.stringify([setup, told.filter(([path]) => componentsFor(config, [path]).includes(name)), named(setup)])).digest("hex")]]));
}
