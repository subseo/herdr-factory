// factory night check | start | park | stop | report: one bounded order the manager works through alone while the human is away
// (Board.night, rules in src/night.js). check only reads; start needs every evening question answered.
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseBacklog, resolveBacklog } from "../backlog.js";
import { findJob, readBoard, updateBoard } from "../board.js";
import { capPath, capState, parseCap } from "../capabilities.js";
import { register, registry } from "../cli.js";
import { loadConfig } from "../config.js";
import { DIAGNOSIS_CHECK } from "../diagnosis.js";
import { FactoryError } from "../errors.js";
import { goneLine, letLooksGo } from "../look.js";
import { LATER } from "../later.js";
import { NOT_A_PLAIN_FILE, exists, isRegularFile, readPlainText, readText, writeTextAtomic } from "../files.js";
import { hcList } from "../herdr.js";
import { nightFile } from "../job-meta.js";
import { assertManager, isManager } from "../manager.js";
import { jobNames } from "../names.js";
import { PARKED, activeNight, canFill, endNight, inScope, parseUntil, scopeLines } from "../night.js";
import { checkStagingFor, closeNight, nightOver } from "../night-run.js";
import { nightReport } from "../night-report.js";
import { featuresRead, fillAnswers, parseNightQuestions } from "../night-questions.js";
import { endedJob } from "../questions.js";
import { dirtyFiles, repoRoot } from "../repo.js";
import { pausedJobs, pausedText, tellLead } from "../restart.js";
import { startWatch } from "../watch-start.js";
import { releaseWaiters } from "./go.js";
import { isActive } from "./job.js";
import { NO_COMPONENTS, skeletonJob, untriaged } from "./next.js";

/** @typedef {import("../ctx.js").Ctx} Ctx */
/** @typedef {import("../board.js").Board} Board */
/** @typedef {import("../board.js").Job} Job */

const CHECK_USAGE = "factory night check <cap-id|n|all>";
const START_USAGE = 'factory night start <cap-id|n|all> [--until HH:MM] [--decide] [--only] [--anyway "<the human\'s words>"]';

/** @param {Date} d the local date: the human's evening */
const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** A run's date and number, for comparing. @param {string} run @returns {[string, number]} */
const runKey = (run) => [run.slice(0, 10), Number(run.slice(11) || 1)];
/** @param {string} a @param {string} b */
const isNewer = (a, b) => { const [da, na] = runKey(a), [db, nb] = runKey(b); return da > db || (da === db && na > nb); };

/**
 * The name of the next run. Questions written since the last run belong to it, also when they were written before midnight.
 * @param {string} repo @param {Board} board @param {Date} now
 */
async function nextRun(repo, board, now) {
  const last = board.night?.run ?? "";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const names = (await readdir(join(repo, "factory/night")).catch(() => /** @type {string[]} */ ([])))
    .filter((n) => /^\d{4}-\d\d-\d\d(-\d+)?$/.test(n) && n.slice(0, 10) >= day(yesterday) && (!last || isNewer(n, last)));
  const waiting = names.sort((a, b) => (isNewer(a, b) ? -1 : 1))[0];
  if (waiting) return waiting;
  const today = day(now);
  return last.slice(0, 10) === today ? `${today}-${runKey(last)[1] + 1}` : today;
}

/**
 * What the run would work on, and what would stop it. Refuses (exit 3) what no word of the human settles.
 * @param {Ctx} ctx @param {string} repo @param {Board} board @param {string} arg
 */
async function survey(ctx, repo, board, arg) {
  if (board.night && !board.night.ended && !(await nightOver(ctx, repo))(board)) throw new FactoryError(`night run ${board.night.run} is on: factory night stop ends it`, 3);
  const text = (await readText(join(repo, "factory/backlog.md"))) ?? "";
  const lines = parseBacklog(text);
  const open = lines.filter((l) => l.mark === " " && !l.triage);
  const cap = /^\d+$|^all$/.test(arg) ? null : arg;
  if (cap) {
    const doc = await readText(capPath(repo, cap));
    if (doc === null) throw new FactoryError(`no capability ${cap}: factory capability list shows them`, 3);
    const { status } = parseCap(doc);
    if (status !== "approved") throw new FactoryError(`${cap} is not approved (status: ${status ?? "none"}): the human approves it first (factory capability approve ${cap})`, 3);
  }
  const mine = cap ? open.filter((l) => l.cap === cap) : arg === "all" ? open : open.slice(0, Number(arg));
  /** A queued job blocks the autopilot: it is either part of the run or a point. @param {Job} j */
  const foreign = (j) => arg !== "all" && (!cap || j.capability !== cap);
  const jobs = board.jobs.filter((j) => isActive(j.stage) || j.stage === "queued");
  if (!mine.length && !jobs.some((j) => !foreign(j))) throw new FactoryError(`no open line for ${arg} in factory/backlog.md`, 3);

  /** @type {string[]} */
  const points = [];
  const doctor = registry.get("doctor");
  const { checks } = /** @type {{checks: {name: string, ok: boolean, hint: string}[]}} */ ((await /** @type {NonNullable<typeof doctor>} */ (doctor)
    .run(ctx, { positionals: [], values: {}, json: true })).data);
  points.push(...checks.filter((c) => !c.ok).map((c) => `doctor: ${c.name} – ${c.hint}`));
  if (!Object.keys((await loadConfig(repo)).components).length && !skeletonJob(board)) points.push(NO_COMPONENTS);
  // As in factory doctor: a capability document in the works stops no merge.
  const dirty = (await dirtyFiles(ctx, repo, ["factory/backlog.md", LATER])).filter((f) => !f.startsWith("factory/capabilities/"));
  if (dirty.length) points.push(`changed files in the main checkout: ${dirty.join(", ")}`);
  points.push(...board.jobs.filter((j) => j.stage === "needs-human").map((j) => `${j.id} waits for the human (${j.waitingFor})`));
  points.push(...jobs.filter((j) => j.stage === "queued" && foreign(j)).map((j) => `${j.id} is queued and not in the scope: it would run too`));
  points.push(...board.questions.filter((q) => q.answer === null && !endedJob(board, q.job)).map((q) => `${q.id} is open: ${q.text.split("\n")[0]}`));
  const triage = untriaged(text).length;
  if (triage) points.push(`${triage} follow-up${triage === 1 ? " waits" : "s wait"} for triage`);
  points.push(...board.pendingSetups.map((p) => `setup of ${p.component} was not run (factory prepare --component ${p.component})`));
  const done = new Set(await readdir(join(repo, "factory/history")).catch(() => /** @type {string[]} */ ([])));
  const merged = (/** @type {string} */ id) => done.has(id);
  const scope = scopeLines({ cap, titles: cap ? [] : mine.map((l) => l.title) }, lines);
  for (const p of scope.filter((l) => l.mark === "~")) {
    const behind = scope.filter((l) => l.after.some((t) => t.toLowerCase() === p.title.toLowerCase())).map((l) => l.title);
    points.push(`${p.cap ?? p.title} waits for the human's approval: ${behind.join(", ")} cannot start`);
  }
  const resolved = resolveBacklog(lines, { merged, capDone: (id) => capState(lines, id, merged).done });
  points.push(...resolved.errors.map((e) => `backlog: ${e}`));
  // Also a line that waits: once its predecessor merges it can fill, and the human decides on --only from this list.
  const fill = [...resolved.ready, ...resolved.waiting.map((w) => w.line)].filter((l) => canFill(l) && !scope.includes(l)).map((l) => l.title);
  return { cap, lines: mine.map((l) => l.title), before: lines.map((l) => l.title), points, fill };
}

/** @param {string|undefined} arg @param {string} usage */
function scopeArg(arg, usage) {
  if (!arg || !/^(all|[1-9]\d*|cap-[a-z0-9-]+)$/.test(arg)) throw new FactoryError(`usage: ${usage}`, 2);
  return arg;
}

register("night check", {
  summary: "What would stop a night run (a capability, the first n backlog lines or all): exit 3 with a list, changes nothing",
  usage: CHECK_USAGE,
  async run(ctx, { positionals: [scope, ...extra] }) {
    const arg = scopeArg(extra.length ? undefined : scope, CHECK_USAGE);
    const repo = await repoRoot(ctx);
    const board = await readBoard(repo);
    const s = await survey(ctx, repo, board, arg);
    const questions = nightFile(repo, await nextRun(repo, board, ctx.now()));
    const text = [...s.points.length ? [`${s.points.length} point${s.points.length === 1 ? "" : "s"} would stop the night:`, ...s.points.map((p) => `  - ${p}`)] : ["ready"],
      `scope: ${s.lines.join(", ") || "running jobs only"}`, `could fill free slots: ${s.fill.join(", ") || "none"}`, `questions: ${questions}`];
    return { code: s.points.length ? 3 : 0, data: { points: s.points, lines: s.lines, fill: s.fill, questions }, text: text.join("\n") };
  },
});

/** Nothing is read or written through a link. @param {string} repo @param {string} run */
async function assertRealFolders(repo, run) {
  for (const dir of ["factory", "factory/night", `factory/night/${run}`]) {
    const st = await lstat(join(repo, dir)).catch(() => null);
    if (st && !st.isDirectory()) throw new FactoryError(`${dir} is not a real folder: replace it, then run this again`, 3);
  }
}

/**
 * The evening's questions, all answered; with `decide` an open answer takes the recommendation.
 * @param {string} repo @param {string} run @param {string[]} titles the lines of the run @param {boolean} decide
 */
async function answeredQuestions(repo, run, titles, decide) {
  const path = nightFile(repo, run);
  await assertRealFolders(repo, run);
  const text = await readPlainText(path);
  if (text === null) throw new FactoryError(await exists(path) || await isRegularFile(path) ? `${path} ${NOT_A_PLAIN_FILE}`
    : `no evening questions yet: run the factory-spec-reviewer in mode Night questions, it writes ${path}`, 3);
  const { questions, problems } = parseNightQuestions(text);
  if (problems.length) throw new FactoryError(`${path}: ${problems.join("; ")}`, 3, { problems });
  // A file from an earlier evening may be about other features.
  const read = featuresRead(text);
  const unread = titles.filter((t) => !read.has(t.toLowerCase()));
  if (unread.length) throw new FactoryError(`no evening questions for ${unread.join(", ")}: run the factory-spec-reviewer in mode Night questions again; `
    + `${path} lists what it read under ## Features read`, 3, { unread });
  const open = questions.filter((q) => !q.answer).map((q) => q.id);
  if (open.length && !decide) throw new FactoryError(`${open.map((id) => `${id} has no answer`).join(", ")} in ${path}: ask the human, `
    + "or take --decide when they left it to you", 3, { open });
  return { path, ...fillAnswers(text) };
}

/** A job whose spec is still to be approved gets the review before it. Size S has none. @param {Job} j */
const needsReview = (j) => j.size !== "S" && !j.specApproved && !j.designPick
  && (["queued", "spec", "audit"].includes(j.stage) || (j.stage === "needs-human" && ["spec check", "design check", DIAGNOSIS_CHECK].includes(j.waitingFor ?? "")));

register("night start", {
  summary: "Start a night run: the manager decides alone in the scope, records each decision, and the autopilot runs until the scope is done (manager only)",
  usage: START_USAGE,
  options: { until: { type: "string" }, decide: { type: "boolean" }, only: { type: "boolean" }, anyway: { type: "string" } },
  async run(ctx, { positionals: [scope, ...extra], values }) {
    const arg = scopeArg(extra.length ? undefined : scope, START_USAGE);
    const now = ctx.now();
    const until = typeof values.until === "string" ? parseUntil(values.until, now) : null;
    if (values.until !== undefined && !until) throw new FactoryError(`--until takes HH:MM\nusage: ${START_USAGE}`, 2);
    const words = typeof values.anyway === "string" ? values.anyway.trim() : null;
    if (words === "") throw new FactoryError(`--anyway needs the human's words\nusage: ${START_USAGE}`, 2);
    const decide = values.decide === true;
    const repo = await repoRoot(ctx);
    await assertManager(ctx, repo, "factory night");
    await closeNight(ctx, repo);
    const board = await readBoard(repo);
    const paused = [...await pausedJobs(ctx, repo, board)];
    if (paused.length) throw new FactoryError(`${pausedText(paused)} – the human starts ${paused.length === 1 ? "it" : "them"} first with /factory resume`, 3, { paused });
    const s = await survey(ctx, repo, board, arg);
    if (s.points.length && words === null)
      throw new FactoryError([`${s.points.length} point${s.points.length === 1 ? "" : "s"} would stop the night: settle them, or start with --anyway "<the human's words>"`,
        ...s.points.map((p) => `  - ${p}`)].join("\n"), 3, { points: s.points });
    const run = await nextRun(repo, board, now);
    const q = await answeredQuestions(repo, run, s.lines, decide);
    const at = now.toISOString();
    if (q.filled.length) await writeTextAtomic(q.path, q.text);
    const after = await updateBoard(repo, (b) => {
      if (b.night && !b.night.ended) throw new FactoryError(`night run ${b.night.run} is on`, 3);
      const jobs = b.jobs.filter((j) => isActive(j.stage) || j.stage === "queued");
      b.night = { run, cap: s.cap, titles: s.cap ? [] : s.lines, decide, ...(values.only === true ? { only: true } : {}), jobs: jobs.map((j) => j.id), started: at, until: until?.toISOString() ?? null, ended: null, why: null,
        autoBefore: b.auto, linesBefore: s.before, accepted: s.points.length && words ? { points: s.points, words } : null,
        decisions: q.filled.map((f) => ({ at, job: "-", check: `evening question ${f.id}`, choice: f.answer, why: `${f.text} (left open, --decide)` })), reported: false };
      b.auto = { on: true, left: null };
      for (const j of jobs) {
        j.night = run;
        delete j.fill;
        if (needsReview(j)) j.specReview = true;
      }
    });
    /** @type {string[]} */
    const warnings = [];
    const noWatch = await startWatch(ctx, repo);
    if (noWatch) warnings.push(noWatch);
    const notChecked = await checkStagingFor(ctx, repo, "a night run starts");
    if (notChecked) warnings.push(notChecked);
    const looks = await letLooksGo(ctx, repo);
    warnings.push(...looks.warnings);
    const live = new Set((await hcList(ctx).catch(() => [])).map((t) => t.name));
    const night = /** @type {import("../board.js").Night} */ (after.night);
    for (const j of after.jobs) {
      if (!inScope(night, j) || !j.lead || !live.has(jobNames(j).lead)) continue;
      const w = await tellLead(ctx, repo, j.id, `night run: read ${q.path}: the answers bind this job like a brief`);
      if (w) warnings.push(w);
    }
    return { data: { run, lines: s.lines, jobs: night.jobs, until: night.until, decide, ...(looks.gone.length ? { gone: looks.gone } : {}), ...(warnings.length ? { warnings } : {}) },
      text: [`night run ${run} is on: ${s.lines.join(", ") || "the running jobs"}${until ? `, until ${values.until}` : ""} – run factory next --auto now`, ...goneLine(looks.gone),
        ...warnings.map((w) => `warning: ${w}`)].join("\n") };
  },
});

const PARK_USAGE = 'factory night park <job> "<question>"';

register("night park", {
  summary: "Leave a job to the human with one question: it keeps the check it waits in and frees its slot (manager only, in a night run)",
  usage: PARK_USAGE,
  async run(ctx, { positionals: [id, ...words] }) {
    const why = words.join(" ").trim();
    if (!id || !why) throw new FactoryError(`usage: ${PARK_USAGE}`, 2);
    const repo = await repoRoot(ctx);
    await assertManager(ctx, repo, "factory night");
    let worked = false;
    await updateBoard(repo, (b) => {
      const job = findJob(b, id);
      const night = activeNight(b, ctx.now());
      if (!night) throw new FactoryError(`no night run is on: factory hold ${id} <why> keeps a job for the human`, 3);
      if (!inScope(night, job)) throw new FactoryError(`${id} is not in the scope of night run ${night.run}`, 3);
      if (["merge-queue", "merging"].includes(job.stage)) throw new FactoryError(`${id} is in stage ${job.stage}: factory hold ${id} escalate first, then park it`, 3);
      if (!isActive(job.stage) || job.stage === "waiting") throw new FactoryError(`${id} is ${job.stage}: nothing to park`, 3);
      if (job.parked) { job.parked.why = why; return; }
      job.parked = { why, at: ctx.now().toISOString(), stage: job.stage, waitingFor: job.waitingFor ?? null };
      worked = job.stage !== "needs-human";
      // In a check the job already waits there: the human answers that check. Else there is none to answer.
      if (worked) { job.stage = "needs-human"; job.waitingFor = PARKED; }
    });
    const { released, warnings } = worked ? await releaseWaiters(ctx, repo, id) : { released: [], warnings: [] };
    return { data: { id, parked: why, released, ...(warnings.length ? { warnings } : {}) },
      text: [`${id}: parked for the human – ${why}`, ...released.map((r) => `${r}: go`), ...warnings.map((w) => `warning: ${w}`)].join("\n") };
  },
});

register("night stop", {
  summary: "End the night run: running jobs go on, their next check waits for the human (manager only)",
  usage: "factory night stop",
  async run(ctx) {
    const repo = await repoRoot(ctx);
    await assertManager(ctx, repo, "factory night");
    let run = "";
    const b = await updateBoard(repo, (b) => {
      if (!b.night || b.night.ended) throw new FactoryError("no night run is on", 3);
      run = b.night.run;
      endNight(b, ctx.now().toISOString(), "stopped");
    });
    const warning = await checkStagingFor(ctx, repo, "the night run has ended");
    return { data: { run, auto: b.auto, ...(warning ? { warnings: [warning] } : {}) }, text: `night run ${run} ended – factory night report shows what it did${warning ? `\nwarning: ${warning}` : ""}` };
  },
});

register("night report", {
  summary: "What the last night run merged, decided for the human and left to them; writes factory/night/<run>/report.md",
  usage: "factory night report",
  async run(ctx) {
    const repo = await repoRoot(ctx);
    await closeNight(ctx, repo);
    const board = await readBoard(repo);
    const { night } = board;
    if (!night) throw new FactoryError("there was no night run yet", 3);
    await assertRealFolders(repo, night.run);
    const text = await nightReport(ctx, repo, board, night);
    const path = join(repo, "factory/night", night.run, "report.md");
    await writeTextAtomic(path, text);
    // Read during the run, or by another agent, it has not reached the human: the final one is still due.
    if (night.ended && !night.reported && isManager(ctx, board)) await updateBoard(repo, (b) => { if (b.night?.run === night.run && b.night.ended) b.night.reported = true; });
    return { data: { run: night.run, ended: night.ended, path, report: text }, text: `${text}\n(${path})` };
  },
});
