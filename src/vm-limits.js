// What a run in a VM used, and when it is ended. Everything is read inside the VM: the CPU time of its cores, how long they waited for one of this
// machine, its memory without what is only cached files, and whether something was killed because there was none left. So a busy machine neither
// ends a run nor makes it look slow: it counts what the run used, not how long it took.
import { FactoryError } from "./errors.js";
import { freeForVms, runInVm } from "./vm.js";
import { GaveWay, vmOfMachine } from "./vm-pool.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** What a VM has used since its start: `cpu`, `steal`: seconds of all cores, `steal`: waiting for a core of this machine; `kills`: for want of memory.
 *  @typedef {{at: number, cpu: number, steal: number, usedGb: number, kills: number}} Sample */
/** `waitedForCpu`: the share of the time it wanted a core and got none; `disturbed`: that was much, so its time says little; `limit`: what ended it.
 *  @typedef {{cpuSeconds?: number, peakGb?: number, waitedForCpu?: number, disturbed?: true, outOfMemory?: true, diskFull?: true, limit?: Limit}} Use */
/** It used all its CPU time, did nothing for a long time, or was still there after the longest time. @typedef {"cpu"|"idle"|"clock"} Limit */

/** A run may take so many times its minutes on the clock: on a busy machine it gets its CPU time later. */
export const CLOCK_FACTOR = 3;
/** So long may a run do nothing, and what counts as nothing: a hundredth of a core. */
const IDLE_MS = 10 * 60_000, IDLE_SHARE = 0.01;
const DISTURBED = 0.1;
const LOOK_MS = 5000;
/** The unit of /proc/stat, the same on every Linux. */
const TICKS = 100;
const PROBE = "head -n 1 /proc/stat; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo; grep '^oom_kill ' /proc/vmstat";

/** @param {string} text @param {number} at @returns {Sample|null} */
export function parseSample(text, at) {
  const [user, nice, system, , , irq, softirq, steal] = (/^cpu\s+(.*)$/m.exec(text)?.[1] ?? "").split(/\s+/).map(Number);
  const kb = (/** @type {string} */ name) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text)?.[1]);
  const cpu = (user + nice + system + irq + softirq) / TICKS, usedGb = (kb("MemTotal") - kb("MemAvailable")) / 2 ** 20;
  return Number.isFinite(cpu + steal + usedGb) ? { at, cpu, steal: steal / TICKS, usedGb, kills: Number(/^oom_kill (\d+)/m.exec(text)?.[1] ?? 0) } : null;
}

/** Has a run used up what it may? @param {Sample[]} samples from its start on @param {{cores: number, minutes: number}} room @returns {Limit|null} */
export function overLimit(samples, { cores, minutes }) {
  const [first] = samples, last = samples[samples.length - 1];
  if (!first) return null;
  if (last.cpu - first.cpu >= minutes * 60 * cores) return "cpu";
  const then = samples.findLast((s) => last.at - s.at >= IDLE_MS);
  return then && last.cpu - then.cpu < (last.at - then.at) / 1000 * IDLE_SHARE ? "idle" : null;
}

/** @param {Sample[]} samples from the start of the run to its end @returns {Use} nothing when nobody could look */
export function useOf(samples) {
  const [first] = samples, last = samples[samples.length - 1];
  if (!first || first === last) return {};
  const cpu = last.cpu - first.cpu, steal = last.steal - first.steal, waited = cpu + steal > 0 ? Math.round(steal / (cpu + steal) * 100) / 100 : 0;
  return { cpuSeconds: Math.round(cpu * 10) / 10, peakGb: Math.round(Math.max(...samples.map((s) => s.usedGb)) * 10) / 10, waitedForCpu: waited,
    ...(waited > DISTURBED ? { disturbed: true } : {}), ...(last.kills > first.kills ? { outOfMemory: true } : {}) };
}

/** The clock's limit of a run. @param {number} minutes */
export const longest = (minutes) => minutes * CLOCK_FACTOR;

/**
 * Looks at a VM while something runs in it. @template {{code: number, timedOut?: true}} T @param {Ctx} ctx @param {string} name
 * @param {{cores: number, minutes: number, clockMs?: number, signal?: AbortSignal}} room `minutes`: of all its cores; `clockMs`: another limit on the clock; `signal`: ends the run (GaveWay)
 * @param {(limits: {timeoutMs: number, endWhen: Promise<void>}) => Promise<T>} run its `code` is 125 when `endWhen` ended it @returns {Promise<T & Use>}
 */
export async function withLimits(ctx, name, { cores, minutes, clockMs = longest(minutes) * 60_000, signal }, run) {
  /** @type {Sample[]} */
  const samples = [];
  const look = async () => {
    const sample = parseSample((await runInVm(ctx, name, PROBE, { root: true, cwd: "/", timeoutMs: 60_000 })).stdout, Date.now());
    if (sample) samples.push(sample);
  };
  /** @type {Limit|null} */
  let limit = null, looking = false;
  /** @type {() => void} */
  let end = () => {};
  const endWhen = /** @type {Promise<void>} */ (new Promise((resolve) => { end = resolve; }));
  signal?.addEventListener("abort", end, { once: true });
  if (signal?.aborted) throw new GaveWay();
  await look();
  const stop = ctx.every(LOOK_MS, async () => {
    if (looking || limit) return;
    looking = true;
    await look();
    looking = false;
    limit = overLimit(samples, { cores, minutes });
    if (limit) end();
  });
  /** @type {T} */
  let ended;
  try { ended = await run({ timeoutMs: clockMs, endWhen }); } finally { stop(); }
  if (signal?.aborted) throw new GaveWay();
  await look();
  const why = ended.timedOut ? "clock" : ended.code === 125 ? limit : null;
  return { ...ended, ...(why ? { code: 124, timedOut: true, limit: why } : {}), ...useOf(samples) };
}

/** With less free disk than half of what is to stay free (minFreeDiskGb), and never under this, what runs in a VM ends: else everything on the
 *  machine stands still. Several builds write some GB between two looks. */
const STOP_GB = 5;
/** @param {number} minFreeDiskGb @returns {number} in GB */
export const leastWhileRunning = (minFreeDiskGb) => Math.max(STOP_GB, minFreeDiskGb / 2);

/**
 * Ends what runs in a VM before this machine's disk is full. That says nothing about the code, so it is an error (exit 3), not a red step.
 * @template {{code: number, timedOut?: true, tooMuch?: true}} T @param {Ctx} ctx @param {Promise<unknown>|undefined} endWhen what else ends it @param {(endWhen: Promise<unknown>) => Promise<T>} run @param {string} [log] where its output is @returns {Promise<T>}
 */
export async function withSpace(ctx, endWhen, run, log) {
  /** @type {number|null} */
  let left = null;
  /** @type {() => void} */
  let end = () => {};
  const isFull = /** @type {Promise<void>} */ (new Promise((resolve) => { end = resolve; }));
  const look = async () => {
    const free = await freeForVms(ctx), least = await vmOfMachine(ctx).then((vm) => leastWhileRunning(vm.minFreeDiskGb), () => STOP_GB);
    if (left !== null || free === null || free >= least) return;
    left = free;
    end();
  };
  const stop = ctx.every(LOOK_MS, look), cut = endWhen ? Promise.race([endWhen, isFull]) : isFull;
  let isCut = false;
  void cut.then(() => { isCut = true; }, () => {});
  /** @type {T} */
  let ended;
  try { ended = await run(cut); } finally { stop(); }
  const wasCut = isCut;
  // It may have failed for want of disk before anybody looked; its VM is still there, and so is what it wrote. What a limit has ended did not.
  if (ended.code !== 0 && !ended.timedOut && !ended.tooMuch && !wasCut) await look();
  if (left !== null && ended.code !== 0) throw new FactoryError(`only ${Math.floor(left)} GB are free on this machine's disk (factory settings --vm-free-disk says how many stay free): ${
    wasCut ? "the run in the VM was ended" : `the run in the VM failed (exit ${ended.code}), and that may be why`}${log ? `, its output is in ${log}` : ""}. Make room (factory cleanup, or factory vm clean), then run the command again`, 3);
  return ended;
}

/** Why a run was ended, for a line of text. @param {{limit?: unknown, cores?: number}} run @param {number} minutes @param {boolean} [together] the minutes were for several runs */
export const limitText = ({ limit, cores }, minutes, together = false) => limit === "cpu" ? `after ${together ? "all runs together" : "it"} had used ${minutes} min of ${cores} cores`
  : limit === "idle" ? `after it had done nothing for ${IDLE_MS / 60_000} min` : `after ${limit === "clock" ? longest(minutes) : minutes} min${together ? " of all runs together" : ""}`;
