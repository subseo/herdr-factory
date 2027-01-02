// What the VMs tab of the band shows (factory band --vms): what all VMs of this machine may use and use now, and how this project uses them.
import { isObject } from "./files.js";
import { measuredSizes } from "./step-size.js";
import { duration, measuredSteps, MIN_RUNS } from "./step-queue.js";
import { readUserSettings } from "./user-settings.js";
import { freeForVms } from "./vm-disk.js";
import { layersGb } from "./vm-layers.js";
import { boundsOf, defaultsOf, forChecks, poolState, sizeOf, vmOfMachine } from "./vm-pool.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */
/** A value the human sets: `least` to `most` (null: no end), `isDefault`: nobody has set it. @typedef {{n: number, least: number, most: number|null, isDefault: boolean}} Value */

/** @param {Ctx} ctx */
async function machineOf(ctx) {
  const now = await vmOfMachine(ctx), { vm } = await readUserSettings(ctx), own = isObject(vm) ? vm : {}, { running, waiting, left } = await poolState(ctx);
  const value = (/** @type {keyof ReturnType<typeof defaultsOf>} */ key) => {
    const [least, most] = boundsOf(ctx)[key];
    return { n: now[key], least, most: Number.isFinite(most) ? most : null, isDefault: own[key] === undefined };
  };
  const used = (/** @type {"cores"|"memoryGb"} */ key) => [...running, ...left].reduce((n, h) => n + h[key], 0);
  return { cores: { ...value("cores"), used: used("cores") }, memoryGb: { ...value("memoryGb"), used: used("memoryGb") }, minFreeDiskGb: value("minFreeDiskGb"),
    freeDiskGb: Math.floor(await freeForVms(ctx) ?? 0) || null, running: running.length, waiting: waiting.length, keepsRoom: forChecks(now).cores < now.cores };
}

/** @param {Ctx} ctx @param {string} repo @param {ProjectConfig} config */
async function projectOf(ctx, repo, config) {
  const vm = config.vm ?? config.vmOff;
  if (!vm) return null;
  const fits = new Map((await measuredSizes(ctx, repo, config).catch(() => [])).map((s) => [`${s.component}.${s.kind}`, s])), times = new Map((await measuredSteps(repo, config)).map((s) => [`${s.component}.${s.kind}`, s]));
  const steps = Object.entries(config.components).flatMap(([component, c]) => /** @type {const} */ (["test", "e2e"]).filter((kind) => c[kind]).map((kind) => {
    const key = `${component}.${kind}`, time = times.get(key), fit = fits.get(key);
    return { component, kind, size: sizeOf(config, { component, kind }), time: !time || time.median === null || time.runs < MIN_RUNS ? null : duration(time.median), fits: fit?.fits ?? null, why: fit?.why ?? null };
  }));
  return { on: config.vm !== null, network: vm.network, buildSize: vm.buildSize, steps };
}

/** A broken settings file says so in its own part, the rest stays. @param {Ctx} ctx @param {string} repo @param {ProjectConfig} config */
export async function vmPage(ctx, repo, config) {
  const { own, all } = await layersGb(ctx, repo), project = await projectOf(ctx, repo, config);
  return { machine: await machineOf(ctx).then((m) => ({ ...m, layersGb: all }), (e) => ({ error: /** @type {Error} */ (e).message })), project: project && { ...project, layersGb: own } };
}
