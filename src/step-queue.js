// Which queue fits a check step by its measured time, and which `queue` values factory/project.json does not have yet. Read by
// factory doctor (hints) and written by factory config --queue: the value stays in the file, a check never guesses it.
import { stepKey, stepsFor } from "./affected.js";
import { oneLine } from "./files.js";
import { addKey } from "./project-file.js";
import { placeOf } from "./queues.js";
import { stepTimes } from "./step-times.js";

/** @typedef {import("./config.js").Queue} Queue */
/**
 * A step of today's config. `median` and `runs`: of today's command. `fits`: the queue for that time, null for a gate (it has none
 * worth changing) and with fewer than MIN_RUNS runs.
 * @typedef {{component: string|null, kind: "gate"|"test"|"e2e", command: string, queue: Queue, median: number|null, runs: number, fits: Queue|null}} MeasuredStep
 */
/** factory/project.json as written, of any shape validateConfig accepts. any: the user's JSON. @typedef {Record<string, any>} RawProject */

/** A step's queue is judged only from this many runs on. */
export const MIN_RUNS = 3;

/** Up to 3 min in seconds: 170 s, which belongs in mid, would read "3 min", the start of long. @param {number} seconds */
export const duration = (seconds) => Math.round(seconds) <= 180 ? `${Math.round(seconds)} s` : `${Math.round(seconds / 60)} min`;

/** @param {number} median seconds @returns {Queue} */
const fitting = (median) => median < 30 ? "short" : median < 180 ? "mid" : "long";

/** Every gate, test and e2e step, in the order of the config. @param {string} repo @param {import("./config.js").ProjectConfig} config @returns {Promise<MeasuredStep[]>} */
export async function measuredSteps(repo, config) {
  const times = new Map((await stepTimes(repo, { vm: config.vm !== null })).map((t) => [stepKey(t), t]));
  return stepsFor(config, [], { full: true }).flatMap(({ component, kind, command }) => {
    if (kind === "setup" || kind === "build") return [];
    const { median = null, runs = 0 } = times.get(stepKey({ component, kind, command })) ?? {};
    // Only a setup and a build have no queue.
    const queue = /** @type {Queue} */ (placeOf(config, { component, kind }).queue);
    return [{ component, kind, command, queue, median, runs, fits: kind === "gate" || median === null || runs < MIN_RUNS ? null : fitting(median) }];
  });
}

/** The component of a step in `raw`, never a property every object has. @param {RawProject} raw @param {string|null} name */
const componentOf = (raw, name) => name !== null && Object.hasOwn(raw.components ?? {}, name) ? raw.components[name] : null;

/** The steps without a value in the file whose fitting queue is known. @param {RawProject} raw @param {MeasuredStep[]} steps */
export const missingQueues = (raw, steps) => steps.filter((s) => {
  const c = componentOf(raw, s.component);
  return c && s.fits !== null && !Object.hasOwn(c.queue ?? {}, s.kind);
});

/** Writes one step's queue into `raw`. @param {RawProject} raw @param {{component: string|null, kind: string}} step @param {Queue} queue */
export function setQueue(raw, { component, kind }, queue) {
  const c = componentOf(raw, component);
  if (!c) return;
  if (Object.hasOwn(c, "queue")) c.queue = { ...c.queue, [kind]: queue };
  else addKey(c, "queue", { [kind]: queue });
}

/** Writes the fitting queue of each step into `raw`. @param {RawProject} raw @param {MeasuredStep[]} steps */
export function fillQueues(raw, steps) {
  for (const s of steps) if (s.fits) setQueue(raw, s, s.fits);
}

/** `ui test short (2 s), storage test mid (48 s)`. @param {MeasuredStep[]} steps */
export const queuesLine = (steps) => steps.map((s) => `${oneLine(s.component)} ${s.kind} ${s.fits} (${duration(s.median ?? 0)})`).join(", ");
