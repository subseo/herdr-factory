// factory task start | task merge
import { join } from "node:path";
import { register } from "../cli.js";
import { assertNoOpenMerge, ownChanges, ownStart } from "../based-on.js";
import { findJob, readBoard, updateBoard } from "../board.js";
import { isManifest, loadJobConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { exists, readText } from "../files.js";
import { codexTrustCheck } from "../codex-trust.js";
import { agentCommand, codexBlocker } from "../harness.js";
import { endTerminal, hcList, hcRun, herdrRename, isShell, newId, ownTerminal } from "../herdr.js";
import { DESIGN_CHECK } from "../design-pick.js";
import { DIAGNOSIS_CHECK } from "../diagnosis.js";
import { FINDINGS_CHECK } from "../findings.js";
import { assertTaskId, jobNames } from "../names.js";
import { assertTaskNumbers, parsePlanTasks, taskForRef, waitsFor } from "../plan.js";
import { matchesAny, same } from "../glob.js";
import { conflictFiles, dirtyFiles, git, headSha, jobDirs, jobPaths, mainSha, repoRoot, taskPaths, workingChanges, worktreeBase } from "../repo.js";
import { jobMeta, worksInJob } from "../job-meta.js";
import { assertStatusReadable, clearPendingReport, readLeadTasks, setLeadTask, writeStatus } from "../status-file.js";
import { codexRole, jobPreset, usesCodex } from "../presets.js";
import { assertNotPaused } from "../restart.js";
import { RED_TESTS } from "../red-tests.js";
import { runnerAfterTask } from "../runner.js";
import { redAfterMerge, seenBy } from "../ui-run.js";
import { cleanedLine, cleanTask, keptLines } from "../old-data.js";
import { ACCEPTANCE, blobsAt, changedTestFiles, isTestTask, notStarted, readAcceptance, readAcs, textsAt, uncovered } from "../test-tasks.js";
import { guardPushes } from "../push-guard.js";
import { JOB_PART, taskPart, useTemp } from "../temp-folder.js";
import { readUserSettings } from "../user-settings.js";
import { ensureWorktree } from "./job.js";
import { seed } from "../seed.js";
import { withoutOutputs } from "../code-state.js";
import { mergeSubject } from "../task-changes.js";

/** @typedef {import("../ctx.js").Ctx} Ctx */
/** @typedef {import("../plan.js").PlanTask} PlanTask */

/** Everything a task command needs, checked. @param {Ctx} ctx @param {string|undefined} id @param {string|undefined} taskId @param {string} usage */
export async function loadTask(ctx, id, taskId, usage) {
  if (!id || !taskId) throw new FactoryError(`usage: ${usage}`, 2);
  assertTaskId(taskId);
  const repo = await repoRoot(ctx);
  const board = await readBoard(repo);
  const job = findJob(board, id);
  await assertNotPaused(ctx, repo, job);
  // A broken lead.json stops the command before it changes anything (the file stays as it is).
  await assertStatusReadable(join(repo, "factory/jobs", id), id, "lead");
  const wtBase = await worktreeBase(ctx, repo);
  const jp = jobPaths(repo, wtBase, id);
  // The job's own config: a task may build a component the job adds (factory gate guards main's).
  const config = await loadJobConfig(repo, jp.worktree);
  const all = parsePlanTasks((await readText(join(jp.dir, "plan.md"))) ?? "");
  const task = all.find((t) => t.id === taskId);
  if (!task) throw new FactoryError(`no task ${taskId} in ${join(jp.dir, "plan.md")}`, 2);
  const testTask = isTestTask(task);
  if (testTask && job.codexOff) throw new FactoryError(`${taskId} is by: test-writer, but Codex is off for ${id}: the developers write its tests`, 3);
  if (testTask && !job.testWriter) throw new FactoryError(`${taskId} is by: test-writer, but ${id} has no test-writer: remove the task, developers write the tests`, 3);
  // After codex-off the test tasks' lines close no file to the developers any more.
  const tasks = job.codexOff ? all.filter((t) => !isTestTask(t)) : all;
  // A repo without components is building its walking skeleton, which creates them.
  if (Object.keys(config.components).length && !config.components[task.component]) {
    // Another task adds the component (it changes project.json) and is not merged yet: say so.
    const state = await readLeadTasks(jp.dir);
    const adder = tasks.find((t) => t.id !== task.id && t.files.includes("factory/project.json") && state[t.id] !== "merged");
    if (adder) throw new FactoryError(`${taskId} needs component ${task.component}, which ${adder.id} adds: merge ${adder.id} first`, 3, { waitingFor: [adder.id] });
    throw new FactoryError(`task ${taskId}: component "${task.component}" is not in factory/project.json (${Object.keys(config.components).join(", ")})`, 2);
  }
  // A small job has no task branch: its one developer works in the job worktree, also after the job grew. The test-writer never does.
  const sizeS = (await jobMeta(repo, id)).size === "S", small = await worksInJob(repo, id, taskId);
  const developers = tasks.filter((t) => !isTestTask(t)).length;
  if (small && sizeS && developers > 1)
    throw new FactoryError(`this small job has ${developers} task lines in plan.md; a small job has one: merge them, or make it M: factory status set ${id} lead size=M`, 2);
  const tp = small ? { worktree: jp.worktree, branch: job.branch } : taskPaths(wtBase, id, taskId);
  return { repo, config, job, jp, tp, tasks, task, small, sizeS, testTask };
}

/** @typedef {Awaited<ReturnType<typeof loadTask>>} LoadedTask */

/** The line that tells a developer whose the acceptance tests are. @param {PlanTask[]} tasks @param {import("../board.js").Job} job */
function testWriterLine(tasks, job) {
  const tests = job.testWriter ? tasks.filter(isTestTask) : [];
  return tests.length ? `Test-writer: ${tests.map((t) => `${t.id} writes the acceptance tests (${t.files.join(", ")})`).join("; ")}.` : "";
}

/** The stages before factory go, and the one of a job it told to wait. */
const BEFORE_GO = ["spec", "audit", "waiting"];
/** What the human answers before anything is built on it. */
const BEFORE_BUILD = [DIAGNOSIS_CHECK, "spec check", DESIGN_CHECK, FINDINGS_CHECK];

register("task start", {
  summary: "Start a developer, or the test-writer, for one task of a job's plan in its own worktree and tab",
  usage: "factory task start <job> <task>",
  async run(ctx, { positionals: [id, taskId] }) {
    const { config, job, jp, tp, tasks, task, repo, small, sizeS, testTask } = await loadTask(ctx, id, taskId, "factory task start <job> <task>");
    // The overlap with other jobs and the plan are checked there; a job that waits has no turn yet.
    if (BEFORE_GO.includes(job.stage)) throw new FactoryError(`${job.id} is at stage ${job.stage}: factory go ${job.id} first`, 3);
    if (job.stage === "needs-human" && BEFORE_BUILD.includes(job.waitingFor ?? ""))
      throw new FactoryError(`${job.id} waits for the human (${job.waitingFor}): start tasks after the answer`, 3);
    // The plan may have changed since factory go. Not in task merge: what is built must be able to go in.
    assertTaskNumbers(tasks);
    // The job's preset (none: Claude Code low), checked before the deps, the worktree and any status write.
    const preset = await jobPreset(ctx, job, await readUserSettings(ctx), null);
    if (testTask && !codexRole(preset, "test-writer"))
      throw new FactoryError(`preset "${preset.name}" of ${job.id} has no test-writer (any more): add it to the preset's codex block, or the human switches Codex off (factory codex-off ${job.id})`, 3);
    if (usesCodex(preset)) await codexTrustCheck(ctx, repo, await codexBlocker(ctx, repo, job.branch));
    await assertStatusReadable(jp.dir, job.id, `developer-${task.id}`);
    const state = await readLeadTasks(jp.dir);
    const deps = task.after.map((ref) => taskForRef(tasks, ref)?.id ?? ref);
    const waiting = deps.filter((dep) => state[dep] !== "merged");
    if (waiting.length) throw new FactoryError(`${task.id} waits for ${waiting.join(", ")} (not merged yet)`, 3, { waitingFor: waiting });
    // lead.json is the lead's file: git has the last word on what is in the job branch.
    if (!small) for (const dep of deps) {
      const branch = `factory/${job.id}-${dep}`;
      const known = (await ctx.run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: jp.worktree })).code === 0;
      if (known && (await ctx.run("git", ["merge-base", "--is-ancestor", branch, job.branch], { cwd: jp.worktree })).code !== 0)
        throw new FactoryError(`${task.id} waits for ${dep}: lead.json says merged, but ${branch} is not in ${job.branch} – factory task merge ${job.id} ${dep}`,
          3, { waitingFor: [dep] });
    }
    if (!job.space || !job.lead) throw new FactoryError(`${job.id} has no space yet: factory job start ${job.id} first`, 2);
    if (!(await exists(jp.worktree))) throw new FactoryError(`the job worktree is missing: ${jp.worktree}`, 1);
    // From the lead's stored name: a job started before the project codes keeps the old form.
    const names = jobNames(job);
    const terminal = names.dev(task.id);
    // Checked here: a name too long for hc stops the start before the worktree exists.
    const testsTerminal = names.testsOf(task.id);
    // The listed worktrees only: before this task's worktree exists none of its terminals can run there.
    const dirs = await jobDirs(ctx, repo, await worktreeBase(ctx, repo), job.id);
    if ((await hcList(ctx)).some((t) => ownTerminal(t, terminal, dirs) && !isShell(t))) throw new FactoryError(`${terminal} is already running`, 3);

    // The test-writer starts without the developers' code: in a job that is or was small, whose developer commits to the job
    // branch, from where the job left main; else factory task merge has kept the job branch free of it.
    const from = testTask ? (sizeS || job.inJobWorktree?.length) && !deps.length
      ? await ownStart(ctx, jp.worktree, job, config.mainBranch)
      : await headSha(ctx, jp.worktree) : job.branch;
    const created = small ? !state[task.id] : await ensureWorktree(ctx, jp.worktree, tp.branch, tp.worktree, from);
    if (testTask) await updateBoard(repo, (b) => {
      const j = findJob(b, job.id);
      j.testTasks = { ...j.testTasks, [task.id]: { base: from, ...j.testTasks?.[task.id] } };
    });
    // Without ensureWorktree: the developer works in the job worktree, guarded again here. The board keeps that for when the job grows.
    if (small) {
      await guardPushes(ctx, jp.worktree);
      await updateBoard(repo, (b) => {
        const j = findJob(b, job.id);
        j.inJobWorktree = [...new Set([...(j.inJobWorktree ?? []), task.id])];
      });
    }
    // In VMs the build is in their layers (src/vm-layers.js): the worktree holds only the code.
    if (created && !small && !config.vm) await seed(ctx, jp.worktree, tp.worktree, config.seed);
    const tab = newId("tb");
    const message = [`Job ${job.id}, task ${task.id}, component ${task.component}. REPO=${repo}. JOB=${jp.dir}.`,
      `Lead: ${job.lead}. Test terminal: ${testsTerminal}.`,
      small ? `${sizeS ? "Small job: you" : "You"} work in the job worktree on the job branch; commit there.` : "",
      created ? "" : `Continue: first run factory job state ${job.id} --task ${task.id} and follow it. Read your task report, your status file and \`git log\`; keep your own uncommitted work.`,
      testTask ? "" : testWriterLine(tasks, job),
      `Read factory/README.md in a call of its own, run factory brief ${job.id} --task ${task.id} and every page it names, read JOB/spec.md and JOB/plan.md, then ${testTask ? "write the tests of" : "build"} your task.`]
      .filter(Boolean).join(" ");
    const temp = await useTemp(ctx, repo, job, small ? JOB_PART : taskPart(task.id));
    const argv = await agentCommand(ctx, preset, testTask ? "test-writer" : "developer", tp.worktree, message, { repo, wtBase: await worktreeBase(ctx, repo), temp });
    await endTerminal(ctx, terminal, dirs);
    const { address } = await hcRun(ctx, { name: terminal, cwd: tp.worktree, space: job.space, tab, keep: true, argv });
    const warning = await herdrRename(ctx, "tab.rename", { id: tab, name: task.id });
    await setLeadTask(ctx, jp.dir, task.id, "working");
    await writeStatus(ctx, jp.dir, `developer-${task.id}`,
      { agent: testTask ? "test-writer" : "developer", task: task.id, component: task.component, state: "working", terminal });
    return { data: { terminal, address, worktree: tp.worktree, resumed: !created, preset: preset.name, warnings: warning ? [warning] : [] },
      text: [`${created ? "started" : "resumed"} ${terminal} (${address}) in ${tp.worktree}`, warning ?? ""].filter(Boolean).join("\n") };
  },
});

/**
 * May a task change `file`, which its task line does not list? Yes for a file of its own component
 * that no other task line names and that is no hotspot, manifest or lockfile (its tests, a helper next to its code), and
 * for its component's doc `factory/components/<c>.md`; never for other factory files (decisions.md:
 * two tasks appending to it conflict) or anything another task or a hotspot rule guards.
 * @param {string} file @param {PlanTask} task @param {PlanTask[]} tasks @param {import("../config.js").ProjectConfig} config
 */
function acceptable(file, task, tasks, config) {
  if (tasks.some((t) => t.id !== task.id && t.files.some((f) => same(file, f)))) return false;
  // Manifests block no other job, but two parallel tasks must not both change one unseen.
  if (matchesAny(file, config.hotspots) || isManifest(file)) return false;
  if (file === `factory/components/${task.component}.md`) return true;
  // factory files and dot paths (.claude hooks and settings, .gitattributes, .github) stay with the lead.
  if (file.startsWith("factory/") || file.split("/").some((part) => part.startsWith("."))) return false;
  const component = config.components[task.component];
  return !!component && matchesAny(file, component.paths);
}

/** @param {string[]} files @param {PlanTask} task @param {PlanTask[]} tasks @param {import("../config.js").ProjectConfig} config */
function sortFiles(files, task, tasks, config) {
  const outside = files.filter((f) => !matchesAny(f, task.files));
  return { foreign: outside.filter((f) => !acceptable(f, task, tasks, config)).sort(),
    accepted: outside.filter((f) => acceptable(f, task, tasks, config)).sort() };
}

/** @param {string[]} accepted */
const acceptedLines = (accepted) => accepted.length ? [`accepted outside the task line: ${accepted.join(", ")}`] : [];

/** Is the task merged: lead.json says so, and git has its branch in the job branch (none in a small job).
 *  @param {Ctx} ctx @param {LoadedTask} t @param {Record<string, string>} state lead.json's tasks @param {string} id */
async function isMerged(ctx, { job, jp }, state, id) {
  if (state[id] !== "merged") return false;
  const branch = `refs/heads/factory/${job.id}-${id}`;
  return (await ctx.run("git", ["rev-parse", "--verify", "--quiet", branch], { cwd: jp.worktree })).code !== 0
    || (await ctx.run("git", ["merge-base", "--is-ancestor", branch, "HEAD"], { cwd: jp.worktree })).code === 0;
}

/**
 * What a job with a test-writer asks of a developer's merge. Its code gets into the job branch only once every
 * test task has its worktree (the test-writer starts blind), and it changes no acceptance test: not this job's,
 * not one an earlier job left on main, whatever its own task line says.
 * @param {Ctx} ctx @param {LoadedTask} t @param {string[]} files the task's changes
 */
async function assertTestsLeftAlone(ctx, { repo, config, job, jp, tasks, task }, files) {
  if (!job.testWriter || job.codexOff) return;
  const tests = tasks.filter(isTestTask);
  // The board's test tasks too: a line dropped from plan.md after factory go changes nothing.
  const waiting = [...new Set([...tests.map((t) => t.id), ...Object.keys(job.testTasks ?? {})])].filter((id) => !job.testTasks?.[id]?.base);
  // The tasks a test task waits for, also through another one (setup, then contract), come before it.
  const first = tests.some((t) => waitsFor(tasks, t).some((d) => d.task?.id === task.id));
  if (waiting.length && !first)
    throw new FactoryError(`${task.id} waits for the test-writer, which starts without the developers' code: `
      + `${notStarted(job.id, waiting)}, then merge again`, 3, { waitingFor: waiting });
  const closed = [ACCEPTANCE, ...Object.keys(job.testFiles ?? {}), ...await readAcceptance(ctx, repo, await mainSha(ctx, repo, config.mainBranch))];
  const taken = files.filter((f) => closed.includes(f) || tests.some((t) => matchesAny(f, t.files)));
  if (taken.length)
    throw new FactoryError(`${task.id} changed ${taken.join(", ")}: only the test-writer changes its tests. Take the change back; `
      + "a developer who thinks a test is wrong reports \"test disputed\" with the AC and the reason", 3, { foreign: taken });
}

/**
 * Before a test task is merged: all developer tasks are in, it changed only its own files, the merge gives
 * exactly its versions of them, and with the last test task every AC a test can prove is named in one.
 * @param {Ctx} ctx @param {LoadedTask} t @param {string[]} changed @returns {Promise<Map<string, string|null>>} its files' blobs
 */
async function checkTestMerge(ctx, t, changed) {
  const { job, jp, tp, task, tasks } = t;
  const state = await readLeadTasks(jp.dir);
  /** @type {string[]} */
  const open = [];
  for (const o of tasks) if (!isTestTask(o) && !(await isMerged(ctx, t, state, o.id))) open.push(o.id);
  if (open.length) throw new FactoryError(`${task.id} is merged after the developers' tasks: ${open.join(", ")} ${open.length > 1 ? "are" : "is"} not merged yet`, 3, { waitingFor: open });
  const dirty = await withoutOutputs(ctx, jp.dir, jp.worktree, await dirtyFiles(ctx, jp.worktree));
  if (dirty.length) throw new FactoryError(`the job worktree has uncommitted changes: ${dirty.join(", ")} – commit them first`, 3);
  const foreign = changed.filter((f) => f === ACCEPTANCE || !matchesAny(f, task.files));
  if (foreign.length)
    throw new FactoryError(`${task.id} changed files outside its task line (${task.files.join(", ")}): ${foreign.join(", ")}. If they are its tests, add them to its line in plan.md and run factory task merge again`, 3, { foreign });

  const old = Object.keys(job.testFiles ?? {});
  const files = [...new Set([...changed, ...old.filter((f) => matchesAny(f, task.files))])];
  const blobs = await blobsAt(ctx, jp.worktree, tp.branch, files);
  // A conflict (exit 1) is reported by the merge itself.
  const tree = await ctx.run("git", ["merge-tree", "--write-tree", "HEAD", tp.branch], { cwd: jp.worktree });
  if (tree.code === 0) {
    const merged = await blobsAt(ctx, jp.worktree, tree.stdout.trim(), files);
    const other = files.filter((f) => merged.get(f) !== blobs.get(f));
    if (other.length) throw new FactoryError(`${job.branch} has changes in ${other.join(", ")} that the test-writer has not seen: `
      + `it runs git merge ${job.branch} in its worktree, keeps the tests the spec asks for and commits, then factory task merge again`, 3, { files: other });
  }
  const others = new Set([...tasks.filter(isTestTask).map((o) => o.id), ...Object.keys(job.testTasks ?? {})].filter((id) => id !== task.id));
  if ([...others].every((id) => job.testTasks?.[id]?.merged)) {
    const { testable } = readAcs((await readText(join(jp.dir, "spec.md"))) ?? "");
    const missing = uncovered(testable, [...await textsAt(ctx, jp.worktree, tp.branch, files),
      ...await textsAt(ctx, jp.worktree, "HEAD", old.filter((f) => !files.includes(f)))]).map((n) => `AC${n}`);
    if (missing.length) throw new FactoryError(`no test names ${missing.join(", ")}: the test-writer writes the tests and names each after its AC`, 3, { missing });
  }
  return blobs;
}

/**
 * The files the merges of other tasks brought into the job branch: those tasks answered for them. Not one that a commit of the job itself also
 * changed, before or after: then the task in the job worktree answers for it, unless nothing of that was there when the merge came or is there now.
 * What main, the base job or another task changed in it is no change of that task.
 * @param {Ctx} ctx @param {string} dir the job worktree @param {import("../board.js").Job} job @param {string} main a commit
 */
async function broughtByTasks(ctx, dir, job, main) {
  /** @type {Set<string>} */
  const files = new Set(), merges = job.taskMerges ?? [];
  if (!merges.length) return files;
  const names = async (/** @type {string[]} */ ...args) => (await git(ctx, ["-c", "core.quotePath=false", ...args, "--no-renames", "--name-only", "-z"], dir)).split("\0").map((f) => f.trim()).filter(Boolean);
  const commits = async (/** @type {string[]} */ ...range) => (await git(ctx, ["rev-list", "--no-merges", ...range], dir)).split("\n").filter(Boolean);
  const own = new Set(await commits("HEAD", `^${main}`, ...(job.basedOn ? [`^${job.basedOn.sha}`] : [])));
  // Only what the task itself added: its branch also holds what was on the job branch when it started.
  for (const merge of merges) for (const c of await commits(`${merge}^1..${merge}^2`)) own.delete(c);
  const touched = new Set([...await dirtyFiles(ctx, dir), ...(own.size ? await names("log", "--no-walk", "--format=", ...own) : [])]);
  for (const merge of merges) {
    const start = (await git(ctx, ["merge-base", main, `${merge}^1`], dir)).trim();
    const before = new Set(await names("diff", start, `${merge}^1`)), since = new Set(await names("diff", merge));
    for (const f of await names("diff", `${merge}^1`, merge)) if (!touched.has(f) || !before.has(f) && !since.has(f)) files.add(f);
  }
  return files;
}

register("task merge", {
  summary: "Merge a finished task into its job branch, if it only touched its own files",
  usage: "factory task merge <job> <task>",
  async run(ctx, { positionals: [id, taskId] }) {
    const t = await loadTask(ctx, id, taskId, "factory task merge <job> <task>");
    const { repo, config, job, jp, tp, task, tasks, small, testTask } = t;
    if (testTask && !job.testTasks?.[task.id]?.base) throw new FactoryError(`${task.id} has not started: factory task start ${job.id} ${task.id}`, 3);
    if (small) {
      // Nothing to merge: the work is on the job branch already. Its files still have to be the task's.
      const own = await withoutOutputs(ctx, jp.dir, jp.worktree, await ownChanges(ctx, jp.worktree, job, config.mainBranch));
      // A job that grew may have merged other tasks since.
      const theirs = await broughtByTasks(ctx, jp.worktree, job, await mainSha(ctx, jp.worktree, config.mainBranch));
      const all = own.filter((f) => !theirs.has(f));
      // The test-writer's files are in the job's diff too, once merged: the developer's only when it changed them
      // since. One it deleted again is in no diff against main.
      const changedTests = [...await changedTestFiles(ctx, jp.worktree, "HEAD", { testFiles: job.testFiles }), ...await dirtyFiles(ctx, jp.worktree)]
        .filter((f) => Object.hasOwn(job.testFiles ?? {}, f));
      const files = [...new Set([...all.filter((f) => !Object.hasOwn(job.testFiles ?? {}, f)), ...changedTests])].sort();
      await assertTestsLeftAlone(ctx, t, files);
      const { foreign, accepted } = sortFiles(files, task, tasks, config);
      if (foreign.length)
        throw new FactoryError(`${task.id} changed files outside its task line (${task.files.join(", ")}): ${foreign.join(", ")}. If they belong to the task, add them to its line in plan.md and run factory task merge again`, 3, { foreign });
      await setLeadTask(ctx, jp.dir, task.id, "merged");
      // In a job that grew, a step the other tasks left out may have waited for this one.
      const warning = [await clearPendingReport(ctx, jp.dir, `developer-${task.id}`), await runnerAfterTask(ctx, repo, job, jp.dir)].filter(Boolean).join("; ");
      const sha = await headSha(ctx, jp.worktree);
      return { data: { merged: true, sha, files, accepted, ...(warning ? { warning } : {}) },
        text: [`${task.id} is on ${job.branch} (${sha.slice(0, 7)}): marked merged`, ...acceptedLines(accepted), ...(warning ? [`warning: ${warning}`] : [])].join("\n") };
    }
    // Files of the task's own commits: merges and commits that came from main (to resolve a conflict) don't count,
    // nor does a file it took back. Both names of a renamed one do.
    const base = (await git(ctx, ["merge-base", job.branch, tp.branch], jp.worktree)).trim();
    const still = new Set((await git(ctx, ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", base, tp.branch], jp.worktree)).split("\0"));
    const changed = [...new Set((await git(ctx, ["-c", "core.quotePath=false", "log", "--no-merges", "--no-renames", "--format=", "--name-only", "-z",
      `${job.branch}..${tp.branch}`, `^${await mainSha(ctx, jp.worktree, config.mainBranch)}`], jp.worktree)).split("\0").map((f) => f.trim()).filter((f) => still.has(f)))].filter(Boolean).sort();
    const blobs = testTask ? await checkTestMerge(ctx, t, changed) : null;
    if (!testTask) await assertTestsLeftAlone(ctx, t, changed);
    const { foreign, accepted } = testTask ? { foreign: [], accepted: [] } : sortFiles(changed, task, tasks, config);
    if (foreign.length)
      throw new FactoryError(`${task.id} changed files outside its task line (${task.files.join(", ")}): ${foreign.join(", ")}. If they belong to the task, add them to its line in plan.md and run factory task merge again`, 3, { foreign });
    await assertNoOpenMerge(ctx, jp.worktree);
    const tip = await headSha(ctx, jp.worktree, tp.branch), seen = await seenBy(ctx, jp.worktree, job.id, tip);
    const before = await headSha(ctx, jp.worktree);
    const r = await ctx.run("git", ["merge", "--no-ff", "-m", mergeSubject(task.id, job.id), tp.branch], { cwd: jp.worktree });
    if (r.code !== 0) {
      const conflicts = await conflictFiles(ctx, jp.worktree);
      await ctx.run("git", ["merge", "--abort"], { cwd: jp.worktree });
      if (!conflicts.length) throw new FactoryError(`git merge ${tp.branch} failed:\n${r.stderr.trim()}`);
      throw new FactoryError(`merge conflict in ${conflicts.join(", ")}: send it to the task's developer`, 3, { conflicts });
    }
    await setLeadTask(ctx, jp.dir, task.id, "merged");
    // The merge answers the developer's `done`: a report it could not deliver is handled now.
    const undelivered = await clearPendingReport(ctx, jp.dir, `developer-${task.id}`);
    const sha = await headSha(ctx, jp.worktree);
    // Not HEAD: it is another commit when there was nothing new, or when the developer in the job worktree has just committed.
    const mine = (await git(ctx, ["rev-list", "--first-parent", "--merges", "--parents", `${before}..HEAD`], jp.worktree)).split("\n").map((l) => l.split(" ")).find((c) => c[2] === tip)?.[0];
    if (blobs || job.inJobWorktree?.length) await updateBoard(repo, (b) => {
      const j = findJob(b, job.id);
      if (j.inJobWorktree?.length && mine) j.taskMerges = [...new Set([...(j.taskMerges ?? []), mine])];
      if (!blobs) return;
      j.testFiles = { ...j.testFiles, ...Object.fromEntries(blobs) };
      j.testTasks = { ...j.testTasks, [task.id]: { ...j.testTasks?.[task.id], merged: sha } };
    });
    // The test-writer has no check of its own to go by.
    const uiTests = testTask ? [] : await redAfterMerge(jp.dir, task.id, tip, seen).catch((e) => [`${RED_TESTS} was not changed: ${e instanceof Error ? e.message : String(e)}`]);
    // Last: the task is merged, whatever happens to its old files.
    const { cleaned, kept, failed } = await cleanTask(ctx, repo, job, task.id, { worktree: tp.worktree, seed: config.seed })
      .then((r) => ({ ...r, failed: null }), (e) => ({ cleaned: [], kept: [], failed: `${task.id} not cleaned: ${e instanceof Error ? e.message : String(e)}` }));
    const warning = [undelivered, failed, await runnerAfterTask(ctx, repo, job, jp.dir)].filter(Boolean).join("; ");
    return { data: { merged: true, sha, files: changed, accepted, ...(cleaned.length ? { cleaned } : {}), ...(kept.length ? { kept } : {}), ...(uiTests.length ? { uiTests } : {}), ...(warning ? { warning } : {}) },
      text: [`merged ${task.id} into ${job.branch} (${sha.slice(0, 7)})`, ...acceptedLines(accepted), ...uiTests, ...cleanedLine(cleaned), ...keptLines(kept),
        ...(warning ? [`warning: ${warning}`] : [])].join("\n") };
  },
});
