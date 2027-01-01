// A release: one commit of staging, checked as a whole, offered to the human as a pull request to the release branch, and after their merge tagged and brought back into staging.
// The board says how far it is, and each step looks first whether it is done: a release that was cut off goes on with the next look. The factory never merges it.
// Its two pushes, of the release's branch and of its tag, are the only ones the factory makes: full names, one commit each, never forced.
import { join } from "node:path";
import { readBoard, standIn, updateBoard } from "./board.js";
import { settleCaps } from "./cap-done.js";
import { mainConfigAt } from "./check-changes.js";
import { checkCommit, dropTree } from "./commit-check.js";
import { loadConfig } from "./config.js";
import { NOT_A_FOLDER } from "./design.js";
import { FactoryError } from "./errors.js";
import { blockedAt, oneLine, someOf, writeTextAtomic } from "./files.js";
import { gh, ghJson, isLoggedIn } from "./gh.js";
import { fetchBranch, pushTargets, remoteOf } from "./git-remote.js";
import { hcList, ownTerminal } from "./herdr.js";
import { advanceMergeQueue } from "./merge-queue.js";
import { cleanJob, sweepBeside } from "./old-data.js";
import { activeNight } from "./night.js";
import { ownId } from "./process-id.js";
import { programName, startProgram } from "./program.js";
import { plain, releaseText } from "./release-report.js";
import { branchOf, isAtWork, isOpen, named, releaseLine, tagOf } from "./release-state.js";
import { git, mainSha, worktrees } from "./repo.js";
import { isIn, isStaging, noteGreen, redSteps, stagingOf } from "./staging.js";
import { tellManager } from "./tell-manager.js";
import { stepName } from "./time-spent.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./board.js").Release} Release */

/** @param {Pick<Release, "version">} r */
const folderOf = (r) => `factory/release/${r.version}`;
const no = (/** @type {string} */ why, /** @type {Record<string, unknown>} */ data = {}) => new FactoryError(why, 3, data);

/** Changes this release on the board, unless it is over or another one began meanwhile. @param {string} repo @param {Release} r @param {(r: Release, b: import("./board.js").Board) => void} fn @returns {Promise<Release>} */
async function note(repo, r, fn) {
  /** @type {Release|null} */
  let now = null;
  await updateBoard(repo, (b) => {
    now = null;
    if (!isOpen(b.release) || b.release.at !== r.at) return;
    fn(b.release, b);
    now = b.release;
  });
  if (!now) throw no(`release ${r.version} was stopped meanwhile`);
  return now;
}

/** The remote a release goes to. Its address stands in a file that every worktree shares: a push must go where the human said, and nowhere beside.
 *  @param {Ctx} ctx @param {string} repo @param {string} branch @param {string} [github] the one it was begun for */
async function target(ctx, repo, branch, github) {
  const remote = await remoteOf(ctx, repo, branch);
  if (!remote?.github) throw no(`a release is a pull request on GitHub, and ${remote ? `the remote ${remote.name} is not there` : "this repo has no remote"}`);
  if (github !== undefined && remote.github !== github) throw no(`the remote ${remote.name} is ${remote.github} now, and the release was begun for ${github}: the human looks at it (git remote -v)`);
  const to = await pushTargets(ctx, repo, remote.name);
  if (to.length !== 1 || to[0] !== remote.github) throw no(`a push to ${remote.name} would not go to ${remote.github} alone: the human looks at its push address (git remote -v)`);
  return { name: remote.name, github: remote.github };
}

/** What a ref of the remote names now; null: it is not there. @param {Ctx} ctx @param {string} repo @param {string} remote @param {string} ref */
async function remoteRef(ctx, repo, remote, ref) {
  const r = await ctx.run("git", ["ls-remote", "--exit-code", remote, ref, `${ref}^{}`], { cwd: repo });
  // A tag with a message is an object of its own: what counts is the commit behind it.
  const sha = (/^([0-9a-f]{40,64})\t\S+\^\{\}$/m.exec(r.stdout) ?? /^([0-9a-f]{40,64})\t/.exec(r.stdout))?.[1];
  if (r.code === 2) return null;
  if (r.code !== 0 || !sha) throw no(`git could not reach ${remote}: ${oneLine(r.stderr.trim()).slice(0, 300)}`);
  return sha;
}

/** Pushes one commit to a ref that is not there yet, or has it already. @param {Ctx} ctx @param {string} repo @param {string} remote @param {string} sha @param {string} ref */
async function pushNew(ctx, repo, remote, sha, ref) {
  const there = await remoteRef(ctx, repo, remote, ref);
  if (there === sha) return;
  if (there) throw no(`${ref} is on ${remote} already, at ${there.slice(0, 7)}: nothing was pushed`);
  const r = await ctx.run("git", ["push", "-q", "--no-follow-tags", "--recurse-submodules=no", remote, `${sha}:${ref}`], { cwd: repo });
  if (r.code !== 0) throw no(`git push of ${ref} failed: ${oneLine(r.stderr.trim()).slice(0, 500)}`);
}

/**
 * Begins one. The human's word for it covers all that follows but the merge. @param {Ctx} ctx @param {string} repo @param {string} version @returns {Promise<{release: Release, warning: string|null}>}
 */
export async function beginRelease(ctx, repo, version) {
  const config = await loadConfig(repo), board = await readBoard(repo), branch = config.releaseBranch, staging = config.mainBranch;
  if (!isStaging(config) || branch === null) throw new FactoryError("a release needs a staging branch: factory staging on", 2);
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/.test(version) || version.endsWith(".lock")) throw new FactoryError(`"${oneLine(version)}" is no version: write it like 1.4.0 or 1.4.0-beta.1`, 2);
  if (board.stagingSetup) throw no("factory staging on is not done: run it again first");
  const last = board.release, outAt = last?.state === "done" ? last.commit : undefined;
  if (isOpen(last)) throw no(`release ${last.version} is open (${last.state}): factory release goes on with it, factory release stop "<why>" ends it`);
  if (activeNight(board, ctx.now())) throw no("a night run is on: no release starts in it");
  const blocks = board.releaseBlocks ?? [], { red } = stagingOf(board);
  if (blocks.length) throw no(`no release while something blocks it: ${blocks.map((b) => `${b.n}. ${b.what}`).join("; ")} (factory release unblock <n>)`, { blocks });
  if (red) throw no(`${staging} is red at ${red.sha.slice(0, 7)} (${red.check}): no release before its repair`);
  const remote = await target(ctx, repo, branch);
  if (!await isLoggedIn(ctx, repo)) throw no("the program gh is missing or not logged in: the human installs it and runs gh auth login");
  const tag = `refs/tags/${tagOf({ version })}`, sha = await mainSha(ctx, repo, staging);
  if ((await ctx.run("git", ["show-ref", "--verify", "--quiet", tag], { cwd: repo })).code === 0 || await remoteRef(ctx, repo, remote.name, tag)) throw no(`${tagOf({ version })} is there already: take another version`);
  const base = await fetchBranch(ctx, repo, remote, branch);
  if (!base) throw no(`there is no branch ${branch} on ${remote.name}`);
  if (!await isIn(ctx, repo, base, sha)) throw no(`${branch} on GitHub has commits that ${staging} does not have: bring them in first (git merge --no-ff ${remote.name}/${branch} in REPO, by the human)`);
  // The same files as on the release branch, but not out yet: what the human put there themselves and then brought back has no check and no tag.
  const isOut = sha === base || base === outAt;
  if (isOut && await treeOf(ctx, repo, base) === await treeOf(ctx, repo, sha)) throw no(`${staging} has nothing that ${branch} does not have`);
  let n = 1;
  for (let there; (there = await remoteRef(ctx, repo, remote.name, `refs/heads/${branchOf({ version, try: n })}`)) && there !== sha;) n++;
  /** @type {Release} */
  const release = { version, try: n, sha, base, github: remote.github, state: "check", at: ctx.now().toISOString() };
  await updateBoard(repo, (b) => {
    if (isOpen(b.release)) throw no(`release ${b.release.version} is open already`);
    b.release = release;
  });
  return { release, warning: await startRelease(ctx, repo) };
}

/** @param {Ctx} ctx @param {string} repo @param {string} rev */
const treeOf = async (ctx, repo, rev) => (await git(ctx, ["rev-parse", "--verify", `${rev}^{tree}`], repo)).trim();

/** Starts the program when the release has something it can do alone, and never in a night. @param {Ctx} ctx @param {string} repo @returns {Promise<string|null>} a warning */
export async function startRelease(ctx, repo) {
  try {
    const board = await readBoard(repo), r = board.release;
    if (!isOpen(r) || !["check", "checked"].includes(r.state) || isAtWork(r) || activeNight(board, ctx.now())) return null;
    const runs = async () => { const now = (await readBoard(repo)).release; return isOpen(now) && isAtWork(now); };
    await startProgram(ctx, repo, { name: "release", argv: ["factory", "release", "run"], runs });
    return null;
  } catch (e) { return `the release did not go on (${oneLine(/** @type {Error} */ (e).message)}): run factory release`; }
}

/** The program: the check, then the branch and the pull request. @param {Ctx} ctx @param {string} repo @returns {Promise<Release|null>} null: nothing to do, or another one is at it */
export async function runRelease(ctx, repo) {
  const first = await readBoard(repo);
  if (!isOpen(first.release) || !["check", "checked"].includes(first.release.state)) return null;
  let claimed = false;
  let r = await note(repo, first.release, (x) => {
    claimed = !isAtWork(x);
    if (claimed) { x.running = ownId(); delete x.why; }
  });
  if (!claimed) return null;
  try {
    if (r.state === "check") {
      const config = await mainConfigAt(ctx, repo, r.sha);
      if (!config) throw no(`${r.sha.slice(0, 7)} has no readable factory/project.json`);
      // What a release left that was stopped or cut off: the folders are named alike.
      await sweepBeside(ctx, repo);
      const env = { FACTORY_RELEASE_VERSION: r.version, FACTORY_RELEASE_BASE: r.base };
      const data = await checkCommit(ctx, { repo, name: `release-${r.version}`, folder: folderOf(r), sha: r.sha, command: `factory release ${r.version}`, fresh: true,
        steps: config.release.steps.map(({ name, command }) => ({ component: null, kind: "test", command, name, env })) });
      const check = `check-${data.n}`, nameOf = (/** @type {{component: string|null, kind: string, command: string}} */ st) =>
        config.release.steps.find((s) => st.component === null && s.command === st.command)?.name ?? stepName(st);
      if (data.ok && !data.clean) throw no(`its steps changed files of the worktree, so it says nothing about the commit: log ${data.log}`);
      if (!data.ok) {
        const names = [...data.steps.filter((st) => st.code !== 0), ...data.notRun ?? []].map(nameOf);
        r = await note(repo, r, (x) => { Object.assign(x, { state: "red", check, why: `red: ${someOf(names, 5)}` }); delete x.running; });
        await tellManager(ctx, repo, `release ${r.version} is over, its check is red: ${someOf(names.map(oneLine), 5)}. Log: ${data.log}. Nothing was pushed. Mend it with a job into ${(await loadConfig(repo)).mainBranch}, then factory release ${r.version} again`);
        return r;
      }
      r = await note(repo, r, (x) => { Object.assign(x, { state: "checked", check, place: data.place ?? null, steps: data.steps.map((st) => ({ name: nameOf(st), code: st.code, seconds: st.seconds })) }); });
      await noteGreen(ctx, repo, { sha: r.sha, check: `release ${r.version}, ${check}` });
      await settleCaps(ctx, repo, { tell: true });
      await advanceMergeQueue(ctx, repo);
    }
    // The night began while it was checked: the rest waits for the morning.
    if (activeNight(await readBoard(repo), ctx.now())) return await note(repo, r, (x) => { delete x.running; });
    r = await openPull(ctx, repo, r);
    await tellManager(ctx, repo, `release ${r.version} is checked and waits for the human: ${r.pr?.url} – they look at it and merge it there with a merge commit; when they have, run factory release`);
    return r;
  } catch (e) {
    const why = oneLine(e instanceof Error ? e.message : String(e)).slice(0, 500);
    const still = await note(repo, r, (x) => { x.why = why; delete x.running; }).catch(() => null);
    if (!still) return null;
    await tellManager(ctx, repo, `release ${r.version} could not go on: ${why}. factory release tries again, factory release stop "<why>" ends it`);
    return still;
  }
}

/** @param {Ctx} ctx @param {string} repo @param {Release} r */
async function openPull(ctx, repo, r) {
  const config = await loadConfig(repo), branch = /** @type {string} */ (config.releaseBranch), remote = await target(ctx, repo, branch, r.github), head = branchOf(r);
  const text = await releaseText(ctx, repo, await readBoard(repo), r), blocked = await blockedAt(repo, join(repo, folderOf(r)));
  if (blocked) throw no(`${blocked} ${NOT_A_FOLDER}: replace it with a real folder`);
  // For the human and the manager; GitHub gets the text itself.
  await writeTextAtomic(join(repo, folderOf(r), "pull-request.md"), text);
  // Somebody may have stopped it meanwhile: this is the last look before something leaves the machine.
  await note(repo, r, () => {});
  await pushNew(ctx, repo, remote.name, r.sha, `refs/heads/${head}`);
  const pr = await ownPull(ctx, repo, r, branch) ?? pullOf((await gh(ctx, repo, ["pr", "create", "--repo", remote.github, "--base", branch, "--head", head, "--title", `Release ${r.version}`, "--body-file", "-"], text)).trim().split("\n").at(-1) ?? "");
  if (!pr) throw no("gh pr create did not name the pull request");
  try { return await note(repo, r, (x) => { Object.assign(x, { state: "open", pr }); delete x.running; }); }
  catch (e) {
    // Stopped while GitHub made it: nobody else knows of it.
    await closePull(ctx, repo, { ...r, pr }, "stopped");
    throw e;
  }
}

/** @param {string} url @returns {Release["pr"]|null} */
const pullOf = (url) => { const number = Number(/\/pull\/(\d+)$/.exec(url)?.[1]); return number ? { number, url } : null; };

/** The release's own open pull request: a fork can have a branch of the same name. @param {Ctx} ctx @param {string} repo @param {Release} r @param {string} branch */
async function ownPull(ctx, repo, r, branch) {
  const list = /** @type {any} */ (await ghJson(ctx, repo, ["pr", "list", "--repo", r.github, "--head", branchOf(r), "--base", branch, "--state", "open", "--json", "url,headRefOid,isCrossRepository"]));
  return pullOf(String((Array.isArray(list) ? list : []).find((p) => p?.isCrossRepository === false && p.headRefOid === r.sha)?.url ?? ""));
}

/** @param {Ctx} ctx @param {string} repo @param {Release} r @param {string} why */
const closePull = (ctx, repo, r, why) => gh(ctx, repo, ["pr", "close", String(r.pr?.number), "--repo", r.github, "--comment", `Release ${r.version} is stopped: ${plain(why)}`]);

/**
 * The next step that is possible. @param {Ctx} ctx @param {string} repo @returns {Promise<{release: Release, said: string[]}>}
 */
export async function nextStep(ctx, repo) {
  const board = await readBoard(repo), r = board.release;
  if (!r) throw no("there was no release yet: factory release <version> begins one, on the human's word");
  if (!isOpen(r)) return { release: r, said: [releaseLine(r)] };
  if (activeNight(board, ctx.now())) return { release: r, said: [releaseLine(r), "a night run is on: the release goes on after it"] };
  if (r.state === "check" || r.state === "checked") {
    const warning = await startRelease(ctx, repo);
    if (warning) throw new FactoryError(warning, 1);
    return { release: r, said: [isAtWork(r) ? releaseLine(r) : `${named(r)} goes on in the background${r.why ? `; last time it stopped at: ${oneLine(r.why)}` : ""}`] };
  }
  return finish(ctx, repo, r);
}

/** After the human's merge. @param {Ctx} ctx @param {string} repo @param {Release} begun @returns {Promise<{release: Release, said: string[]}>} */
async function finish(ctx, repo, begun) {
  const config = await loadConfig(repo), branch = /** @type {string} */ (config.releaseBranch), remote = await target(ctx, repo, branch, begun.github);
  let r = begun;
  if (r.state === "open") {
    const pr = await ghJson(ctx, repo, ["pr", "view", String(r.pr?.number), "--repo", remote.github, "--json", "state,mergeCommit"]);
    if (pr.state === "CLOSED") {
      r = await note(repo, r, (x) => { Object.assign(x, { state: "stopped", why: "its pull request was closed without a merge" }); });
      return { release: r, said: [releaseLine(r)] };
    }
    const commit = /** @type {any} */ (pr.mergeCommit)?.oid;
    if (pr.state !== "MERGED" || typeof commit !== "string" || !/^[0-9a-f]{40,64}$/.test(commit)) return { release: r, said: [releaseLine(r)] };
    const tip = await fetchBranch(ctx, repo, remote, branch);
    if (!tip || !await isIn(ctx, repo, commit, tip)) throw no(`${commit.slice(0, 7)}, the merge of ${r.pr?.url}, is not in ${branch} on ${remote.name}`);
    if (await treeOf(ctx, repo, commit) !== await treeOf(ctx, repo, r.sha)) {
      const files = (await git(ctx, ["-c", "core.quotePath=false", "diff", "--name-only", "-z", r.sha, commit], repo)).split("\0").filter(Boolean);
      const other = someOf(files.map(oneLine), 10);
      await note(repo, r, (x) => { Object.assign(x, { state: "stopped", why: `${branch} is not what was checked: ${other}` }); });
      throw no(`${branch} is not what was checked, so release ${r.version} has no tag and is over. Different: ${other}. The human looks at it, brings ${remote.name}/${branch} into ${config.mainBranch} (git merge --no-ff in REPO) and then wants a new version`, { files });
    }
    r = await note(repo, r, (x) => { Object.assign(x, { state: "merged", commit }); });
  }
  const commit = /** @type {string} */ (r.commit);
  /** @type {string[]} */
  const said = [];
  const zero = "0".repeat(commit.length), tag = `refs/tags/${tagOf(r)}`, own = (await ctx.run("git", ["rev-parse", "--verify", "--quiet", `${tag}^{commit}`], { cwd: repo })).stdout.trim();
  if (own && own !== commit) throw no(`${tagOf(r)} is another commit here (${own.slice(0, 7)}): the human looks at it, then factory release goes on`);
  await backIntoStaging(ctx, repo, config.mainBranch, commit, r.version);
  const local = (await ctx.run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo })).stdout.trim();
  if ((await worktrees(ctx, repo)).some((w) => w.branch === branch)) said.push(`a worktree is on ${branch}: git pull there`);
  else if (!local || (local !== commit && await isIn(ctx, repo, local, commit))) await git(ctx, ["update-ref", "-m", `release ${r.version}`, `refs/heads/${branch}`, commit, local || zero], repo);
  else if (local !== commit && !await isIn(ctx, repo, commit, local)) said.push(`${branch} on this machine has commits of its own and stays where it is`);
  if (!own) await git(ctx, ["update-ref", tag, commit, zero], repo);
  await pushNew(ctx, repo, remote.name, commit, tag);
  r = await note(repo, r, (x) => { x.state = "done"; delete x.why; });
  return { release: r, said: [releaseLine(r), ...said] };
}

/** Staging gets the release branch's commit as a parent, with no change of a file: the trees were the same. REPO stands on staging and keeps every edit.
 *  @param {Ctx} ctx @param {string} repo @param {string} staging @param {string} commit @param {string} version */
async function backIntoStaging(ctx, repo, staging, commit, version) {
  for (let tries = 1; ; tries++) {
    const tip = await mainSha(ctx, repo, staging);
    if (await isIn(ctx, repo, commit, tip)) return;
    const merge = (await git(ctx, ["commit-tree", `${tip}^{tree}`, "-p", tip, "-p", commit, "-m", `chore(factory): release ${version} is out`], repo)).trim();
    // With the old value: a job that merges in this moment is not lost.
    const r = await ctx.run("git", ["update-ref", "-m", `release ${version}`, `refs/heads/${staging}`, merge, tip], { cwd: repo });
    if (r.code === 0) return;
    if (tries === 5) throw no(`${staging} could not take the release back: ${oneLine(r.stderr.trim())}`);
  }
}

/** What the human has done with it on GitHub; null: nobody can tell now. @param {Ctx} ctx @param {string} repo @param {Release} r */
const isMergedThere = async (ctx, repo, r) => r.state === "merged" || (r.state === "open"
  && await ghJson(ctx, repo, ["pr", "view", String(r.pr?.number), "--repo", r.github, "--json", "state,mergeCommit"]).then((pr) => (pr?.state ? pr.state === "MERGED" : null), () => null));

/**
 * Ends an open one; what GitHub has of its branch stays there. One the human has merged is not ended any more: it would stay without its tag, and staging without the merge.
 * While GitHub does not say, it stays open. `force`: the human has heard that and ends it all the same.
 * @param {Ctx} ctx @param {string} repo @param {string} why @param {{force?: boolean}} [opts]
 * @returns {Promise<{release: Release, stopped: boolean, merged: boolean|null, warnings: string[]}|null>} null: none is open
 */
export async function stopRelease(ctx, repo, why, { force = false } = {}) {
  const { release } = await readBoard(repo);
  if (!isOpen(release)) return null;
  const merged = await isMergedThere(ctx, repo, release);
  if (merged !== false && !force) return { release, stopped: false, merged, warnings: [merged ? `release ${release.version} is merged on GitHub already: factory release finishes it`
    : `GitHub does not say whether release ${release.version} is merged, so it stays open: the human looks at ${release.pr?.url}, and factory release stop "<why>" ends it`] };
  const r = await note(repo, release, (x) => { Object.assign(x, { state: "stopped", why }); delete x.running; });
  /** @type {string[]} */
  const warnings = [];
  try {
    const name = await programName(ctx, repo, "release"), t = (await hcList(ctx)).find((x) => ownTerminal(x, name, [repo]));
    if (t?.cwd) await ctx.run("hc", ["kill", t.address]);
    await cleanJob(ctx, repo, standIn(`release-${r.version}`, ""), { wait: t !== undefined });
    await dropTree(ctx, repo, `release-${r.version}`);
  } catch (e) { warnings.push(`its check may still run: ${oneLine(/** @type {Error} */ (e).message)}`); }
  // A program that was cut off may have made the pull request without noting it.
  if (release.state !== "check" && !merged) try {
    const pr = release.pr ?? await ownPull(ctx, repo, release, /** @type {string} */ ((await loadConfig(repo)).releaseBranch));
    if (pr) await closePull(ctx, repo, { ...release, pr }, why);
  } catch (e) { warnings.push(`${release.pr?.url ?? "its pull request"} may still be open, the human closes it: ${/** @type {Error} */ (e).message}`); }
  return { release: r, stopped: true, merged, warnings };
}
