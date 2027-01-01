// The runs of factory test: one command, up to n times, with one time limit for all of them together.
import { appendFile } from "node:fs/promises";
import { exitText, secondsSince } from "./job-command.js";

/** @typedef {import("./run-step.js").Ended} Ended */
/** `limit`: the time limit ended the last of `runs` ("in"), or nothing was left of it for another one ("after").
 *  @typedef {{runs: {code: number, seconds: number, tooMuch?: true}[], seconds: number, limit: "in"|"after"|null}} Repeated */
/** `left`: ms until the limit; `isLast`: will there be no other run after one that ended like this?
 *  @typedef {(run: {n: number, left: number, isLast: (ended: Ended) => boolean}) => Promise<Ended>} RunOnce */

/**
 * Runs a command up to `repeat` times, until the first red run or, with `keepGoing`, to the end. Each run gets what is left of `minutes`.
 * @param {{log: string, minutes: number, repeat: number, keepGoing: boolean}} opts @param {RunOnce} runOnce @returns {Promise<Repeated>}
 */
export async function runRepeated({ log, minutes, repeat, keepGoing }, runOnce) {
  const started = Date.now();
  /** @type {Repeated["runs"]} */
  const runs = [];
  /** @type {Repeated["limit"]} */
  let limit = null;
  // A run that printed too much ends it: every further one would fill the log as much.
  const goesOn = (/** @type {Omit<Ended, "seconds">} */ { code, timedOut, tooMuch }) => !timedOut && !tooMuch && (keepGoing || code === 0);
  while (!limit && runs.length < repeat && (!runs.length || goesOn(runs[runs.length - 1]))) {
    const n = runs.length + 1, left = started + minutes * 60_000 - Date.now();
    if (left <= 0) {
      limit = "after";
      await appendFile(log, `\n# time limit: no run ${n}\n`);
      break;
    }
    // Before the run: after a signal nothing more is written, and the log still says which run it was.
    await appendFile(log, `\n# run ${n} of ${repeat}\n`);
    const { code, seconds, timedOut, tooMuch } = await runOnce({ n, left, isLast: (ended) => n === repeat || !goesOn(ended) });
    runs.push({ code, seconds, ...(tooMuch ? { tooMuch } : {}) });
    if (timedOut) limit = "in";
  }
  return { runs, seconds: secondsSince(started), limit };
}

/** How it ended, for a line of text. @param {Repeated} ran @param {{queue: string, minutes: number, repeat: number, keepGoing: boolean}} asked */
export function repeatedText({ runs, seconds, limit }, { queue, minutes, repeat, keepGoing }) {
  const red = runs.filter((r) => r.code !== 0).length, all = `${runs.length} ${runs.length === 1 ? "run" : "runs"}`, time = `${Math.round(seconds)} s`;
  return limit ? `time limit (${queue}, ${minutes} min) ${limit} run ${runs.length} of ${repeat}, ${runs.length - red} green: find out what hangs, or repeat less`
    : !red ? `green (${all}, ${time})`
      : keepGoing ? `red (${all}, ${red} red, ${time})`
        : `red (run ${runs.length} of ${repeat}, ${exitText(runs.at(-1))}, ${time})`;
}
