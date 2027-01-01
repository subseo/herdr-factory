// factory watch: tells the manager about a job, or a step of the autopilot, that stands still. In project-a a lead ended its turn
// while a reviewer ran and a report got lost in a dialog: 3.5 hours passed until the human looked.
// A running check counts as work, so it also tells of a step that is slow, a check that waits long for a slot, and what an ended run left running.
// It runs without a model in its own terminal (src/watch-start.js), only sends messages, and never restarts an agent, ends a process or answers a dialog. On the board
// it changes one thing: once nothing has been at work for a while it asks for the check of staging that runs what the merges left out.
import { realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { register } from "../cli.js";
import { findJob, readBoard, takeBoardNotes } from "../board.js";
import { deadWait } from "../based-on.js";
import { caseKeys, checkLines } from "../check-watch.js";
import { loadConfig } from "../config.js";
import { holdsSlot, isActive } from "./job.js";
import { hcList } from "../herdr.js";
import { isFromBefore } from "../restart.js";
import { repoLeftovers } from "../leftovers.js";
import { isJobTerminal, jobNames } from "../names.js";
import { repoRoot } from "../repo.js";
import { activeNight, inScope } from "../night.js";
import { machineChecks } from "../running-checks.js";
import { isOpen } from "../release-state.js";
import { startRelease } from "../release.js";
import { goOn, startStagingCheck } from "../staging-check.js";
import { autopilotStall, EVERY_MS, stallStep, withOwnTurn } from "../stall.js";
import { findWatch } from "../watch-start.js";
import { checkDue, queueClosed, waitsForQuiet, wantCheck } from "../staging.js";
import { tellManager } from "../tell-manager.js";
import { autopilotStep } from "./next.js";
import { readJobs } from "./status.js";

/** @typedef {import("../ctx.js").Ctx} Ctx */

/** So long nothing may be at work before staging is checked for what its merges left out: who builds one job after the other gets no check of everything after each. */
const QUIET_MS = 30 * 60_000;

/** The active jobs as src/stall.js wants them, without those a restart paused (readJobs): they wait for the human. @param {Ctx} ctx @param {string} repo @param {import("../board.js").Board} board @param {Awaited<ReturnType<typeof hcList>>} live @param {string} mainBranch @returns {Promise<import("../stall.js").WatchJob[]>} */
async function watchJobs(ctx, repo, board, live, mainBranch) {
  const { jobs, idleJobs } = await readJobs(ctx, repo, board, live);
  const night = activeNight(board, ctx.now()), run = await ctx.herdrRun();
  return Promise.all(idleJobs.map(async (idle) => {
    const j = /** @type {(typeof jobs)[number]} */ (jobs.find((x) => x.id === idle.id));
    const job = findJob(board, idle.id), names = jobNames(job);
    const own = live.filter((t) => t.name && isJobTerminal(names, t.name, true));
    // A check runs in a tests terminal, which says no status: as long as it is live, the job works.
    const checking = own.some((t) => t.name === names.tests || t.name?.startsWith(`${names.tests}-`));
    return { ...idle, leadName: names.lead, mainBranch, deadWait: deadWait(board, job), working: idle.working || checking,
      turns: own.reduce((sum, t) => sum + (Number(t.turn) || 0), 0),
      asked: board.questions.some((q) => q.job === idle.id && q.answer === null),
      question: board.questions.find((q) => q.job === idle.id && q.answer === null)?.id ?? null,
      // A check of a job from before the restart waits for the human, at night too.
      night: !!night && inScope(night, idle) && !job.parked && !await isFromBefore(repo, job, run),
      stateCheck: job.stateCheck === true,
      blocked: own.filter((t) => t.status === "blocked").map((t) => String(t.name)),
      pendingReport: j.pendingReport ? "lead" : j.tasks.some((t) => t.pendingReport) ? "developer" : null };
  }));
}

/** What the watch did about this repo's checks, as keys of their cases. Only in its memory: after a restart it tells a case that still goes on
 *  once more. @typedef {{told: Set<string>, notified: Set<string>}} Cases `notified`: not delivered, and the human was notified */

/** The lines about this repo's checks that are due. It takes the keys of cases that are over out of `cases`, so the sets do not grow for ever.
 *  @param {Ctx} ctx @param {string} repo @param {import("../board.js").Board} board @param {Cases} cases */
async function checksDue(ctx, repo, board, cases) {
  const machine = await machineChecks(ctx, { usual: true });
  const checks = { ...machine, left: await repoLeftovers(ctx, machine, repo) };
  const going = caseKeys(checks);
  for (const keys of [cases.told, cases.notified]) for (const key of keys) if (!going.has(key)) keys.delete(key);
  /** Not jobNames: it makes up a name for a job without a lead. @param {string} id a check may run for a job that is not on the board any more */
  const leadOf = (id) => board.jobs.find((j) => j.id === id)?.lead ?? null;
  return checkLines(cases.told, checks, { repo: await realpath(repo), leadOf });
}

register("watch", {
  summary: "Tells the manager about a job or an autopilot step that stands still for 15 minutes, a slow check step, a long wait for a slot and leftover processes; job start and auto on run it in its own terminal",
  usage: "factory watch",
  async run(ctx) {
    const repo = await repoRoot(ctx);
    const other = (await findWatch(ctx, repo).catch(() => null))?.terminal;
    if (other && other.address !== ctx.env.HC_TERMINAL_ID)
      return { data: { running: other.address }, text: `factory watch already runs (${other.address})` };
    /** @type {Map<string, import("../stall.js").Seen>} */
    let state = new Map();
    /** @type {import("../stall.js").SeenStep|null} */
    let auto = null;
    /** @type {Map<string, number>} the stall (its `since`) of each job, and of the autopilot, the human was notified of */
    const notified = new Map();
    /** @type {Cases} */
    const cases = { told: new Set(), notified: new Set() };
    /** Since when nothing is at work, queued or ready to start. @type {number|null} */
    let quiet = null;
    for (;;) {
      try {
        const board = await readBoard(repo);
        for (const note of takeBoardNotes()) ctx.err(`factory watch: ${note}`);
        const report = board.night && !board.night.reported; // the run's end and its report are steps too
        const config = await loadConfig(repo);
        if (!board.auto.on && !report && !checkDue(board, config) && !waitsForQuiet(board, config) && !isOpen(board.release) && !board.jobs.some((j) => isActive(j.stage))) return { data: { ended: true }, text: "no active job: factory watch ends" };
        // One that a reboot cut off comes back.
        for (const w of await goOn(ctx, repo)) ctx.err(`factory watch: ${w}`);
        const notReleased = board.release?.why ? null : await startRelease(ctx, repo);
        if (notReleased) ctx.err(`factory watch: ${notReleased}`);
        const live = await hcList(ctx);
        const step = stallStep(state, await watchJobs(ctx, repo, board, live, config.mainBranch), ctx.now().getTime(), board.jobs.some((j) => j.stage === "merging") || queueClosed(board, config) !== null);
        state = step.state;
        const manager = live.find((t) => t.address === board.managerAddress);
        // Its own catch: a backlog that cannot be read must not hide a stalled job.
        let unread = false;
        const next = await autopilotStep(ctx, repo, board, config).catch((e) => { ctx.err(`factory watch: ${e.message}`); unread = true; return null; });
        const atWork = unread || next !== null || board.queue.length > 0 || isOpen(board.release) || board.jobs.some((j) => holdsSlot(j.stage));
        quiet = atWork || !waitsForQuiet(board, config) ? null : quiet ?? ctx.now().getTime();
        if (quiet !== null && ctx.now().getTime() - quiet >= QUIET_MS) {
          await wantCheck(ctx, repo, "nothing has been at work for 30 minutes, and merges left steps to it");
          const notStarted = await startStagingCheck(ctx, repo);
          if (notStarted) ctx.err(`factory watch: ${notStarted}`);
        }
        const own = autopilotStall(auto, next,
          { working: manager?.status === "working", turn: Number(manager?.turn) || 0 }, ctx.now().getTime());
        auto = own.state;
        const stalled = own.line ? [...step.lines, own.line] : step.lines;
        // Its own catch, as above: whatever cannot be read about the checks must not hide a stalled job.
        const checks = await checksDue(ctx, repo, board, cases).catch((e) => { ctx.err(`factory watch: ${e.message}`); return []; });
        const lines = [...stalled, ...checks];
        if (!lines.length || await tellManager(ctx, repo, lines.map((l) => l.text).join("\n"))) {
          for (const { key } of checks) cases.told.add(key);
          if (checks.length && !stalled.length) auto = withOwnTurn(auto);
        } else {
          // Not told: the next round tries again. The human hears of each stall, and of each case of a check, once.
          const since = (/** @type {string} */ id) => (id === "autopilot" ? auto : state.get(id))?.since ?? 0;
          const fresh = [...stalled.filter((l) => notified.get(l.id) !== since(l.id)), ...checks.filter((l) => !cases.notified.has(l.key))];
          for (const { id } of stalled) {
            notified.set(id, since(id));
            const seen = state.get(id);
            if (seen) state.set(id, { ...seen, told: null });
            else if (auto) auto = { ...auto, told: null };
          }
          for (const { key } of checks) cases.notified.add(key);
          // Without notify-send this is exit 127, nothing more.
          if (fresh.length) await ctx.run("notify-send", ["--app-name=factory", `factory: ${basename(repo)}`, fresh.map((l) => l.text).join("\n")]);
        }
      } catch (e) {
        // hc or the board does not answer: no false alarm, the next round looks again.
        ctx.err(`factory watch: ${/** @type {Error} */ (e).message}`);
      }
      await ctx.sleep(EVERY_MS);
    }
  },
});
