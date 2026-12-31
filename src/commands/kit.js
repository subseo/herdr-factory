// factory init and factory update. Update also writes the queues of check steps whose time is known (step-queue.js).
import { join } from "node:path";
import { register, VERSION } from "../cli.js";
import { loadConfig } from "../config.js";
import { detect } from "../detect/index.js";
import { exists, isObject, readCommittedText, readJson, writeJsonAtomic, writeTextAtomic } from "../files.js";
import { FactoryError } from "../errors.js";
import { applyKit } from "../kit/apply.js";
import { bandMarketplace, render, templateVars, TEMPLATES_DIR } from "../kit/render.js";
import { mergeCodexHooks } from "../kit/codex-hooks.js";
import { mergeLocalSettings, mergeSettings, withoutBand } from "../kit/settings.js";
import { lockProjectFile, readProjectFile, writeProjectFile } from "../project-file.js";
import { git, isTracked, repoRoot, untrack, worktreeBase } from "../repo.js";
import { fillQueues, measuredSteps, missingQueues, queuesLine } from "../step-queue.js";
import { vmFor } from "../detect/vm.js";
import { vmReady } from "../vm.js";
import { fillSizes, measuredSizes, missingSizes, sizesData, sizesLine } from "../step-size.js";
import { settingsHints } from "../user-settings.js";
import { restartWatch } from "../watch-start.js";
import { installMod } from "./mod.js";
import { turnLogOn } from "./log.js";
import { readFile, realpath, stat } from "node:fs/promises";

/** @typedef {import("../ctx.js").Ctx} Ctx */
/** @typedef {import("../kit/apply.js").KitResult} KitResult */

const PROJECT_FILES = [["architecture.md", "factory/architecture.md"], ["backlog.md", "factory/backlog.md"]];

/**
 * The repo's .claude/settings.json; a file that isn't JSON stops the command before anything is written,
 * and so does a linked settings.json or .claude/.gitignore: both are rewritten and committed.
 * any: the user's JSON, of any shape. @param {string} repo @returns {Promise<Record<string, any>>}
 */
async function readSettings(repo) {
  await readCommittedText(join(repo, ".claude/.gitignore"), ".claude/.gitignore");
  const text = await readCommittedText(join(repo, ".claude/settings.json"), ".claude/settings.json");
  if (text === null) return {};
  try { return JSON.parse(text); }
  catch (e) { throw new FactoryError(`.claude/settings.json is not valid JSON (${/** @type {Error} */ (e).message}): fix it, then run this again`); }
}

const LOCAL_SETTINGS = ".claude/settings.local.json";

/** The main checkout's settings.local.json, with the same stops. any: the user's JSON. @param {string} repo @returns {Promise<Record<string, any>>} */
async function readLocalSettings(repo) {
  const text = await readCommittedText(join(repo, LOCAL_SETTINGS), LOCAL_SETTINGS);
  if (text === null) return {};
  /** @type {any} */ let raw;
  try { raw = JSON.parse(text); }
  catch (e) { throw new FactoryError(`${LOCAL_SETTINGS} is not valid JSON (${/** @type {Error} */ (e).message}): fix it, then run this again`); }
  if (!isObject(raw) || (raw.permissions !== undefined && !isObject(raw.permissions)) || !Array.isArray(raw.permissions?.additionalDirectories ?? []))
    throw new FactoryError(`${LOCAL_SETTINGS} must be an object whose permissions.additionalDirectories is a list: fix it, then run this again`);
  return raw;
}

/** It may hold the human's keys: a new one is only theirs to read, an old one keeps its mode. @param {string} repo @param {Record<string, any>} settings */
async function writeLocalSettings(repo, settings) {
  const path = join(repo, LOCAL_SETTINGS);
  await writeJsonAtomic(path, settings, await stat(path).then((s) => s.mode & 0o777, () => 0o600));
}

/** .gitignore does nothing for a file git tracks already. @param {Ctx} ctx @param {string} repo @returns {Promise<string[]>} */
const trackedWarning = async (ctx, repo) => await isTracked(ctx, repo, LOCAL_SETTINGS) ? [`warning: ${untrack(LOCAL_SETTINGS)}`] : [];
const BAND_OFF = "band: off, as you set it (claude plugin enable turns it on)";

/**
 * The repo's .codex/hooks.json; like readSettings, a file that isn't a JSON object with arrays per
 * event, or a link, stops the command before anything is written.
 * any: the user's JSON. @param {string} repo @returns {Promise<Record<string, any>>}
 */
async function readCodexHooks(repo) {
  const text = await readCommittedText(join(repo, ".codex/hooks.json"), ".codex/hooks.json");
  if (text === null) return {};
  /** @type {any} */ let raw;
  try { raw = JSON.parse(text); }
  catch (e) { throw new FactoryError(`.codex/hooks.json is not valid JSON (${/** @type {Error} */ (e).message}): fix it, then run this again`); }
  if (!isObject(raw) || (raw.hooks !== undefined && (!isObject(raw.hooks) || !Object.values(raw.hooks).every(Array.isArray))))
    throw new FactoryError(".codex/hooks.json must be an object whose hooks map each event to a list: fix it, then run this again");
  return raw;
}

/** Out of git: the new versions `factory update` leaves next to hand-edited agents and skills, and the settings of this machine. */
/** @param {string} repo */
async function ignoreLocal(repo) {
  const path = join(repo, ".claude/.gitignore");
  const old = (await readCommittedText(path, ".claude/.gitignore")) ?? "";
  const missing = ["*.kit-new", "settings.local.json", "settings.local.json.*.tmp", "/.claude-plugin/"].filter((name) => !old.split("\n").some((l) => l.trim() === name));
  if (missing.length) await writeTextAtomic(path, `${old}${old && !old.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
}

/** @param {Ctx} ctx @param {string} repo */
async function writeSettings(ctx, repo) {
  await ignoreLocal(repo);
  const places = { repo, wtBase: await worktreeBase(ctx, repo), home: ctx.home };
  // The local file first: the committed one gives up what it takes over.
  await writeLocalSettings(repo, mergeLocalSettings(await readLocalSettings(repo), places));
  await writeJsonAtomic(join(repo, ".claude/settings.json"), mergeSettings(await readSettings(repo), places));
  await writeJsonAtomic(join(repo, ".codex/hooks.json"), mergeCodexHooks(await readCodexHooks(repo)));
}

/** Where Claude Code finds the band of this checkout. Its name is of this machine, so the file is written here and git ignores it. */
const BAND_MANIFEST = ".claude/.claude-plugin/marketplace.json";
const BAND_DIR = ".claude/plugins/factory-band/";
/** @typedef {{warnings: string[], off: boolean}} BandResult off: the human disabled it, and it stays so */

/**
 * Install the band plugin for this checkout (what the kit wrote under .claude/plugins/factory-band):
 * all three commands are safe to repeat. Claude Code runs a cached copy of an installed plugin and
 * `install` keeps it as it was: `update` brings the cache to the kit version just written. They write extraKnownMarketplaces and enabledPlugins, with
 * a path of this machine, into .claude/settings.local.json, so this runs after writeSettings; then an older kit's entries leave settings.json.
 * A failure is only a warning.
 * @param {Ctx} ctx @param {string} repo @returns {Promise<BandResult>}
 */
async function installBand(ctx, repo) {
  const name = bandMarketplace(repo), plugin = `factory-band@${name}`;
  const committed = await readSettings(repo), local = await readLocalSettings(repo);
  // `install` would turn it on again.
  if ((local.enabledPlugins?.[plugin] ?? committed.enabledPlugins?.[plugin]) === false) {
    await writeLocalSettings(repo, { ...local, enabledPlugins: { ...local.enabledPlugins, [plugin]: false } });
    await dropCommittedBand(repo);
    return { warnings: [], off: true };
  }
  const manifest = join(repo, BAND_MANIFEST), other = await readJson(manifest, null);
  if (other !== null && other.owner?.name !== "herdr-factory")
    return { warnings: [`the factory band is not installed: ${BAND_MANIFEST} is not the factory's. Move it, then run factory update`], off: false };
  await writeJsonAtomic(manifest, { name, owner: { name: "herdr-factory" }, description: "The factory band plugin of this checkout.",
    plugins: [{ name: "factory-band", source: "./plugins/factory-band", description: "The factory band above the prompt." }] });
  const add = ["plugin", "marketplace", "add", join(repo, ".claude"), "--scope", "local"];
  const install = ["plugin", "install", plugin, "--scope", "local"];
  const refresh = ["plugin", "update", plugin, "--scope", "local"];
  /** @type {(args: string[]) => Promise<import("../ctx.js").RunResult>} */
  const claude = (args) => ctx.run("claude", args, { cwd: repo }).catch(() => ({ code: 127, stdout: "", stderr: "" }));
  for (const args of [add, install, refresh]) {
    const r = await claude(args);
    if (r.code === 0) continue;
    const problem = r.code === 127 ? "claude is not installed" : (r.stderr || r.stdout).trim().split("\n")[0] || `exit ${r.code}`;
    return { warnings: [`the factory band is not installed (${problem}): run \`claude ${add.join(" ")}\`, \`claude ${install.join(" ")}\` and \`claude ${refresh.join(" ")}\` in ${repo}`], off: false };
  }
  // An older kit installed it at project scope: Claude Code would list it twice. When this fails, only the second entry stays.
  if (committed.enabledPlugins?.[plugin] !== undefined) await claude(["plugin", "uninstall", plugin, "--scope", "project"]);
  await dropCommittedBand(repo);
  return { warnings: [], off: false };
}

/** @param {string} repo */
async function dropCommittedBand(repo) {
  const settings = await readSettings(repo), without = withoutBand(settings);
  if (JSON.stringify(without) !== JSON.stringify(settings)) await writeJsonAtomic(join(repo, ".claude/settings.json"), without);
}

/**
 * installBand, unless a band file differs from the kit (changed by hand, e.g. on a job branch):
 * then the band is not installed from it and the warning says how to settle it.
 * @param {Ctx} ctx @param {string} repo @param {KitResult} kit @returns {Promise<BandResult>}
 */
async function installKitBand(ctx, repo, kit) {
  const edited = [...kit.conflicts.map((c) => c.path), ...kit.edited].filter((p) => p.startsWith(BAND_DIR));
  if (!edited.length) return installBand(ctx, repo);
  return { warnings: [`band files changed by hand: ${edited.join(", ")} – the band was not installed: run factory update --force, `
    + "or merge the .kit-new files and delete them first"], off: false };
}

/**
 * project.json as written, with maxChecks as queues.long.slots: the same number, in the same place of the file. A `slots` that is
 * there wins, as it did before. @param {import("../project-file.js").RawProject} raw
 */
function withoutMaxChecks(raw) {
  const queues = { ...raw.queues, long: { ...raw.queues?.long } };
  queues.long.slots ??= raw.maxChecks;
  return Object.fromEntries(Object.entries(raw).flatMap(([key, value]) => key === "queues" ? [[key, queues]]
    : key !== "maxChecks" ? [[key, value]] : "queues" in raw ? [] : [["queues", queues]]));
}

/**
 * What factory update changes in project.json: the queue and the VM size of each test and e2e step that has none and whose runs are known, and an outdated
 * maxChecks. A file with nothing to change is not rewritten. Not committed: it goes into the human's commit after the update.
 * @param {Ctx} ctx @param {string} repo @param {boolean} dryRun
 */
async function updateProject(ctx, repo, dryRun) {
  const config = await loadConfig(repo);
  const file = await readProjectFile(repo);
  const maxChecks = config.maxChecks === undefined ? null : config.queues.long.slots;
  const raw = maxChecks === null ? file.raw : withoutMaxChecks(file.raw);
  const missing = missingQueues(raw, await measuredSteps(repo, config));
  fillQueues(raw, missing);
  const sizes = missingSizes(raw, await measuredSizes(ctx, repo, config));
  fillSizes(raw, sizes);
  if (!dryRun && (missing.length || sizes.length || maxChecks !== null)) await writeProjectFile(repo, { ...file, raw });
  return {
    queues: missing.map((s) => ({ component: s.component, step: s.kind, queue: s.fits, seconds: s.median })), sizes: sizesData(sizes), maxChecks,
    lines: [...(missing.length ? [`${dryRun ? "would write queues" : "queues written"} to factory/project.json: ${queuesLine(missing)}`] : []),
      ...(sizes.length ? [`${dryRun ? "would write sizes" : "sizes written"} to factory/project.json: ${sizesLine(sizes)}`] : []),
      ...(maxChecks !== null ? [`${dryRun ? "would move maxChecks" : "maxChecks moved"} to queues.long.slots (${maxChecks})`] : [])],
  };
}

/** @param {KitResult} r */
function kitSummary(r) {
  const lines = [];
  for (const [label, list] of /** @type {const} */ ([["created", r.created], ["updated", r.updated], ["removed", r.removed]]))
    if (list.length) lines.push(`${label}: ${list.join(", ")}`);
  for (const c of r.conflicts)
    lines.push(c.newPath ? `changed by hand, kept: ${c.path} – the new version is in ${c.newPath}; merge it, then delete it (or factory update --force)`
      : `no longer part of the kit, kept because it was changed by hand: ${c.path}`);
  return lines;
}

/** @param {Ctx} ctx @param {{templatesDir?: string, mod?: boolean}} [opts] @returns {Promise<import("../cli.js").CommandResult>} */
export async function init(ctx, { templatesDir = TEMPLATES_DIR, mod = true } = {}) {
  // A brand-new tool starts in a plain folder: make it a repo first.
  if ((await ctx.run("git", ["rev-parse", "--git-dir"], { cwd: ctx.cwd })).code !== 0)
    await git(ctx, ["init", "-q", "-b", "main"], ctx.cwd);
  else {
    // A new tool in a subfolder of another repo would set up that repo instead: refuse.
    const top = (await git(ctx, ["rev-parse", "--show-toplevel"], ctx.cwd)).trim();
    if (await realpath(top) !== await realpath(ctx.cwd))
      throw new FactoryError(`this folder is inside the git repo ${top}: run factory init there, or run git init here first `
        + "for a repo of its own", 2);
  }
  const repo = await repoRoot(ctx);
  await readSettings(repo);
  await readLocalSettings(repo);
  await readCodexHooks(repo);
  const configPath = join(repo, "factory/project.json");
  /** @type {string[]} */
  let notes = [];
  let config;
  if (await exists(configPath)) config = await loadConfig(repo);
  else {
    ({ config, notes } = await detect(ctx, repo));
    // Without the default queues: a value in the file counts as the human's, and factory update fills only what is missing.
    const components = Object.fromEntries(Object.entries(config.components).map(([name, c]) => [name, { ...c, queue: undefined }]));
    // Where VMs can run the checks are meant to: written, but off until factory vm try is green.
    const vm = await vmReady(ctx).then(() => true, () => false) && Object.keys(components).length ? await vmFor(ctx, repo, config) : null;
    const { vmOff: _, ...settings } = config;
    await writeJsonAtomic(configPath, { ...settings, components, vm: vm?.vm });
    notes.push(...vm ? [...vm.notes, "vm in factory/project.json is still off: after the first commit run factory vm try, then factory vm on"] : []);
  }
  const vars = templateVars(config, VERSION);
  const kit = await applyKit(ctx, repo, { templatesDir, vars });
  /** @type {string[]} */
  const createdProject = [];
  for (const [src, dest] of PROJECT_FILES)
    if (!(await exists(join(repo, dest)))) {
      await writeTextAtomic(join(repo, dest), render(await readFile(join(templatesDir, "project", src), "utf8"), vars));
      createdProject.push(dest);
    }
  await writeSettings(ctx, repo);
  const band = await installKitBand(ctx, repo, kit);
  const tracked = await trackedWarning(ctx, repo);
  let panel = "";
  if (mod) {
    try { panel = `panel: ${(await installMod(ctx)).path}`; }
    catch (e) { panel = `panel not installed: ${/** @type {Error} */ (e).message} (try factory mod install)`; }
  }
  const hints = await settingsHints(ctx);
  // Off unless the human turns it on: a log holds whatever the agents read. A second init leaves it as it is.
  const log = await exists(join(repo, "factory/log.on")) ? await turnLogOn(ctx, repo) : { on: false, problem: null, warnings: [] };
  const text = [
    `Factory ${VERSION} in ${repo}`, ...notes.map((n) => `note: ${n}`), ...kitSummary(kit),
    band.warnings.length ? `warning: ${band.warnings[0]}` : band.off ? BAND_OFF : "band: installed (this checkout)", ...tracked,
    createdProject.length ? `project files: ${createdProject.join(", ")}` : "", panel, ...hints,
    log.on ? "logging: on (factory log off turns it off)" : log.problem ? `logging: off – ${log.problem}`
      : "logging: off (factory log on records everything the agents read and print, also secrets, in git-ignored files)",
    ...log.warnings.map((w) => `warning: ${w}`),
    "", "Next:",
    "  1. Check factory/project.json (components, commands, reviewers).",
    "  2. git add .claude .codex/hooks.json .agents/skills/factory factory && git commit -m \"Set up the factory\"",
    "  3. In a herdr terminal in this repo: claude, then /factory setup",
  ].filter((l, i, a) => l !== "" || a[i - 1] !== "");
  return { code: kit.conflicts.length ? 3 : 0, data: { repo, config, notes, kit, createdProject, hints, log: log.on, band }, text: text.join("\n") };
}

/** @param {Ctx} ctx @param {{templatesDir?: string, force?: boolean, dryRun?: boolean}} [opts] @returns {Promise<import("../cli.js").CommandResult>} */
export async function update(ctx, { templatesDir = TEMPLATES_DIR, force = false, dryRun = false } = {}) {
  const repo = await repoRoot(ctx);
  const config = await loadConfig(repo);
  await readSettings(repo);
  await readLocalSettings(repo);
  await readCodexHooks(repo);
  await readProjectFile(repo);
  const kit = await applyKit(ctx, repo, { templatesDir, vars: templateVars(config, VERSION), force, dryRun });
  if (!dryRun) await writeSettings(ctx, repo);
  const project = dryRun ? await updateProject(ctx, repo, true) : await lockProjectFile(repo, () => updateProject(ctx, repo, false));
  const band = dryRun ? { warnings: [], off: false } : await installKitBand(ctx, repo, kit);
  const tracked = dryRun ? [] : await trackedWarning(ctx, repo);
  const watch = dryRun ? null : await restartWatch(ctx, repo);
  const lines = [...kitSummary(kit), ...project.lines];
  // A running Claude session keeps the band it loaded; it draws the new one only after a reload.
  // (With a band warning nothing was installed, so the warning line stands alone.)
  const bandChanged = !dryRun && [...kit.created, ...kit.updated, ...kit.removed].some((p) => p.startsWith(BAND_DIR));
  const installed = `band: installed (this checkout)${bandChanged ? "; type /reload-plugins in Claude sessions running in this repo" : ""}`;
  return { code: kit.conflicts.length ? 3 : 0, data: { repo, kit, queues: project.queues, sizes: project.sizes, maxChecks: project.maxChecks, band: { ...band, changed: bandChanged }, watch },
    text: [`Factory ${VERSION}${dryRun ? " (dry run)" : ""}`, ...(lines.length ? lines : ["everything is current"]),
      ...(dryRun ? [] : [band.warnings.length ? `warning: ${band.warnings[0]}` : band.off ? BAND_OFF : installed, ...tracked]),
      ...(watch?.restarted ? ["watch: restarted"] : watch?.warning ? [`warning: ${watch.warning}`] : [])].join("\n") };
}

register("init", {
  summary: "Set up the factory in this repo: detect the stack, write project.json and the managed files",
  usage: "factory init [--no-mod]",
  options: { "no-mod": { type: "boolean" } },
  run: (ctx, { values }) => init(ctx, { mod: !values["no-mod"] }),
});

register("update", {
  summary: "Bring the managed files up to this CLI's version (never overwrites a hand edit)",
  usage: "factory update [--force] [--dry-run]",
  options: { force: { type: "boolean" }, "dry-run": { type: "boolean" } },
  run: (ctx, { values }) => update(ctx, { force: !!values.force, dryRun: !!values["dry-run"] }),
});

