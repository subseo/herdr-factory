// After a restart of the machine, the desktop session or herdr, herdr brings the agents back, and each waits at its prompt. Their jobs are
// paused then: nothing works until the human starts it (factory job start), and each agent looks at its state first (factory job state).
// This is the one place that says which jobs are paused.
import { join } from "node:path";
import { findJob, readBoard, updateBoard } from "./board.js";
import { FactoryError } from "./errors.js";
import { hcList, isShell } from "./herdr.js";
import { reopenLead } from "./lead-start.js";
import { jobNames } from "./names.js";
import { sendToLead } from "./send.js";
import { readStatus } from "./status-file.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./board.js").Job} Job */
/** @typedef {import("./board.js").Board} Board */

/** Nobody works on a job in these stages; one that waits for the human does so already, and blocks nothing. */
export const AT_REST = new Set(["queued", "merged", "split", "needs-human"]);

/** The first line an agent gets after a restart. @param {string} id @param {string} [task] */
export const restartLine = (id, task) => `restart: all terminals ended. First run factory job state ${id}${task ? ` --task ${task}` : ""} and follow it.`;

/** The answers to a job's questions that did not reach its lead (the manager may ask about a job too, then the answer is the manager's).
 *  @param {Pick<Board, "questions">} board @param {Job} job */
const openAnswers = (board, job) => board.questions.filter((q) => q.job === job.id && [jobNames(job).lead, "human"].includes(q.from) && q.answer !== null && q.delivered === false);

/** What the lead would have been told while the job stood still: kept messages, then answers that were not sent. @param {Pick<Board, "questions">} board @param {Job} job */
export const waitingTexts = (board, job) => [...job.heldMessages ?? [], ...openAnswers(board, job).map((q) => `answer to ${q.id}: ${q.answer}`)];

/** What a lead gets first after a restart, with all that waited for it. @param {Pick<Board, "questions">} board @param {Job} job @param {string} [then] what it does after that */
export function startText(board, job, then) {
  const waiting = waitingTexts(board, job);
  return `${restartLine(job.id)}${waiting.length ? ` Meanwhile: ${waiting.join("; ")}` : ""}${then ? ` Then: ${then}` : ""}`;
}

/**
 * In the board's update after a start: the job belongs to this run of herdr. `told`: the board `startText` was made from, when the lead got
 * that text; what came to the board since then still waits.
 * @param {Board} b @param {string} id @param {import("./herdr-run.js").HerdrRun|null} run @param {Board|null} told
 */
function markStarted(b, id, run, told) {
  const job = findJob(b, id);
  if (run) job.herdrRun = run.id; else delete job.herdrRun;
  if (!told) return;
  delete job.stateCheck;
  const left = (job.heldMessages ?? []).slice(findJob(told, id).heldMessages?.length ?? 0);
  if (left.length) job.heldMessages = left; else delete job.heldMessages;
  const sent = new Set(openAnswers(told, findJob(told, id)).map((q) => q.id));
  for (const q of b.questions) if (sent.has(q.id)) q.delivered = true;
}

/**
 * Stores a start on the board, and sends what came to it while the lead was being told: every other command kept its text until now.
 * @param {Ctx} ctx @param {string} repo @param {string} id @param {Board|null} told as for markStarted @param {Partial<Job>} [fields]
 * @returns {Promise<string|null>} a warning when the late texts did not arrive; they wait for the next message then
 */
export async function storeStart(ctx, repo, id, told, fields = {}) {
  const run = await ctx.herdrRun();
  const now = await updateBoard(repo, (b) => { Object.assign(findJob(b, id), fields); markStarted(b, id, run, told); });
  const job = findJob(now, id), late = told ? waitingTexts(now, job) : [];
  if (!late.length) return null;
  const warning = await sendToLead(ctx, jobNames(job).lead, late.join("; "));
  await updateBoard(repo, (b) => { if (warning) findJob(b, id).stateCheck = true; else markStarted(b, id, run, now); });
  return warning;
}

/**
 * Whether every terminal ended since the job's last start. A job of an older factory names no run: then the age of its lead.json decides.
 * @param {string} repo @param {Job} job @param {import("./herdr-run.js").HerdrRun|null} run the one of now @returns {Promise<boolean>}
 */
export async function isFromBefore(repo, job, run) {
  if (!run) return false;
  if (job.herdrRun) return job.herdrRun !== run.id;
  const lead = await readStatus(join(repo, "factory/jobs", job.id), "lead");
  // A file the crash cut off names no time: it is from before too. No file: the job is just starting.
  return lead.exists && !(Date.parse(String(lead.data.updated ?? "")) >= run.at);
}

/**
 * Before a command writes a job's lead.json, whose time is all that tells a job of an older factory: the board keeps then that it is from before.
 * @param {Pick<Ctx, "herdrRun">} ctx @param {string} repo @param {string} id
 */
export async function keepMark(ctx, repo, id) {
  const job = findJob(await readBoard(repo), id);
  if (job.herdrRun || !await isFromBefore(repo, job, await ctx.herdrRun())) return;
  await updateBoard(repo, (b) => { findJob(b, id).herdrRun ??= "before the restart"; });
}

/** At night the manager decides for the human, but not about a job from before the restart: that would start it. @param {Pick<Ctx, "herdrRun">} ctx @param {string} repo @param {Job} job */
export async function assertNightMayDecide(ctx, repo, job) {
  if (await isFromBefore(repo, job, await ctx.herdrRun()))
    throw new FactoryError(`${job.id} is from before the restart: only the human decides about it now (--human on their word)`, 3, { paused: [job.id] });
}

/** The ids of the answers that wait for their job's start: not sent on purpose, so no failed send. @param {Pick<Ctx, "herdrRun">} ctx @param {string} repo @param {Board} board @returns {Promise<Set<string>>} */
export async function keptAnswers(ctx, repo, board) {
  const run = await ctx.herdrRun();
  /** @type {Set<string>} */
  const kept = new Set();
  for (const job of board.jobs) {
    const answers = openAnswers(board, job);
    if (answers.length && await isFromBefore(repo, job, run)) for (const q of answers) kept.add(q.id);
  }
  return kept;
}

/** The ids of the jobs that are paused since a restart. @param {Pick<Ctx, "herdrRun">} ctx @param {string} repo @param {{jobs: Job[]}} board @returns {Promise<Set<string>>} */
export async function pausedJobs(ctx, repo, board) {
  const run = await ctx.herdrRun();
  /** @type {Set<string>} */
  const paused = new Set();
  for (const job of board.jobs) if (!AT_REST.has(job.stage) && await isFromBefore(repo, job, run)) paused.add(job.id);
  return paused;
}

/** Exit 3 when the job is paused. @param {Pick<Ctx, "herdrRun">} ctx @param {string} repo @param {Job} job */
export async function assertNotPaused(ctx, repo, job) {
  if ((await pausedJobs(ctx, repo, { jobs: [job] })).size)
    throw new FactoryError(`${job.id} is paused since the restart: the human starts it with /factory resume`, 3, { paused: [job.id] });
}

/** @param {string[]} ids */
export const pausedText = (ids) => `${ids.length} job${ids.length === 1 ? " is" : "s are"} paused since the restart: ${ids.join(", ")}`;

/**
 * The human's word for this one job (factory approve, rework): it goes on, and the first message to its lead begins with the restart line.
 * Right after the board change: what follows may touch lead.json, whose age tells an old job.
 * @param {Pick<Ctx, "herdrRun">} ctx @param {string} repo @param {string} id
 */
export async function endPause(ctx, repo, id) {
  const run = await ctx.herdrRun();
  if (!run || !await isFromBefore(repo, findJob(await readBoard(repo), id), run)) return;
  await updateBoard(repo, (b) => { Object.assign(findJob(b, id), { herdrRun: run.id, stateCheck: true }); });
}

/**
 * Every message of a command to a job's lead. A job from before the restart is not woken: the text waits on the board until it goes on
 * (startText), and one that came back without its subagents' models is started again (reopenLead). Neither is a lead that came back as a shell: the text would run there as a command.
 * @param {Ctx} ctx @param {string} repo @param {string} id @param {string} text
 * @param {{question?: string}} [opts] question: the text is the answer to it, which is on the board already
 * @returns {Promise<string|null>} a warning when the lead did not get it
 */
export async function tellLead(ctx, repo, id, text, { question } = {}) {
  const board = await readBoard(repo), job = findJob(board, id), { lead } = jobNames(job);
  const keep = (/** @type {Partial<Job>} */ fields) => updateBoard(repo, (b) => {
    const j = findJob(b, id);
    Object.assign(j, fields);
    if (question === undefined) j.heldMessages = [...j.heldMessages ?? [], text];
  });
  const run = await ctx.herdrRun();
  if (await isFromBefore(repo, job, run)) {
    await keep({});
    return `${id} is paused since the restart: its lead gets this when the job goes on: ${text}`;
  }
  // Without hc ls nobody knows: then it is sent as ever, and hc send says what is wrong.
  if ((await hcList(ctx).catch(() => [])).some((t) => t.name === lead && isShell(t))) {
    await keep({ stateCheck: true });
    return `${lead} is only a shell since the restart: factory job start ${id} starts a new lead, it gets this text: ${text}`;
  }
  if (!job.stateCheck) return sendToLead(ctx, lead, text);
  const others = { questions: board.questions.filter((q) => q.id !== question) };
  const start = startText(others, job, text);
  /** @type {Awaited<ReturnType<typeof reopenLead>>} */
  let again;
  try { again = await reopenLead(ctx, repo, board, job, start); }
  catch (e) {
    await keep({ stateCheck: true });
    return `${lead} did not start again (${e instanceof Error ? e.message : e}): run factory job start ${id}, the lead gets this then: ${text}`;
  }
  for (const w of again.warnings) ctx.err(`warning: ${w}`);
  const warning = again.opened ? null : await sendToLead(ctx, lead, start);
  const late = warning ? null : await storeStart(ctx, repo, id, board, again.opened ? { space: again.opened.space } : {});
  if (late) ctx.err(`warning: ${late}`);
  return warning;
}
