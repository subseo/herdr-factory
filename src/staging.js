// Staging: with `releaseBranch` in project.json every job merges into `mainBranch` (staging), and only a release changes the branch the human uses. What needs the
// check of everything there, what may merge and which check a merge needs is decided here, from the board alone: a file in factory/staging proves nothing.
import { join } from "node:path";
import { isCut, stepKey } from "./affected.js";
import { updateBoard, readBoard } from "./board.js";
import { numbers, readResult } from "./check-partial.js";
import { mainConfigAt } from "./check-changes.js";
import { ACCEPTANCE } from "./test-tasks.js";
import { loadConfig } from "./config.js";
import { oneLine, someOf } from "./files.js";
import { LATER } from "./later.js";
import { judge, lacking } from "./needs.js";
import { isGone } from "./process-id.js";
import { readLeadTasks } from "./status-file.js";
import { git, jobPaths, mainSha } from "./repo.js";
import { isOpen, releaseLine } from "./release-state.js";
import { tellLead } from "./restart.js";
import { namedSteps } from "./step-times.js";
import { stepName } from "./time-spent.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./board.js").Board} Board */
/** @typedef {import("./board.js").Job} Job */
/** @typedef {import("./board.js").Staging} Staging */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */
/** A check's, from its file or fresh. @typedef {{steps?: unknown, notRun?: unknown} & Record<string, unknown>} Result */

/** @param {Pick<ProjectConfig, "releaseBranch">} config */
export const isStaging = (config) => config.releaseBranch !== null;

/** @param {Pick<Board, "staging">} board @returns {Staging} */
export const stagingOf = (board) => ({ merges: [], green: null, red: null, wanted: null, asked: 0, running: null, failed: null, ...board.staging });

/** Is the program of this board at work? One nobody can judge (from a sandbox) is. @param {Staging} staging */
export const isChecking = ({ running }) => running !== null && isGone(/** @type {any} */ (running.id)) !== true;

/** Inside the board's lock: changes what the board says about staging. @param {Board} b @param {(s: Staging) => void} fn */
export function change(b, fn) {
  const s = stagingOf(b);
  fn(s);
  b.staging = s;
}

/** @param {Pick<Board, "staging"|"release"|"releaseBlocks">} board @param {ProjectConfig} config @param {boolean} checking does its program run */
export function stagingState(board, config, checking) {
  const { green, red, merges, running, failed } = stagingOf(board);
  return { green, red, merges: merges.length, left: leftSince(stagingOf(board)), every: config.staging.every, checking: checking ? { sha: running?.sha ?? null } : null, due: checkDue(board, config), closed: queueClosed(board, config)?.why ?? null, failed, release: board.release ?? null, releaseBlocks: board.releaseBlocks ?? [] };
}

/** The same for a person. @param {Pick<Board, "staging"|"release"|"releaseBlocks">} board @param {ProjectConfig} config @param {boolean} checking @returns {string[]} */
export function stagingLines(board, config, checking) {
  const s = stagingState(board, config, checking), name = config.mainBranch;
  return [
    `${name}: ${s.green ? `green at ${s.green.sha.slice(0, 7)} (${s.green.check}, ${s.green.at.slice(0, 16)})` : "no green check yet"}, ${s.merges} of ${s.every} merges since then`,
    ...s.left.length ? [`not checked since the last green: ${someOf(s.left.map(({ step, merges }) => `${stepName(step)} (${merges} merge${merges === 1 ? "" : "s"})`), 8)}`] : [],
    ...s.red ? [`${name} is red at ${s.red.sha.slice(0, 7)} (${s.red.check}): ${s.red.steps.map(stepName).join(", ")} – only a repair merges (factory job new --repair)`] : [],
    ...s.closed === "limit" ? ["no job merges before the next green check"] : [],
    ...s.checking ? [`a check runs${s.checking.sha ? ` at ${s.checking.sha.slice(0, 7)}` : ""}`] : s.due ? [`a check is due: ${s.due}`] : [],
    ...s.failed && !s.checking ? [`the last check could not run: ${oneLine(s.failed.why)} – factory staging check starts it again`] : [],
    ...isOpen(s.release) ? [releaseLine(s.release)] : [],
    ...s.releaseBlocks.map((b) => `no release before: ${b.n}. ${oneLine(b.what)}`),
  ];
}

/** What the band shows of it: only what somebody has to know. @param {Pick<Board, "staging"|"release"|"releaseBlocks">} board @param {ProjectConfig} config @param {boolean} checking
 *  @returns {{text: string, tone: "error"|"warning"|"info"}|null} */
export function stagingNote(board, config, checking) {
  const s = stagingState(board, config, checking), name = config.mainBranch;
  if (s.red) return { tone: "error", text: `${name} red: ${someOf(s.red.steps.map(stepName), 3)} – only a repair merges` };
  if (s.failed && !s.checking) return { tone: "error", text: `the check of ${name} could not run: ${oneLine(s.failed.why)}` };
  if (isOpen(s.release)) return { tone: s.release.state === "open" ? "warning" : "info", text: releaseLine(s.release) };
  return s.closed ? { tone: "warning", text: `${s.merges} merges wait for the check of ${name}` } : null;
}

/** What the merges since the last green check left out, by step, the most often left out first. @param {Staging} staging @returns {{step: import("./board.js").Red["steps"][number], merges: number}[]} */
export function leftSince({ merges }) {
  /** @type {Map<string, {step: import("./board.js").Red["steps"][number], merges: number}>} */
  const out = new Map();
  for (const step of merges.flatMap((m) => m.left ?? [])) {
    const key = stepKey(step), seen = out.get(key) ?? { step, merges: 0 };
    seen.merges += 1;
    out.set(key, seen);
  }
  return [...out.values()].sort((a, b) => b.merges - a.merges);
}

/** What is red in a check's result, a step that did not run too. @param {Result} result @returns {import("./board.js").Red["steps"]} */
export const redSteps = ({ steps, notRun }) => [...namedSteps(steps).filter((st) => st.code !== 0), ...namedSteps(notRun)].map(({ component, kind, command }) => ({ component, kind, command }));

/**
 * What a repair leaves red: of two faults on staging it may mend one. Null: it mends none, or something is red that is green on staging.
 * @param {Pick<Board, "staging">} board @param {Pick<Job, "repair">} job @param {Result} last its check, red @returns {import("./board.js").Red["steps"]|null}
 */
export function leftRed(board, job, last) {
  const { red } = stagingOf(board), still = redSteps(last), keys = new Set(still.map(stepKey));
  if (!job.repair || !red || !still.length) return null;
  const known = new Set(red.steps.map(stepKey)), green = new Set(namedSteps(last.steps).filter((st) => st.code === 0 && !isCut(st)).map(stepKey));
  return still.every((st) => known.has(stepKey(st))) && red.steps.some((st) => green.has(stepKey(st)) && !keys.has(stepKey(st))) ? still : null;
}

/** What a job's check says about a step that is red on staging too. @param {Pick<Board, "staging">} board @param {ProjectConfig} config @param {Pick<Job, "repair">} job @param {Result} result @returns {string[]} */
export function redThereToo(board, config, job, result) {
  const { red } = stagingOf(board);
  if (!isStaging(config) || !red) return [];
  const known = new Set(red.steps.map(stepKey)), there = redSteps(result).filter((st) => known.has(stepKey(st))).map(stepName), branch = config.mainBranch;
  if (!there.length) return [];
  if (!job.repair) return [`  ${branch} is red in ${there.join(", ")} since ${red.sha.slice(0, 7)}: probably not this job`];
  return [leftRed(board, job, result) ? `  this repair mended a step of ${branch} and leaves ${there.join(", ")} red, as ${branch} is: this check is enough, the rest is another repair's`
    : `  ${branch} is red in ${there.join(", ")}: this repair has to mend it`];
}

/** Why a check of everything is due, null: it is not. While it is red only a repair or the human's word starts one: the same commit would be red again.
 *  @param {Pick<Board, "staging">} board @param {ProjectConfig} config @returns {string|null} */
export function checkDue(board, config) {
  if (!isStaging(config)) return null;
  const { wanted, red, merges } = stagingOf(board);
  return wanted ? wanted.why : !red && merges.length >= config.staging.every ? mergesText(merges.length) : null;
}
/** Did merges leave steps out that nobody has asked a check for yet? Such a check waits until nobody works any more (factory watch). @param {Pick<Board, "staging">} board @param {ProjectConfig} config */
export const waitsForQuiet = (board, config) => isStaging(config) && !stagingOf(board).red && checkDue(board, config) === null && leftSince(stagingOf(board)).length > 0;

/** @param {number} n */
const mergesText = (n) => `${n} merge${n === 1 ? "" : "s"} since the last green check`;

/** Why no job may merge now, but for a repair while it is red; null: the queue is open.
 *  @param {Pick<Board, "staging">} board @param {ProjectConfig} config @returns {{why: "red"|"limit", text: string}|null} */
export function queueClosed(board, config) {
  if (!isStaging(config)) return null;
  const { red, merges } = stagingOf(board), branch = config.mainBranch;
  if (red) return { why: "red", text: `${branch} is red since ${red.sha.slice(0, 7)} (${red.check}): only a repair merges` };
  return merges.length >= config.staging.every ? { why: "limit", text: `${mergesText(merges.length)} of ${branch}: the next merge waits for one` } : null;
}

/** @param {Pick<Board, "staging">} board @param {ProjectConfig} config @param {Job} job */
export function mayMerge(board, config, job) {
  const closed = queueClosed(board, config);
  return !closed || (closed.why === "red" && job.repair === true);
}

/** The check a job needs before its merge, for its lead. With staging the check itself finds out how much that is. @param {Pick<ProjectConfig, "releaseBranch">} config @param {Pick<Job, "id">} job */
export const mergeCheckCommand = (config, job) => `factory check ${job.id} ${isStaging(config) ? "--merge" : "--full"}`;

/** @param {Ctx} ctx @param {string} repo @param {string} main @param {string} tip @param {...string} more @returns {Promise<string[]>} */
const diffFiles = async (ctx, repo, main, tip, ...more) =>
  (await git(ctx, ["-c", "core.quotePath=false", "diff", "--no-renames", ...more, "--name-only", "-z", `${main}...${tip}`], repo)).split("\0").filter(Boolean);
/** The files of a job's diff, as factory merge sees it. @param {Ctx} ctx @param {string} repo @param {string} main @param {string} tip */
export const filesOf = (ctx, repo, main, tip) => diffFiles(ctx, repo, main, tip);

/**
 * What the job's commit needs before it comes to staging; null without staging: then a green check of everything is enough.
 * @param {Ctx} ctx @param {string} repo @param {{config: ProjectConfig, board: Board, job: Job, jobDir: string, main: string, tip: string, changed: string[]}} merge @returns {Promise<import("./needs.js").Judged|null>}
 */
export const mergeNeeds = async (ctx, repo, { config, main, tip, changed, ...about }) => !isStaging(config) ? null
  : judge(ctx, { repo, ...about, own: await mainConfigAt(ctx, repo, tip) ?? config, rules: config, files: changed, gone: new Set(await diffFiles(ctx, repo, main, tip, "--diff-filter=D")) });

/** The names of the steps a check still lacks, null: none. What the result says of itself counts for nothing: any agent can write there.
 *  @param {import("./needs.js").Judged|null} judged @param {Result} last @param {{exact: boolean, left?: import("./board.js").Red["steps"]|null}} opts `left`: what a repair may leave red (leftRed) */
export function missingSteps(judged, last, { exact, left }) {
  const may = new Set((left ?? []).map(stepKey)), missing = judged ? lacking(judged.needs, last, { exact }).filter((st) => !may.has(stepKey(st))) : [];
  return missing.length ? [...new Set(missing.map(stepName))].join(", ") : null;
}

/** What a merge, a triage or a done capability writes: no check reads it. @param {string} file */
const isNote = (file) => ["factory/backlog.md", LATER, "factory/lessons.md", "factory/decisions.md", ACCEPTANCE].includes(file) || /^factory\/(history|capabilities)\//.test(file);

/** Have two commits the same code: a check of one says everything about the other. @param {Ctx} ctx @param {string} repo @param {string} a @param {string} b */
export async function sameCode(ctx, repo, a, b) {
  if (a === b) return true;
  const r = await ctx.run("git", ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", a, b, "--"], { cwd: repo });
  return r.code === 0 && r.stdout.split("\0").filter(Boolean).every(isNote);
}

/** @param {Ctx} ctx @param {string} repo @param {string} older @param {string} newer */
export const isIn = async (ctx, repo, older, newer) => older === newer || (await ctx.run("git", ["merge-base", "--is-ancestor", older, newer], { cwd: repo })).code === 0;

/**
 * Asks for a check of staging as it is now. Not when it is red (the same commit would be red again) or green already, unless `force`: the human's word.
 * @param {Ctx} ctx @param {string} repo @param {string} why @param {{force?: boolean}} [opts] @returns {Promise<boolean>} is it asked for
 */
export async function wantCheck(ctx, repo, why, { force = false } = {}) {
  const config = await loadConfig(repo);
  if (!isStaging(config)) return false;
  const { red, green } = stagingOf(await readBoard(repo));
  if (!force && (red || (green && await sameCode(ctx, repo, green.sha, await mainSha(ctx, repo, config.mainBranch))))) return false;
  await updateBoard(repo, (b) => change(b, (s) => {
    s.asked += 1;
    s.wanted = { why, n: s.asked };
  }));
  return true;
}

/** Inside the board's lock, with the job's `merged`. @param {Board} b @param {string} job @param {string} sha @param {Pick<import("./board.js").StagingMerge, "level"|"left">} [about] what its check was */
export const addMerge = (b, job, sha, about = {}) => change(b, (s) => {
  if (!s.merges.some((m) => m.job === job)) s.merges.push({ job, sha, ...about });
  s.failed = null;
});

/**
 * A check of everything was green at `sha`. A later commit that is green already stays; merges the commit does not hold still count.
 * @param {Ctx} ctx @param {string} repo @param {{sha: string, check: string, n?: number}} about `n`: the wish (Staging.wanted) this check answers @returns {Promise<void>}
 */
export async function noteGreen(ctx, repo, { sha, check, n }) {
  const before = stagingOf(await readBoard(repo)), tip = await mainSha(ctx, repo, (await loadConfig(repo)).mainBranch), isThere = await isIn(ctx, repo, sha, tip);
  // What the human took out of the branch (git reset) is gone: no later commit will ever hold it, so it would stay for good.
  const isOver = async (/** @type {string} */ old) => (isThere && await isIn(ctx, repo, old, sha)) || !await isIn(ctx, repo, old, tip);
  const held = new Set();
  for (const m of before.merges) if (await isOver(m.sha)) held.add(m.sha);
  const isNewer = isThere && (!before.green || await isOver(before.green.sha)), heals = isThere && before.red !== null && await isOver(before.red.sha);
  const at = ctx.now().toISOString();
  await updateBoard(repo, (b) => change(b, (s) => {
    s.merges = s.merges.filter((m) => !held.has(m.sha));
    if (isNewer) s.green = { sha, at, check };
    if (heals && s.red?.sha === before.red?.sha) s.red = null;
    if (s.wanted && s.wanted.n === n) s.wanted = null;
  }));
  if (heals && before.red) await tellWaiting(ctx, repo, before.red);
}

/** The jobs whose last check is red only where staging was: nobody mended that there, and their leads wait. Those in the merge queue hear it with their turn.
 *  @param {Ctx} ctx @param {string} repo @param {import("./board.js").Red} red */
async function tellWaiting(ctx, repo, red) {
  const config = await loadConfig(repo), known = new Set([...red.steps, ...red.was ?? []].map(stepKey)), text = `${config.mainBranch} is green again`;
  for (const job of (await readBoard(repo)).jobs.filter((j) => !["queued", "merged", "split", "merge-queue", "merging"].includes(j.stage) && !j.repair)) {
    const { dir } = jobPaths(repo, "", job.id);
    const waits = async (/** @type {string} */ prefix) => {
      const n = (await numbers(dir, prefix)).at(-1), last = n === undefined ? null : await readResult(join(dir, `${prefix}${n}.json`)).catch(() => null);
      const still = last && last.ok !== true ? redSteps(last) : [];
      return still.length > 0 && still.every((st) => known.has(stepKey(st)));
    };
    // A task's check says the same of its red steps, and the job may have none of its own yet.
    const tasks = Object.entries(await readLeadTasks(dir).catch(() => ({}))).filter(([, state]) => state !== "merged").map(([id]) => id), red = [];
    for (const id of tasks) if (await waits(`check-${id}-`)) red.push(id);
    if (!red.length && !await waits("check-")) continue;
    const warning = await tellLead(ctx, repo, job.id, `${text}: factory job rebase ${job.id}, then its check again${red.length ? ` (${red.join(", ")}: git merge ${job.branch} there first)` : ""}`);
    if (warning) ctx.err(warning);
  }
}

/** All that was red since the last green check: who waits for one of them still has to hear of the green one. @param {import("./board.js").Red} red */
const wasRed = ({ steps, was = [] }) => [...new Map([...was, ...steps].map((st) => [stepKey(st), st])).values()];

/**
 * A check of everything was red at `sha`. Jobs that have the merge's turn give it back, but for a repair: it must not wait behind them.
 * @param {Ctx} ctx @param {string} repo @param {import("./board.js").Red & {n?: number}} about
 * @returns {Promise<{red: boolean, warnings: string[]}>} `red`: false: a later commit is green already
 */
export async function noteRed(ctx, repo, { n, ...red }) {
  const { green } = stagingOf(await readBoard(repo)), tip = await mainSha(ctx, repo, (await loadConfig(repo)).mainBranch);
  // The human may have taken the commit out of the branch meanwhile.
  const isOver = !await isIn(ctx, repo, red.sha, tip) || (green !== null && await isIn(ctx, repo, green.sha, tip) && await isIn(ctx, repo, red.sha, green.sha));
  /** @type {string[]} */
  let back = [];
  await updateBoard(repo, (b) => {
    back = [];
    change(b, (s) => {
      if (!isOver) s.red = s.red ? { ...red, at: s.red.at, was: wasRed(s.red) } : red;
      if (s.wanted && s.wanted.n === n) s.wanted = null;
    });
    if (!isOver) for (const j of b.jobs) if (j.stage === "merging" && !j.repair) {
      j.stage = "merge-queue";
      if (!b.mergeQueue.includes(j.id)) b.mergeQueue.unshift(j.id);
      back.push(j.id);
    }
  });
  /** @type {string[]} */
  const warnings = [];
  for (const id of back) {
    const w = await tellLead(ctx, repo, id, `the staging branch is red, only a repair merges now: wait, "rebase" comes again when ${id} has its turn`);
    if (w) warnings.push(w);
  }
  return { red: !isOver, warnings };
}

/** What a repair has left of it. @param {string} repo @param {import("./board.js").Red} red @param {string} sha the merge @param {import("./board.js").Red["steps"]} steps */
export const keepRed = (repo, red, sha, steps) => updateBoard(repo, (b) => change(b, (s) => { if (s.red?.sha === red.sha) s.red = { ...s.red, sha, steps, was: wasRed(s.red) }; }));

/** The merges since the last green check whose files touch something: first those whose check had left out one of the red steps, each time the newest last.
 *  @param {Ctx} ctx @param {string} repo @param {Staging} staging @param {string} sha @param {(files: string[]) => boolean} touches @param {import("./board.js").Red["steps"]} [red]
 *  @returns {Promise<{job: string, left: string[]}[]>} `left`: the red steps its check left out */
export async function suspects(ctx, repo, staging, sha, touches, red = []) {
  /** @type {{job: string, left: string[]}[]} */
  const out = [];
  for (const m of staging.merges) {
    if (!await isIn(ctx, repo, m.sha, sha)) continue;
    const files = (await git(ctx, ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", `${m.sha}^1`, m.sha], repo).catch(() => "")).split("\0").filter(Boolean);
    if (!touches(files)) continue;
    const left = new Set((m.left ?? []).map(stepKey));
    out.push({ job: m.job, left: red.filter((st) => left.has(stepKey(st))).map(stepName) });
  }
  return [...out.filter((s) => s.left.length), ...out.filter((s) => !s.left.length)];
}
