// factory doctor: is this repo ready to run the factory?
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readBoard } from "../board.js";
import { BIG_GUIDE, biggestSections } from "../guide-brief.js";
import { register, VERSION } from "../cli.js";
import { CODEX_TRUST_SHOWN, codexConfigPath, codexTrust } from "../codex-trust.js";
import { coldTests, isManifest, loadConfig, validateConfig } from "../config.js";
import { cut, exists, oneLine, readJson, readPlainText, readText, someOf } from "../files.js";
import { gitVersionProblem, MIN_GIT } from "../git-version.js";
import { codexHookGaps, foreignCodexHooks } from "../kit/codex-hooks.js";
import { CODEX_HEADER } from "../harness.js";
import { hasBoardGuardHook, hasManagerHintHook, hasNoPushHook, hasResumeHooks, missingDirs } from "../kit/settings.js";
import { LATER } from "../later.js";
import { hasPi, listsPiCode, PI_CODE_SPEC, PI_CODE_VERSION, PI_INSTALL_HINT, piCodeVersion, piList } from "../pi.js";
import { BUILTIN, LEAVE_PROJECT_PRESET, newJobPreset, PRESETS_SHOWN, readPresets, readPresetsSafe, usesCodex } from "../presets.js";
import { CODES_SHOWN, projectCode } from "../project-code.js";
import { guardBlocker, pushGuardGaps } from "../push-guard.js";
import { isProtected } from "../gh.js";
import { remoteOf } from "../git-remote.js";
import { hookHint, hookState } from "../main-hook.js";
import { inSteps, mainUsers, mainUsersNote } from "../main-users.js";
import { git, hasCommits, isTracked, repoRoot, untrack, worktreeBase, worktrees } from "../repo.js";
import { shWord } from "../send.js";
import { duration, measuredSteps, MIN_RUNS, missingQueues } from "../step-queue.js";
import { measuredSizes, missingSizes } from "../step-size.js";
import { vmProblem } from "../vm.js";
import { copiesInFull, gbOf, shortOf, startNeeds } from "../vm-disk.js";
import { allLayers } from "../vm-layers.js";
import { vmOfMachine } from "../vm-pool.js";
import { tempHint } from "../temp-folder.js";
import { spentHints } from "../time-spent.js";
import { readSettingsAndHints } from "../user-settings.js";
import { playwrightRun } from "../last-failed.js";
import { loadRecording, mapFile } from "../test-map.js";

/** @typedef {{name: string, ok: boolean, hint: string}} Check */
/** @typedef {import("../ctx.js").Ctx} Ctx */

export const RESUME_HINT = "hint: resume is on, but this repo has no resume hook: run factory update";
export const DESIGN_HINT = "hint: this repo has a UI but factory/project.json has no design.render: set it, or a design job cannot render its artboards";

/** Every job adds to architecture.md; factory brief keeps it readable, but its titles grow too. @param {string|null} text */
function bigGuideHint(text) {
  const kb = (/** @type {number} */ bytes) => `${Math.round(bytes / 1024)} KB`, bytes = Buffer.byteLength(text ?? "");
  if (!text || bytes < BIG_GUIDE) return [];
  const sections = biggestSections(text).slice(0, 3).filter((s) => s.bytes >= 1024).map((s) => `${cut(oneLine(s.name), 60)} (${kb(s.bytes)})`);
  return [`hint: factory/architecture.md has ${kb(bytes)}${sections.length ? `, its biggest sections are ${sections.join(", ")}` : ""}: every job reads its titles. `
    + "Ask the manager to move what concerns one component into factory/components/<c>.md"];
}

/** With staging, how much of a job is checked before its merge goes by these two lists (src/risk.js, src/needs.js). @param {import("../config.js").ProjectConfig} config @returns {string[]} */
function listHints({ critical, components }) {
  const all = Object.entries(components), twice = [...new Set(all.flatMap(([, c]) => c.paths))].filter((p) => {
    const users = all.filter(([, c]) => c.paths.includes(p));
    return users.length > 1 && users.every(([, c]) => c.shared === null);
  });
  return [...critical ? [] : ["hint: factory/project.json has no `critical`, so each change in the security reviewer's paths counts as a high risk: propose the few places where a fault costs most (rights, secrets, deletion, backup) "
    + 'to the human, then factory config --critical "<glob>, <glob>"'],
  ...twice.length ? [`hint: ${someOf(twice, 3)} ${twice.length === 1 ? "is" : "are"} in the paths of several components, so each change there tests all of them before a merge: name the ones that only use it with factory config --shared "<component>=<glob>"`] : []];
}
const manifestHint = (/** @type {string[]} */ globs) => `hint: hotspots in factory/project.json lists ${globs.join(", ")}: `
  + "jobs wait for each other because of them, and git merges them almost always. Remove them unless your jobs often collide there";

/**
 * Hints at UI tests that belong in the long queue and that every task's check runs as a whole or leaves out as a whole, because nobody knows yet what each of them uses.
 * @param {import("../config.js").ProjectConfig} config @param {string} repo @param {import("../step-queue.js").MeasuredStep[]} steps @returns {Promise<string[]>}
 */
async function testMapHints(config, repo, steps) {
  const hints = [];
  for (const { component, kind, command, median, runs, fits } of steps) {
    if (kind !== "e2e" || component === null || median === null || fits !== "long" || !config.components[component].pick.e2e) continue;
    const map = mapFile(repo, component);
    if (map === null || await loadRecording(map, { component, command }) || (await playwrightRun(repo, command)).why !== undefined) continue;
    // By its rule and its budget (src/task-budget.js); for a hint the median with the runs over the limit is good enough.
    const rule = config.components[component].inTask.e2e, tooLong = config.taskBudget > 0 && median > config.taskBudget * 60;
    if (rule === "never") continue;
    const where = tooLong && rule !== "always" ? "and is left out of every task check, because it is over the budget" : "in every task check";
    hints.push(`hint: ${oneLine(component)} e2e takes ${duration(median)} (median of ${runs} runs) ${where}. With this line in factory/backlog.md built, it runs only the tests a task can concern: `
      + "- [ ] Every UI test calls testMap of factory/tools/test-map.mjs in a fixture, and their build has source maps");
  }
  return hints;
}

export const MAX_CHECKS_HINT = "hint: maxChecks in factory/project.json is outdated: factory update moves it to queues.long.slots";

/**
 * Hints at steps of today's config whose measured time does not fit their queue: a test or e2e command in the wrong one, one line for
 * all that have none in the file, and a gate command that is too slow to be a gate (it has no queue worth changing: it belongs in the test).
 * @param {import("../config.js").ProjectConfig} config @param {string} repo @param {import("../step-queue.js").MeasuredStep[]} steps @returns {Promise<string[]>}
 */
async function stepTimeHints(config, repo, steps) {
  const missing = missingQueues(await readJson(join(repo, "factory/project.json"), {}), steps);
  const hints = !missing.length ? []
    : [`hint: ${missing.length === 1 ? "1 step has no queue yet and its time is" : `${missing.length} steps have no queue yet and their times are`} known: run factory config --queue auto`];
  for (const step of steps) {
    const { component, kind, command, queue, median, runs, fits } = step;
    if (median === null || runs < MIN_RUNS || missing.includes(step)) continue;
    if (kind === "gate") {
      if (median > 180) hints.push(`hint: ${component ?? "repo"} gate "${command}" takes ${duration(median)}: move it to ${component === null ? "a" : "the"} component's test`);
    } else if (queue !== fits)
      hints.push(`hint: ${oneLine(component)} ${kind} takes ${duration(median)} (median of ${runs} runs) and is in the ${queue} queue: run factory config --queue ${shWord(oneLine(`${component}.${kind}=${fits}`))}`);
  }
  return hints;
}

/** What each VM copies on such a disk, in GB: this project's newest base; 0: nobody knows yet. @param {Ctx} ctx @param {string} repo */
const baseSize = async (ctx, repo) => gbOf((await allLayers(ctx, repo).catch(() => [])).findLast((l) => l.kind === "base" && l.ready && !l.old && !l.own && typeof l.diskKb === "number")?.diskKb);

/**
 * Can the checks run in microVMs, when the project wants that, and which settings have no effect then?
 * @param {Ctx} ctx @param {import("../config.js").ProjectConfig} config @param {string} repo @param {(name: string, ok: boolean, hint: string) => void} check @param {string[]} hints
 */
async function vmChecks(ctx, config, repo, check, hints) {
  const why = await vmProblem(ctx);
  if (!config.vm) {
    if (config.vmOff) hints.push(`hint: vm in factory/project.json is off, so the checks run on this machine: ${why ?? "run factory vm try, then factory vm on"}`);
    else if (!why) hints.push("hint: the checks run on this machine itself: factory vm init moves them into microVMs, which leave no files and have fixed cores and memory");
    return;
  }
  const disk = await copiesInFull(ctx), copy = disk ? await baseSize(ctx, repo) : 0;
  const share = await vmOfMachine(ctx).catch((e) => /** @type {Error} */ (e).message);
  const lacks = typeof share === "string" ? null : await shortOf(ctx, startNeeds(share.minFreeDiskGb, copy));
  // A check removes what nobody uses before it stops for want of room.
  const unused = disk ? gbOf((await allLayers(ctx, repo).catch(() => [])).filter((l) => l.kind !== "base" && !l.users.length).reduce((n, l) => n + (l.diskKb ?? 0), 0)) : 0;
  const short = lacks?.ofVms && lacks.left + unused >= lacks.need ? null : lacks;
  check(typeof share === "string" ? "microVMs" : `microVMs (${share.cores} cores, ${share.memoryGb} GB)`, !why && typeof share !== "string" && !short,
    why ?? (typeof share === "string" ? share : `only ${Math.floor(short?.left ?? 0)} GB are free on ${short?.where}: checks in VMs stop below ${short?.need} (factory cleanup, factory vm clean)`));
  if (why) return;
  if (disk) hints.push(`hint: ${disk} cannot copy a disk without its content (btrfs, XFS and APFS can): each VM and each state a check saves takes longer and more space${copy ? `: the base it copies has ${copy} GB` : ""}`);
  /** @type {Record<string, any>} */
  const raw = await readJson(join(repo, "factory/project.json"), {});
  // Only what somebody has chosen: factory init writes the defaults too.
  const plain = validateConfig({ version: 1 }), idle = [...config.minFreeGb !== plain.minFreeGb ? ["minFreeGb"] : [], ...config.tempInRam !== plain.tempInRam ? ["tempInRam"] : [], ...config.maxChecks !== undefined ? ["maxChecks"] : [],
    ...Object.entries(config.queues).flatMap(([name, q]) => q.slots !== plain.queues[/** @type {keyof typeof plain.queues} */ (name)].slots ? [`queues.${name}.slots`] : [])];
  if (idle.length) hints.push(`hint: ${idle.join(", ")} in factory/project.json ${idle.length === 1 ? "has" : "have"} no effect on checks in VMs: ~/.config/factory/settings.json limits all VMs ("vm": {"cores": n, "memoryGb": n})`);
  const cold = coldTests(config);
  if (cold) hints.push(`hint: ${cold}`);
  const sizes = missingSizes(raw, await measuredSizes(ctx, repo, config));
  if (sizes.length) hints.push(`hint: the runs of ${sizes.length} step${sizes.length === 1 ? "" : "s"} say which size of VM fits: run factory config --size auto`);
}

/**
 * A ui reviewer rule, e2e screenshots or an e2e command all mean screens a person looks at:
 * the repo can get design jobs, and those need design.render.
 * @param {import("../config.js").ProjectConfig} config
 */
export const hasUi = (config) => "ui" in config.reviewers || config.screenshots !== null
  || Object.values(config.components).some((c) => c.e2e !== null);

/**
 * The preset for new jobs of this project exists and fits the Pi setting. Reads presets.json only; never runs pi.
 * @param {Ctx} ctx @param {import("../user-settings.js").UserSettings} user @param {string} repo @returns {Promise<[boolean, string]>}
 */
async function presetCheck(ctx, user, repo) {
  let presets;
  try { presets = await readPresets(ctx); } catch (e) { return [false, /** @type {Error} */ (e).message]; }
  const { name, source } = newJobPreset(await readBoard(repo), user);
  const leave = source === "project" ? `, or ${LEAVE_PROJECT_PRESET}` : "";
  const preset = presets.find((p) => p.name === name);
  if (!preset && leave) return [false, `this project's preset "${name}" is not in ${PRESETS_SHOWN}: add it${leave}`];
  if (!preset) return [false, `the active preset "${name}" is not in ${PRESETS_SHOWN}: run factory settings --preset "${BUILTIN}" or add it`];
  if (preset.harness === "pi" && user.pi !== true) return [false, `preset "${name}" uses pi, but Pi is off: run factory settings --pi on${leave}`];
  return [true, ""];
}

/**
 * Every factory worktree blocks git push for every remote (src/push-guard.js). Reads only:
 * a gap is healed by the next start path there, not by doctor. On a git older than MIN_GIT
 * (`gitOk` false, see tools) the guard checks are not run: they need its `git config` subcommands.
 * @param {Ctx} ctx @param {string} repo @param {boolean} gitOk @returns {Promise<[boolean, string]>}
 */
async function pushGuardCheck(ctx, repo, gitOk) {
  if (!(await git(ctx, ["remote"], repo)).trim()) return [true, ""];
  if (!gitOk) return [false, `not checked: the push guard needs git ${MIN_GIT} or newer (see tools)`];
  const hints = [];
  const blocker = await guardBlocker(ctx, repo);
  if (blocker) hints.push(blocker);
  for (const w of await worktrees(ctx, repo)) {
    // A folder deleted by hand is still listed until git worktree prune: no agent can push from it.
    if (!w.branch?.startsWith("factory/") || w.path === repo || !(await exists(w.path))) continue;
    let gaps;
    try { gaps = await pushGuardGaps(ctx, w.path); } catch (e) { hints.push(/** @type {Error} */ (e).message); continue; }
    for (const { remote } of gaps)
      hints.push(`git push is not blocked in ${w.path} for remote ${remote}: the next factory job start or task start there sets the guard`);
  }
  return [!hints.length, hints.join("; ")];
}

/**
 * With staging: does this checkout refuse a push to the release branch, and does GitHub. @param {Ctx} ctx @param {string} repo @param {string} branch
 * @param {(name: string, ok: boolean, hint: string) => void} check @param {string[]} hints
 */
async function releaseBranchChecks(ctx, repo, branch, check, hints) {
  const { path, state } = await hookState(ctx, repo, branch);
  check("release branch", state === "on", state === "foreign" ? hookHint(path, branch) : `${path} does not refuse a push to ${branch}: run factory staging on`);
  const github = (await remoteOf(ctx, repo, branch))?.github;
  if (github && await isProtected(ctx, repo, github, branch) === false)
    hints.push(`hint: only this machine keeps pushes away from ${branch}: GitHub does it too when the branch is protected there (for a private repo from the Pro plan on)`);
}

/**
 * The codex checks, run only when a preset in presets.json uses codex: the CLI, its login, the
 * project trust, Codex's Claude import (on, or its leftovers in REPO) and .codex/hooks.json.
 * Adds checks via `check` and hints to `hints`.
 * @param {Ctx} ctx @param {string} repo @param {(name: string, ok: boolean, hint: string) => void} check @param {string[]} hints
 */
async function codexChecks(ctx, repo, check, hints) {
  const installed = (await ctx.run("codex", ["--version"], { cwd: ctx.home })).code === 0;
  check("codex", installed, "codex is not installed: install the Codex CLI (npm i -g @openai/codex), or remove the codex presets");
  if (installed) check("codex login", (await ctx.run("codex", ["login", "status"], { cwd: ctx.home })).code === 0,
    "codex is not logged in: run codex login");
  const trust = await codexTrust(ctx, repo);
  if (trust === "missing") hints.push(`hint: the next codex job start trusts ${repo} in ${CODEX_TRUST_SHOWN}`);
  check("codex trust", trust === "trusted" || trust === "missing", trust === "unreadable"
    ? `${CODEX_TRUST_SHOWN} names ${repo} or its projects in a form the factory does not read: write it as a [projects."…"] table with trust_level = "trusted"`
    : `${CODEX_TRUST_SHOWN} says ${trust} for ${repo}: trust the project in codex, or use a claude preset`);
  // Codex's Claude import writes a rewritten AGENTS.md, skill copies and its own .codex/ with stale
  // hook copies into every Claude project; Codex loads hooks from the main checkout's .codex/.
  const imports = [];
  if (/^\s*external-agent-import-sync-enabled\s*=\s*true\b/m.test((await readText(codexConfigPath(ctx))) ?? ""))
    imports.push(`turn off the Claude import in the Codex app's settings, or set external-agent-import-sync-enabled = false in ${CODEX_TRUST_SHOWN}`);
  // The import's role copies are factory-*.toml; a project's own roles in .codex/agents are fine.
  const leftovers = [];
  if (await exists(join(repo, ".codex/hooks"))) leftovers.push(".codex/hooks");
  // factory manager start writes factory-*.toml here too, with CODEX_HEADER: those are the factory's.
  const roleFiles = (await readdir(join(repo, ".codex/agents")).catch(() => [])).filter((f) => /^factory-.*\.toml$/.test(f));
  for (const f of roleFiles)
    if (!((await readText(join(repo, ".codex/agents", f))) ?? "").startsWith(CODEX_HEADER)) { leftovers.push(".codex/agents/factory-*.toml"); break; }
  if (leftovers.length) imports.push(`remove ${leftovers.join(" and ")}: Codex's Claude import left them`);
  check("codex import", !imports.length, imports.join("; "));
  const file = await readJson(join(repo, ".codex/hooks.json"), {});
  const gaps = codexHookGaps(file);
  check("codex hooks", !gaps.length, `.codex/hooks.json lacks ${gaps.join(", ")}: run factory update`);
  for (const command of foreignCodexHooks(file))
    hints.push(`hint: .codex/hooks.json runs ${command} in codex jobs without Codex's hook trust check: remove it unless you want that`);
  const agents = await readText(join(repo, "AGENTS.md"));
  const claude = await readText(join(repo, "CLAUDE.md"));
  if (agents !== null && claude !== null && agents !== claude)
    hints.push("hint: codex agents read AGENTS.md, claude agents CLAUDE.md: make them say the same");
}

/** From this Claude Code on, a session in a worktree reads the main checkout's settings.local.json. */
const LOCAL_IN_WORKTREES = [2, 1, 211];
/** Its version when it is older, else null (also when nobody can tell). @param {string} stdout of claude --version */
function oldClaude(stdout) {
  const v = /^(\d+)\.(\d+)\.(\d+)/.exec(stdout)?.slice(1).map(Number);
  const at = v ? LOCAL_IN_WORKTREES.findIndex((n, i) => v[i] !== n) : -1;
  return v && at >= 0 && v[at] < LOCAL_IN_WORKTREES[at] ? v.join(".") : null;
}

register("doctor", {
  summary: "Check that this repo is ready for the factory (herdr, tools incl. git 2.46 or newer, trust, config, committed files, folders agents work in, no push, board guard, push guard, preset, codex when a preset uses it)",
  usage: "factory doctor",
  async run(ctx) {
    const repo = await repoRoot(ctx);
    /** @type {Check[]} */
    const checks = [];
    const check = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ hint) => checks.push({ name, ok, hint: ok ? "" : hint });

    check("herdr terminal", !!ctx.env.HC_TERMINAL_ID, "HC_TERMINAL_ID is not set: run the factory in a herdr terminal");
    const missing = [];
    let gitProblem = null;
    for (const tool of ["git", "hc", "herdr-app", "flock"]) {
      const r = await ctx.run(tool, ["--version"]);
      if (r.code !== 0) missing.push(tool);
      else if (tool === "git") gitProblem = gitVersionProblem(r.stdout);
    }
    const toolHints = [...missing.length ? [`not found: ${missing.join(", ")}`] : [], ...gitProblem ? [gitProblem] : []];
    check("tools", !toolHints.length, toolHints.join("; "));
    const claude = await readJson(join(ctx.home, ".claude.json"), {});
    check("trusted", claude?.projects?.[repo]?.hasTrustDialogAccepted === true,
      `open claude in ${repo} once and accept the trust dialog (it covers all worktrees); agents never answer it`);
    let configOk = true, configHint = "";
    /** @type {import("../config.js").ProjectConfig|null} */ let config = null;
    try { config = await loadConfig(repo); } catch (e) { configOk = false; configHint = /** @type {Error} */ (e).message; }
    check("project.json", configOk, configHint);
    // The code in this project's terminal names (lead-hm051); assigned here if no start did yet.
    try { check(`project code ${await projectCode(ctx, repo)} (${CODES_SHOWN})`, true, ""); }
    catch (e) { check("project code", false, /** @type {Error} */ (e).message); }
    const lock = await readJson(join(repo, "factory/kit.lock.json"), {});
    check("kit version", lock.kitVersion === VERSION, `the managed files are from ${lock.kitVersion ?? "nothing"}, this CLI is ${VERSION}: run factory update`);
    const dirty = (await git(ctx, ["status", "--porcelain", "--untracked-files=all", "--", ".claude", ".codex/hooks.json", ".agents/skills/factory", "factory"], repo))
      .split("\n").filter(Boolean)
      // A new brief may be in the works; a committed one changed by hand is what a running job's
      // go check and lead would read instead of what the human committed.
      .filter((l) => !(l.startsWith("??") && l.slice(3).startsWith("factory/briefs/"))).map((l) => l.slice(3))
      .filter((f) => f !== "factory/backlog.md" && f !== LATER && !f.startsWith("factory/capabilities/"));
    const committed = await hasCommits(ctx, repo);
    check("committed", committed && !dirty.length, committed
      ? `commit these first (worktrees only see committed files): ${dirty.join(", ")}`
      : "no commit yet: git add .claude .codex/hooks.json .agents/skills/factory factory && git commit (worktrees start from the main branch)");
    const settings = await readJson(join(repo, ".claude/settings.json"), {});
    // The paths of this machine: a fresh clone has none, and its agents could not write their files.
    const LOCAL = ".claude/settings.local.json", folders = [];
    const missingFolders = missingDirs(await readJson(join(repo, LOCAL), {}), { repo, wtBase: await worktreeBase(ctx, repo), home: ctx.home });
    if (missingFolders.length) folders.push(`${LOCAL} does not let agents work in ${missingFolders.join(" and ")}: run factory update`);
    if (await isTracked(ctx, repo, LOCAL)) folders.push(untrack(LOCAL));
    const old = oldClaude((await ctx.run("claude", ["--version"])).stdout);
    if (old) folders.push(`Claude Code ${old} does not read ${LOCAL} in a worktree, so agents would stop at a permission question: update it to ${LOCAL_IN_WORKTREES.join(".")} or newer`);
    check("folders", !folders.length, folders.join("; "));
    // Claude follows the deny rule; pi has no permission rules, only the hook guards it.
    const noPush = [];
    if (!(settings?.permissions?.deny ?? []).includes("Bash(git push *)")) noPush.push("git push is not denied: run factory update");
    if (!hasNoPushHook(settings))
      noPush.push("the PreToolUse hook .claude/hooks/factory-no-push.mjs is missing in .claude/settings.json: run factory update");
    // A hook whose script is missing fails open: the entry alone guards nothing.
    if (!(await exists(join(repo, ".claude/hooks/factory-no-push.mjs"))))
      noPush.push(".claude/hooks/factory-no-push.mjs is missing: run factory update");
    check("no push", !noPush.length, noPush.join("; "));
    // Agents' Write/Edit on factory/board.json: only this hook stops it, for Claude and pi.
    const boardGuard = [];
    if (!hasBoardGuardHook(settings))
      boardGuard.push("the PreToolUse hook .claude/hooks/factory-board-guard.mjs is missing in .claude/settings.json: run factory update");
    if (!(await exists(join(repo, ".claude/hooks/factory-board-guard.mjs"))))
      boardGuard.push(".claude/hooks/factory-board-guard.mjs is missing: run factory update");
    check("board guard", !boardGuard.length, boardGuard.join("; "));
    // After /clear the manager's session only knows it is the manager through this hook.
    const managerHint = [];
    if (!hasManagerHintHook(settings))
      managerHint.push("the SessionStart hook .claude/hooks/factory-manager-hint.mjs is missing in .claude/settings.json: run factory update");
    if (!(await exists(join(repo, ".claude/hooks/factory-manager-hint.mjs"))))
      managerHint.push(".claude/hooks/factory-manager-hint.mjs is missing: run factory update");
    check("manager hint", !managerHint.length, managerHint.join("; "));
    // recon's and the capability planner's frontmatter run this script; without it their Bash and Write run unchecked.
    check("read-only hook", await exists(join(repo, ".claude/hooks/factory-read-only.mjs")),
      ".claude/hooks/factory-read-only.mjs is missing: run factory update");
    check("push guard", ...await pushGuardCheck(ctx, repo, !missing.includes("git") && !gitProblem));
    const { settings: user, hints } = await readSettingsAndHints(ctx);
    // A hint, not a check: a repo without design.render runs fine until a design job renders.
    if (config && hasUi(config) && config.design.render === null) hints.push(DESIGN_HINT);
    // factory update removes only the paths of this checkout: another one may be the human's.
    const committedDirs = settings?.permissions?.additionalDirectories;
    const absolute = (Array.isArray(committedDirs) ? committedDirs : []).filter((d) => typeof d === "string" && d.startsWith("/")).map(oneLine);
    if (absolute.length) hints.push(`hint: the committed .claude/settings.json names folders of one machine (${absolute.join(", ")}): remove what an older kit wrote, and move your own to .claude/settings.local.json`);
    const manifests = config?.hotspots.filter(isManifest) ?? [];
    if (manifests.length) hints.push(manifestHint(manifests));
    if (config?.maxChecks !== undefined) hints.push(MAX_CHECKS_HINT);
    const temp = tempHint(ctx.home);
    if (temp) hints.push(temp);
    hints.push(...bigGuideHint(await readPlainText(join(repo, "factory/architecture.md"))));
    if (config && config.releaseBranch !== null) {
      await releaseBranchChecks(ctx, repo, config.releaseBranch, check, hints);
      const users = mainUsersNote(inSteps(await mainUsers(ctx, repo, config.releaseBranch), config), config.releaseBranch, config.mainBranch);
      hints.push(...listHints(config), ...users ? [`hint: ${users}`] : []);
    }
    if (config) {
      await vmChecks(ctx, config, repo, check, hints);
      const steps = await measuredSteps(repo, config);
      hints.push(...await stepTimeHints(config, repo, steps), ...await testMapHints(config, repo, steps), ...await spentHints(repo, ctx.now().getTime()));
    }
    // A hint: without the hook this repo's sessions only come back as shells after a reboot.
    if (user.resume === true && (!hasResumeHooks(settings) || !(await exists(join(repo, ".claude/hooks/factory-resume.mjs")))))
      hints.push(RESUME_HINT);
    // pi is checked only once the user chose it: a Claude-only user never needs pi.
    if (user.pi === true) {
      const pi = await hasPi(ctx);
      check("pi", pi, `pi is not installed: ${PI_INSTALL_HINT}, or run factory settings --pi off`);
      if (pi) {
        const list = await piList(ctx);
        const version = list === null ? null : piCodeVersion(list);
        if (list === null || !listsPiCode(list)) check("pi-code", false, "pi-code is missing in pi list: run factory settings --pi on");
        else {
          // pi list prints the configured source: no version means an unpinned install that
          // pi update moves to whatever is latest, so it fails like another version.
          const found = version === null ? "pi-code is not pinned (npm:pi-code)" : `pi-code ${version} is installed`;
          check("pi-code", version === PI_CODE_VERSION,
            `${found}, the factory pins ${PI_CODE_VERSION}: run ${user.piCodeByFactory === true ? "factory settings --pi on" : `pi install ${PI_CODE_SPEC}`}`);
        }
      }
    }
    check("preset", ...await presetCheck(ctx, user, repo));
    // codex is checked only once a preset uses it: a Claude-only user never needs codex.
    if ((await readPresetsSafe(ctx)).presets.some(usesCodex)) await codexChecks(ctx, repo, check, hints);

    const bad = checks.filter((c) => !c.ok);
    const text = [...checks.map((c) => `${c.ok ? "ok  " : "FAIL"} ${c.name}${c.ok ? "" : ` – ${c.hint}`}`), ...hints].join("\n");
    return { code: bad.length ? 3 : 0, data: { checks, hints }, text };
  },
});
