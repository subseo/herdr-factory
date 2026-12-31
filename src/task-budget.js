// The budget of a task's check: which of its test steps run now, and which are left for the job's check. By the usual time of each step, the
// quick ones first. A left-out step is always named: green without it says nothing about it.
import { stepKey } from "./affected.js";

/** @typedef {import("./affected.js").Step} Step */
/** A step the job's check has to run. `usual`: seconds, null when nobody knows; `ran`: the smaller choice of its specs that did run.
 *  @typedef {{component: string|null, kind: "test"|"e2e", command: string, usual: number|null, ran?: {specs: number, of: number}}} Later */

/**
 * @param {Step[]} steps
 * @param {{minutes: number, usual: Map<string, number>, inTask: (step: Step) => "always"|"never"|undefined, free: (step: Step) => boolean,
 *   fewer: (step: Step, seconds: number) => Step|null}} opts `minutes`: 0 is off; `usual`: seconds by stepKey; `free`: runs whatever it takes and
 *   uses no room; `fewer`: a smaller choice of a step's tests for the seconds that are left, null when there is none
 * @returns {{steps: Step[], later: Later[]}} both in the order of the check
 */
export function withinBudget(steps, { minutes, usual, inTask, free, fewer }) {
  if (minutes === 0) return { steps, later: [] };
  /** What becomes of the steps that do not simply run. @type {Map<Step, {step: Step|null, later: Later}>} */
  const left = new Map();
  /** @param {Step} step @param {Step|null} [small] */
  const leave = (step, small = null) => {
    const { component, command } = step, kind = /** @type {"test"|"e2e"} */ (step.kind);
    left.set(step, { step: small, later: { component, kind, command, usual: usual.get(stepKey(step)) ?? null,
      ...(small?.picked ? { ran: { specs: small.picked.specs, of: small.picked.of } } : {}) } });
  };
  /** Its usual time, or the share of it for a choice of its specs. @param {Step} step @param {number} whole */
  const share = ({ picked }, whole) => picked && picked.of > 0 ? whole * picked.specs / picked.of : whole;
  let room = minutes * 60;
  /** @type {{step: Step, whole: number, seconds: number}[]} */
  const timed = [];
  for (const step of steps) {
    if ((step.kind !== "test" && step.kind !== "e2e") || free(step)) continue;
    const rule = inTask(step), whole = usual.get(stepKey(step));
    if (rule === "never") leave(step);
    // Without a time nobody knows that it is too long: it runs, and then there is one.
    else if (rule !== "always" && whole !== undefined) timed.push({ step, whole, seconds: share(step, whole) });
  }
  for (const { step, whole, seconds } of timed.sort((a, b) => a.seconds - b.seconds)) {
    if (seconds <= room) {
      room -= seconds;
      continue;
    }
    const small = fewer(step, room);
    leave(step, small);
    if (small) room = Math.max(0, room - share(small, whole));
  }
  return { steps: steps.flatMap((step) => { const l = left.get(step); return !l ? [step] : l.step ? [l.step] : []; }),
    later: steps.flatMap((step) => left.get(step)?.later ?? []) };
}
