// factory status: the board, every job's stage and agents, live from herdr.
import { join } from "node:path";
import { register } from "../cli.js";
import { baseLine, deadWait } from "../based-on.js";
import { readBoard } from "../board.js";
import { FactoryError } from "../errors.js";
import { REVIEWER_KEYS, REV_ROLES, loadConfig } from "../config.js";
import { isChecking, isStaging, stagingLines, stagingOf, stagingState } from "../staging.js";
import { oneLine, readText } from "../files.js";
import { AGENT_NAME, isStaleWait, readStatus, shownStage } from "../status-file.js";
import { hcList, isShell, ownTerminal } from "../herdr.js";
import { readdir } from "node:fs/promises";
import { activeNight } from "../night.js";
import { jobNames } from "../names.js";
import { jobDirs, jobPaths, repoRoot, worktreeBase } from "../repo.js";
import { keptAnswers, pausedJobs } from "../restart.js";
import { verdictOf } from "../review-files.js";
import { builtCaps, builtText } from "../cap-done.js";
import { capProgress } from "../capabilities.js";
import { autoText, untriaged } from "./next.js";
import { autoState } from "../mode.js";
import { idleOf } from "../idle.js";
import { typeOf, typeTag } from "../job-label.js";
import { SIZE_ORDER } from "../job-meta.js";
import { jobState } from "../job-state.js";
import { newJobPreset } from "../presets.js";
import { undeliveredQuestions, undeliveredText } from "../questions.js";
import { checksLine, machineChecks } from "../running-checks.js";
import { readUserSettings } from "../user-settings.js";

/**
 * The newest `updated` time (ms) over the job's status files, null without one (the panel's idleJobs
 * mirrors this input). Every agent's file counts: a lead's background subagents (reviewers, the designer) write theirs while herdr shows the
 * lead as done.
 * @param {string} dir
 */
async function newestStatus(dir) {
  const names = (await readdir(join(dir, "status")).catch(() => [])).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5));
  let newest = null;
  for (const name of names.filter((n) => AGENT_NAME.test(n))) {
    const t = Date.parse(String((await readStatus(dir, name)).data.updated ?? ""));
    if (!Number.isNaN(t) && (newest === null || t > newest)) newest = t;
  }
  return newest;
}

/** @param {string} dir */
async function latestRound(dir) {
  const rounds = (await readdir(dir).catch(() => [])).filter((d) => /^round-\d+$/.test(d)).map((d) => Number(d.slice(6)));
  const n = Math.max(0, ...rounds);
  /** @type {Record<string, string|null>} */
  const reviews = {};
  for (const key of REVIEWER_KEYS) {
    const text = n ? await readText(join(dir, `round-${n}`, `review-${key}.md`)) : null;
    reviews[key] = text === null ? null : verdictOf(text);
  }
  return reviews;
}

/** @typedef {import("../ctx.js").Ctx} Ctx */
/** @typedef {import("../board.js").Job} Job */

/** A field of an agent's status file that should be an object; anything else is empty. @param {unknown} v */
const record = (v) => (v && typeof v === "object" && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : {});
/** What the job is and how big, null for what nobody has said yet. The board first, as jobMeta. @param {Job} job @param {Record<string, unknown>} lead its lead.json */
const kindOf = (job, lead) => ({ type: typeOf(job, lead), size: job.size ?? SIZE_ORDER.find((s) => s === lead.size) ?? null });
/** `[bug S]  `, empty without either. @param {{type: string|null, size: string|null}} j */
const kindText = (j) => { const tag = typeTag(j.type, j.size); return tag && `${tag}  `; };
/** A pendingReport the CLI wrote (an object), else null. @param {unknown} v */
const pending = (v) => (v && typeof v === "object" && !Array.isArray(v) ? /** @type {import("../status-file.js").PendingReport} */ (v) : null);
const FOR = ["approve", "rework", "resume"];
const FOR_USAGE = "usage: factory status [--for approve|rework|resume]";

/**
 * The jobs an action without an id fits, oldest first (board order): approve and rework take the
 * jobs waiting for the human, resume the active jobs whose lead is not running (or only a shell) and
 * the paused ones, each with what the restart cut off. hc ls must work for resume: without it every
 * active job would look lead-less.
 * @param {Ctx} ctx @param {string} repo @param {import("../board.js").Board} board @param {string} action
 */
async function candidates(ctx, repo, board, action) {
  /** @type {(j: Job) => boolean} */
  let fits = (j) => j.stage === "needs-human";
  /** @type {Set<string>|null} */
  let paused = null;
  if (action === "resume") {
    const live = await hcList(ctx);
    const wtBase = await worktreeBase(ctx, repo);
    const active = board.jobs.filter((j) => !["queued", "merged", "split"].includes(j.stage));
    // Only the job's own lead counts: an old-form name (lead-051) of another project does not.
    /** @type {Set<string>} */
    const running = new Set();
    for (const j of active) {
      const dirs = await jobDirs(ctx, repo, wtBase, j.id);
      if (live.some((t) => ownTerminal(t, jobNames(j).lead, dirs) && !isShell(t))) running.add(j.id);
    }
    const since = paused = await pausedJobs(ctx, repo, board);
    fits = (j) => active.includes(j) && (since.has(j.id) || !running.has(j.id));
  }
  /** @type {{id: string, feature: string, stage: string, waitingFor: string|null, type: string|null, size: string|null, paused?: boolean, cutOff?: string[], changed?: number, problem?: string}[]} */
  const jobs = [];
  for (const j of board.jobs.filter(fits)) {
    /** @type {(typeof jobs)[number]} */
    const row = { id: j.id, feature: j.feature, stage: j.stage, waitingFor: j.waitingFor ?? null, ...kindOf(j, (await readStatus(join(repo, "factory/jobs", j.id), "lead")).data) };
    if (paused) {
      row.paused = paused.has(j.id);
      // A job that cannot be read must not hide the others.
      try {
        const { cutOff, trees } = await jobState(ctx, repo, board, j), unread = trees.filter((t) => t.problem).map((t) => t.task ?? "the job's worktree");
        Object.assign(row, { cutOff: cutOff.map((r) => r.run), changed: trees.reduce((n, t) => n + t.changed.length, 0), ...(unread.length ? { problem: `git cannot read ${unread.join(", ")}` } : {}) });
      } catch (e) { row.problem = oneLine(e instanceof Error ? e.message : String(e)); }
    }
    jobs.push(row);
  }
  // A capability with [~] lines waits for the human check, like a needs-human job.
  /** @type {typeof jobs} */
  const caps = action === "resume" ? [] : (await capProgress(repo)).filter((c) => c.waiting > 0)
    .map((c) => ({ id: c.id, feature: c.title, stage: "capability", waitingFor: "capability check", type: null, size: null }));
  return [...jobs, ...caps];
}

/**
 * Every active job as `factory status` shows it, and as src/idle.js wants it (without the queued and the paused ones).
 * @param {Ctx} ctx @param {string} repo @param {{jobs: Job[]}} board @param {import("../herdr.js").HcTerminal[]} live
 */
export async function readJobs(ctx, repo, board, live) {
  // After a restart a terminal can come back as its shell only: no agent runs there.
  const find = (/** @type {string|null|undefined} */ name) => (name ? live.find((t) => t.name === name && !isShell(t)) : undefined);
  const wtBase = await worktreeBase(ctx, repo);
  const paused = await pausedJobs(ctx, repo, board);
  const jobs = [];
  /** @type {import("../idle.js").IdleJob[]} */
  const idleJobs = [];
  for (const job of board.jobs.filter((j) => !["merged", "split"].includes(j.stage))) {
    const { dir } = jobPaths(repo, wtBase, job.id);
    const leadFile = await readStatus(dir, "lead");
    const lead = leadFile.data;
    const broken = leadFile.broken ? ["lead.json"] : [];
    const leadT = find(job.lead);
    const names = jobNames(job);
    const tasks = [];
    for (const [id, state] of Object.entries(record(lead.tasks))) {
      // The task id names a file: one with "/" or ".." in it is never read.
      if (!AGENT_NAME.test(`developer-${id}`)) continue;
      const stFile = await readStatus(dir, `developer-${id}`);
      const st = stFile.data;
      if (stFile.broken) broken.push(`developer-${id}.json`);
      let terminal = typeof st.terminal === "string" ? st.terminal : null;
      try { terminal ??= names.dev(id); } catch { /* an old task id */ }
      const t = find(terminal);
      tasks.push({ id, state, terminal, live: !!t, status: t?.status ?? null, doing: st.doing ?? null, broken: stFile.broken, pendingReport: pending(st.pendingReport) });
    }
    // The reviewers of a mixed preset run in terminals of their own, on Codex (factory agent start).
    const reviewers = Object.entries(REV_ROLES).flatMap(([key, role]) => {
      const terminal = names.rev(key), t = find(terminal);
      return t ? [{ role, terminal, status: t.status ?? null }] : [];
    });
    // From the merge queue on the manager owns the stage; before that the lead's file is newer,
    // except a lead's "waiting" the board no longer has (the human's go came, the lead has not
    // written its file yet).
    const designerFile = await readStatus(dir, "factory-designer");
    const designer = designerFile.exists && !designerFile.broken
      ? { state: typeof designerFile.data.state === "string" ? designerFile.data.state : null, doing: typeof designerFile.data.doing === "string" ? designerFile.data.doing.replace(/\s+/g, " ").trim() : null } : null;
    // A paused job waits for the human's start: that nothing works is right then.
    if (job.stage !== "queued" && !paused.has(job.id)) idleJobs.push({ id: job.id, stage: job.stage, waitingFor: job.waitingFor ?? null,
      lead: leadT ? leadT.status ?? "live" : "not running",
      working: leadT?.status === "working" || [...tasks, ...reviewers].some((t) => t.status === "working") || designer?.state === "working",
      updated: await newestStatus(dir) });
    const stale = isStaleWait(job, lead);
    const stage = shownStage(job, lead);
    jobs.push({ id: job.id, ...kindOf(job, lead), stage, ...(paused.has(job.id) ? { paused: true } : {}), fill: !!job.fill, round: lead.round, doing: stale ? null : lead.doing ?? null,
      waitingFor: job.waitingFor, deadWait: deadWait(board, job), basedOn: job.basedOn?.job ?? null, base: baseLine(board, job), lead: { name: job.lead, live: !!leadT, status: leadT?.status ?? null, broken: leadFile.broken },
      // A job not started yet has no names: its first start names the lead with the project code.
      terminals: job.lead ? { lead: names.lead, tests: names.tests } : { lead: null, tests: null }, brokenFiles: broken,
      designer, specCheck: !!job.specCheck, specApproved: !!job.specApproved, design: !!job.design, brief: job.brief ?? null, designPick: job.designPick ?? null, pendingReport: pending(lead.pendingReport), tasks, reviewers, reviews: await latestRound(dir) });
  }
  return { jobs, idleJobs };
}

register("status", {
  summary: "Every job: stage, live lead and developers, what they do, review verdicts",
  usage: "factory status [--for approve|rework|resume]",
  options: { for: { type: "string" } },
  async run(ctx, { values }) {
    const action = /** @type {string|undefined} */ (values.for);
    if (action !== undefined && !FOR.includes(action)) throw new FactoryError(FOR_USAGE, 2);
    const repo = await repoRoot(ctx);
    const board = await readBoard(repo);
    if (action) {
      const list = await candidates(ctx, repo, board, action);
      const text = list.length ? list.map((j) => `${j.id}  ${kindText(j)}${j.stage}${j.waitingFor ? `  waiting for ${j.waitingFor}` : ""}${j.paused ? "  paused since the restart" : ""}`
        + `${j.cutOff?.length ? `  cut off: ${j.cutOff.join(", ")}` : ""}${j.changed ? `  ${j.changed} changed file${j.changed === 1 ? "" : "s"}` : ""}${j.problem ? `  ${j.problem}` : ""}  – ${j.feature}`).join("\n")
        : `no job to ${action}`;
      return { data: { for: action, candidates: list }, text };
    }
    const triage = untriaged((await readText(join(repo, "factory/backlog.md"))) ?? "").length;
    // Without hc ls nobody knows whether a terminal works: no idle line then, never a false alarm.
    let liveKnown = true;
    const live = await hcList(ctx).catch(() => { liveKnown = false; return []; });
    const { jobs, idleJobs } = await readJobs(ctx, repo, board, live);
    const lines = jobs.flatMap((j) => [
      // Only while the human has not decided: a waived or picked design, an approved spec.
      `${j.id}  ${kindText(j)}${j.stage}${j.round ? ` round ${j.round}` : ""}${"paused" in j ? " (paused since the restart)" : ""}${j.design ? (j.designPick ? "" : " (design check)") : j.specCheck && !j.specApproved ? " (spec check)" : ""}${j.fill ? " (fills a slot)" : ""}  ${j.lead.name ?? "no lead"} ${j.lead.live ? j.lead.status ?? "live" : "not running"}`
        + (j.waitingFor ? `  waiting for ${j.waitingFor}` : "") + (j.base ? `  ${j.base}` : "") + (j.doing ? `  – ${j.doing}` : "")
        + j.brokenFiles.map((f) => `  (status file broken: ${f})`).join(""),
      ...(j.deadWait ? [`    nobody wakes it: ${j.deadWait.why}. Run: ${j.deadWait.run}`] : []),
      ...(j.designer && j.designer.state !== "done" ? [`    designer: ${j.designer.state ?? "?"}${j.designer.doing ? ` – ${j.designer.doing}` : ""}`] : []),
      // A report the lead's factory report could not deliver: the manager answers it like one that arrived.
      ...(j.pendingReport ? [`    report not delivered (${j.pendingReport.tries} tries): ${j.pendingReport.text}`] : []),
      ...j.tasks.flatMap((t) => [`    ${t.id}: ${t.state}, ${t.live ? t.status ?? "live" : "not running"}${t.doing ? ` – ${t.doing}` : ""}`,
        // A developer's report its factory report --task could not deliver: its lead reads it from the status file.
        ...(t.pendingReport ? [`      report to the lead not delivered (${t.pendingReport.tries} tries): ${t.pendingReport.text}`] : [])]),
      ...j.reviewers.map((r) => `    ${r.role}: ${r.status ?? "live"}`),
      ...(Object.values(j.reviews).some(Boolean) ? [`    reviews: ${Object.entries(j.reviews).map(([k, v]) => `${k} ${v ?? "…"}`).join(", ")}`] : []),
    ]);
    const capabilities = (await capProgress(repo)).filter((c) => !c.done && c.status !== "done")
      .map(({ doc: _doc, done: _done, ...c }) => c);
    // A broken project.json blocks a check, not the status.
    const config = await loadConfig(repo).catch(() => null), main = config && isStaging(config) ? config : null, checking = isChecking(stagingOf(board));
    const waitsForCheck = main ? [...stagingLines(board, main, checking), ...(await builtCaps(repo)).map((c) => builtText(c, main.mainBranch))] : [];
    const capText = capabilities.map((c) => {
      const running = c.started - c.merged;
      return `${c.id}  ${c.status ?? "?"}  ${c.merged}/${c.total} merged${running > 0 ? `, ${running} running` : ""}${c.waiting ? "  (waits for the human check)" : ""}`;
    });
    const kept = await keptAnswers(ctx, repo, board);
    const undelivered = undeliveredQuestions(board).filter((q) => !kept.has(q.id));
    // A broken settings.json blocks a job start, not the status.
    const preset = newJobPreset(board, await readUserSettings(ctx).catch(() => ({})));
    const idle = liveKnown ? idleOf(idleJobs, ctx.now().getTime()) : null;
    const run = board.night;
    // On until its end is known to the human: a manager after /clear sees it here.
    const night = run && !(run.ended && run.reported) ? { run: run.run, on: !!activeNight(board, ctx.now()), decide: run.decide, until: run.until, ended: run.ended } : null;
    const { running, waiting } = await machineChecks(ctx, { usual: false });
    const line = checksLine({ running, waiting });
    const checks = line && { running: running.length, waiting: waiting.length, longestMinutes: running.length ? Math.floor(running[0].seconds / 60) : null };
    const text = [...(night ? [night.on ? `night run ${night.run} is on` : `night run ${night.run} is over: factory night report`] : []),
      ...(idle ? [`idle${idle.minutes === null ? "" : ` ${idle.minutes} min`}: no job works – ${idle.reasons.join(", ")}`] : []),
      ...(lines.length ? lines : ["no active jobs"]),
      ...capText, ...waitsForCheck,
      ...undelivered.map(undeliveredText),
      `queue: ${board.queue.join(", ") || "–"}   merge queue: ${board.mergeQueue.join(", ") || "–"}`, ...(line ? [line] : []), autoText(autoState(board, ctx.now())),
      `preset for new jobs: ${preset.name} (${preset.source === "project" ? "this project" : "this machine"})`,
      ...(triage ? [`${triage} follow-up${triage === 1 ? " waits" : "s wait"} for triage: factory triage`] : [])].join("\n");
    return { data: { idle, jobs, queue: board.queue, mergeQueue: board.mergeQueue, ...(checks ? { checks } : {}), ...(main ? { staging: stagingState(board, main, checking) } : {}), managerAddress: board.managerAddress, auto: autoState(board, ctx.now()), ...(night ? { night } : {}), preset, triage, capabilities, undelivered: undelivered.map((q) => q.id) }, text };
  },
});
