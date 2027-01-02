// factory vm: moves a project's checks into microVMs and looks after what they leave on the disk. `init` writes a first `vm` into factory/project.json
// that is still off, `try` runs every step of main in VMs with it, `on` lets the checks use them.
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stepsFor } from "../affected.js";
import { stepLines } from "../check-text.js";
import { register } from "../cli.js";
import { coldTests, loadConfig } from "../config.js";
import { vmFor } from "../detect/vm.js";
import { FactoryError } from "../errors.js";
import { assertManager } from "../manager.js";
import { commitProjectChange } from "../project-file.js";
import { mainSha, repoRoot } from "../repo.js";
import { duration } from "../step-queue.js";
import { stepName } from "../time-spent.js";
import { vmReady } from "../vm.js";
import { snapshotCode } from "../vm-code.js";
import { allLayers, clearLayers, dropLayers, layersGb, layersOf, sweepLayers, useBase } from "../vm-layers.js";
import { machineShare, poolState } from "../vm-pool.js";
import { runInVms } from "../vm-steps.js";

/** @typedef {import("../ctx.js").Ctx} Ctx */
/** @typedef {Promise<import("../cli.js").CommandResult>} Result */

const USAGE = "factory vm [init | try | on | off | build | clean]";
/** The name of `try` in the pool and at its layers: no job is called like this. */
const TRY = "vm-try";

/** Its settings, also those that are off. @param {string} repo */
async function settingsOf(repo) {
  const config = await loadConfig(repo), vm = config.vm ?? config.vmOff;
  if (!vm) throw new FactoryError("factory/project.json has no vm: run factory vm init first", 2);
  return { config, vm };
}

/** @param {Ctx} ctx @param {string} repo @returns {Result} */
async function init(ctx, repo) {
  await assertManager(ctx, repo, "factory vm");
  /** @type {Awaited<ReturnType<typeof vmFor>>|null} */
  let found = null;
  const { commit } = await commitProjectChange(ctx, repo, async (raw, config) => {
    if (raw.vm) throw new FactoryError("factory/project.json has a vm already: change it there, then run factory vm try", 3);
    found = await vmFor(ctx, repo, config);
    raw.vm = found.vm;
    return "vm, still off";
  });
  const { vm, notes } = /** @type {Awaited<ReturnType<typeof vmFor>>} */ (/** @type {unknown} */ (found));
  return { data: { vm, notes, commit }, text: [`vm written to factory/project.json, still off (${String(commit).slice(0, 7)}):`, `  image: ${vm.image}`, ...vm.setup.map((c) => `  setup: ${c}`), ...(vm.start ?? []).map((c) => `  start: ${c}`),
    ...notes.map((n) => `note: ${n}`), "next: factory vm try runs every check of the main branch in VMs and says what is missing"].join("\n") };
}

/** @param {Ctx} ctx @param {string} repo @param {boolean} on @returns {Result} */
async function turn(ctx, repo, on) {
  await assertManager(ctx, repo, "factory vm");
  await settingsOf(repo);
  if (on) await vmReady(ctx);
  const { commit } = await commitProjectChange(ctx, repo, (raw) => {
    if ((raw.vm.on !== false) === on) return null;
    if (on) delete raw.vm.on;
    else raw.vm = { on: false, ...raw.vm };
    return `checks in VMs ${on ? "on" : "off"}`;
  });
  return { data: { on, commit }, text: !commit ? `the checks of this project run ${on ? "in VMs" : "on this machine"} already: nothing changed`
    : on ? `the checks of this project run in VMs now (${commit.slice(0, 7)}). A job that is open uses them once it has merged main: factory job rebase <job>`
      : `the checks of this project run on this machine again, also those of open jobs (${commit.slice(0, 7)}); factory vm clean removes the VMs' layers` };
}

/** Every step of main, as in a --full check. @param {Ctx} ctx @param {string} repo @returns {Result} */
async function tryAll(ctx, repo) {
  const { config, vm } = await settingsOf(repo);
  await vmReady(ctx);
  await sweepLayers(ctx, repo);
  const steps = stepsFor(config, Object.keys(config.components), { full: true });
  if (!steps.length) throw new FactoryError("nothing to run: factory/project.json has no components or gate", 3);
  const run = join(dirname(layersOf(ctx, repo).file), "try"), log = `${run}.log`;
  await rm(log, { force: true });
  const code = await snapshotCode(ctx, repo, { branch: config.mainBranch, mainBranch: config.mainBranch, commit: await mainSha(ctx, repo, config.mainBranch) });
  try {
    const { results, notRun } = await runInVms(ctx, { repo, config, main: config, vm, code, full: true, steps, log, run, extras: () => ({ glob: null }),
      owner: { project: layersOf(ctx, repo).repo, job: TRY, task: null, rank: 2, since: Date.now() },
      done: async (r) => ctx.err(`${r.code === 0 ? "green" : "red  "} ${stepName(r)}${r.reused ? "" : `, ${duration(r.seconds)}`}`) });
    const cold = coldTests(config), all = [...results.values()], red = all.filter((r) => r.code !== 0), ok = !red.length && !notRun.length;
    return { code: ok ? 0 : 1, data: { ok, steps: all, notRun, log },
      text: [`factory vm try: ${ok ? "every step is green in VMs" : `${red.length} red${notRun.length ? `, ${notRun.length} not run` : ""}, ${all.length - red.length} green`}`,
        ...stepLines({ results: all, choices: new Map(), later: [], config, tasksOf: () => null, notRun }), `log: ${log}`, ...cold ? [`note: ${cold}`] : [],
        ok ? config.vm ? "the checks of this project use them already" : "next: factory vm on" : "a tool that is missing or has another version than on this machine goes into vm.setup of factory/project.json; then run factory vm try again"].join("\n") };
  } finally {
    await code.dispose();
    await dropLayers(ctx, repo, { job: TRY });
  }
}

/** @param {Ctx} ctx @param {string} repo @returns {Result} */
async function build(ctx, repo) {
  const { config, vm } = await settingsOf(repo);
  await vmReady(ctx);
  await sweepLayers(ctx, repo);
  const held = await useBase(ctx, { repo, config, vm, job: "vm-build", task: null, log: join(dirname(layersOf(ctx, repo).file), "base.log") }, { fresh: true });
  await held.release();
  return { data: held.layer, text: `the base is ready: ${config.mainBranch} at ${String(held.layer.main).slice(0, 7)}, ${gb(held.layer.usedKb)}` };
}

/** @param {number} kb */
const gb = (kb) => `${Math.round(kb / 2 ** 20 * 10) / 10} GB`;

/** @param {Ctx} ctx @param {string} repo @returns {Result} */
async function clean(ctx, repo) {
  await vmReady(ctx);
  const before = await allLayers(ctx, repo);
  await sweepLayers(ctx, repo);
  await clearLayers(ctx, repo);
  const left = await allLayers(ctx, repo);
  return { data: { removed: before.length - left.length, inUse: left.length }, text: `${before.length - left.length} layers removed${left.length ? `, ${left.length} in use` : ""}. The next check builds a new base` };
}

/** @param {Ctx} ctx @param {string} repo @returns {Result} */
async function show(ctx, repo) {
  const { config, vm } = await settingsOf(repo), layers = await allLayers(ctx, repo), share = await machineShare(ctx), { running, left } = await poolState(ctx), disk = await layersGb(ctx, repo);
  const used = [...running, ...left].reduce((n, h) => ({ cores: n.cores + h.cores, memoryGb: n.memoryGb + h.memoryGb }), { cores: 0, memoryGb: 0 });
  const rows = layers.map(({ name, kind, job, task, main, usedKb, users }) => ({ name, kind, job: job ?? null, task: task ?? null, main: main ?? null, usedKb, inUse: users.length > 0 }));
  return { data: { on: config.vm !== null, vm, share, used, layersGb: disk, layers: rows }, text: [`checks run ${config.vm ? "in VMs" : "on this machine: vm is off (factory vm try, then factory vm on)"}`,
    `VMs of this machine: ${used.cores} of ${share.cores} cores, ${used.memoryGb} of ${share.memoryGb} GB in use`,
    `layers: ${disk.own} GB of this project, ${disk.all} GB of all projects`,
    // A layer shares most of its disk with the one it comes from.
    ...rows.map((l) => `layer ${l.kind}${l.job ? ` ${l.job}${l.task ? ` ${l.task}` : ""}` : l.main ? ` ${String(l.main).slice(0, 7)}` : ""}: a disk of ${gb(l.usedKb)}${l.inUse ? ", in use" : ""}`)].join("\n") };
}

/** @type {Record<string, (ctx: Ctx, repo: string) => Result>} */
const SUBS = { init, try: tryAll, on: (ctx, repo) => turn(ctx, repo, true), off: (ctx, repo) => turn(ctx, repo, false), build, clean };

register("vm", {
  summary: "Move this project's checks into microVMs: init writes vm (still off), try runs every step of the main branch in VMs, on and off switch, build makes a new base, clean removes the layers; alone it shows them",
  usage: USAGE,
  async run(ctx, { positionals: [sub, ...more] }) {
    if (more.length || (sub !== undefined && !Object.hasOwn(SUBS, sub))) throw new FactoryError(`usage: ${USAGE}`, 2);
    return (sub === undefined ? show : SUBS[sub])(ctx, await repoRoot(ctx));
  },
});
