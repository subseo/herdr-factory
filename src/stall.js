// Which jobs stand still (factory watch)? src/idle.js answers "does any job work?" for the status; this
// looks at every job alone, because one stalled job next to a working one is not idle (project-a 067).
// And the autopilot's own step: a manager that ended its turn before it leaves everything standing.

/**
 * One active job as a round of the watch sees it: `lead` its terminal's herdr status or "not running", `leadName` the terminal,
 * `working` any terminal of the job works (a running check too), `updated` the newest status file's time,
 * `turns` the sum of its terminals' turn counters (a short turn between two rounds), `asked` a question of the job waits
 * for the human's answer, `night` the job is in a night run's scope and not parked: then its check and its `question` (the open q<n>) are the manager's step, `blocked` its terminals with a dialog, `stateCheck` its lead still has to get the restart line, `pendingReport` whose report did not arrive, `deadWait` nobody wakes it any more (src/based-on.js).
 * @typedef {{id: string, stage: string, waitingFor: string|null, lead: string, leadName: string, working: boolean, updated: number|null, turns: number, asked: boolean, night?: boolean, question?: string|null, blocked: string[], stateCheck?: boolean, pendingReport: "lead"|"developer"|null, deadWait?: {why: string, run: string}|null, mainBranch: string}} WatchJob
 * @typedef {{key: string, since: number, told: number|null}} Seen  since: the last movement; told: the last message
 */

export const EVERY_MS = 5 * 60_000;
export const STALL_MS = 15 * 60_000;
export const REPEAT_MS = 60 * 60_000;

/** These wait for something the board names. */
const QUIET = ["needs-human", "waiting", "queued"];

/** Why it stands still and what the manager runs. @param {WatchJob} j @returns {[string, string]} */
function reason(j) {
  const wake = `hc read ${j.leadName}, then hc send ${j.leadName} 'go on from your files'`;
  const decide = `factory status, then answer it with --night "<why>" or factory night park ${j.id} "<question>"`;
  if (j.night && j.stage === "needs-human") return [`it waits in the ${j.waitingFor} and nobody decided`, decide];
  if (j.night && j.question) return [`its question ${j.question} is open`, decide];
  if (j.stage === "merge-queue") return ["it is in the merge queue and nobody acts", "factory status, and do your open step"];
  // Before everything a lead has to do itself: a dead one can do nothing.
  if (j.lead === "not running") return ["the lead is not running", `factory job start ${j.id}`];
  if (j.deadWait) return [`it waits, but ${j.deadWait.why}`, j.deadWait.run];
  if (j.blocked.length) return [`${j.blocked.join(", ")} ${j.blocked.length > 1 ? "show" : "shows"} a dialog`, `hc read ${j.blocked[0]}, and tell the human`];
  if (j.stateCheck) return ["the lead did not get the message after the restart", `factory job start ${j.id}`];
  if (j.pendingReport === "lead") return ["a report to you was not delivered", "factory status, and answer it"];
  if (j.pendingReport === "developer") return ["a developer's report did not reach the lead", wake];
  if (j.stage === "merging") return ["it is merging and nobody acts",
    `hc read ${j.leadName}: ready: factory merge ${j.id}; no rebase yet: hc send ${j.leadName} 'rebase onto ${j.mainBranch} and rerun what changed'`];
  return [j.lead === "done" || j.lead === "idle" ? "the lead ended its turn" : `the lead is ${j.lead}`, wake];
}

/**
 * One round. Movement is a working terminal, a turn, a new status file time or another stage or lead status. The
 * time counts from the last movement this watch saw, not from the status file: a lead may
 * have worked for an hour without writing it. One line per stall, again after REPEAT_MS.
 * @param {Map<string, Seen>} before @param {WatchJob[]} jobs @param {number} nowMs @param {boolean} [merging] a job merges, also one that is not in `jobs` (paused)
 * @returns {{state: Map<string, Seen>, lines: {id: string, text: string}[]}}
 */
export function stallStep(before, jobs, nowMs, merging = jobs.some((j) => j.stage === "merging")) {
  const state = new Map();
  const lines = [];
  for (const j of jobs) {
    const key = [j.stage, j.waitingFor, j.lead, j.updated, j.turns].join("|");
    const last = before.get(j.id);
    // A job behind a merging one waits for its turn; if that one stalls, it gets the line.
    const nightStep = j.night && (j.stage === "needs-human" || !!j.question);
    const quiet = !nightStep && !j.deadWait && (QUIET.includes(j.stage) || j.asked) || (j.stage === "merge-queue" && merging);
    if (!last || last.key !== key || j.working || quiet) { state.set(j.id, { key, since: nowMs, told: null }); continue; }
    const due = nowMs - last.since >= STALL_MS && (last.told === null || nowMs - last.told >= REPEAT_MS);
    if (due) {
      const [why, run] = reason(j);
      lines.push({ id: j.id, text: `stalled: ${j.id} – ${why}, for ${Math.floor((nowMs - last.since) / 60_000)} min. Run: ${run}` });
    }
    state.set(j.id, due ? { ...last, told: nowMs } : last);
  }
  return { state, lines };
}

/** `owed`: how many turns of the manager messages about checks may still cause (withOwnTurn).
 *  @typedef {{key: string, since: number, told: number|null, turn: number, owed: number}} SeenStep */

/**
 * The same for the autopilot's step that waits for the manager. A turn of the manager starts the 15 minutes again,
 * but the message itself causes one: only another step (`key`) resets `told`, so a step it cannot do comes once an hour.
 * @param {SeenStep|null} before @param {{why: string, run: string}|null} step @param {{working: boolean, turn: number}} manager @param {number} nowMs
 * @returns {{state: SeenStep|null, line: {id: string, text: string}|null}}
 */
export function autopilotStall(before, step, manager, nowMs) {
  if (!step) return { state: null, line: null };
  const key = `${step.why}|${step.run}`;
  const last = before?.key === key ? before : null;
  const turns = before ? manager.turn - before.turn : 0, left = (before?.owed ?? 0) - turns;
  const moved = turns < 0 || left < 0;
  const seen = { key, turn: manager.turn, owed: moved ? 0 : left };
  if (!last || manager.working || moved) return { state: { ...seen, since: nowMs, told: last?.told ?? null }, line: null };
  const { since, told } = last;
  if (nowMs - since < STALL_MS || (told !== null && nowMs - told < REPEAT_MS)) return { state: { ...seen, since, told }, line: null };
  return { state: { ...seen, since, told: nowMs }, line: { id: "autopilot",
    text: `stalled: autopilot – ${step.why}, for ${Math.floor((nowMs - since) / 60_000)} min. Run: ${step.run}` } };
}

/**
 * The state after a delivered message with nothing but lines about checks. The one turn it causes is no movement of the autopilot's step, also
 * when it shows a round later: a check case every few minutes would put the alarm off for ever.
 * @param {SeenStep|null} state @returns {SeenStep|null}
 */
export const withOwnTurn = (state) => state && { ...state, owed: state.owed + 1 };
