// The rules of a night run (Board.night): one bounded order the manager works through alone while the human is
// away. This module only answers questions about the board and the backlog; the commands change them.

import { capState } from "./capabilities.js";
import { stagingOf } from "./staging.js";

/** @typedef {import("./board.js").Board} Board */
/** @typedef {import("./board.js").Job} Job */
/** @typedef {import("./board.js").Night} Night */
/** @typedef {import("./backlog.js").BacklogLine} BacklogLine */

/** Job.waitingFor of a job parked while it worked: no check to approve, only a question to answer. */
export const PARKED = "parked";

/** The run that is on now, or null. @param {Board} board @param {Date} now @returns {Night|null} */
export function activeNight(board, now) {
  const n = board.night;
  return n && !n.ended && (!n.until || now.getTime() < Date.parse(n.until)) ? n : null;
}

/** @param {Night} night @param {{id: string}} job */
export const inScope = (night, job) => night.jobs.includes(job.id);

/** The run's backlog lines: the capability's or the fixed titles, and every line those wait for. @param {Pick<Night, "cap"|"titles">} night @param {BacklogLine[]} lines */
export function scopeLines(night, lines) {
  const all = lines.filter((l) => !l.triage);
  const titles = new Set(night.titles.map((t) => t.toLowerCase()));
  const scope = new Set(all.filter((l) => (night.cap !== null && l.cap === night.cap) || titles.has(l.title.toLowerCase())));
  // A Set grows while it is walked: a line added here is looked at too.
  for (const l of scope) for (const t of l.after) for (const p of all) if (p.title.toLowerCase() === t.toLowerCase()) scope.add(p);
  return all.filter((l) => scope.has(l));
}

/** A tag bracket left in the text, because another bracket came after it: it does not count as a tag, but someone meant it. */
const LOST_TAG = /\([^()]*(?:cap:|\bdesign\b|\bdiagnose\b|spec[\s-]*check)[^()]*\)/i;

/** A plain open line may fill a free slot of a run: none the human asked to look at, none that may end in a question to them (a bug job), none of a capability. @param {BacklogLine} l */
export const canFill = (l) => l.mark === " " && !l.triage && !l.cap && !l.design && !l.specCheck && !l.diagnose && !LOST_TAG.test(l.feature);

/** A job of a run goes before one that only fills a slot of that run. @param {Job|undefined} me @param {Job} other */
export const goesBefore = (me, other) => !!me?.night && !me.fill && !!other.fill && other.night === me.night;

/** The jobs that wait for the human and so stop new ones; a run is not stopped by its fill jobs. @param {Board} board @param {Night|null} night */
export const waitingForHuman = (board, night) => board.jobs.filter((j) => j.stage === "needs-human" && !(night && j.fill));

/** Who gets a free check or app slot first (src/slots.js): 1 a merging job, 3 a fill job while its run is on, 2 every other.
 *  @param {Board} board @param {Job} job @param {Date} now @returns {1|2|3} */
export function slotRank(board, job, now) {
  if (job.stage === "merging") return 1;
  return job.fill && job.night && job.night === activeNight(board, now)?.run ? 3 : 2;
}

/**
 * A fill job starts only while another slot stays free for the run. Jobs that come back to their slot count too, or the
 * run ends up above maxParallel: a fill job that waits, and a job whose question the human may answer any minute (a
 * parked one stays until the morning).
 * @param {Board} board @param {number} maxParallel @param {(stage: string) => boolean} holdsSlot
 */
export const roomToFill = (board, maxParallel, holdsSlot) => maxParallel - board.jobs.filter((j) =>
  holdsSlot(j.stage) || (j.fill && j.stage === "waiting") || (j.stage === "needs-human" && !j.parked)).length >= 2;

/**
 * What the autopilot starts next in a run, or null: a line of the run, else what fills a free slot: a fill job whose
 * start failed (`queued`), then a new line.
 * @param {Board} board @param {Night} night @param {BacklogLine[]} ready @param {BacklogLine[]} scope @param {number} maxParallel
 * @param {(stage: string) => boolean} holdsSlot @returns {{line: BacklogLine, fill: boolean, queued?: undefined}|{line?: undefined, fill: true, queued: string}|null}
 */
export function nextNightLine(board, night, ready, scope, maxParallel, holdsSlot) {
  const own = ready.find((l) => scope.includes(l));
  if (own) return { line: own, fill: false };
  // Here every waiting job counts: a night must not leave one question after the other behind.
  if (night.only || !roomToFill(board, maxParallel, holdsSlot) || waitingForHuman(board, null).length >= maxParallel) return null;
  const queued = board.queue.find((id) => board.jobs.some((j) => j.id === id && j.fill));
  if (queued) return { fill: true, queued };
  const line = ready.find(canFill);
  return line ? { line, fill: true } : null;
}

const isOver = (/** @type {Job} */ j) => ["merged", "split"].includes(j.stage);

/** The job waits for a parked one, directly or through another waiting job (it builds on that job's branch): nothing moves it tonight.
 *  @param {Board} board @param {Job} job @param {Set<string>} [seen] @returns {boolean} */
function behindParked(board, job, seen = new Set()) {
  if (job.stage !== "waiting" || seen.has(job.id)) return false;
  const other = board.jobs.find((j) => j.id === job.waitingFor);
  return !!other && (!!other.parked || behindParked(board, other, seen.add(job.id)));
}

/** So many repairs of one red staging may be merged in a run; then the fault is one for the human. */
const REPAIRS = 2;

/**
 * Why staging keeps the run from merging anything more, or null. Until then the jobs in the merge queue wait for a repair, and the run with them.
 * @param {Board} board @returns {string|null}
 */
function stagingStuck(board) {
  const { red, failed, running } = stagingOf(board), night = board.night;
  if (failed && !running) return "the check of staging could not run";
  if (!red || !night) return null;
  const repairs = board.jobs.filter((j) => j.repair && inScope(night, j)), parked = repairs.find((j) => j.parked), merged = repairs.filter((j) => j.stage === "merged" && (j.mergedAt ?? "") > red.at).length;
  if (parked) return `staging is red and its repair ${parked.id} waits for the human`;
  return merged >= REPAIRS ? `staging is still red after ${merged} repairs` : null;
}

/**
 * Why nothing is left to do in the run, or null. A line behind a parked or dropped one cannot start tonight.
 * @param {Board} board @param {BacklogLine[]} lines @param {(jobId: string) => boolean} merged @param {number} maxParallel
 * @returns {string|null}
 */
export function nightDone(board, lines, merged, maxParallel) {
  const night = board.night;
  if (!night) return null;
  const blocked = stagingStuck(board);
  if (blocked) return blocked;
  const scope = scopeLines(night, lines);
  // A fill job is the run's own once a line of the run comes after its line.
  const jobs = board.jobs.filter((j) => inScope(night, j) && (!j.fill || scope.some((l) => l.jobId === j.id)));
  if (jobs.some((j) => !isOver(j) && !j.parked && j.stage !== "queued" && !behindParked(board, j))) return null;
  const parked = jobs.filter((j) => j.parked).length;
  if (parked && parked >= maxParallel) return `${parked} job${parked === 1 ? " is" : "s are"} parked and nothing runs`;
  if (jobs.some((j) => j.stage === "queued")) return null;
  /** Lines that will not merge tonight. @type {Set<BacklogLine>} */
  const stuck = new Set(scope.filter((l) => (l.mark === "x" ? !l.jobId || !merged(l.jobId) : l.mark !== " " && !(l.splitInto && capState(lines, l.splitInto, merged).done))));
  for (let before = -1; before !== stuck.size;) {
    before = stuck.size;
    for (const l of scope) if (l.mark === " " && l.after.some((t) => [...stuck].some((s) => s.title.toLowerCase() === t.toLowerCase()))) stuck.add(l);
  }
  return scope.some((l) => l.mark === " " && !stuck.has(l)) ? null : "every line is merged or parked";
}

/** The next time it is `HH:MM` in local time, or null. @param {string} text @param {Date} now @returns {Date|null} */
export function parseUntil(text, now) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  const at = new Date(now);
  at.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at;
}

/** Ends the run and gives the autopilot back as it was. Call it inside the board lock. @param {Board} b @param {string} at @param {string} why */
export function endNight(b, at, why) {
  if (!b.night || b.night.ended) return;
  b.night.ended = at;
  b.night.why = why;
  b.auto = b.night.autoBefore;
}
