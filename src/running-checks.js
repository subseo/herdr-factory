// What runs and what waits in the slots of this machine, over all projects: for factory checks, factory status and factory watch.
// It only looks: it takes no lock and removes nothing.
import { stepKey } from "./affected.js";
import { POOLS } from "./queues.js";
import { liveHolders, slotWaiters } from "./slots.js";
import { stepTimes } from "./step-times.js";
import { isPatient, poolState } from "./vm-pool.js";

/** @typedef {import("./slots.js").Work} Work */
/** One that runs or waits. `since`: when the current run, or this wait, began (epoch ms); `seconds`: how long that is by `ctx.now()`; `usual`: median
 *  seconds of the step's newest runs in its repo that were green or hit the time limit, null: not known or not asked; `work` null: an older
 *  factory does not say; `fill`: it waits as a fill job; `queue` vm: a microVM of `cores` cores.
 *  @typedef {{project: string|null, job: string, task: string|null, queue: "short"|"mid"|"long"|"app"|"vm", cores?: number, work: Work|null, since: number, seconds: number,
 *    usual: number|null, fill: boolean}} Entry */

/** The slot pools: one per queue, and the one of factory live. */
const SLOTS = /** @type {[Entry["queue"], string][]} */ ([...Object.entries(POOLS), ["app", "app"]]);
/** Is it a step of a check? factory live, factory test and the VM of everything before the tests hold room too, and no result file knows a usual time of theirs. @param {Work} work */
const isCheckStep = ({ step }) => ["gate", "test", "e2e"].includes(step.kind);

/** Fills in `usual`. The result files of a project are read once: there are hundreds. @param {Entry[]} entries */
async function addUsual(entries) {
  /** @type {Map<string, Map<string, number>>} */
  const medians = new Map();
  for (const entry of entries) {
    const { project, work } = entry;
    if (!project || !work || !isCheckStep(work)) continue;
    // A step takes another time in a VM.
    const vm = entry.queue === "vm", from = `${vm} ${project}`, known = medians.get(from) ?? new Map((await stepTimes(project, { vm })).map((t) => [stepKey(t), t.median]));
    medians.set(from, known);
    entry.usual = known.get(stepKey(work.step)) ?? null;
  }
}

/**
 * Every check step, test run and live run that holds or waits for a slot on this machine, longest first.
 * @param {Pick<import("./ctx.js").Ctx, "home" | "now">} ctx @param {{usual: boolean}} opts `usual`: also read what the steps usually take
 * @returns {Promise<{running: Entry[], waiting: Entry[]}>}
 */
export async function machineChecks(ctx, { usual }) {
  const now = ctx.now().getTime();
  /** @param {Entry["queue"]} queue @param {Pick<Entry, "project"|"job"|"task"|"work">} who @param {number} since @param {boolean} fill @returns {Entry} */
  const entry = (queue, { project, job, task, work }, since, fill) =>
    ({ project, job, task, queue, work, since, seconds: Math.max(0, Math.floor((now - since) / 1000)), usual: null, fill });
  /** @type {Entry[]} */
  const running = [];
  /** @type {Entry[]} */
  const waiting = [];
  for (const [queue, pool] of SLOTS) {
    // The waiters first: one that gets its slot meanwhile is seen twice. The other way round nobody would name its run, and what it started would
    // look left over.
    for (const w of await slotWaiters(ctx.home, pool)) waiting.push(entry(queue, w, w.queued, w.fill));
    for (const h of await liveHolders(ctx.home, pool))
      running.push(entry(queue, h, [h.runSince, h.since].map((t) => Date.parse(t)).find(Number.isFinite) ?? now, false));
  }
  const vms = await poolState(ctx);
  for (const w of vms.waiting) waiting.push({ ...entry("vm", { ...w, work: w.work ?? null }, w.queued, isPatient(w)), cores: w.cores });
  for (const h of vms.running) running.push({ ...entry("vm", { ...h, work: h.work ?? null }, h.began, false), cores: h.cores });
  if (usual) await addUsual([...running, ...waiting]);
  const longestFirst = (/** @type {Entry} */ a, /** @type {Entry} */ b) => a.since - b.since;
  return { running: running.sort(longestFirst), waiting: waiting.sort(longestFirst) };
}

/** A time in a text: whole minutes, under one minute whole seconds. @param {number} seconds */
export const timeText = (seconds) => seconds < 60 ? `${Math.floor(seconds)} s` : `${Math.floor(seconds / 60)} min`;

/** What it runs, as a text names it: `ui e2e`, `repo gate`, `factory test`. @param {Pick<Entry, "work">} entry */
export const stepText = ({ work }) => !work ? "step not known (older factory)" : isCheckStep(work) ? `${work.step.component ?? "repo"} ${work.step.kind}` : work.step.kind;

/** The one line about all of them; null when none runs or waits. @param {{running: Entry[], waiting: Entry[]}} checks as machineChecks gives them */
export const checksLine = ({ running, waiting }) => !running.length && !waiting.length ? null
  : `checks: ${running.length} running, ${waiting.length} waiting${running.length ? `, longest ${timeText(running[0].seconds)}` : ""}`;
