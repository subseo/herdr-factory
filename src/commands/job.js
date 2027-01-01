// factory job new | job start (also resume) | job rebase
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { assertNoOpenMerge, clearBase, ownChanges } from "../based-on.js";
import { register } from "../cli.js";
import { findJob, readBoard, updateBoard } from "../board.js";
import { loadConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { fixedType } from "../job-label.js";
import { exists } from "../files.js";
import { codexTrustCheck } from "../codex-trust.js";
import { codexBlocker } from "../harness.js";
import { hcList, isShell, ownTerminal } from "../herdr.js";
import { openLead, reopenLead } from "../lead-start.js";
import { assertManager } from "../manager.js";
import { modeNow, stricter } from "../mode.js";
import { advanceMergeQueue } from "../merge-queue.js";
import { nextJobId, terminalName } from "../names.js";
import { activeNight, roomToFill } from "../night.js";
import { projectCode } from "../project-code.js";
import { guardPushes } from "../push-guard.js";
import { assertPiOn, codexRole, jobPreset, loadPreset, noPresetError, presetName, readPresets, usesCodex } from "../presets.js";
import { conflictFiles, git, headSha, jobDirs, jobPaths, mainSha, repoRoot, worktreeBase } from "../repo.js";
import { isFromBefore, storeStart, pausedJobs, startText } from "../restart.js";
import { checkTargets } from "../review-target.js";
import { CLI_RETRY, sendWithRetry } from "../send.js";
import { isStaging, mergeCheckCommand } from "../staging.js";
import { readUserSettings } from "../user-settings.js";
import { startWatch } from "../watch-start.js";
import { seed } from "../seed.js";

/** @typedef {import("../ctx.js").Ctx} Ctx */

/** Active stages: everything between start and merge, waiting ones too (the job comes back). */
export const isActive = (/** @type {string} */ stage) => !["queued", "merged", "split"].includes(stage);

/** A repair starts beyond maxParallel, one at a time: the jobs that wait for a green staging hold their slots. @param {import("../board.js").Board} board @param {import("../board.js").Job} job */
export const repairMayStart = (board, job) => job.repair === true && !board.jobs.some((j) => j.id !== job.id && j.repair && holdsSlot(j.stage));

/** Stages that count against maxParallel: a job waiting for another job or for the human gives its slot
 * back (nobody works on it; merge or approve brings it back above the limit if need be). */
export const holdsSlot = (/** @type {string} */ stage) => isActive(stage) && !["waiting", "needs-human"].includes(stage);

/**
 * Create the worktree if it is missing, and guard it against git push either way (a remote
 * added since the last start is guarded too). Every start path before an agent runs goes through here.
 * @param {Ctx} ctx @param {string} repo @param {string} branch @param {string} worktree @param {string} from
 * @returns {Promise<boolean>} true when it was created
 */
export async function ensureWorktree(ctx, repo, branch, worktree, from) {
  const created = !(await exists(worktree));
  if (created) {
    const known = (await ctx.run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo })).code === 0;
    await git(ctx, ["worktree", "add", ...(known ? [worktree, branch] : ["-b", branch, worktree, from])], repo);
  }
  try { await guardPushes(ctx, worktree); }
  catch (e) {
    // A half-made worktree would be skipped by seed at the next start: remove only what this call made.
    if (created) await ctx.run("git", ["worktree", "remove", "--force", worktree], { cwd: repo });
    throw e;
  }
  return created;
}

/**
 * Add a queued job for a feature. `preset`: a name checked by the caller, or null (fixed at the first start).
 * `specCheck`: the human checks the spec before the plan, also at size M.
 * `design`: the human picks an artboard before the plan (the key is written only when true).
 * `diagnose`: a bug job, the cause comes before the spec ("only": the human wants just the analysis).
 * `repair`: it mends the staging branch, so it merges while that is red and starts when all slots are taken.
 * `review`: the checked review targets (checkTargets), or null for a normal job.
 * `night`: the night run it belongs to, unless that ended meanwhile.
 * `fill`: it fills a free slot of that run; refused (exit 3) when the run ended or the slot is gone.
 * @param {string} repo @param {string} feature
 * @param {{capability?: string|null, preset?: string|null, specCheck?: boolean, design?: boolean, review?: string[]|null, diagnose?: "fix"|"only"|null, repair?: boolean, mode?: import("../mode.js").Mode, brief?: string|null, night?: string|null, fill?: boolean}} [opts]
 * @returns {Promise<string>} the job id
 */
export async function createJob(repo, feature, { capability = null, preset = null, specCheck = false, design = false, review = null, diagnose = null, repair = false, brief = null, night = null, fill = false, mode } = {}) {
  const { maxParallel } = fill ? await loadConfig(repo) : { maxParallel: 0 };
  let id = "";
  const type = fixedType({ review, ...(diagnose ? { diagnose } : {}) });
  await updateBoard(repo, (b) => {
    id = nextJobId(b.jobs.map((j) => j.id), feature);
    const inRun = night !== null && b.night?.run === night && !b.night.ended;
    if (fill && !(inRun && roomToFill(b, maxParallel, holdsSlot))) throw new FactoryError("the night run ended or its slots are taken: nothing started", 3);
    if (inRun) b.night?.jobs.push(id);
    b.jobs.push({ id, feature, branch: `factory/${id}`, stage: "queued", capability, waitingFor: null,
      lead: null, space: null, preset, specCheck, ...(design ? { design: true } : {}), ...(brief ? { brief } : {}), review, ...(diagnose ? { diagnose } : {}), ...(type ? { type } : {}), ...(mode ? { mode } : {}), ...(repair ? { repair: true } : {}),
      ...(inRun ? { night, specReview: true, ...(fill ? { fill: true } : {}) } : {}) });
    b.queue.push(id);
  });
  return id;
}

const JOB_NEW_USAGE = 'factory job new [--preset <name>] [--spec-check] [--design] [--diagnose | --diagnose-only | --review <target>…] [--repair] "<feature>"';

register("job new", {
  summary: "Add a job for a feature to the board's queue, optionally with a preset (else the active one at its first start), a spec check by the human also at size M, a design check (the human picks an artboard before the plan), a diagnosis first (a bug job: the cause is proven before anything is planned), and review targets (a review job: an audit of existing code)",
  usage: JOB_NEW_USAGE,
  options: { preset: { type: "string" }, "spec-check": { type: "boolean" }, design: { type: "boolean" },
    diagnose: { type: "boolean" }, "diagnose-only": { type: "boolean" }, repair: { type: "boolean" }, review: { type: "string", multiple: true } },
  async run(ctx, { positionals, values }) {
    const feature = positionals.join(" ").trim();
    if (!feature) throw new FactoryError(`usage: ${JOB_NEW_USAGE}`, 2);
    const name = typeof values.preset === "string" ? presetName(values.preset) : null;
    const specCheck = values["spec-check"] === true;
    const design = values.design === true;
    const typed = Array.isArray(values.review) ? values.review.map(String) : [];
    const diagnose = values["diagnose-only"] === true ? "only" : values.diagnose === true ? "fix" : null;
    if (diagnose && typed.length) throw new FactoryError(`a job is a bug job or a review job, not both\nusage: ${JOB_NEW_USAGE}`, 2);
    // Checked before the board changes: a refused name adds no job.
    if (name !== null) {
      const settings = await readUserSettings(ctx);
      const preset = await loadPreset(ctx, name);
      if (!preset) throw noPresetError(name, await readPresets(ctx));
      assertPiOn(preset, settings);
    }
    const repo = await repoRoot(ctx), repair = values.repair === true;
    if (repair) {
      if (typed.length || diagnose === "only") throw new FactoryError(`a repair changes code: not with --review or --diagnose-only\nusage: ${JOB_NEW_USAGE}`, 2);
      const config = await loadConfig(repo);
      if (!isStaging(config)) throw new FactoryError("--repair is for a project with a staging branch (factory staging on)", 2);
      await assertManager(ctx, repo, "factory job new --repair");
    }
    const review = typed.length ? await checkTargets(ctx, repo, (await loadConfig(repo)).mainBranch, typed) : null;
    const id = await createJob(repo, feature, { preset: name, specCheck, design, diagnose, review, repair, night: repair ? activeNight(await readBoard(repo), ctx.now())?.run ?? null : null });
    return { data: { id, preset: name, specCheck, design, ...(diagnose ? { diagnose } : {}), ...(repair ? { repair } : {}), review },
      text: `queued ${id}${diagnose ? ` (bug: ${diagnose === "only" ? "only the diagnosis" : "diagnosis first"})` : ""}${design ? " (design check)" : specCheck ? " (spec check)" : ""}${review ? ` (review: ${review.join(", ")})` : ""}` };
  },
});

/**
 * Start a job's lead, or resume a job without one, or let a paused job go on (src/restart.js). Throws exit 3 when no slot is free.
 * @param {Ctx} ctx @param {string} id @returns {Promise<import("../cli.js").CommandResult>}
 */
export async function startJob(ctx, id) {
  const repo = await repoRoot(ctx);
  const config = await loadConfig(repo);
  const board = await readBoard(repo);
  const job = findJob(board, id);
  if (job.stage === "merged") throw new FactoryError(`${id} is already merged`, 2);
  if (job.stage === "split") throw new FactoryError(`${id} is split`, 2);
  const resumed = job.stage !== "queued";
  // A resume keeps the stored name (old-form names stay to the end); a first start names the lead with the code.
  const lead = resumed && job.lead ? job.lead : terminalName("lead", id, undefined, await projectCode(ctx, repo));
  const dirs = await jobDirs(ctx, repo, await worktreeBase(ctx, repo), id);
  const paused = (await pausedJobs(ctx, repo, { jobs: [job] })).size > 0;
  // The human let it go on already, but its lead did not hear it (a message or a new start failed).
  const unheard = !paused && !!job.stateCheck;
  // Only the human ends a pause; and either may end the lead's terminal.
  if (paused || unheard) await assertManager(ctx, repo, "factory job start");
  const own = (await hcList(ctx)).find((t) => ownTerminal(t, lead, dirs));
  if (own && !isShell(own)) {
    if (paused || unheard) return goOn(ctx, repo, board, job, lead);
    throw new FactoryError(`${lead} is already running`, 3);
  }
  // The preset and Pi are checked before the slot is taken: a refusal leaves board, queue and disk as they were.
  const preset = await jobPreset(ctx, job, await readUserSettings(ctx), resumed ? null : board);
  if (usesCodex(preset)) {
    // The worktree starts from the job branch when it exists (also after a failed first start), else main.
    const branch = jobPaths(repo, "", id).branch;
    const known = (await ctx.run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo })).code === 0;
    await codexTrustCheck(ctx, repo, await codexBlocker(ctx, repo, known ? branch : config.mainBranch));
  }
  const oldPreset = job.preset ?? null, oldMode = job.mode;
  // Take the slot before the slow part, under the board's lock: two starts at once can't both get the last one.
  if (!resumed) await updateBoard(repo, (b) => {
    const j = findJob(b, id);
    if (j.stage !== "queued") throw new FactoryError(`${id} is already starting`, 3);
    const running = b.jobs.filter((o) => o.id !== id && holdsSlot(o.stage)).map((o) => o.id);
    if (running.length >= config.maxParallel && !repairMayStart(b, j))
      throw new FactoryError(`no free slot (${running.length} of ${config.maxParallel} running: ${running.join(", ")})`, 3);
    // Checked again here: `factory job start` starts a queued fill job too.
    if (j.fill && j.night === activeNight(b, ctx.now())?.run && !roomToFill(b, config.maxParallel, holdsSlot))
      throw new FactoryError("no free slot to fill: one stays free for the night run", 3);
    j.stage = "spec";
    // The autopilot's last job has the mode already: it has gone off since.
    j.mode = stricter(j.mode ?? "manual", modeNow(b, ctx.now()));
    j.preset = preset.name;
    if (codexRole(preset, "test-writer")) j.testWriter = true;
    b.queue = b.queue.filter((q) => q !== id);
  });
  const started = { lead: false };
  try { return await launchLead(ctx, repo, config, board, id, lead, resumed, preset, started); }
  catch (e) {
    // Back to the queue, unless the lead runs already: then it holds the slot and resumes from its files.
    if (!resumed && !started.lead) await updateBoard(repo, (b) => {
      const j = findJob(b, id);
      j.stage = "queued";
      j.preset = oldPreset;
      if (oldMode) j.mode = oldMode;
      else delete j.mode;
      delete j.testWriter;
      if (!b.queue.includes(id)) b.queue.unshift(id);
    });
    throw e;
  }
}

/**
 * After every start: the watch runs, and a job of the merge queue gets its turn. @param {Ctx} ctx @param {string} repo @param {string} id
 * @returns {Promise<string[]>} warnings
 */
async function afterStart(ctx, repo, id) {
  /** @type {string[]} */
  const warnings = [];
  const noWatch = await startWatch(ctx, repo);
  if (noWatch) warnings.push(noWatch);
  if (findJob(await readBoard(repo), id).stage === "merge-queue") await advanceMergeQueue(ctx, repo, warnings);
  return warnings;
}

/**
 * A paused job whose lead lives: the lead gets the restart line and all that waited for it, when it lacks its subagents' models in a new
 * terminal (reopenLead). The pause ends only when it arrived.
 * @param {Ctx} ctx @param {string} repo @param {import("../board.js").Board} board @param {import("../board.js").Job} job @param {string} lead
 */
async function goOn(ctx, repo, board, job, lead) {
  const text = startText(board, job);
  const { opened, warnings: said } = await reopenLead(ctx, repo, board, job, text);
  const sent = opened ? null : await sendWithRetry(ctx, { text, plan: CLI_RETRY, address: async () => lead, label: `message to ${lead}` });
  if (sent && !sent.sent) throw new FactoryError(`${job.id} is still paused: ${sent.error}`, 3, { paused: [job.id] });
  const space = opened?.space ?? job.space;
  const late = await storeStart(ctx, repo, job.id, board, opened ? { space } : {});
  const warnings = [...said, ...(late ? [late] : []), ...await afterStart(ctx, repo, job.id)];
  return { data: { lead, address: opened?.address ?? sent?.to, space, resumed: true, warnings },
    text: [`${job.id} goes on: its lead checks its state first`, ...warnings].join("\n") };
}

/**
 * The slow part of a start: worktree, seed, the lead's terminal, the board entry.
 * @param {Ctx} ctx @param {string} repo @param {import("../config.js").ProjectConfig} config
 * @param {import("../board.js").Board} board @param {string} id @param {string} lead the lead's terminal name
 * @param {boolean} resumed
 * @param {import("../presets.js").Preset} preset @param {{lead: boolean}} started set once the lead's terminal runs
 */
async function launchLead(ctx, repo, config, board, id, lead, resumed, preset, started) {
  const wtBase = await worktreeBase(ctx, repo);
  const p = jobPaths(repo, wtBase, id);
  if (await ensureWorktree(ctx, repo, p.branch, p.worktree, config.mainBranch)) await seed(ctx, repo, p.worktree, config.seed);
  await mkdir(join(p.dir, "tasks"), { recursive: true });
  await mkdir(join(p.dir, "status"), { recursive: true });

  const job = findJob(board, id);
  // Its work was cut off by a restart, and nobody has looked at it yet.
  const told = resumed && (!!job.stateCheck || await isFromBefore(repo, job, await ctx.herdrRun()));
  const { address, space, warnings } = await openLead(ctx, repo, board, job, { lead, preset, resumed, told: told ? startText(board, job) : null });
  started.lead = true;

  const late = await storeStart(ctx, repo, id, told ? board : null, { lead, space });
  if (late) warnings.push(late);
  warnings.push(...await afterStart(ctx, repo, id));
  return { data: { lead, address, space, worktree: p.worktree, resumed, preset: preset.name, warnings },
    text: [`${resumed ? "resumed" : "started"} ${id}: ${lead} (${address}) in ${p.worktree}`, ...warnings].join("\n") };
}

register("job start", {
  summary: "Start a job's lead in its own herdr space and worktree; also resumes a job without a live lead, and lets a job go on that is paused since a restart (manager only)",
  usage: "factory job start <job>",
  async run(ctx, { positionals: [id] }) {
    if (!id) throw new FactoryError("usage: factory job start <job>", 2);
    return startJob(ctx, id);
  },
});

/**
 * Merge the main branch into a job branch, in the job's worktree. A merge, not a rebase: rebasing
 * drops the task merge commits, so task branches would no longer count as merged (cleanup keeps
 * them) and later task merges see foreign files. A conflict is aborted and returned, not thrown.
 * @param {Ctx} ctx @param {string} repo @param {string} id
 * @returns {Promise<{changed: boolean, head: string, conflicts: string[]}>}
 */
export async function mergeMainInto(ctx, repo, id) {
  const config = await loadConfig(repo);
  const { worktree } = jobPaths(repo, await worktreeBase(ctx, repo), id);
  await assertNoOpenMerge(ctx, worktree);
  const before = await headSha(ctx, worktree);
  // By its sha (a tag called like main would win over the short name); the message still names the branch.
  const main = await mainSha(ctx, repo, config.mainBranch);
  const r = await ctx.run("git", ["merge", "--no-edit", "-m", `Merge branch '${config.mainBranch}'`, main], { cwd: worktree });
  if (r.code !== 0) {
    const conflicts = await conflictFiles(ctx, worktree);
    await ctx.run("git", ["merge", "--abort"], { cwd: worktree });
    if (!conflicts.length) throw new FactoryError(`git merge ${config.mainBranch} failed:\n${r.stderr.trim()}`);
    return { changed: false, head: before, conflicts };
  }
  const head = await headSha(ctx, worktree);
  return { changed: head !== before, head, conflicts: [] };
}

register("job full", {
  summary: "The human wants everything checked before this job merges into the staging branch, whatever its risk and the mode (only the manager runs it)",
  usage: "factory job full <job>",
  async run(ctx, { positionals: [id] }) {
    if (!id) throw new FactoryError("usage: factory job full <job>", 2);
    const repo = await repoRoot(ctx);
    await assertManager(ctx, repo, "factory job full");
    if (!isStaging(await loadConfig(repo))) throw new FactoryError("without a staging branch every job gets the check of everything before its merge: nothing to set", 2);
    await updateBoard(repo, (b) => {
      const job = findJob(b, id);
      if (["merged", "split"].includes(job.stage)) throw new FactoryError(`${id} is ${job.stage}: factory staging check checks everything there is`, 3);
      job.fullCheck = true;
    });
    return { data: { fullCheck: true }, text: `${id}: its next check and its merge need everything` };
  },
});

register("job rebase", {
  summary: "Bring the main branch into a job branch (a merge, so task merges stay intact); says whether anything changed and which check comes next",
  usage: "factory job rebase <job>",
  async run(ctx, { positionals: [id] }) {
    if (!id) throw new FactoryError("usage: factory job rebase <job>", 2);
    const repo = await repoRoot(ctx);
    const config = await loadConfig(repo);
    const job = findJob(await readBoard(repo), id), { basedOn: based, stage } = job;
    const { changed, head, conflicts } = await mergeMainInto(ctx, repo, id);
    if (conflicts.length) throw new FactoryError(`conflict with ${config.mainBranch} in ${conflicts.join(", ")}: the owning developer runs `
      + `git merge ${config.mainBranch} in the task worktree, resolves and commits, then factory task merge`, 3, { conflicts });
    if (based && await clearBase(ctx, repo, id))
      return { data: { changed, head }, text: `${id} no longer builds on ${based.job}, which is merged: run factory check ${id}, then the review` };
    // Checks during the job may take over earlier results: the merge needs one of its own at the tip, whether main moved or not. Before that an affected one is enough.
    const check = ["merge-queue", "merging"].includes(stage)
      ? mergeCheckCommand(config, job) : `factory check ${id}`;
    return { data: { changed, head },
      text: !changed ? `${id} already has ${config.mainBranch}: run ${check} (green steps are reused)`
        : `${config.mainBranch} merged into ${id}: run ${check}` };
  },
});
