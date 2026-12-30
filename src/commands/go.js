// factory go: the plan is ready, the job may build. Checks overlap, sets the stage under the
// board lock, tells the lead (unless the lead calls it itself with --self).
import { assertBaseMerged, clearBase, goAgain, goOnBase, mergeBuilt } from "../based-on.js";
import { register } from "../cli.js";
import { findJob, readBoard, updateBoard } from "../board.js";
import { join } from "node:path";
import { loadConfig, loadJobConfig } from "../config.js";
import { assertDiagnosed } from "../diagnosis.js";
import { FactoryError } from "../errors.js";
import { readText } from "../files.js";
import { fixFindings, namedInSpec, readFindings } from "../findings.js";
import { assertTaskNumbers, parsePlanTasks, waitsFor } from "../plan.js";
import { jobPaths, mainSha, repoRoot, worktreeBase } from "../repo.js";
import { briefAcs, readBrief } from "../briefs.js";
import { assertNotPaused, tellLead } from "../restart.js";
import { specReviewProblem } from "../spec-review.js";
import { jobMeta } from "../job-meta.js";
import { mainConfigAt } from "../check-changes.js";
import { same } from "../glob.js";
import { NO_ACS, hasAcs, isTestTask, jobNeedsTests, readAcs } from "../test-tasks.js";
import { isActive } from "./job.js";
import { blockers, overlapFor } from "./overlap.js";

/** @param {import("../board.js").Job} job @param {string} size the lead's size of the job (JOB/status/lead.json) */
function assertCanGo(job, size) {
  if (!isActive(job.stage)) throw new FactoryError(`${job.id} is ${job.stage}: nothing to start`, 3);
  // Like designPick: only approve|rework in the spec check set specApproved. A design job's design
  // check takes the spec check's place; a waiting job passed go once already. A review job builds
  // its fix findings from stage audit (set by approve at the findings check).
  if (["spec", "audit"].includes(job.stage) && !job.design && (job.specCheck || size === "L") && !job.specApproved)
    throw new FactoryError(`${job.id} waits for the spec check: the human has not approved the spec yet`, 3);
  // The pick is a board field only approve|rework --design set: any agent can write chosen.md.
  if (job.design && !job.designPick) throw new FactoryError(`${job.id} is a design job: the human has not picked an artboard yet`, 3);
  if (job.stage === "needs-human") throw new FactoryError(`${job.id} waits for the human: factory approve`, 3);
  if (["merge-queue", "merging"].includes(job.stage)) throw new FactoryError(`${job.id} is in stage ${job.stage}: too late for go`, 3);
}

/**
 * A plan task must name a component of the job's config. Not checked while there are none (the
 * walking skeleton creates them) or when a task changes factory/project.json (the job adds one).
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} id
 */
async function assertPlanTasks(ctx, repo, id) {
  const jp = jobPaths(repo, await worktreeBase(ctx, repo), id);
  const text = await readText(join(jp.dir, "plan.md"));
  if (text === null) return;
  const names = Object.keys((await loadJobConfig(repo, jp.worktree)).components);
  const tasks = parsePlanTasks(text);
  assertTaskNumbers(tasks);
  if (!names.length || tasks.some((t) => t.files.includes("factory/project.json"))) return;
  const bad = tasks.find((t) => !names.includes(t.component));
  if (bad) throw new FactoryError(`plan.md: ${bad.id} names component "${bad.component}", factory/project.json has ${names.join(", ")}`, 3);
}

/**
 * A job with a test-writer needs a test task when its spec has an AC a test can prove. The test-writer starts
 * from the spec and the contract, never from the developers' code: its task comes after the contract task and
 * the one that adds the component only, and shares no file with another task.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {import("../config.js").ProjectConfig} config
 * @param {import("../board.js").Job} job @returns {Promise<string[]>} the test tasks' ids
 */
async function assertTestTasks(ctx, repo, config, job) {
  const { dir } = jobPaths(repo, await worktreeBase(ctx, repo), job.id);
  const text = await readText(join(dir, "plan.md"));
  // After codex-off the developers write the tests; the plan's test tasks no longer count.
  if (text === null || job.codexOff) return [];
  const tasks = parsePlanTasks(text);
  const tests = tasks.filter(isTestTask), others = tasks.filter((t) => !isTestTask(t));
  if (tests.length && !job.testWriter)
    throw new FactoryError(`plan.md: ${tests[0].id} is by: test-writer, but the job's preset has no test-writer: remove the task, developers write the tests`, 3);
  const spec = (await readText(join(dir, "spec.md"))) ?? "";
  if (jobNeedsTests(job, spec, await mainConfigAt(ctx, repo, await mainSha(ctx, repo, config.mainBranch)))) {
    if (!hasAcs(spec)) throw new FactoryError(`${NO_ACS}, then run factory go again`, 3);
    const { untagged } = readAcs(spec);
    if (untagged.length) throw new FactoryError(`spec.md: ${untagged.map((n) => `AC${n}`).join(", ")} has no test kind: `
      + "add [unit], [integration], [e2e], [live], [review] or [manual] on its line, then run factory go again", 3);
    if (!tests.length) throw new FactoryError("plan.md has no test task: add one per component with testable ACs, "
      + '"- t<n>-accept | <component> | after: <contract task> | <test files> | by: test-writer", then run factory go again', 3);
  }
  for (const t of tests) {
    // Also through other tasks: the contract task waiting for a feature task would bring its code along.
    const wrong = waitsFor(tasks, t).find(({ task }) => !task || isTestTask(task)
      || !(task.id.includes("contract") || task.files.includes("factory/project.json")));
    if (wrong) throw new FactoryError(`plan.md: ${t.id} comes after ${wrong.ref}: a test task may only wait for the contract task `
      + "or the task that adds its component to factory/project.json", 3);
    for (const o of others) {
      const shared = t.files.find((f) => o.files.some((g) => same(f, g)));
      if (shared) throw new FactoryError(`plan.md: ${shared} is in the lines of ${t.id} and ${o.id}: only the test-writer changes its files`, 3);
    }
  }
  return tests.map((t) => t.id);
}

/**
 * A review job builds its fix findings only after spec.md names each in a bracket, `(F<n>)`, so
 * no fix finding is forgotten. Other jobs are not checked.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {import("../board.js").Job} job
 */
async function assertFixFindingsNamed(ctx, repo, job) {
  if (!job.review?.length) return;
  const { dir } = jobPaths(repo, await worktreeBase(ctx, repo), job.id);
  const findings = await readFindings(dir);
  if (!findings) throw new FactoryError(`no findings.md yet: factory findings ${job.id}`, 3);
  const named = namedInSpec((await readText(join(dir, "spec.md"))) ?? "");
  const missing = fixFindings(findings).filter((f) => !named.has(f.n)).map((f) => `F${f.n}`);
  if (missing.length) throw new FactoryError(`spec.md does not name every fix finding: ${missing.join(", ")} – `
    + "name each in an AC as (F<n>), then run factory go again", 3, { missing });
}

/**
 * A job with a brief goes on only after spec.md names each of the brief's ACs in a bracket,
 * `(B<n>)`. A completeness aid like the `(F<n>)` check, not a guard: the brief is committed, so a
 * change to it shows in git. Jobs without a brief, and briefs without ACs, are not checked.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {import("../board.js").Job} job
 */
async function assertBriefAcsNamed(ctx, repo, job) {
  if (!job.brief) return;
  // The line is started and the board keeps the slug: only restoring the file helps.
  const acs = briefAcs(await readBrief(repo, job.brief,
    `restore it (git restore factory/briefs/${job.brief}.md), then run factory go again`));
  if (!acs.length) return;
  const { dir } = jobPaths(repo, await worktreeBase(ctx, repo), job.id);
  const named = namedInSpec((await readText(join(dir, "spec.md"))) ?? "", "B");
  const missing = acs.filter((n) => !named.has(n)).map((n) => `B${n}`);
  if (missing.length) throw new FactoryError(`spec.md does not name every brief AC: ${missing.join(", ")} – `
    + "name each in an AC as (B<n>), then run factory go again", 3, { missing });
}

/**
 * A job with specReview builds only from a spec the factory-spec-reviewer passed. An answer of the human (or a pick)
 * stands in for it: the lead applies their notes to spec.md after it. Size S has no review.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {import("../board.js").Job} job @param {string} size
 */
async function assertSpecReviewed(ctx, repo, job, size) {
  if (!job.specReview || size === "S" || !["spec", "audit"].includes(job.stage) || job.specApproved || job.designPick) return;
  const { dir } = jobPaths(repo, await worktreeBase(ctx, repo), job.id);
  const problem = await specReviewProblem(dir);
  if (problem) throw new FactoryError(`${job.id} needs a passed spec review: ${problem} – run the factory-spec-reviewer, then factory go again`, 3);
}

/**
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} id
 * @param {{self: boolean, note?: string, seen?: Set<string>}} opts seen: jobs already released in this chain
 * @returns {Promise<{go: boolean, wait: string|null, files: string[], basedOn?: string, message?: string, warning?: string, released?: string[], warnings?: string[]}>}
 */
export async function goJob(ctx, repo, id, { self, note, seen = new Set() }) {
  const { size } = await jobMeta(repo, id);
  const config = await loadConfig(repo);
  /** @type {import("../board.js").Board|null} */
  let after = null;
  /** @type {string|null} */
  let wait = null;
  /** @type {string[]} */
  let files = [];
  /** The job in review this one starts on now. @type {import("../based-on.js").Base|null} */
  let base = null;
  // The overlap is read outside the lock (plan files); if another job got "go" meanwhile, it is read again.
  for (let attempt = 0; !after; attempt++) {
    const board = await readBoard(repo);
    // At the spec stage the brief check comes before the spec check wait: the human never checks
    // a spec that misses a brief AC.
    const briefFirst = findJob(board, id).stage === "spec";
    // At every stage of a running job: a rework may have moved one on that nobody has diagnosed.
    if (isActive(findJob(board, id).stage)) await assertDiagnosed(repo, findJob(board, id));
    if (briefFirst) await assertBriefAcsNamed(ctx, repo, findJob(board, id));
    assertCanGo(findJob(board, id), size);
    await assertPlanTasks(ctx, repo, id);
    const testTasks = await assertTestTasks(ctx, repo, config, findJob(board, id));
    await assertFixFindingsNamed(ctx, repo, findJob(board, id));
    if (!briefFirst) await assertBriefAcsNamed(ctx, repo, findJob(board, id));
    // Last: what the checks above ask for changes spec.md, and with it the review's hash.
    await assertSpecReviewed(ctx, repo, findJob(board, id), size);
    // It builds on another job already (a resumed lead, a second spec check): that wait is over, or it waits for its review.
    const based = findJob(board, id).basedOn;
    if (based && findJob(board, id).waitingFor === based.job) assertBaseMerged(board, findJob(board, id));
    const o = based ? { wait: null, files: [] } : await overlapFor(repo, config, board, id);
    ({ wait, files } = o);
    base = "base" in o && o.base ? o.base : null;
    const known = blockers(board, id).map((j) => j.id);
    let set = false;
    const b = await updateBoard(repo, (b) => {
      const job = findJob(b, id);
      assertCanGo(job, size);
      // Read again when a job got "go" since the read, or the job to wait for stopped blocking
      // (merged meanwhile: its merge released no one, as this job was not waiting yet).
      const now = blockers(b, id);
      // Another go put it on a base since the read: that one merges, this one must not undo it.
      if (job.basedOn && !based) return;
      if (attempt < 5 && (now.some((j) => !known.includes(j.id)) || (wait && !now.some((j) => j.id === wait)))) return;
      if (base && findJob(b, base.job).built !== base.sha) {
        if (attempt < 5) return;
        base = null;
      }
      if (base) { wait = null; job.basedOn = base; delete job.built; }
      job.stage = wait ? "waiting" : "plan";
      job.waitingFor = wait;
      // From go on the board keeps the size: a later hand edit of lead.json no longer changes it.
      job.size ??= size;
      // A test task that started stays, also when the plan drops its line: factory gate asks for its merge.
      const kept = Object.entries(job.testTasks ?? {}).filter(([, t]) => t.base);
      const entries = { ...Object.fromEntries(testTasks.map((t) => [t, {}])), ...Object.fromEntries(kept) };
      if (Object.keys(entries).length) job.testTasks = entries;
      else delete job.testTasks;
      set = true;
    });
    if (set) after = b;
  }
  const job = findJob(after, id);
  /** @type {string[]} */
  const early = [];
  if (base) {
    const problem = await mergeBuilt(ctx, repo, id, base);
    if (problem) {
      const { job: other } = base;
      early.push(`${id} cannot start on ${other}: ${problem}`);
      const b = await updateBoard(repo, (b) => {
        const j = findJob(b, id);
        delete j.basedOn;
        j.stage = "waiting";
        j.waitingFor = other;
      });
      // Merged or held meanwhile: nobody would release it any more.
      if (!blockers(b, id).some((j) => j.id === other)) return goJob(ctx, repo, id, { self, ...(note ? { note } : {}), seen });
      wait = other;
    }
  }
  const on = job.basedOn && !wait ? job.basedOn.job : null;
  const onBase = !on ? null : base ? goOnBase(on) : await goAgain(ctx, repo, after, job);
  const warning = self ? null : await tellLead(ctx, repo, id, wait ? `wait for ${wait} – both change ${files.join(", ")}` : onBase ? `${onBase}${note ? `; ${note}` : ""}` : note ? `go – ${note}` : "go");
  // A job that waits no longer blocks: the jobs that waited for it may go now.
  const rel = wait ? await releaseWaiters(ctx, repo, id, { seen }) : null;
  const warnings = [...early, ...(rel?.warnings ?? [])];
  return { go: !wait, wait, files, ...(on ? { basedOn: on, message: onBase ?? "" } : {}), ...(warning ? { warning } : {}),
    ...(rel?.released.length ? { released: rel.released } : {}), ...(warnings.length ? { warnings } : {}) };
}

/**
 * factory merge of `id`: the jobs that build on it. One that waits for its review gets main (with the review's fixes)
 * into its branch and goes on. One that still builds gets only a message: nobody merges under its developers.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} id
 * @param {(job: import("../board.js").Job) => Promise<{note: string|null, warnings: string[]}>} before brings main into the branch
 * @returns {Promise<{released: string[], warnings: string[]}>}
 */
export async function releaseBased(ctx, repo, id, before) {
  /** @type {string[]} */
  const released = [];
  /** @type {string[]} */
  const warnings = [];
  const say = async (/** @type {import("../board.js").Job} */ job, /** @type {string} */ text) => {
    const w = await tellLead(ctx, repo, job.id, text);
    if (w) warnings.push(w);
  };
  for (const job of (await readBoard(repo)).jobs.filter((j) => j.basedOn?.job === id && isActive(j.stage))) {
    try {
      if (job.waitingFor !== id) { await say(job, `${id} is merged: factory job rebase ${job.id} before your next factory check`); continue; }
      const b = await before(job);
      warnings.push(...b.warnings);
      const clear = !b.note && await clearBase(ctx, repo, job.id);
      if (!clear) await updateBoard(repo, (b) => { const j = findJob(b, job.id); if (j.waitingFor === id) { j.stage = "review"; j.waitingFor = null; } });
      await say(job, clear ? `go – ${id} is merged and in your branch: factory check ${job.id}, then the review`
        : `go – ${b.note ?? `factory job rebase ${job.id} first: ${id} is merged`}`);
      released.push(job.id);
    } catch (e) { warnings.push(`${job.id}: ${e instanceof Error ? e.message : String(e)}`); }
  }
  return { released, warnings };
}

/**
 * The jobs that wait for `id` (waitingFor: id) get "go" again: `id` was merged, held for the human,
 * split or now waits itself, so it no longer blocks. A job that must still wait (for a third job)
 * keeps waiting, with a warning. One that builds on `id` waits for its merge, nothing less (releaseBased). Never throws: every failure is a warning.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} id
 * @param {{before?: (job: import("../board.js").Job) => Promise<{note: string|null, warnings: string[]}>, seen?: Set<string>}} [opts]
 *   before: runs first for each waiting job (merge brings main into its branch); seen: guards a chain of releases
 * @returns {Promise<{released: string[], warnings: string[]}>}
 */
export async function releaseWaiters(ctx, repo, id, { before, seen = new Set() } = {}) {
  /** @type {string[]} */
  const released = [];
  /** @type {string[]} */
  const warnings = [];
  seen.add(id);
  /** @type {import("../board.js").Job[]} */
  let waiting = [];
  try { waiting = (await readBoard(repo)).jobs.filter((j) => j.waitingFor === id && !j.basedOn && !seen.has(j.id)); }
  catch (e) { return { released, warnings: [e instanceof Error ? e.message : String(e)] }; }
  for (const job of waiting) {
    try {
      /** @type {string|null} */
      let note = null;
      if (before) {
        const b = await before(job);
        note = b.note;
        warnings.push(...b.warnings);
      }
      const r = await goJob(ctx, repo, job.id, { self: false, ...(note ? { note } : {}), seen });
      if (r.go) released.push(job.id);
      else warnings.push(`${job.id} now waits for ${r.wait}`);
      if (r.warning) warnings.push(r.warning);
      released.push(...(r.released ?? []));
      warnings.push(...(r.warnings ?? []));
    } catch (e) {
      // The plan check's refusal does not name the job: say which one still waits.
      const message = e instanceof Error ? e.message : String(e);
      warnings.push(message.startsWith(job.id) ? message : `${job.id}: ${message}`);
    }
  }
  return { released, warnings };
}

register("go", {
  summary: "The plan is ready: check overlap, set the stage, tell the lead (--self: the lead starts itself, nothing is sent)",
  usage: "factory go <job> [--self]",
  options: { self: { type: "boolean" } },
  async run(ctx, { positionals: [id], values }) {
    if (!id) throw new FactoryError("usage: factory go <job> [--self]", 2);
    const repo = await repoRoot(ctx);
    await assertNotPaused(ctx, repo, findJob(await readBoard(repo), id));
    const r = await goJob(ctx, repo, id, { self: !!values.self });
    const text = [r.go ? `${id}: ${r.message ?? "go"}` : `${id}: wait for ${r.wait} – both change ${r.files.join(", ")}`, ...(r.warning ? [`warning: ${r.warning}`] : []),
      ...(r.released ?? []).map((x) => `${x}: go`), ...(r.warnings ?? []).map((w) => `warning: ${w}`)].join("\n");
    return { data: r, text, code: r.go ? 0 : 3 };
  },
});
