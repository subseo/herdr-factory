// What a restart cut off in a job: uncommitted work, unfinished merges, runs without a result, messages that did not arrive. For
// `factory job state` and the manager's list. It only looks and changes nothing. What agents wrote (logs, git, status files) goes to other
// agents, so it is put on one line and cut.
import { join } from "node:path";
import { readdir } from "node:fs/promises";
import { NOT_A_FOLDER } from "./design.js";
import { FactoryError } from "./errors.js";
import { cut, exists, isRegularFile, localTime, oneLine, readPlainText, readText, someOf } from "./files.js";
import { hcList, isShell, ownTerminal } from "./herdr.js";
import { runName } from "./leftovers.js";
import { jobNames } from "./names.js";
import { factoryBranch, git, irregularJobDir, jobDirs, jobPaths, taskPaths, worktreeBase, worktrees } from "./repo.js";
import { pausedJobs, restartLine, waitingTexts } from "./restart.js";
import { machineChecks } from "./running-checks.js";
import { shQuote } from "./send.js";
import { AGENT_NAME, readStatus, shownStage } from "./status-file.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./board.js").Job} Job */
/** @typedef {import("./board.js").Board} Board */
/** `code`: git's two letters without spaces, `??` for a new file; the lines are null for a new or a binary file.
 *  @typedef {{code: string, path: string, added: number|null, removed: number|null}} Changed */
/** `task` null: the job's own worktree; `head` null without a `problem`: the worktree is gone; `kit`: its kit version.
 *  @typedef {{task: string|null, worktree: string, head: string|null, subject: string, changed: Changed[], unfinished: "merge"|"rebase"|null, kit: string|null, problem: string|null}} Tree `problem`: why git cannot read it */
/** `unknown`: hc does not answer; `shell`: only its shell came back. @typedef {{task: string|null, name: string, state: "live"|"shell"|"gone"|"unknown"}} Terminal */
/** `pausedSince`: epoch ms of the restart, null when the job is not paused; `kit`: main's; `open`: the tasks whose developer has work left.
 *  @typedef {{job: string, stage: string, pausedSince: number|null, kit: string|null, trees: Tree[], cutOff: {run: string, command: string}[], waiting: string[],
 *    pendingReports: string[], terminals: Terminal[], open: string[], broken: string[]}} JobState */

const MAX_TEXT = 160, MAX_FILES = 30;
const short = (/** @type {string} */ text) => cut(oneLine(text).trim(), MAX_TEXT);

/** @param {string} dir @returns {Promise<string|null>} */
async function kitOf(dir) {
  // Agents can write in their worktree: no link, no FIFO.
  const text = await readPlainText(join(dir, "factory/kit.lock.json")).catch(() => null);
  try {
    const version = JSON.parse(text ?? "null")?.kitVersion;
    return typeof version === "string" ? short(version) : null;
  } catch { return null; }
}

/** The uncommitted files, as `git status` lists them. @param {Ctx} ctx @param {string} dir @returns {Promise<Changed[]>} */
async function changedIn(ctx, dir) {
  const status = (await git(ctx, ["status", "--porcelain=v1", "-z", "--no-renames"], dir)).split("\0").filter(Boolean);
  /** @type {Map<string, [string, string]>} */
  const lines = new Map();
  for (const row of (await git(ctx, ["diff", "HEAD", "--numstat", "-z", "--no-renames", "--no-ext-diff"], dir)).split("\0").filter(Boolean)) {
    const [added, removed, ...path] = row.split("\t");
    lines.set(path.join("\t"), [added, removed]);
  }
  // A binary file has `-` for both.
  const count = (/** @type {string|undefined} */ n) => n !== undefined && /^\d+$/.test(n) ? Number(n) : null;
  return status.map((row) => {
    const path = row.slice(3), [added, removed] = lines.get(path) ?? [];
    return { code: row.slice(0, 2).trim(), path, added: count(added), removed: count(removed) };
  });
}

/** @param {Ctx} ctx @param {string|null} task @param {string} worktree @returns {Promise<Tree>} */
async function treeOf(ctx, task, worktree) {
  /** @type {Tree} */
  const tree = { task, worktree, head: null, subject: "", changed: [], unfinished: null, kit: null, problem: null };
  if (!(await exists(worktree))) return tree;
  // Bit by bit: a crash can leave one part unreadable (an empty index), and the work is still there.
  try {
    const [head, subject] = (await git(ctx, ["log", "-1", "--format=%h%x00%s"], worktree)).trimEnd().split("\0");
    Object.assign(tree, { head, subject: short(subject ?? ""), kit: await kitOf(worktree) });
    const dir = (await git(ctx, ["rev-parse", "--absolute-git-dir"], worktree)).trim();
    tree.unfinished = await exists(join(dir, "MERGE_HEAD")) ? "merge"
      : await exists(join(dir, "rebase-merge")) || await exists(join(dir, "rebase-apply")) ? "rebase" : null;
    tree.changed = await changedIn(ctx, worktree);
  } catch (e) { tree.problem = short(e instanceof Error ? e.message : String(e)); }
  return tree;
}

/**
 * The runs of factory check, live and test that were cut off: the newest log of each name, when it has no result and nothing of it runs.
 * @param {Ctx} ctx @param {string} jobDir @param {string|null} task only this task's
 */
async function cutOffRuns(ctx, jobDir, task) {
  const files = new Set(await readdir(jobDir).catch(() => /** @type {string[]} */ ([])));
  /** @type {Map<string, number>} */
  const newest = new Map();
  for (const file of files) {
    const run = file.endsWith(".log") ? runName(file.slice(0, -4)) : null;
    if (!run || (task !== null && run.task !== task)) continue;
    const prefix = `${run.kind}-${run.task ? `${run.task}-` : ""}`;
    newest.set(prefix, Math.max(newest.get(prefix) ?? 0, run.n));
  }
  const open = [...newest].map(([prefix, n]) => `${prefix}${n}`).filter((run) => !files.has(`${run}.json`)).sort();
  if (!open.length) return [];
  const { running, waiting } = await machineChecks(ctx, { usual: false });
  const going = new Set([...await ctx.factoryProcesses(), ...[...running, ...waiting].map((e) => e.work)].map((e) => e?.run));
  /** @type {JobState["cutOff"]} */
  const runs = [];
  for (const run of open) {
    const log = join(jobDir, `${run}.log`);
    if (going.has(join(jobDir, run)) || !await isRegularFile(log)) continue;
    // A check names each step before it runs it (`$ <command>  [<component> <kind>]`; a test may print other `$ ` lines), so the last one
    // counts; the others name their one command before any output.
    const lines = ((await readText(log)) ?? "").split("\n");
    const command = run.startsWith("check-") ? lines.findLast((l) => /^\$ .+ {2}\[\S+ \S+\]$/.test(l)) : lines.find((l) => l.startsWith("$ "));
    runs.push({ run, command: command ? short(command.slice(2)) : "did not start" });
  }
  return runs;
}

/**
 * @param {Ctx} ctx @param {string} repo @param {Board} board @param {Job} job @param {string|null} [task] only this task
 * @returns {Promise<JobState>}
 */
export async function jobState(ctx, repo, board, job, task = null) {
  const folder = await irregularJobDir(repo, job.id);
  if (folder) throw new FactoryError(`${folder} ${NOT_A_FOLDER}: replace it with a real folder, then run the command again`, 3);
  const wtBase = await worktreeBase(ctx, repo);
  const { dir, worktree, branch } = jobPaths(repo, wtBase, job.id);
  /** @type {{task: string|null, path: string}[]} */
  const places = (await worktrees(ctx, repo)).map((w) => ({ of: factoryBranch(w), path: w.path }))
    .filter((w) => w.of?.startsWith(`${branch}-`)).map((w) => ({ task: String(w.of).slice(branch.length + 1), path: w.path }));

  const agents = (await readdir(join(dir, "status")).catch(() => /** @type {string[]} */ ([]))).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).filter((n) => AGENT_NAME.test(n)).sort();
  /** @type {string[]} */ const broken = [];
  /** @type {string[]} */ const pendingReports = [];
  /** @type {Record<string, unknown>} */ let tasks = {};
  for (const agent of agents) {
    const status = await readStatus(dir, agent);
    if (task !== null && agent !== `developer-${task}`) { if (agent === "lead" && !status.broken) tasks = objectOf(status.data.tasks); continue; }
    if (status.broken) { broken.push(`status/${agent}.json is not valid JSON`); continue; }
    if (agent === "lead") tasks = objectOf(status.data.tasks);
    const text = objectOf(status.data.pendingReport).text;
    if (typeof text === "string") pendingReports.push(`${agent}: ${short(text)}`);
  }
  const open = Object.entries(tasks).filter(([t, state]) => /^t\d+(-[a-z0-9]+)*$/.test(t) && !["done", "merged"].includes(String(state))).map(([t]) => t);

  // A task with a branch has a worktree of its own, also when that is gone. A small job's task has none: its developer works in the job's.
  for (const t of task === null ? open : [task]) {
    if (places.some((p) => p.task === t)) continue;
    const of = taskPaths(wtBase, job.id, t);
    if ((await ctx.run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${of.branch}`], { cwd: repo })).code === 0) places.push({ task: t, path: of.worktree });
  }
  const own = places.filter((p) => p.task === task);
  const shown = task === null ? [{ task: null, path: worktree }, ...places] : own.length ? own : [{ task: null, path: worktree }];

  const names = jobNames(job), dirs = await jobDirs(ctx, repo, wtBase, job.id);
  const live = await hcList(ctx).catch(() => null);
  /** @param {string|null} t @param {string} name @returns {Terminal} */
  const terminal = (t, name) => {
    const found = live?.find((x) => ownTerminal(x, name, dirs));
    return { task: t, name, state: !live ? "unknown" : !found ? "gone" : isShell(found) ? "shell" : "live" };
  };
  const run = (await pausedJobs(ctx, repo, { jobs: [job] })).size ? await ctx.herdrRun() : null;
  return { job: job.id, stage: short(String(shownStage(job, (await readStatus(dir, "lead")).data))), pausedSince: run?.at ?? null, kit: await kitOf(repo),
    trees: await Promise.all(shown.map((p) => treeOf(ctx, p.task, p.path))), cutOff: await cutOffRuns(ctx, dir, task),
    waiting: task === null ? waitingTexts(board, job) : [], pendingReports,
    terminals: task === null ? [terminal(null, names.lead), ...open.map((t) => terminal(t, names.dev(t)))] : [], open: task === null ? open : [], broken };
}

/** @param {unknown} v @returns {Record<string, unknown>} */
const objectOf = (v) => v && typeof v === "object" && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : {};

/** The worktrees whose kit is not main's. @param {JobState} s */
const oldKits = (s) => s.trees.filter((t) => t.kit !== null && s.kit !== null && t.kit !== s.kit);
const nameOf = (/** @type {Tree} */ t) => short(t.task ?? "job");

/** The state, and below it what to do: the one place that says it. @param {JobState} s @param {string} mainBranch @param {string|null} task for whom: its developer, or the lead */
export function jobStateText(s, mainBranch, task) {
  const width = Math.max(12, ...s.trees.map((t) => nameOf(t).length + 2));
  const pad = (/** @type {string} */ label) => label.padEnd(width);
  /** A label, and every line after the first below it. @param {string} label @param {string[]} rows */
  const block = (label, rows) => rows.map((r, i) => `${i ? " ".repeat(width) : pad(label)}${r}`);
  const file = (/** @type {Changed} */ c) => `${c.code} ${short(c.path)}${c.added === null ? "" : `  +${c.added} -${c.removed}`}`;
  const trees = s.trees.flatMap((t) => t.head === null && !t.problem ? [`${pad(nameOf(t))}the worktree is gone: ${oneLine(t.worktree)}`] : [
    `${pad(nameOf(t))}${t.head ?? "no commit read"} ${t.subject}${t.changed.length || t.problem ? "" : ", no changes"}`,
    ...(t.problem ? [`${" ".repeat(width)}git cannot read it (${t.problem}): the files are still in ${oneLine(t.worktree)}`] : []),
    ...(t.unfinished ? [`${" ".repeat(width)}a ${t.unfinished} is not finished: finish it, or git ${t.unfinished} --abort`] : []),
    ...block("  changed", [...t.changed.slice(0, MAX_FILES).map(file), ...(t.changed.length > MAX_FILES ? [`and ${t.changed.length - MAX_FILES} more`] : [])])]);
  const kits = oldKits(s);
  const facts = [...trees,
    ...block("cut off", s.cutOff.map((r) => `${r.run}: ${r.command}`)),
    ...block("waiting", s.waiting.map(short)),
    ...block("not reported", s.pendingReports),
    ...block("broken", s.broken),
    ...(kits.length ? [`${pad("kit")}${kits[0].kit} in ${someOf(kits.map(nameOf), MAX_FILES)}; main has ${s.kit}`] : [])];
  const developers = s.terminals.filter((t) => t.task !== null).map((t) => t.state === "live"
    ? `   hc send ${t.name} ${shQuote(restartLine(s.job, t.task ?? ""))}` : `   factory task start ${s.job} ${t.task}`);
  const steps = ["git diff every changed file. A line you broke on purpose for a test goes back; your own work stays.",
    "A cut-off run counts as not run: run it again. Before you repeat your last command, read what it does.",
    "Remove what your cut-off run left (containers, temporary folders), only your own.",
    ...(kits.length ? [`The kit is older than main's: commit your work, then ${task === null ? `factory job rebase ${s.job}` : `git merge ${mainBranch}`}. Hooks are files of your branch: the old ones do not guard you.`] : []),
    `Set your status, then go on.${developers.length ? " First these, so your developers check their state too:" : ""}`];
  return [`${s.job} · ${s.stage}${s.pausedSince === null ? "" : ` · paused since the restart ${localTime(s.pausedSince)}`}`, ...facts, "",
    ...steps.map((step, i) => `${i + 1}. ${step}`), ...developers].join("\n");
}

/** The job and task whose worktree a folder is in, by its branch. @param {string} branch @param {{jobs: Job[]}} board @returns {{job: Job, task: string|null}} */
export function jobOfBranch(branch, board) {
  for (const job of board.jobs) {
    const own = `factory/${job.id}`;
    if (branch === own) return { job, task: null };
    if (branch.startsWith(`${own}-`)) return { job, task: branch.slice(own.length + 1) };
  }
  throw new FactoryError("usage: factory job state <job> [--task <task>] (without a job only in a job's or task's worktree)", 2);
}
