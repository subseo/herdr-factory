// Which size of VM fits a test step by what its runs used, and which sizes factory/project.json does not have yet. Written by factory config --size
// and factory update, as the queues are (step-queue.js). A size in the file stays, so times stay comparable; only one that has too little memory goes up.
import { stepKey } from "./affected.js";
import { oneLine } from "./files.js";
import { addKey } from "./project-file.js";
import { median, namedSteps, results, wholeRun } from "./step-times.js";
import { MIN_RUNS } from "./step-queue.js";
import { SIZES, machineKey, machineShare, roomFor, sizeOf } from "./vm-pool.js";

/** @typedef {import("./config.js").Size} Size */
/** @typedef {import("./step-queue.js").RawProject} RawProject */
/** One run. `whole`: green, of all its tests, and not slowed down by the machine. @typedef {{cores: number, memoryGb: number, cpuSeconds: number, seconds: number, peakGb: number, outOfMemory: boolean, whole: boolean}} SizedRun */
/** `memory`: the size it has holds too little. @typedef {{component: string, kind: "test"|"e2e", size: Size, fits: Size, memory: boolean, why: string}} StepSize */

/** @type {Size[]} */
const ORDER = ["small", "medium", "large"];
/** Fuller than this is too full. */
const FULL = 0.8;
const NEWEST = 20;

/**
 * The size for a step that had `size` in its newest runs; null: not known yet. @param {SizedRun[]} runs the newest first, all in this size
 * @param {Size} size @returns {{fits: Size, memory: boolean, why: string}|null}
 */
export function fittingSize(runs, size) {
  const up = ORDER[Math.min(ORDER.indexOf(size) + 1, ORDER.length - 1)], newest = runs.slice(0, MIN_RUNS);
  if (newest.some((r) => r.outOfMemory)) return { fits: up, memory: true, why: "ran out of memory" };
  const whole = runs.filter((r) => r.whole).slice(0, NEWEST);
  if (whole.length < MIN_RUNS) return null;
  const of = (/** @type {(run: SizedRun) => number} */ value) => median(whole.map(value)), peak = Math.max(...whole.map((r) => r.peakGb));
  const cores = Math.round(of((r) => r.cpuSeconds / Math.max(r.seconds, 0.1)) * 10) / 10, why = `uses ${cores} cores, ${Math.round(peak * 10) / 10} GB`;
  if (peak > FULL * whole[0].memoryGb) return { fits: up, memory: true, why };
  if (cores < 1.5 && peak <= FULL * SIZES.small.memoryGb) return { fits: "small", memory: false, why };
  if (cores > 0.75 * whole[0].cores && of((r) => r.seconds) > 120) return { fits: "large", memory: false, why };
  return { fits: size, memory: false, why };
}

/**
 * The size each test step has and the one that fits, for those with enough runs on this machine.
 * @param {import("./ctx.js").Ctx} ctx @param {string} repo @param {import("./config.js").ProjectConfig} config @returns {Promise<StepSize[]>}
 */
export async function measuredSizes(ctx, repo, config) {
  if (!config.vm) return [];
  const share = await machineShare(ctx), machine = machineKey(ctx.machine());
  /** @type {Map<string, SizedRun[]>} */
  const runs = new Map();
  for await (const { result } of results(repo)) for (const step of machineKey(result.machine) === machine ? namedSteps(result.steps) : []) {
    const { cores, memoryGb, cpuSeconds, peakGb } = step, seconds = lastSeconds(step);
    if (![cores, memoryGb, cpuSeconds, peakGb, seconds].every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)) continue;
    const run = /** @type {SizedRun} */ ({ cores, memoryGb, cpuSeconds, peakGb, seconds, outOfMemory: step.outOfMemory === true, whole: step.code === 0 && !step.disturbed && wholeRun(step) !== null });
    runs.set(stepKey(step), [...runs.get(stepKey(step)) ?? [], run]);
  }
  return Object.entries(config.components).flatMap(([component, c]) => /** @type {const} */ (["test", "e2e"]).flatMap((kind) => {
    const command = c[kind], size = sizeOf(config, { component, kind }), room = roomFor(size, share);
    if (!command) return [];
    const own = (runs.get(stepKey({ component, kind, command })) ?? []).filter((r) => r.cores === room.cores && r.memoryGb === room.memoryGb), fit = fittingSize(own, size);
    return fit ? [{ component, kind, size, ...fit }] : [];
  }));
}

/** The seconds of the last run: what it used is of that one. @param {Record<string, unknown>} step */
const lastSeconds = ({ runs, seconds }) => Array.isArray(runs) ? runs.at(-1) : seconds;

/** The steps to write: no value in the file yet, or one with too little memory. @param {RawProject} raw @param {StepSize[]} sizes */
export const missingSizes = (raw, sizes) => sizes.filter(({ component, kind, size, fits, memory }) => {
  const c = Object.hasOwn(raw.components ?? {}, component) ? raw.components[component] : null;
  return c && (!Object.hasOwn(c.size ?? {}, kind) || (memory && fits !== size));
});

/** Writes one step's size into `raw`. @param {RawProject} raw @param {{component: string, kind: string}} step @param {Size} size */
export function setSize(raw, { component, kind }, size) {
  const c = raw.components[component];
  if (Object.hasOwn(c, "size")) c.size = { ...c.size, [kind]: size };
  else addKey(c, "size", { [kind]: size });
}

/** Writes the fitting size of each step into `raw`. @param {RawProject} raw @param {StepSize[]} sizes */
export function fillSizes(raw, sizes) {
  for (const s of sizes) setSize(raw, s, s.fits);
}

/** For --json. @param {StepSize[]} sizes */
export const sizesData = (sizes) => sizes.map(({ component, kind, fits, why }) => ({ component, step: kind, size: fits, why }));

/** `core test small (uses 0.9 cores, 1.2 GB)`. @param {StepSize[]} sizes */
export const sizesLine = (sizes) => sizes.map((s) => `${oneLine(s.component)} ${s.kind} ${s.fits} (${s.why})`).join(", ");
