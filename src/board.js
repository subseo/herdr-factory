// factory/board.json (the manager's state). The agents' status files are in src/status-file.js.
// It is the only place that knows the jobs: a broken one is never taken for an empty one. The copy of the last write stands in for it.
import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { FactoryError } from "./errors.js";
import { isObject, isRegularFile, writeJsonAtomic, writeTextAtomic } from "./files.js";
import { withLock } from "./lock.js";

/**
 * @typedef {object} Job
 * @property {string} id
 * @property {string} feature
 * @property {string} branch
 * @property {string} stage
 * @property {string|null} [capability] the capability document id (cap-...) this feature belongs to
 * @property {string|null} waitingFor
 * @property {string|null} lead       the lead's hc name
 * @property {string|null} space
 * @property {"S"|"M"|"L"|"XL"} [size] set by factory status set (only the lead, only grows) or by factory go when absent
 * @property {string} [type] what kind of job it is (JOB_TYPES in src/job-label.js): set by factory job new for a bug or a review job,
 *   else by the lead's factory status set type=…; missing: nobody has said it yet
 * @property {"fix"|"only"} [diagnose] a bug job (factory job new --diagnose | --diagnose-only): the cause is proven before anything
 *   is planned (src/diagnosis.js); "only": the human asked only for the analysis, so it always stops after it
 * @property {string} [fixPick] the human's answer in the diagnosis check: the number of a way in JOB/diagnosis.md, or "none" (the job
 *   ends without code); set only by factory approve there, removed by factory hold <id> diagnosis check
 * @property {string} [fixSeen] the ways the human saw when that check began (waysSeen): the pick counts only for these
 * @property {string|null} [preset] the preset name, fixed at the first start; missing or null: not fixed yet / Claude Code low
 * @property {true} [codexOff] the human switched Codex off for this job (factory codex-off, manager only): the
 *   preset's codex block does not count (jobPreset), Claude reviews and developers write the AC tests
 * @property {string} [gatePassed] the job branch's HEAD when factory gate last passed (removed when it refuses):
 *   factory agent start approver needs it, decision.md proves nothing
 * @property {true} [testWriter] the job's acceptance tests come from the test-writer: set at the first start when
 *   the preset's codex block names one, so gate and merge know it without the preset
 * @property {string[]} [inJobWorktree] the tasks factory task start began in the job worktree, because the job was size S:
 *   they stay there and have no task branch, also when the job grows (worksInJob, src/job-meta.js)
 * @property {string[]} [taskMerges] in a job with inJobWorktree: the merge commits of factory task merge, so the files they brought are
 *   not taken for those of the task in the job worktree
 * @property {Record<string, {base?: string, merged?: string}>} [testTasks] the plan's test tasks (by: test-writer),
 *   set by factory go; base: the commit its worktree started from (factory task start), merged: the job
 *   branch after its last factory task merge
 * @property {Record<string, string|null>} [testFiles] the test-writer's files: path → git blob after its last
 *   factory task merge, null when it deleted the file. Any other version is refused by task merge, gate and merge
 * @property {boolean} [specCheck] the human checks the spec before the plan, also at size M
 *   (factory job new --spec-check); missing (jobs from older kits): false
 * @property {boolean} [specApproved] set by approve|rework in the spec check, removed by hold spec check:
 *   factory go refuses a spec-check or L job at stage spec without it
 * @property {true} [specReview] the factory-spec-reviewer must pass JOB/spec.md before the job builds
 *   (src/spec-review.js, factory go); set only by the CLI; missing: no spec review
 * @property {string} [night] the night run this job belongs to (Night.run): its answers bind the job
 * @property {{why: string, at: string, stage: string, waitingFor: string|null}} [parked] factory night park: the job waits
 *   for the human with this question. In a check only this is added; a job parked while it worked has
 *   waitingFor "parked" and goes back to `stage`. Removed by every answer; factory hold keeps it
 * @property {boolean} [design] a design job: the human picks an artboard before the plan
 *   (factory job new --design, factory hold <id> design check); missing: false
 * @property {string} [brief] the brief's slug (factory/briefs/<slug>.md), from the backlog line's brief: tag
 * @property {string} [designPick] the human's pick in the design check: an artboard letter or
 *   "none"; set only by factory approve|rework --design (inside the board lock, after chosen.*
 *   are written), removed by factory hold <id> design check; missing: no pick
 * @property {string[]|null} [review] the review targets (factory job new --review), checked and
 *   normalized; missing (older jobs) or null: not a review job
 * @property {string[]} [approvedFix] the ids ("F1") of the fix findings the human approved at the
 *   findings check, id order; set by factory approve there, changed only by factory rework <id>
 *   <note> F<n>=…, removed by a rework at the findings check (audit again); missing: not approved yet
 * @property {string[]} [approvedCheckChanges] the check-change keys the human approved
 *   (src/check-changes.js: "components.core.test", "gitattributes:<path>"); set by factory approve
 *   in the spec check (the keys of specCheckChanges; a rework there sets none) and after an
 *   escalate hold (the keys of escalatedCheckChanges the branch still weakens); removed by hold spec
 *   check. factory gate escalates any other key, factory merge refuses it
 * @property {string[]} [escalatedCheckChanges] the weakened check keys factory hold <id> escalate
 *   showed the human (computed at the branch then); approve after that hold approves only these;
 *   every approve (queue or spec check), every rework and a hold for another reason remove it
 * @property {string[]} [specCheckChanges] the keys of JOB/spec.md's ## Check changes that factory
 *   hold <id> spec check showed the human ([] when none or unreadable); approve in that spec check
 *   stores them as approvedCheckChanges, approve, rework and a hold for another reason remove it
 * @property {Record<string, string[]>} [reviewerPicks] the lanes factory reviewers <job> <n>
 *   picked per review round (key: the round number as text, "1"; value: lanes in REVIEWER_KEYS
 *   order, [] when none); set only by factory reviewers inside the board lock, a rerun replaces
 *   that round's entry; missing: none recorded. Read through roundPicks by factory gate (the
 *   last round's picks, checked against the diff at HEAD) and by factory reviewers <job> <n>
 *   for n >= 2 (round "1", carried over); never from integration.md or the review files. Key "audit": a
 *   review job's audit picks, only for factory agent start
 * @property {Record<string, {lanes: string[], fix: string[], design: boolean}>} [reviewerNotes] what a
 *   reviewer's message names beside its round, per key of reviewerPicks and written with it: extra lanes,
 *   fix findings ("F1"), whether ui compares with the picked artboard. Read by factory agent start
 * @property {Record<string, string>} [reviewerHeads] the job worktree's HEAD when factory reviewers
 *   <job> <n> first ran (key: the round as text); set only by factory reviewers, next to
 *   reviewerPicks; a rerun of the round keeps it.
 *   Round n >= 2 reruns only the lanes the commits since round n-1's head touch (plus CHANGES and
 *   code); factory gate reasons per lane when any is set (src/review-rounds.js)
 * @property {true} [fill] started to use a free slot of the night run `night`, not one of its lines: the run neither waits
 *   for it nor ends with it, and its own jobs go first (overlap, merge queue). Removed when a later run takes the job over
 * @property {string} [built] the HEAD of the last review round that started with a green check there; set only by
 *   factory reviewers, removed when its spec goes back or it starts on another job. A job that waits for this one may start on it (src/based-on.js)
 * @property {{job: string, sha: string}} [basedOn] the job branch holds this commit of another job that was not merged
 *   yet: no review, gate, approve or merge until it is. Set by factory go, removed by factory merge of that job or factory job rebase
 * @property {string} [herdrRun] the run of herdr (HerdrRun.id) the job was last started in, by factory job start, approve or rework. Another
 *   one now: the job is paused (src/restart.js). Missing: started by an older factory, or the run was not known
 * @property {true} [stateCheck] approve or rework ended the pause, and the lead has not got the restart line yet: its next message begins with it
 * @property {string} [mergedAt] ISO time of factory merge; missing in jobs merged before 0.40.0
 * @property {import("./mode.js").Mode} [mode] how the human worked when it started (src/mode.js): a looser mode later changes nothing about it. Missing: started by an older factory
 * @property {true} [fullCheck] the human wants everything checked before its merge: set only by factory job full (manager only)
 * @property {true} [lookDue] it changed what somebody sees and the human has not looked at it (src/look.js): set by factory gate and factory hold. Still there after the merge: the release names it
 * @property {string} [lookAt] the commit the job had when factory hold sent the human to look at it: what came after it they have not seen
 * @property {string} [lookedAt] the commit the human saw in the manual check and approved: set only by factory approve, removed by rework
 * @property {true} [repair] it repairs the staging branch: it merges while that is red, with a check of everything. Set by factory job new --repair (manager only)
 * @property {string[]} [heldMessages] what other commands wanted to tell the lead while the job was paused; factory job start sends them
 */
/**
 * @typedef {object} Question a question to the human (factory ask), answered by factory answer
 * @property {string} id "q<n>", counted up per repo (Board.nextQuestion)
 * @property {string|null} job the job it is about; null: the manager's own question
 * @property {string} from the asking terminal's herdr name, "human" when unknown
 * @property {string} text
 * @property {string[]} options
 * @property {string[]} links
 * @property {string} asked ISO time
 * @property {string|null} answer
 * @property {string|null} answeredAt
 * @property {boolean|null} delivered whether the answer reached the asker; null: not answered or nothing to send
 * @property {"manager"} [answeredBy] the manager answered it in a night run; missing: the human did
 */
/**
 * @typedef {object} Night a night run (factory night start); kept after its end for the report, replaced by the next one
 * @property {string} run the start's date, its folder is factory/night/<run>/
 * @property {string|null} cap the capability; null: the lines of `titles`
 * @property {string[]} titles the backlog lines fixed at the start
 * @property {boolean} decide the manager takes the recommended way where it would park (--decide)
 * @property {true} [only] free slots stay free (--only): no fill jobs
 * @property {string[]} jobs the ids in scope: active or queued at the start, plus each one the run creates, fill jobs too
 * @property {string} started ISO time
 * @property {string|null} until ISO time
 * @property {string|null} ended ISO time
 * @property {string|null} why it ended
 * @property {Board["auto"]} autoBefore the autopilot before the run
 * @property {string[]} linesBefore the backlog's titles at the start: the report names what is new
 * @property {{points: string[], words: string}|null} accepted what night check found and the human accepted (--anyway)
 * @property {{at: string, job: string, check: string, choice: string, why: string}[]} decisions decided for the human
 * @property {boolean} reported factory night report ran after the end
 */
/**
 * A release on its way (src/release.js): `check` its check runs, `checked` green and not on GitHub yet, `open` its pull request waits for the human's merge, `merged` what follows
 * the merge is under way; the rest are ends: `done`, `red`, `stopped`.
 * @typedef {object} Release
 * @property {string} version
 * @property {number} try the branch is release/<version>, from the second try on with -<try>
 * @property {string} sha the commit of staging it brings out
 * @property {string} base the release branch's commit on GitHub when it began
 * @property {"check"|"checked"|"open"|"merged"|"done"|"red"|"stopped"} state
 * @property {string} at when it began; tells two releases of one version apart
 * @property {string} github owner/repo: the one the human named it for
 * @property {string} [check] its result in factory/release/<version>/
 * @property {{name: string, code: number, seconds?: number}[]} [steps] what the green check ran: for the pull request, a file there can be changed
 * @property {"vm"|null} [place] where it ran
 * @property {{number: number, url: string}} [pr]
 * @property {string} [commit] the merge on GitHub
 * @property {string} [why] of an end, or why it could not go on
 * @property {unknown} [running] the program at work (ownId)
 */
/**
 * The staging branch (src/staging.js). Only what a check of everything found at a commit is in green and red.
 * @typedef {{sha: string, at: string, check: string}} Green `check`: where its result is, for texts
 * @typedef {{sha: string, at: string, check: string, steps: {component: string|null, kind: string, command: string}[], was?: {component: string|null, kind: string, command: string}[]}} Red
 */
/** `level`, `left`: how much its check ran, and the test steps of its components that it did not run whole. Missing: an older factory. @typedef {{job: string, sha: string, level?: import("./level.js").Level, left?: Red["steps"]}} StagingMerge */
/**
 * @typedef {object} Staging
 * @property {StagingMerge[]} merges since the last green check
 * @property {Green|null} green
 * @property {Red|null} red
 * @property {{why: string, n: number}|null} wanted a check somebody asked for, beside the one after so many merges
 * @property {number} asked counts the wishes: a check answers only the one that was there when it began
 * @property {{id: unknown, sha: string|null, since: string}|null} running the program that checks (ownId)
 * @property {{why: string, at: string}|null} failed the last check could not run: nothing starts the next by itself before another merge
 */
/**
 * @typedef {object} Board
 * @property {Staging} [staging] missing: nothing was merged since staging is on, or it is off. Read through stagingOf
 * @property {"claude"|"codex"} [managerHarness] what the manager runs on (factory manager claim --harness);
 *   a codex manager has no band, so factory ask sends it a lead's question
 * @property {string|null} managerAddress the manager's herdr terminal; set by factory manager claim,
 *   under the board lock
 * @property {string} [preset] the preset for new jobs of this project (factory settings --preset <name> --project,
 *   manager only); missing: the machine's active one
 * @property {string[]} queue
 * @property {string[]} mergeQueue
 * @property {Job[]} jobs
 * @property {{on: boolean, left: number|null, mode?: import("./mode.js").AutoMode}} auto   the autopilot; left = jobs it may still start (null: no limit); mode: also while it is off, the last one
 * @property {Question[]} questions
 * @property {{component: string, setup: string, job: string, reason: "new"|"changed"}[]} pendingSetups
 * @property {number} nextQuestion the number of the next q<n>
 * @property {{branch: string, main: string}} [stagingSetup] factory staging on has begun and is not done: the branch it came from and its commit then
 * @property {Release} [release] the last one, also when it has ended
 * @property {{n: number, what: string, at: string}[]} [releaseBlocks] what the human wants mended before the next release
 * @property {Night} [night]
 * @property {{pane: string, tab: string}} [panel] the herdr panel factory panel opened last, so a
 *   second /factory does not open another one
 */

const boardPath = (/** @type {string} */ repo) => join(repo, "factory/board.json");

/** In factory/log, which git ignores in every project. */
const COPY = "factory/log/board.last.json";
/** A linked log folder would put the copy outside REPO, or take a planted one from there. @param {string} repo */
const logIsLinked = (repo) => lstat(join(repo, "factory/log")).then((s) => s.isSymbolicLink(), () => false);
/** What this process had to repair, for main() to say. @type {Set<string>} */
const notes = new Set();
/** What readBoard repaired since the last call: each once. @returns {string[]} */
export function takeBoardNotes() {
  const all = [...notes];
  notes.clear();
  return all;
}

/** The board a text holds; null when it holds none. @param {string} text @returns {Partial<Board>|null} */
function parseBoard(text) {
  try {
    const b = JSON.parse(text);
    return isObject(b) && (b.jobs === undefined || Array.isArray(b.jobs)) ? b : null;
  } catch { return null; }
}

/** What the file holds, and its text when that is broken. @param {string} repo @returns {Promise<{board: Partial<Board>, broken: string|null}>} */
async function loadBoard(repo) {
  /** @type {string} */
  let text;
  try { text = await readFile(boardPath(repo), "utf8"); }
  catch (e) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (e);
    // Only a missing file is an empty board: a repo before its first job.
    if (code === "ENOENT") return { board: {}, broken: null };
    throw new FactoryError(`factory/board.json cannot be read (${code}): show this to the human`, 3);
  }
  const board = parseBoard(text);
  if (board) return { board, broken: null };
  const copy = join(repo, COPY);
  const last = !(await logIsLinked(repo)) && await isRegularFile(copy) ? parseBoard(await readFile(copy, "utf8")) : null;
  if (!last) throw new FactoryError(`factory/board.json is broken and there is no good copy of it (${COPY}): nothing was changed, show this to the human`, 3);
  notes.add(`factory/board.json was broken: went on with the copy of its last write (${COPY})`);
  return { board: last, broken: text };
}

// Boards from older versions also hold maxParallel, repo and per job round, plan, tasks, reviews and
// leadAddress: never read, kept as unknown fields (the slot limit is project.json's maxParallel).
/** @param {Partial<Board>} b @returns {Board} */
const withDefaults = (b) => ({ managerAddress: null, queue: [], mergeQueue: [], jobs: [],
  auto: { on: false, left: null }, questions: [], pendingSetups: [], nextQuestion: 1, ...b });

/** @param {string} repo @returns {Promise<Board>} */
export const readBoard = async (repo) => withDefaults((await loadBoard(repo)).board);

/** Read, change and write the board under factory/board.json.lock, so two factory commands never
 * write it over each other; when fn throws, nothing is written. A broken text is kept beside the copy. */
/** @param {string} repo @param {(b: Board) => void} fn @returns {Promise<Board>} */
export const updateBoard = (repo, fn) => withLock(`${boardPath(repo)}.lock`, async () => {
  const { board, broken } = await loadBoard(repo);
  const b = withDefaults(board);
  fn(b);
  if (broken !== null) await writeTextAtomic(join(repo, `factory/log/board.broken-${new Date().toISOString().replace(/[:.]/g, "-")}.json`), broken);
  await writeJsonAtomic(boardPath(repo), b);
  // The board stands: a copy that cannot be written (a full disk) must not fail the command. The old one goes: it would bring an older board back.
  if (!(await logIsLinked(repo))) await writeJsonAtomic(join(repo, COPY), b).catch((e) => rm(join(repo, COPY), { force: true })
    .catch(() => { notes.add(`${COPY} could not be written (${e.message}) and is older than the board now: make factory/log writable`); }));
  return b;
}, `factory/board.json is locked by another factory command (${boardPath(repo)}.lock)`);

/** @param {{jobs: Job[]}} board @param {string} id @returns {Job} */
export function findJob(board, id) {
  const job = board.jobs.find((j) => j.id === id);
  if (!job) throw new FactoryError(`no job ${id} in factory/board.json`, 2);
  return job;
}

/** The board's picks for `round` (reviewerPicks[String(round)]), or null when there are none or
 *  they are not a list of strings. @param {Job} job @param {number} round @returns {string[]|null} */
export function roundPicks(job, round) {
  const picks = job.reviewerPicks?.[String(round)];
  return Array.isArray(picks) && picks.every((k) => typeof k === "string") ? picks : null;
}

/** Stands in for the job in the check of a commit of staging or of a release (src/commit-check.js); it is never on the board. @param {string} id @param {string} branch @returns {Job} */
export const standIn = (id, branch) => ({ id, feature: id, branch, stage: "check", waitingFor: null, lead: null, space: null });
/** A job's id begins with its number. @param {string} id */
export const isStandIn = (id) => id === "staging" || id.startsWith("release-");
