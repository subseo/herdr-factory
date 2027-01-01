// factory merge: one approved job into the main branch, with its history and follow-ups. Then
// (unless --keep) its terminals and worktrees go, jobs that waited for it get go, the next merge starts.
// It merges no check change the human has not approved (approvedCheckChanges on the board), whatever
// the gate or the agents did: the same keys as factory gate, computed at the tip it merges.
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { register } from "../cli.js";
import { capLines, lockBacklog, parseBacklog } from "../backlog.js";
import { builtText, settleCaps } from "../cap-done.js";
import { newDecisions } from "../decisions.js";
import { capPath, capProgress, parseCap, setStatus } from "../capabilities.js";
import { FINISH_MERGE, assertBaseMerged, mergeOpen } from "../based-on.js";
import { findJob, readBoard, updateBoard } from "../board.js";
import { checkChanges, neverText, unapproved } from "../check-changes.js";
import { lastFullCheck, lastMergeCheck } from "../check-partial.js";
import { runnerAfterJob } from "../runner.js";
import { loadConfig } from "../config.js";
import { NOT_A_FOLDER, designDir, irregularDesignDir } from "../design.js";
import { keepChosen } from "../design-chosen.js";
import { FactoryError } from "../errors.js";
import { NOT_A_PLAIN_FILE, cut, exists, isObject, oneLine, readCommittedText, readPlainBytes, readPlainText, readText, writeTextAtomic } from "../files.js";
import { DIAGNOSIS_CHECK, NO_FIX } from "../diagnosis.js";
import { conflictFiles, currentBranch, git, headSha, irregularJobDir, jobFolderIds, jobPaths, mainSha, repoRoot, worktreeBase } from "../repo.js";
import { jobNames } from "../names.js";
import { advanceMergeQueue } from "../merge-queue.js";
import { mergeNeeds, missingSteps } from "../needs.js";
import { assertNotPaused, pausedJobs, tellLead } from "../restart.js";
import { addMerge, checkDue, diffFiles, isStaging, keepRed, leftRed, mayMerge, mergeCheckCommand, noteGreen, queueClosed, sameCode, stagingOf, wantCheck } from "../staging.js";
import { startStagingCheck } from "../staging-check.js";
import { stepName } from "../time-spent.js";
import { cleanupJob, cleanupLines } from "./cleanup.js";
import { cleanedLine, sweepBeside } from "../old-data.js";
import { releaseBased, releaseWaiters } from "./go.js";
import { componentsFor } from "../affected.js";
import { matchesAny } from "../glob.js";
import { LATER, parseLater, sortFollowUps, trackedFiles, writeLater } from "../later.js";
import { failureText, runSetups, settlePendingSetups } from "../prepare.js";
import { ACCEPTANCE, nextAcceptance, testFileProblems } from "../test-tasks.js";
import { levelLine } from "../level.js";
import { leftOut } from "../needs.js";
import { keepMaps } from "../test-map.js";
import { keepCounts } from "../ui-count.js";
import { mergeMainInto } from "./job.js";

const HISTORY = ["diagnosis.md", "spec.md", "spec-review.md", "plan.md", "findings.md", "decision.md", "follow-ups.md", "built.md", "lessons.md"];
const LESSONS_KEPT = 40;

/** The "- item" lines of a JOB file, without "None.". @param {string|null} text */
const items = (text) => (text ?? "").split(/\r?\n/).map((l) => /^\s*-\s+(.*)$/.exec(l)?.[1]?.trim())
  .filter((x) => !!x && x !== "None.").map(String);

/** Lines go below "## Triage" as [?] lines: the manager decides which become jobs. @param {string|null} backlog @param {string[]} lines */
export function addToTriage(backlog, lines) {
  let text = (backlog ?? "# Backlog\n").replace(/\n*$/, "\n");
  // A line already there is not added again (a merge run twice).
  const have = new Set(text.split("\n"));
  const fresh = lines.map((l) => `- [?] ${l}`).filter((l) => !have.has(l));
  if (!fresh.length) return backlog ?? text;
  if (!/^## Triage$/m.test(text)) text += "\n## Triage\n\n";
  return text + fresh.map((l) => `${l}\n`).join("");
}

/** Appends lessons, keeping the newest LESSONS_KEPT "- " lines. @param {string|null} old @param {string[]} lessons @param {string} id */
export function addLessons(old, lessons, id) {
  const lines = (old ?? "# Lessons\n\nWhat earlier jobs learned. Read it before you plan or build.\n").replace(/\n*$/, "\n").split("\n");
  const kept = lines.filter((l) => l.startsWith("- "));
  const all = [...kept, ...lessons.map((l) => `- ${l.endsWith(`(${id})`) ? l : `${l} (${id})`}`).filter((l) => !kept.includes(l))];
  const head = lines.filter((l) => !l.startsWith("- ")).join("\n").replace(/\n*$/, "\n\n");
  return `${head}${all.slice(-LESSONS_KEPT).join("\n")}\n`;
}

/**
 * "factory" or "factory/history" when it is not a real folder in REPO (lstat; factory/history may be missing),
 * else null: merge removes and writes in factory/history, and a symlink (even to a folder) on the way would
 * send that outside REPO. @param {string} repo @returns {Promise<string|null>}
 */
async function irregularHistory(repo) {
  if (!(await lstat(join(repo, "factory")).then((st) => st.isDirectory(), () => false))) return "factory";
  const ok = await lstat(join(repo, "factory/history"))
    .then((st) => st.isDirectory(), (/** @type {NodeJS.ErrnoException} */ e) => e.code === "ENOENT");
  return ok ? null : "factory/history";
}

/** The folders merge writes in: git merge must never put a link or file in their place. */
const TREES = ["factory", "factory/history", "factory/capabilities"];

/**
 * The first of TREES that rev holds as something other than a folder (a symlink, a file), else null. Checked
 * before git merge, which would replace REPO's folder with it (and drop the ignored files in it).
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} rev @returns {Promise<string|null>}
 */
async function irregularTreeOn(ctx, repo, rev) {
  for (const path of TREES) {
    // cat-file -t names the entry's own type (ls-tree would list a folder's content); missing is fine.
    const r = await ctx.run("git", ["cat-file", "-t", `${rev}:${path}`], { cwd: repo });
    if (r.code === 0 && r.stdout.trim() !== "tree") return path;
  }
  return null;
}

/**
 * A regular file as git holds it: in commit `rev`, or in the index (stage 0) when rev is null. Null when git
 * has none, or a link or a conflict there.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} path relative to repo
 * @param {string|null} rev @returns {Promise<{text: string, mode: string}|null>}
 */
async function gitFile(ctx, repo, path, rev) {
  const r = rev ? await ctx.run("git", ["ls-tree", "-z", rev, "--", path], { cwd: repo })
    : await ctx.run("git", ["ls-files", "-s", "-z", "--", path], { cwd: repo });
  const m = (rev ? /^(100644|100755) blob ([0-9a-f]+)\t/ : /^(100644|100755) ([0-9a-f]+) 0\t/).exec(r.stdout);
  if (r.code !== 0 || !m) return null;
  const blob = await ctx.run("git", ["cat-file", "blob", m[2]], { cwd: repo });
  return blob.code === 0 ? { text: blob.stdout, mode: m[1] } : null;
}

/** factory/jobs and factory/board.json: REPO's own, also when a REPO's .gitignore lacks them. @param {string} path */
const factoryLocal = (path) => path === "factory/jobs" || path.startsWith("factory/jobs/") || path === "factory/board.json";

/**
 * The paths git check-ignore --no-index reports as ignored (all of them, not the first). `extra` are git's
 * leading options (--work-tree).
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string[]} extra @param {string[]} paths
 * @returns {Promise<string[]>}
 */
async function ignoredBy(ctx, repo, extra, paths) {
  if (!paths.length) return [];
  const r = await ctx.run("git", [...extra, "check-ignore", "--no-index", "-z", "--stdin"], { cwd: repo, input: `${paths.join("\0")}\0` });
  if (r.code !== 0 && r.code !== 1) throw new FactoryError(`git check-ignore failed in ${repo}:\n${r.stderr.trim()}`, 3);
  return r.code === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

/**
 * Of paths, those the tip's own .gitignore files (and REPO's info/exclude and core.excludesFile) ignore. REPO's
 * working tree is not asked: its .gitignore is main's, and a branch may un-ignore a file main ignores. The
 * tip's .gitignore blobs go into a scratch folder at their paths, git reads them from there.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} tip @param {string[]} paths
 * @returns {Promise<Set<string>>}
 */
async function tipIgnored(ctx, repo, tip, paths) {
  const listing = (await git(ctx, ["ls-tree", "-r", "-z", "--format=%(objectmode) %(objectname) %(path)", tip], repo)).split("\0");
  const dir = await mkdtemp(join(tmpdir(), "factory-ignore-"));
  try {
    for (const entry of listing) {
      const m = /^(\d+) (\w+) (.*)$/s.exec(entry);
      if (!m || !(m[3] === ".gitignore" || m[3].endsWith("/.gitignore"))) continue;
      // Only regular blobs: a link or odd entry is no ignore file git would read from the work tree.
      if (m[1] !== "100644" && m[1] !== "100755") continue;
      const dest = join(dir, m[3]);
      if (m[3].split("/").some((c) => c === "" || c === "..") || relative(dir, dest).startsWith(".."))
        throw new FactoryError(`${m[3]} on ${tip} has a path that leaves its folder: the lead removes it from the branch, then reports ready to merge`, 3, { path: m[3] });
      const blob = await ctx.run("git", ["cat-file", "blob", m[2]], { cwd: repo });
      if (blob.code !== 0) throw new FactoryError(`git cat-file failed in ${repo}:\n${blob.stderr.trim()}`, 3);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, blob.stdout);
    }
    return new Set(await ignoredBy(ctx, repo, [`--work-tree=${dir}`], paths));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * True when REPO has something at path (any type) or an ancestor of it is not a real folder (a file there
 * would be replaced by git merge). Any lstat error but ENOENT counts as present.
 * @param {string} repo @param {string} path
 */
async function inRepo(repo, path) {
  const parts = path.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const st = await lstat(join(repo, ...parts.slice(0, i))).catch((e) => (/** @type {NodeJS.ErrnoException} */ (e)).code === "ENOENT" ? null : "error");
    if (st === null) return false;
    if (st === "error" || i === parts.length || !st.isDirectory()) return true;
  }
  return false;
}

/**
 * The first path on rev (the whole tree) that git merge must never put into REPO, with its reason: a symlink
 * under factory/ (it would turn REPO's file or folder into a link out of REPO; a linked capability document
 * would put its target into git), or a path that belongs to REPO only: one REPO ignores and main does not
 * track (git merge overwrites or deletes ignored files: factory/log/, factory/log.on, .env, …), and
 * factoryLocal ones. A path main tracks is never ignored for git, so a force-added file merges as usual. One
 * exception: a path REPO ignores that the tip's own .gitignore files un-ignore (tipIgnored: `!.env.example`)
 * passes, but only outside factory/ and only when REPO has nothing at that path and every ancestor of it is a
 * real folder or missing (inRepo), so git merge replaces nothing of REPO's. A branch file where REPO has a
 * folder of only ignored files (secrets/prod.key) counts too: git merge deletes them.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} rev @param {string} main main's sha
 * @returns {Promise<{path: string, link: boolean}|null>}
 */
async function forbiddenEntryOn(ctx, repo, rev, main) {
  const entries = (await git(ctx, ["ls-tree", "-r", "-z", "--format=%(objectmode) %(path)", rev], repo)).split("\0")
    .map((e) => /^(\d+) (.*)$/s.exec(e)).filter((m) => !!m).map((m) => ({ mode: m[1], path: m[2] }));
  for (const { mode, path } of entries) {
    if (mode === "120000" && (path === "factory" || path.startsWith("factory/"))) return { path, link: true };
    if (factoryLocal(path)) return { path, link: false };
  }
  const tracked = new Set((await git(ctx, ["ls-tree", "-r", "-z", "--name-only", main], repo)).split("\0"));
  const fresh = entries.map((e) => e.path).filter((p) => !tracked.has(p));
  if (!fresh.length) return null;
  const ignored = await ignoredBy(ctx, repo, [], fresh);
  if (ignored.length) {
    // REPO's rules ignore these. The ones the branch's own .gitignore files allow (a file it un-ignores) are
    // fine when REPO has nothing at that path; anything under factory/ and anything in REPO stays forbidden.
    const tip = await tipIgnored(ctx, repo, rev, ignored);
    for (const path of ignored) {
      if (path === "factory" || path.startsWith("factory/") || tip.has(path)
        || await inRepo(repo, path)) return { path, link: false };
    }
  }
  // The folder's own name may match no pattern: ask git for the ignored files in it (rare: few calls).
  for (const path of fresh) {
    if (!(await lstat(join(repo, path)).then((st) => st.isDirectory(), () => false))) continue;
    const inside = await git(ctx, ["--literal-pathspecs", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", path], repo);
    if (inside) return { path, link: false };
  }
  return null;
}

/**
 * The commit that merged `tip` into main: the oldest commit on HEAD's first-parent line that
 * contains it, when its second parent is `tip`. A rerun after a failed board update finds the
 * tip in main already and diffs the decisions from this commit's first parent. Null when the
 * tip never was merged with a merge commit (it lies on main's own line).
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} tip @returns {Promise<string|null>}
 */
async function mergeCommitOf(ctx, repo, tip) {
  const merge = (await git(ctx, ["rev-list", "--first-parent", "--ancestry-path", `${tip}..HEAD`], repo))
    .split("\n").filter(Boolean).at(-1);
  if (!merge) return null;
  const second = await ctx.run("git", ["rev-parse", "--verify", "--quiet", `${merge}^2`], { cwd: repo });
  return second.code === 0 && second.stdout.trim() === tip ? merge : null;
}

/** Sends the lead the rebase message. @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {import("../board.js").Job} job @param {string} mainBranch @returns {Promise<string|null>} a warning when it still failed after its retries */
const sendRebase = (ctx, repo, job, mainBranch) => tellLead(ctx, repo, job.id, `rebase onto ${mainBranch} and rerun what changed`);

/** The merge commit subject: the feature up to ` – `, at most 72 characters, then the job id. @param {string} feature @param {string} id */
export function commitSubject(feature, id) {
  let t = feature.split("\n")[0].split(" – ")[0].trim();
  if (t.length > 72) {
    const cut = t.slice(0, 71);
    const sp = cut.lastIndexOf(" ");
    t = `${(sp > 0 ? cut.slice(0, sp) : cut).trimEnd()}…`;
  }
  return `${t} (factory job ${id})`;
}

/**
 * factory/project.json at two commits differs only in what `factory config` changes: maxParallel, the queues of steps and their `rerun`, `critical` and `shared`. How
 * many jobs run, where a step waits and what repeats a red one during a job says nothing about the result of the check before a merge: it
 * repeats a red step always as a whole. How much that check has to run is asked anew at the merge, with these lists as they are then.
 * any: the user's JSON, of any shape. @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} a @param {string} b
 */
async function onlySettings(ctx, repo, a, b) {
  /** @param {any} x */
  const checks = (x) => JSON.stringify({ ...x, maxParallel: undefined, critical: undefined, components: !isObject(x.components) ? x.components
    : Object.entries(x.components).map(([name, c]) => [name, isObject(c) ? { ...c, queue: undefined, rerun: undefined, shared: undefined } : c]) });
  /** @param {string} rev @returns {Promise<any>} */
  const at = async (rev) => {
    const r = await ctx.run("git", ["show", `${rev}:factory/project.json`], { cwd: repo });
    try { return r.code === 0 ? JSON.parse(r.stdout) : null; } catch { return null; }
  };
  const [x, y] = [await at(a), await at(b)];
  return isObject(x) && isObject(y) && checks(x) === checks(y);
}

/**
 * True when main changed since it split from `tip` only factory/backlog.md and factory/later.md (a triage commit) and
 * settings in factory/project.json (onlySettings). git merges them, and the job's green
 * check still holds, so no rebase is needed.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} tip @param {string} main
 * @param {boolean} isNoted a capability is done in a commit of its own (src/cap-done.js)
 */
async function onlyBacklogAhead(ctx, repo, tip, main, isNoted) {
  // With two of them (branches merged by hand) the diff from one says nothing about what git merge does.
  const [base, another] = (await ctx.run("git", ["merge-base", "--all", tip, main], { cwd: repo })).stdout.trim().split("\n");
  if (!base || another) return false;
  const files = (await git(ctx, ["-c", "core.quotePath=false", "diff", "--name-only", "-z", base, main], repo)).split("\0").filter(Boolean);
  // No file: main changed something and took it back (a queue clicked once around).
  if (!files.every((f) => ["factory/backlog.md", LATER, "factory/project.json"].includes(f) || (isNoted && f.startsWith("factory/capabilities/")))) return false;
  return !files.includes("factory/project.json") || onlySettings(ctx, repo, base, main);
}

/** @typedef {{component: string, setup: string, reason: "new"|"changed"}} NotRun */

/**
 * After a merge: the setup of each component the merge changed, in REPO. Only a setup main ran
 * before, unchanged: the human approved a new component's setup never, and a changed one only by
 * its key (the spec's `## Check changes`), not by the command. Those are returned as `notRun` for
 * the human. Files under factory/ and files of a new component run no other component's setup. A
 * failed setup is a warning in `warnings`; the merge stays.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {import("../config.js").ProjectConfig} before main's config before the merge
 * @param {string} from @param {string} to @param {string[]} warnings
 * @returns {Promise<{prepared: string[], notRun: NotRun[]}>}
 */
async function prepareRepo(ctx, repo, before, from, to, warnings) {
  if (from === to) return { prepared: [], notRun: [] };
  const after = await loadConfig(repo);
  /** @type {NotRun[]} */
  const notRun = [];
  for (const [c, comp] of Object.entries(after.components)) {
    if (!comp.setup) continue;
    if (!before.components[c]) notRun.push({ component: c, setup: comp.setup, reason: "new" });
    else if (before.components[c].setup !== comp.setup) notRun.push({ component: c, setup: comp.setup, reason: "changed" });
  }
  const newPaths = Object.keys(after.components).filter((c) => !before.components[c]).flatMap((c) => after.components[c].paths);
  const files = (await git(ctx, ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", from, to], repo))
    .split("\0").filter((f) => f && !f.startsWith("factory/") && !matchesAny(f, newPaths));
  const known = { ...before, components: Object.fromEntries(Object.entries(before.components)
    .filter(([c]) => after.components[c] && !notRun.some((n) => n.component === c))) };
  const components = componentsFor(known, files).filter((c) => known.components[c].setup);
  if (!components.length) return { prepared: [], notRun };
  const r = await runSetups(ctx, known, repo, components, join(repo, "factory/log/prepare.log"));
  warnings.push(...r.failed.map((f) => `${failureText(f)}: factory prepare`));
  return { prepared: r.prepared, notRun };
}

/** The line the manager shows the human for a setup the merge did not run. @param {NotRun} n */
const notRunLine = (n) => `setup not run: ${n.component} (${n.reason === "new" ? "new component" : "changed setup"}): ${n.setup} – `
  + `show the human the command; only after their yes: factory prepare --component ${n.component}`;

register("merge", {
  summary: "Merge an approved job into the main branch with its history, clean it up (not with --keep), release waiting jobs, start the next merge",
  usage: "factory merge <job> [--keep]",
  options: { keep: { type: "boolean" } },
  async run(ctx, { positionals: [id], values }) {
    if (!id) throw new FactoryError("usage: factory merge <job> [--keep]", 2);
    const repo = await repoRoot(ctx);
    const config = await loadConfig(repo);
    const board = await readBoard(repo);
    const job = findJob(board, id);
    await assertNotPaused(ctx, repo, job);
    assertBaseMerged(board, job);
    if (!["merge-queue", "merging"].includes(job.stage))
      throw new FactoryError(`${id} is at stage ${job.stage}, not merge-queue or merging`, 3);
    const branch = await currentBranch(ctx, repo);
    if (branch !== config.mainBranch) throw new FactoryError(`REPO is on ${branch}, not ${config.mainBranch}`, 3);
    // The human may keep working in REPO: unstaged and untracked files stay out of the merge commit
    // (git itself refuses when the job changes one of them). Staged ones would end up in it.
    const staged = (await git(ctx, ["diff", "--cached", "--name-only", "-z"], repo)).split("\0")
      .filter((f) => f && f !== "factory/backlog.md" && f !== LATER);
    if (staged.length) throw new FactoryError(`staged changes in REPO: ${staged.join(", ")} – commit or unstage them first`, 3, { staged });
    const repoFolder = await irregularHistory(repo);
    if (repoFolder)
      throw new FactoryError(`${repoFolder} ${NOT_A_FOLDER}: make it a real folder in REPO, then run factory merge ${id} again`, 3,
        { folder: repoFolder });

    // The full check is the lead's job before the merge: gate settles for an affected one. It must
    // have run on main's newest state (the tip contains main) and be green at the tip. If not, the
    // lead gets the rebase again (step 9: job rebase, full check, ready to merge).
    const jp = jobPaths(repo, await worktreeBase(ctx, repo), id);
    // Both by their full names, once: a tag called like either branch would win over the short name.
    const tip = (await git(ctx, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${job.branch}^{commit}`], repo)).trim();
    const main = await mainSha(ctx, repo, config.mainBranch);
    // A branch that adds nothing (an audit-only review job) has nothing to rebase or check, also
    // when main moved on: its tip is in main's history already, or its tree is main's.
    const inMain = (await ctx.run("git", ["merge-base", "--is-ancestor", tip, main], { cwd: repo })).code === 0;
    const addsNothing = inMain || (await git(ctx, ["rev-parse", `${tip}^{tree}`], repo)).trim()
      === (await git(ctx, ["rev-parse", `${main}^{tree}`], repo)).trim();
    // The gate saw an empty branch, so nobody has reviewed what came after it. No rebase helps: the human is asked again.
    if (job.fixPick === NO_FIX && !inMain) throw new FactoryError(`${id}: the human wants no fix, but ${job.branch} has commits of its own – factory hold ${id} ${DIAGNOSIS_CHECK}, `
      + "then ask the human again", 3, { noFix: true, head: tip });
    const closed = addsNothing || mayMerge(board, config, job) ? null : queueClosed(board, config);
    if (closed) {
      // Its turn goes back, so a repair does not wait behind it; its lead gets the rebase again when the queue opens.
      await updateBoard(repo, (b) => {
        const j = findJob(b, id);
        if (j.stage === "merging") j.stage = "merge-queue";
        b.mergeQueue = [id, ...b.mergeQueue.filter((q) => q !== id)];
      });
      /** @type {string[]} */
      const notes = [], next = await advanceMergeQueue(ctx, repo, notes), notStarted = await startStagingCheck(ctx, repo);
      if (notStarted) notes.push(notStarted);
      throw new FactoryError([`${id} waits in the merge queue: ${closed.text}${next ? `; ${next} merges next` : ""}`, ...notes.map((n) => `warning: ${n}`)].join("\n"), 3, { closed: closed.why, merging: next });
    }
    const refuse = async (/** @type {string} */ why, /** @type {Record<string, unknown>} */ data) => {
      const warning = await sendRebase(ctx, repo, job, config.mainBranch);
      return new FactoryError(`${why} (${warning ? `warning: ${warning}` : `rebase sent to ${jobNames(job).lead}`})`, 3,
        { needsFull: true, head: tip, ...data, sent: !warning });
    };
    /** @param {string} folder */
    const notAFolderOnBranch = (folder) => new FactoryError(`${folder} on ${job.branch} ${NOT_A_FOLDER}: the lead makes it a real `
      + "folder on the branch, then reports ready to merge", 3, { folder });
    /** What a repair leaves red on staging. @type {import("../board.js").Red["steps"]|null} */
    let left = null;
    /** The check of a repair says what is green there. @type {string|null} */
    let healed = null;
    /** How much its check ran, for staging. @type {Pick<import("../board.js").StagingMerge, "level"|"left">} */
    let checked = {};
    if (!addsNothing) {
      // A rebase does not fix a link the branch commits: no message to the lead.
      const branchFolder = await irregularTreeOn(ctx, repo, tip);
      if (branchFolder) throw notAFolderOnBranch(branchFolder);
      for (const f of ["factory/backlog.md", LATER]) if ((await ctx.run("git", ["cat-file", "-t", `${tip}:${f}`], { cwd: repo })).stdout.trim() === "tree")
        throw new FactoryError(`${f} on ${job.branch} is a folder: the lead removes it from the branch, then reports ready to merge`, 3, { path: f });
      const forbidden = await forbiddenEntryOn(ctx, repo, tip, main);
      if (forbidden) throw new FactoryError(forbidden.link
        ? `${forbidden.path} on ${job.branch} is a symlink: the lead replaces it with a real file or folder on the branch, then reports ready to merge`
        : `${forbidden.path} on ${job.branch} belongs to REPO only (ignored in REPO, or factory/jobs or factory/board.json): `
          + "git merge would overwrite or delete REPO's own – the lead removes it from the branch, then reports ready to merge",
        3, { path: forbidden.path });
      // Before the behind check: a rebase does not help, the human decides (hold, then approve records the keys).
      const { weakened } = await checkChanges(ctx, repo, tip, main), never = neverText(weakened);
      if (never) throw new FactoryError(`${id}: ${never}, then reports ready to merge`, 3, { checkChanges: weakened.filter((c) => c.never).map((c) => c.key) });
      const open = unapproved(weakened, job.approvedCheckChanges).map((c) => c.key);
      if (open.length) throw new FactoryError(`${id} changes checks the human has not approved (${open.join(", ")}): `
        + `factory hold ${id} escalate, the human decides`, 3, { checkChanges: open });
      const behind = (await ctx.run("git", ["merge-base", "--is-ancestor", main, tip], { cwd: repo })).code !== 0
        && !(await onlyBacklogAhead(ctx, repo, tip, main, isStaging(config)));
      if (behind) throw await refuse(`${id} is behind ${config.mainBranch}: the lead rebases`, { behind: true });
      // The gate ran before the rebase: a conflict solved in a test file, or main's own change to it, is no
      // version the test-writer has seen.
      const changed = await diffFiles(ctx, repo, main, tip), command = mergeCheckCommand(config, job), what = isStaging(config) ? "check before the merge" : "full check";
      const tests = await testFileProblems(ctx, repo, tip, main, job);
      if (tests.length) {
        const text = `${tests.join("; ")} – then ${command} and report ready to merge`;
        const warning = await tellLead(ctx, repo, id, `acceptance tests – ${text}`);
        throw new FactoryError(`${text} (${warning ? `warning: ${warning}` : `sent to ${jobNames(job).lead}`})`, 3, { tests, sent: !warning });
      }
      // Agents write JOB: a linked factory/jobs or JOB could hold a planted green check, and a rebase
      // would not fix the folder, so no message goes to the lead. A check file that is not a regular
      // file (a link, a FIFO that would block the read) counts as missing.
      const jobFolder = await irregularJobDir(repo, id);
      if (jobFolder) throw new FactoryError(`${jobFolder} ${NOT_A_FOLDER}: factory merge reads no check from it – make it a real folder, `
        + `then run ${command}`, 3, { folder: jobFolder });
      // `head` is HEAD even in a dirty worktree: only a clean check ran on exactly the tip.
      const last = await (isStaging(config) ? lastMergeCheck : lastFullCheck)(jp.dir, "check-");
      left = last?.full === true ? leftRed(board, job, last) : null;
      if (job.repair && last) healed = `${id}/check-${last.n}`;
      const fullOk = (!!last?.ok || left !== null) && last?.head === tip, dirty = fullOk && last?.clean !== true;
      if (dirty) throw await refuse(`no green ${what} at ${tip.slice(0, 7)} without uncommitted changes: the lead commits them `
        + `and runs ${command}`, { dirty: true });
      if (!fullOk) throw await refuse(`no green ${what} at ${tip.slice(0, 7)}: the lead runs ${command}${job.repair ? " (a step is green only when everything wrong in it is mended)" : ""}`, {});
      const judged = last && await mergeNeeds(ctx, repo, { config, board, job, jobDir: jp.dir, main, tip, changed }), missing = last && missingSteps(judged, last, { exact: true, left });
      if (missing) throw await refuse(`check-${last.n} does not cover ${missing}${judged ? ` (${levelLine(judged)})` : ""}: the lead runs ${command}`, { missing });
      if (judged) checked = { level: judged.level, left: leftOut(judged, last) };
    }

    /** The job folder and history file warnings, then the design ones. @type {string[]} */
    const historyWarnings = [];
    // Nobody else writes the backlog between reading it here and the commit; the messages come after that.
    const done = await lockBacklog(repo, async () => {
      const mainBefore = await headSha(ctx, repo);
      // backlog.md may hold the manager's uncommitted marks; `git merge --abort` would reset it.
      const backlogPath = join(repo, "factory/backlog.md");
      const backlogBefore = await readCommittedText(backlogPath, "factory/backlog.md");
      const laterPath = join(repo, LATER);
      const laterBefore = await readCommittedText(laterPath, LATER);
      let laterTouched = false;
      const lessonsPath = join(repo, "factory/lessons.md");
      const lessonsBefore = await readCommittedText(lessonsPath, "factory/lessons.md");
      // Written by this command only: an edit of someone's in REPO would end up in the merge commit.
      const acceptancePath = join(repo, ACCEPTANCE);
      const acceptance = job.testFiles ? await nextAcceptance(ctx, repo, tip, main, job) : null;
      if (acceptance !== null && (await git(ctx, ["status", "--porcelain", "--", ACCEPTANCE], repo)).trim())
        throw new FactoryError(`${ACCEPTANCE} has uncommitted changes in REPO: take them back (factory merge writes it), then run factory merge ${id} again`, 3);
      const acceptanceBefore = acceptance === null ? null : await readCommittedText(acceptancePath, ACCEPTANCE);
      const docPath = job.capability ? capPath(repo, job.capability) : null;
      // Only a plain document is read and written: a linked one would put its target into the merge commit.
      const docBefore = docPath ? await readPlainText(docPath) : null;
      // Set when the done text went into the index next to uncommitted edits in the working tree.
      let docIndexOnly = false;
      const abort = async () => {
        /** @type {{code: number, stderr: string}} */
        let undo = { code: 0, stderr: "" };
        if (inMain) {
          // No merge ran: unstage and remove what this merge added.
          await ctx.run("git", ["reset", "-q", "--", `factory/history/${id}`, "factory/backlog.md", LATER, "factory/lessons.md",
            ...(acceptance !== null ? [ACCEPTANCE] : []), ...(docPath ? [docPath] : [])], { cwd: repo });
          // rm resolves a linked factory/history: only a real one (or none) is touched.
          if (!(await irregularHistory(repo))) await rm(join(repo, "factory/history", id), { recursive: true, force: true });
        } else {
          // git merge --abort refuses an index entry that differs from the working tree: put HEAD's back first.
          if (laterTouched) await ctx.run("git", ["reset", "-q", "--", LATER], { cwd: repo });
          if (docIndexOnly && docPath) await ctx.run("git", ["reset", "-q", "--", docPath], { cwd: repo });
          // A git merge that refused to start (a file the human is editing) left no merge to abort.
          const merging = (await ctx.run("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: repo })).code === 0;
          if (merging) undo = await ctx.run("git", ["merge", "--abort"], { cwd: repo });
        }
        if (backlogBefore !== null) await writeTextAtomic(backlogPath, backlogBefore);
        if (laterTouched) await (laterBefore === null ? rm(laterPath, { recursive: true, force: true }) : writeTextAtomic(laterPath, laterBefore));
        if (lessonsBefore !== null) await writeTextAtomic(lessonsPath, lessonsBefore);
        if (acceptance !== null) await (acceptanceBefore === null ? rm(acceptancePath, { force: true }) : writeTextAtomic(acceptancePath, acceptanceBefore));
        if (docPath && docBefore !== null) await writeTextAtomic(docPath, docBefore);
        if (undo.code !== 0) throw new FactoryError(`git merge --abort failed in ${repo}, so it is still in the middle of a merge: `
          + `run git status there, then git merge --abort, then factory merge ${id} again`, 1, { abort: undo.stderr.trim() });
      };
      // A tip already in main is not merged: the history commit is a plain commit on main.
      const r = inMain ? { code: 0, stdout: "", stderr: "" } : await ctx.run("git", ["merge", "--no-ff", "--no-commit", tip], { cwd: repo });
      if (r.code !== 0) {
        const conflicts = await conflictFiles(ctx, repo);
        await abort();
        if (!conflicts.length) throw new FactoryError(`git merge ${job.branch} failed:\n${r.stderr.trim()}`, 3, { conflicts });
        return { conflicts };
      }
      /** @type {{sha: string, followups: number, later: number, laterBuilt: string[], laterGone: string[], lessons: number, capabilityDone: string|null, capabilityBuilt?: string, capNotProven: string|null, design: string[]}} */
      let merged;
      try {
        // Checked again after the merge (the tree check above covers the branch's tip), before anything is removed or copied.
        const mergedFolder = await irregularHistory(repo);
        if (mergedFolder) throw notAFolderOnBranch(mergedFolder);
        // Start from an empty folder: rm never follows a link, so a planted link (as or in it) goes,
        // and a file left by an earlier attempt never reaches the commit.
        const history = join(repo, "factory/history", id);
        await rm(history, { recursive: true, force: true });
        await mkdir(history, { recursive: true });
        // Agents write JOB: a linked factory/jobs or JOB would make every file check pass, so keep
        // nothing from it; a history file that is not a plain file (a link to ~/.ssh, a hard link, a FIFO) is skipped.
        const jobFolder = await irregularJobDir(repo, id);
        const foldersBefore = await jobFolderIds(repo, id);
        /** @type {{kept: string[], skipped: string[]}} */
        let design = { kept: [], skipped: [] };
        if (jobFolder) historyWarnings.push(`${jobFolder} ${NOT_A_FOLDER}: nothing kept in factory/history/${id}/, no follow-ups or lessons added`);
        else {
          for (const f of HISTORY) {
            const bytes = await readPlainBytes(join(jp.dir, f));
            if (bytes) await writeFile(join(history, f), bytes, { flag: "wx" });
            else if (bytes === false) historyWarnings.push(`JOB/${f} ${NOT_A_PLAIN_FILE}: not kept in factory/history/${id}/`);
          }
          // The picked artboard (or the waiver) stays with the job; abort removes the folder with history.
          const designFolder = await irregularDesignDir(repo, id);
          if (designFolder) historyWarnings.push(`${designFolder} ${NOT_A_FOLDER}: chosen.* not kept in factory/history/${id}/design/`);
          else design = await keepChosen(designDir(repo, id), join(history, "design"));
          historyWarnings.push(...design.skipped.map((name) => `JOB/design/${name} ${NOT_A_PLAIN_FILE}: not kept in factory/history/${id}/design/`));
          // A folder swapped while the files were read: what was read may come from elsewhere.
          if (await jobFolderIds(repo, id) !== foldersBefore) {
            await rm(history, { recursive: true, force: true });
            await mkdir(history, { recursive: true });
            design = { kept: [], skipped: [] };
            historyWarnings.push(`JOB changed while factory merge read it: nothing kept in factory/history/${id}/, no follow-ups or lessons added`);
          }
        }
        // Only what the history commit holds reaches the backlog and the lessons.
        const sorted = sortFollowUps(job.fixPick === NO_FIX ? [] : items(await readText(join(history, "follow-ups.md"))), { id, built: items(await readText(join(history, "built.md"))),
          later: parseLater(laterBefore ?? ""), tracked: await trackedFiles(ctx, repo), backlog: backlogBefore ?? "" });
        // The backlog is REPO's: a line only the branch has was never triaged, and the autopilot would start it.
        if (backlogBefore !== null && await readText(backlogPath) !== backlogBefore) {
          await writeTextAtomic(backlogPath, backlogBefore);
          historyWarnings.push("the branch changed factory/backlog.md: not merged, only follow-ups.md adds lines");
        }
        if (sorted.triage.length) await writeTextAtomic(backlogPath, addToTriage(backlogBefore, sorted.triage));
        laterTouched = true;
        const laterMerged = await readText(laterPath);
        if (laterMerged !== laterBefore) historyWarnings.push(`the branch changed ${LATER}: not merged, only factory merge writes it`);
        // Without a change the text stays as it is, to the byte.
        const changed = sorted.added || sorted.built.length || sorted.gone.length || sorted.later.length !== parseLater(laterBefore ?? "").length;
        const laterNow = changed ? writeLater(laterBefore, sorted.later) : laterBefore;
        if (laterNow === null) {
          await rm(laterPath, { force: true });
          await git(ctx, ["rm", "-q", "--cached", "--ignore-unmatch", "--", LATER], repo);
        } else if (laterNow !== laterMerged) await writeTextAtomic(laterPath, laterNow);
        const lessons = items(await readText(join(history, "lessons.md")));
        if (lessons.length) await writeTextAtomic(lessonsPath, addLessons(lessonsBefore, lessons, id));
        if (acceptance !== null) await writeTextAtomic(acceptancePath, acceptance);
        // The history folder exists now, so this job counts as merged: was it the capability's last feature?
        /** @type {string|null} */
        let capabilityDone = null;
        /** With staging it is done after the green check there (src/cap-done.js). @type {string|null} */
        let capabilityBuilt = null;
        /** @type {string|null} */
        let capNotProven = null;
        if (job.capability && docPath && docBefore !== null) {
          const lines = parseBacklog((await readText(backlogPath)) ?? "");
          const cap = (await capProgress(repo, lines)).find((c) => c.id === job.capability);
          // The text git holds, never REPO's working tree: an edit nobody committed (a planner's, an injected
          // one) must not reach main with the done status. Without a merge, main already holds the tip.
          const docRel = `factory/capabilities/${job.capability}.md`;
          const inGit = cap?.done ? await gitFile(ctx, repo, docRel, inMain ? "HEAD" : null) : null;
          const doc = inGit ? parseCap(inGit.text) : null;
          if (inGit && doc && doc.status !== "done") {
           if (isStaging(config)) capabilityBuilt = job.capability;
           else {
            const done = setStatus(inGit.text, "done");
            const blob = await ctx.run("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: done });
            if (blob.code !== 0) throw new FactoryError(`git hash-object failed in ${repo}:\n${blob.stderr.trim()}`);
            await git(ctx, ["update-index", "--cacheinfo", `${inGit.mode},${blob.stdout.trim()},${docRel}`], repo);
            // Uncommitted edits stay in the working tree, out of the commit, for the human to see; only
            // their Status line follows the commit.
            const local = await readPlainText(docPath);
            if (local === inGit.text) await writeTextAtomic(docPath, done);
            else {
              docIndexOnly = true;
              if (local !== null) await writeTextAtomic(docPath, setStatus(local, "done"));
              historyWarnings.push(`${docRel} has uncommitted changes: they are not merged – show them to the human`);
            }
            capabilityDone = job.capability;
           }
            const last = doc.features.at(-1)?.title;
            if (last && capLines(lines, job.capability).some((l) => l.mark === "-" && l.title.toLowerCase() === last.toLowerCase())) capNotProven = last;
          }
        }
        await git(ctx, ["add", "--", `factory/history/${id}`, ...((await exists(backlogPath)) ? ["factory/backlog.md"] : []), ...(laterNow !== null ? [LATER] : []),
          ...(lessons.length ? ["factory/lessons.md"] : []), ...(acceptance !== null ? [ACCEPTANCE] : [])], repo);
        // A tip already in main with nothing new to stage (a second run after a failed board update,
        // an audit-only job without a backlog mark) needs no commit.
        const nothingStaged = inMain && (await ctx.run("git", ["diff", "--cached", "--quiet"], { cwd: repo })).code === 0;
        if (!nothingStaged) await git(ctx, ["commit", "-q", "-m", commitSubject(job.feature, id)], repo);
        merged = { sha: "", followups: sorted.triage.length, later: sorted.added, laterBuilt: sorted.built, laterGone: sorted.gone, lessons: lessons.length, capabilityDone, ...(capabilityBuilt ? { capabilityBuilt } : {}), capNotProven, design: design.kept };
      } catch (e) {
        await abort();
        throw e;
      }
      return { merged, mainBefore };
    });
    if (done.conflicts) {
      const { conflicts } = done;
      // The job stays merging: its lead brings main in again (step 9), then reports ready to merge.
      const warning = await sendRebase(ctx, repo, job, config.mainBranch);
      throw new FactoryError(`merge conflict in ${conflicts.join(", ")}: ${warning ? `warning: ${warning}` : `rebase sent to ${jobNames(job).lead}`}`,
        3, { conflicts, sent: !warning });
    }
    const { merged, mainBefore } = done;
    // Committed: from here on nothing undoes the merge. A rerun finds the tip in main and only sets the board.
    merged.sha = await headSha(ctx, repo);
    // What came to staging by it; a rerun finds the merge of the first run, a job that changed nothing has none.
    const cameIn = !isStaging(config) ? null : inMain ? await mergeCommitOf(ctx, repo, tip) : addsNothing ? null : merged.sha;
    // Cut off after the merge: what its check ran is not looked up again, so all its tests count as left for the check of staging.
    if (inMain && cameIn) checked = await (async () => {
      const from = await headSha(ctx, repo, `${cameIn}^1`), judged = await mergeNeeds(ctx, repo, { config, board: await readBoard(repo), job, jobDir: jp.dir, main: from, tip, changed: await diffFiles(ctx, repo, from, tip) });
      return judged ? { level: judged.level, left: leftOut(judged, {}) } : {};
    })().catch(() => ({}));
    await updateBoard(repo, (b) => {
      const j = findJob(b, id);
      if (cameIn && j.stage !== "merged") addMerge(b, id, cameIn, checked);
      j.stage = "merged";
      j.mergedAt ??= ctx.now().toISOString();
      b.mergeQueue = b.mergeQueue.filter((q) => q !== id);
    }).catch((/** @type {unknown} */ e) => {
      throw new FactoryError(`${id} is merged as ${merged.sha.slice(0, 7)}, but the board was not updated `
        + `(${e instanceof Error ? e.message : String(e)}): run factory merge ${id} again`, 1, { sha: merged.sha });
    });

    // The merge is done: what follows never undoes it, a failure is a warning. Cleanup comes last:
    // merge may run in one of the job's own terminals, which cleanup ends.
    /** @type {string[]} */
    const warnings = [...historyWarnings];
    const warn = (/** @type {unknown} */ e) => { warnings.push(e instanceof Error ? e.message : String(e)); };
    const decisions = await (async () => {
      const mergeCommit = inMain ? await mergeCommitOf(ctx, repo, tip) : null;
      return mergeCommit ? newDecisions(ctx, repo, `${mergeCommit}^1`, mergeCommit) : newDecisions(ctx, repo, mainBefore);
    })().catch((e) => { warn(e); return []; });
    // Before the clean-up, which may take JOB's files, and before other jobs go on with it.
    if (!await irregularJobDir(repo, id)) warnings.push(...await keepMaps(repo, jp.dir, tip).catch((e) => { warn(e); return []; }));
    const uiTests = await irregularJobDir(repo, id) ? [] : await keepCounts(repo, jp.dir, tip, Object.keys(config.components)).catch((e) => { warn(e); return []; });
    // The jobs that waited for this one go on. Their branch gets main first, so the conflict does
    // not move to their own merge. A job without a worktree has nothing to merge into; a conflict
    // goes to the lead as a note, and a failed merge never keeps the job waiting.
    const before = async (/** @type {import("../board.js").Job} */ waiting) => {
      // Nobody touches the worktree of a paused job: a merge there may be cut off in the middle.
      if ((await pausedJobs(ctx, repo, { jobs: [waiting] })).size) return { note: `factory job rebase ${waiting.id} first: main has the code you waited for`, warnings: [] };
      const worktree = jobPaths(repo, await worktreeBase(ctx, repo), waiting.id).worktree;
      if (!(await exists(worktree))) return { note: null, warnings: [`${waiting.id}: no worktree, main not merged into its branch`] };
      if (await mergeOpen(ctx, worktree)) return { note: `a git merge is still open in your worktree: ${FINISH_MERGE} factory job rebase ${waiting.id}`, warnings: [] };
      try {
        if ((await mergeMainInto(ctx, repo, waiting.id)).conflicts.length) return { note: `factory job rebase ${waiting.id} first: main conflicts with your branch`, warnings: [] };
        return { note: null, warnings: [] };
      } catch (e) {
        return { note: `factory job rebase ${waiting.id} first: git merge main failed`, warnings: [`${waiting.id}: ${e instanceof Error ? e.message : String(e)}`] };
      }
    };
    const waiters = await releaseWaiters(ctx, repo, id, { before });
    // And those that build on this one already: their branch holds its code from before the review's fixes.
    const based = await releaseBased(ctx, repo, id, before);
    const released = [...waiters.released, ...based.released];
    warnings.push(...waiters.warnings, ...based.warnings);
    // Before the queue: the merge of a repair opens it, the tenth closes it.
    /** @type {string[]} */
    const capsDone = [];
    if (isStaging(config)) await (async () => {
      const { red } = stagingOf(board);
      if (healed && red) {
        if (left) await keepRed(repo, red, merged.sha, left);
        else if (await sameCode(ctx, repo, tip, merged.sha)) await noteGreen(ctx, repo, { sha: merged.sha, check: healed });
        else await wantCheck(ctx, repo, `${id} repaired it`, { force: true });
      }
      capsDone.push(...(await settleCaps(ctx, repo)).done);
    })().catch(warn);
    const merging = await advanceMergeQueue(ctx, repo, warnings).catch((e) => { warn(e); return null; });
    // REPO gets the dependencies of what changed (a design render, an app run need them). After the
    // go and rebase messages, which must not wait for an install; before cleanup, which may end this terminal.
    const prep = await prepareRepo(ctx, repo, config, mainBefore, merged.sha, warnings).catch((e) => { warn(e); return { prepared: [], notRun: [] }; });
    // The setups not run wait on the board for the human (factory questions: setup:<c>); one that ran is done.
    await settlePendingSetups(repo, prep.prepared, prep.notRun.map((n) => ({ component: n.component, setup: n.setup, job: id, reason: n.reason })))
      .catch(warn);
    const cleanup = values.keep ? null : await cleanupJob(ctx, repo, id, { all: true }).catch((e) => { warn(e); return null; });
    const swept = await sweepBeside(ctx, repo, cleanup?.kept);
    warnings.push(...swept.warnings);
    const noRunner = await runnerAfterJob(ctx, repo).catch((e) => { warn(e); return null; });
    if (noRunner) warnings.push(noRunner);
    const notChecked = await startStagingCheck(ctx, repo);
    if (notChecked) warnings.push(notChecked);
    const staging = isStaging(config) ? await readBoard(repo) : null, due = staging && checkDue(staging, config);

    const { sha, followups, later, lessons } = merged;
    const text = [`merged ${id} into ${config.mainBranch} (${sha.slice(0, 7)}); ${followups} follow-ups wait for triage`
      + (later ? `, ${later} in ${LATER} for a job that changes its file` : "") + (lessons ? `, ${lessons} lessons added` : ""),
      ...merged.laterBuilt.map((l) => `later.md: built by this job: ${cut(oneLine(l), 200)}`), ...merged.laterGone.map((l) => `later.md: taken out, its file is gone: ${cut(oneLine(l), 200)}`),
      ...(merged.capabilityDone ? [`capability ${merged.capabilityDone} done`] : []),
      ...capsDone.map((c) => `capability ${c} done`), ...(merged.capabilityBuilt && !capsDone.includes(merged.capabilityBuilt) ? [builtText(merged.capabilityBuilt, config.mainBranch)] : []),
      ...(left ? [`${config.mainBranch} stays red: ${left.map(stepName).join(", ")}`] : []), ...(due ? [`the check of ${config.mainBranch} is due: ${due}`] : []),
      ...(merged.capNotProven ? [`CAP-ACs not proven: ${merged.capNotProven} dropped`] : []),
      ...uiTests, ...decisions.map((d) => `decisions.md: ${d}`),
      ...(cleanup ? cleanupLines({ ...cleanup, cleaned: [] }) : []), ...cleanedLine([...(cleanup?.cleaned ?? []), ...swept.cleaned]),
      ...prep.notRun.map(notRunLine),
      ...released.map((r) => `${r}: go`), ...(merging ? [`${merging}: merging – rebase sent to its lead`] : []),
      ...warnings.map((w) => `warning: ${w}`)];
    return { data: { ...merged, ...(staging ? { staging: { due, red: stagingOf(staging).red !== null, capsDone } } : {}), ...(uiTests.length ? { uiTests } : {}), decisions, cleanup, cleaned: swept.cleaned, released, merging, prepared: prep.prepared, notRun: prep.notRun, warnings }, text: text.join("\n") };
  },
});
