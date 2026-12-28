// Is the factory idle? No terminal of an active job works and no status file changed for a while:
// then `factory status` and the panel say so, and why. The time matters because herdr shows a lead
// as done while its background subagents (reviewers, the designer) still work and write status.
// mod/main.js has a copy of IDLE_MS and idleOf (test/mod.test.js checks they agree): keep each one
// expression whose lines end in no ";" but the last.

/**
 * @typedef {{id: string, stage: string, waitingFor: string|null, lead: string, working: boolean, updated: number|null}} IdleJob
 * One active job: `lead` is its lead terminal's herdr status or "not running"; `working` is true when
 * any live terminal of the job is "working" or its designer's state is "working"; `updated` the newest `updated` time (ms) of its status files.
 */

export const IDLE_MS = 10 * 60 * 1000;

/**
 * @param {IdleJob[]} jobs the active jobs @param {number} nowMs
 * @returns {{minutes: number|null, reasons: string[]}|null} null while anything works or changed lately
 */
export const idleOf = (jobs, nowMs) => {
  // A live lead without any status file has just started: that is work, not idle.
  if (!jobs.length || jobs.some((j) => j.working || (j.updated === null && j.lead !== "not running"))) return null
  const times = jobs.map((j) => j.updated).filter((t) => typeof t === "number")
  const newest = times.length ? Math.max(...times) : null
  if (newest !== null && nowMs - newest < IDLE_MS) return null
  return { minutes: newest === null ? null : Math.floor((nowMs - newest) / 60000),
    reasons: jobs.map((j) => j.stage === "needs-human" ? `${j.id} needs the human (${j.waitingFor})`
      : j.stage === "waiting" ? `${j.id} waits for ${j.waitingFor}`
      : j.stage === "merge-queue" ? `${j.id} is in the merge queue`
      : j.stage === "merging" ? `${j.id} is merging`
      : `${j.id}: lead ${j.lead}`) }
};
