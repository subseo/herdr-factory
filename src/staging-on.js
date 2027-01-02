// factory staging on: the branch every job merges into from now on, and a release branch that only a release changes. Each step looks first whether it is done, so a
// run that was cut off goes on when it is started again (Board.stagingSetup says that it has begun).
import { join } from "node:path";
import { readBoard, updateBoard } from "./board.js";
import { VERSION } from "./cli.js";
import { update } from "./commands/kit.js";
import { loadConfig } from "./config.js";
import { FactoryError } from "./errors.js";
import { readJson, someOf } from "./files.js";
import { fetchBranch, remoteOf } from "./git-remote.js";
import { LOCK, applyKit } from "./kit/apply.js";
import { TEMPLATES_DIR, templateVars } from "./kit/render.js";
import { putHook } from "./main-hook.js";
import { mainUsers, mainUsersNote } from "./main-users.js";
import { activeNight } from "./night.js";
import { lockProjectFile, readProjectFile, writeProjectFile } from "./project-file.js";
import { currentBranch, git, mainSha, worktrees } from "./repo.js";
import { isIn, isStaging, wantCheck } from "./staging.js";
import { startStagingCheck } from "./staging-check.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */

export const STAGING = "staging";
/** Where the main branch was: nothing else would name its commits if something goes wrong. */
export const BEFORE = "refs/factory/before-staging";

/** @param {string} why */
const no = (why) => new FactoryError(`staging is not turned on: ${why}`, 3);

/** Nothing has changed yet. @param {Ctx} ctx @param {string} repo @param {ProjectConfig} config */
async function refuse(ctx, repo, config) {
  const main = config.mainBranch, board = await readBoard(repo), open = board.jobs.filter((j) => !["merged", "split"].includes(j.stage)).map((j) => j.id);
  if (open.length) throw no(`${someOf(open, 5)} ${open.length === 1 ? "is" : "are"} not merged: their branches belong to ${main}. Merge or split them first`);
  if (activeNight(board, ctx.now())) throw no("a night run is on");
  const branch = await currentBranch(ctx, repo);
  if (branch !== main) throw no(`REPO is on ${branch}, not ${main}`);
  const changed = (await git(ctx, ["status", "--porcelain", "-z", "--untracked-files=no"], repo)).split("\0").filter(Boolean).map((l) => l.slice(3));
  if (changed.length) throw no(`REPO has changes nobody committed (${someOf(changed, 5)}): commit or restore them first`);
  const remote = await remoteOf(ctx, repo, main);
  for (const ref of [`refs/heads/${STAGING}`, ...remote ? [`refs/remotes/${remote.name}/${STAGING}`] : []])
    if ((await ctx.run("git", ["show-ref", "--verify", "--quiet", ref], { cwd: repo })).code === 0) throw no(`there is a branch ${STAGING} already (${ref}): rename or delete it first`);
  const theirs = remote && await fetchBranch(ctx, repo, remote, main), ours = await mainSha(ctx, repo, main);
  if (theirs && !await isIn(ctx, repo, theirs, ours)) throw no(`${main} on ${remote?.name} has commits this machine does not have: git pull first`);
  const kit = await applyKit(ctx, repo, { templatesDir: TEMPLATES_DIR, vars: templateVars({ ...config, mainBranch: STAGING }, VERSION), dryRun: true });
  if (kit.conflicts.length) throw no(`${someOf(kit.conflicts.map((c) => c.path), 5)} ${kit.conflicts.length === 1 ? "was" : "were"} changed by hand, so the kit's new text, with ${STAGING} in it, would not reach the agents: `
    + "move your own rules to factory/local/ and take the file back to the kit's (factory update --force), commit, then run this again");
  return ours;
}

/** The kit's files as they are now, in one commit with the settings. @param {Ctx} ctx @param {string} repo @param {string} main */
async function commitKit(ctx, repo, main) {
  const { files = {} } = /** @type {{files?: Record<string, string>}} */ (await readJson(join(repo, LOCK), {}));
  const gone = (await git(ctx, ["-c", "core.quotePath=false", "diff", "--name-only", "--diff-filter=D", "-z", "HEAD", "--", ".claude", ".codex", ".agents", "factory"], repo)).split("\0").filter(Boolean);
  const own = [...Object.keys(files), LOCK, "factory/project.json", ".claude/settings.json", ".codex/hooks.json", ...gone];
  const changed = (await git(ctx, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...own], repo)).split("\0").filter(Boolean).map((l) => l.slice(3));
  if (!changed.length) return;
  await git(ctx, ["add", "-A", "--", ...changed], repo);
  await git(ctx, ["commit", "-q", "-m", `chore(factory): jobs merge into ${STAGING}, only a release changes ${main}`, "--", ...changed], repo);
}

/** @param {Ctx} ctx @param {string} repo @returns {Promise<{main: string, moved: boolean, notes: string[]}>} `moved`: the local release branch went back to what the remote has */
export async function turnStagingOn(ctx, repo) {
  const config = await loadConfig(repo);
  let setup = (await readBoard(repo)).stagingSetup ?? null;
  if (!setup && isStaging(config)) {
    const main = /** @type {string} */ (config.releaseBranch), hook = await putHook(ctx, repo, main);
    return { main, moved: false, notes: hook ? [hook] : [] };
  }
  if (!setup) {
    setup = { branch: config.mainBranch, main: await refuse(ctx, repo, config) };
    await git(ctx, ["update-ref", BEFORE, setup.main], repo);
    const begun = setup;
    await updateBoard(repo, (b) => { b.stagingSetup = begun; });
  }
  const { branch: main, main: before } = setup;
  /** @type {string[]} */
  const notes = [];
  if (await currentBranch(ctx, repo) !== STAGING) {
    const there = (await ctx.run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${STAGING}`], { cwd: repo })).code === 0;
    await git(ctx, ["checkout", "-q", ...there ? [STAGING] : ["-b", STAGING, before]], repo);
  }
  await lockProjectFile(repo, async () => {
    const file = await readProjectFile(repo), { version, mainBranch: _main, releaseBranch: _release, ...rest } = /** @type {Record<string, unknown>} */ (file.raw);
    await writeProjectFile(repo, { ...file, raw: /** @type {typeof file.raw} */ ({ version, mainBranch: STAGING, releaseBranch: main, ...rest }) });
  });
  const kit = await update(ctx);
  if (kit.code) notes.push(kit.text ?? "");
  await commitKit(ctx, repo, main);
  const remote = await remoteOf(ctx, repo, main), theirs = remote && await fetchBranch(ctx, repo, remote, main);
  let moved = false;
  if (!theirs) notes.push(`${main} is on no remote, so there can be no release yet (factory release needs GitHub)`);
  else if ((await worktrees(ctx, repo)).some((w) => w.branch === main)) notes.push(`another worktree is on ${main}: it stays where it is`);
  else if (await isIn(ctx, repo, theirs, STAGING) && theirs !== before) {
    // With the old value: a commit somebody made there meanwhile stays.
    await git(ctx, ["update-ref", "-m", "factory staging on", `refs/heads/${main}`, theirs, before], repo).then(() => { moved = true; }, async (e) => {
      moved = await mainSha(ctx, repo, main) === theirs;
      if (!moved) throw e;
    });
  }
  const hook = await putHook(ctx, repo, main), users = mainUsersNote(await mainUsers(ctx, repo, main), main, STAGING);
  notes.push(...[hook, users].filter((n) => n !== null));
  await updateBoard(repo, (b) => { delete b.stagingSetup; });
  await wantCheck(ctx, repo, `${STAGING} is new`);
  const warning = await startStagingCheck(ctx, repo);
  if (warning) notes.push(warning);
  return { main, moved, notes };
}
