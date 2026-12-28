// factory report: a report up the tree. The lead's goes to the manager, a developer's (--task)
// to its lead. A blocked receiver (a dialog open: herdr answers `is blocked (question)`) refuses
// hc send, and the sender cannot wait for a backoff itself: in project-c 043 a lead gave up
// after two tries and the job sat idle. This command retries with a backoff inside 8 minutes
// (REPORT_RETRY, under the sender's 10-minute Bash timeout) and, when it still fails, keeps the
// line as pendingReport in the sender's status file: factory status shows the lead's to the
// manager, the lead reads a developer's when its wait ends with that developer stopped.
import { join } from "node:path";
import { register } from "../cli.js";
import { findJob, readBoard } from "../board.js";
import { FactoryError } from "../errors.js";
import { hcList, isShell } from "../herdr.js";
import { jobNames } from "../names.js";
import { readText } from "../files.js";
import { parsePlanTasks } from "../plan.js";
import { repoRoot } from "../repo.js";
import { isFromBefore, keepMark } from "../restart.js";
import { REPORT_RETRY, sendWithRetry } from "../send.js";
import { clearPendingReport, readPendingReport, writeStatus } from "../status-file.js";

const USAGE = "usage: factory report <job> [--task <task>] <text...>";

/**
 * Why the report must not be sent now: the lead of a paused job is not woken, and in a terminal that is only a shell the text would run as a command.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} id @param {string|undefined} task @returns {Promise<{to: string|null, why: string}|null>}
 */
async function notNow(ctx, repo, id, task) {
  const board = await readBoard(repo), job = findJob(board, id);
  const to = task === undefined ? board.managerAddress ?? null : jobNames(job).lead;
  if (task !== undefined && await isFromBefore(repo, job, await ctx.herdrRun())) return { to, why: `${id} is paused since the restart` };
  // Without hc ls nobody knows: then it is sent as ever.
  const receiver = (await hcList(ctx).catch(() => [])).find((t) => to !== null && (t.address === to || t.name === to));
  return receiver && isShell(receiver) ? { to, why: `${to} is only a shell since the restart` } : null;
}

register("report", {
  summary: "A report up: the lead's to the manager, a developer's (--task) to its lead; hc send with retries, an undelivered one stays in the sender's status file",
  usage: "factory report <job> [--task <task>] <text...>",
  options: { task: { type: "string" } },
  async run(ctx, { positionals: [id, ...words], values }) {
    const text = words.join(" ");
    if (!id || !text.trim()) throw new FactoryError(USAGE, 2);
    const repo = await repoRoot(ctx);
    findJob(await readBoard(repo), id);
    const jobDir = join(repo, "factory/jobs", id);
    const task = /** @type {string|undefined} */ (values.task);
    // Only an exact task id of the plan: it names the status file, so nothing else may get in.
    if (task !== undefined) {
      const plan = (await readText(join(jobDir, "plan.md"))) ?? "";
      if (!parsePlanTasks(plan).some((t) => t.id === task)) throw new FactoryError(`no task ${task} in JOB/plan.md`, 2);
    }
    const agent = task === undefined ? "lead" : `developer-${task}`;
    const statusFile = join(jobDir, "status", `${agent}.json`);
    /** @type {string|null} the broken file's message when pendingReport could not be kept */
    let broken = null;
    /** A status write that fails (disk) only warns: the report itself matters more. A broken
     *  file is kept for the end: the report is sent first. @param {() => Promise<unknown>} write */
    const tryWrite = (write) => write().then(() => true, (/** @type {Error} */ e) => {
      if (e instanceof FactoryError && e.code === 3) broken = e.message;
      else ctx.err(`warning: could not write pendingReport to ${statusFile}: ${e.message}`);
      return false;
    });
    const kept = task === undefined ? "status/lead.json (pendingReport), factory status shows it to the manager; end your turn"
      : `status/${agent}.json (pendingReport), your lead reads it there; end your turn`;
    if (agent === "lead") await keepMark(ctx, repo, id);
    const wait = await notNow(ctx, repo, id, task);
    if (wait) {
      await tryWrite(() => writeStatus(ctx, jobDir, agent, { pendingReport: { text, to: wait.to, since: ctx.now().toISOString(), tries: 0, error: wait.why } }));
      throw new FactoryError(`report not sent: ${wait.why} – ${broken ? `it could not be kept: ${broken}` : `it stays in ${kept}`}`, 3,
        { sent: false, to: wait.to, tries: 0, error: wait.why, ...(task === undefined ? {} : { task }) });
    }
    let pendingWritten = false;
    const r = await sendWithRetry(ctx, {
      text, plan: REPORT_RETRY, label: "report",
      address: task === undefined
        ? async () => (await readBoard(repo)).managerAddress ?? null
        : async () => jobNames(findJob(await readBoard(repo), id)).lead,
      noAddress: "no managerAddress in factory/board.json",
      onFail: async ({ to, tries, error, since }) => {
        pendingWritten = await tryWrite(() => writeStatus(ctx, jobDir, agent, { pendingReport: { text, to, since, tries, error } }));
      },
      // The receiver may have answered the pending report while we waited (the manager's
      // hold/approve/rework, the lead's task merge clear it): sending it again would get it
      // answered twice.
      answered: async () => pendingWritten && !(await readPendingReport(jobDir, agent)),
    });
    const { to, tries, error } = r;
    const extra = task === undefined ? {} : { task };
    if (r.sent) {
      await tryWrite(async () => {
        const warning = await clearPendingReport(ctx, jobDir, agent);
        if (warning) ctx.err(`warning: ${warning}`);
      });
      return { data: { sent: true, to, tries, ...extra }, text: `sent to ${to}${tries > 1 ? ` after ${tries} tries` : ""}` };
    }
    if (r.answered) {
      return { data: { sent: false, answered: true, to, tries, ...extra },
        text: task === undefined ? "the manager already answered it from factory status; not sent again"
          : "the lead already answered it; not sent again" };
    }
    if (r.permanent) throw new FactoryError(`report not delivered: ${error} – rerun factory report with escalated permissions`
      + (broken ? ` (it could not be kept: ${broken})` : ""), 3, { sent: false, to, tries, error, ...extra });
    if (broken) throw new FactoryError(`report not delivered to ${to ?? "(no manager)"} after ${tries} tries: ${error} – `
      + `it could not be kept: ${broken}`, 3, { sent: false, to, tries, error, ...extra });
    throw new FactoryError(`report not delivered to ${to ?? "(no manager)"} after ${tries} tries: ${error} – it stays in ${kept}`, 3, { sent: false, to, tries, error, ...extra });
  },
});
