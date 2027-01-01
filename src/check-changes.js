// The check changes of a job: what its committed factory/project.json weakens or adds against main
// where the job branched, and every .gitattributes it changes. Only the human approves a weakened
// check: in the spec check (JOB/spec.md's `## Check changes` as factory hold … spec check showed it,
// stored as approvedCheckChanges by factory approve) or after an ESCALATE. Read from commits only, so
// factory gate (ref HEAD) and factory merge (the tip it merges) see the same thing; main's own later
// changes are not the job's. And the other way round: the steps whose command main has changed since the
// branch left it, which factory check does not run any more (outdatedSteps).
import { posix } from "node:path";
import { stepKey, stepsFor } from "./affected.js";
import { FactoryError } from "./errors.js";
import { BRANCHES, addedChecks, jobVm, validateConfig, weakenedChecks } from "./config.js";
import { git } from "./repo.js";

/** `never`: no job may change it, the human's approval of the job does not help. @typedef {{key: string, before: string, after: string, never?: true}} Change */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */
/** @typedef {import("./affected.js").Step} Step */

const FIELDS = ["setup", "build", "test", "e2e", "gate", "paths", "shared", "rerun", "inTask", "pick"];

/** A value as the human reads it: JSON, "none" when absent. @param {unknown} v */
const shown = (v) => v === undefined || v === null ? "none" : JSON.stringify(v);

/**
 * The value at a key weakenedChecks or addedChecks names ("components.core.test",
 * "components.core removed", "lanes.docs", "gate"). @param {ProjectConfig} config @param {string} key
 */
function valueAt(config, key) {
  const path = key.replace(/ removed$/, "");
  if (path.startsWith("components.")) {
    const rest = path.slice("components.".length);
    const dot = rest.lastIndexOf(".");
    const field = dot > 0 ? rest.slice(dot + 1) : "";
    if (FIELDS.includes(field) && !(rest in config.components))
      return /** @type {Record<string, unknown>|undefined} */ (config.components[rest.slice(0, dot)])?.[field];
    return config.components[rest];
  }
  /** @type {unknown} */
  let v = { ...config, vm: config.vm ?? config.vmOff };
  for (const part of path.split(".")) v = v && typeof v === "object" ? /** @type {Record<string, unknown>} */ (v)[part] : undefined;
  return v;
}

/** factory/project.json at `rev`, or null when that commit has none. @param {import("./ctx.js").Ctx} ctx @param {string} cwd @param {string} rev */
async function configAt(ctx, cwd, rev) {
  const r = await ctx.run("git", ["show", `${rev}:factory/project.json`], { cwd });
  return r.code === 0 ? r.stdout : null;
}

/**
 * main's committed config, or null when it has none or a broken one. REPO's own file may hold an uncommitted edit.
 * @param {import("./ctx.js").Ctx} ctx @param {string} cwd @param {string} main main's sha @returns {Promise<ProjectConfig|null>}
 */
export async function mainConfigAt(ctx, cwd, main) {
  const text = await configAt(ctx, cwd, main);
  try { return text === null ? null : validateConfig(JSON.parse(text)); }
  catch { return null; }
}

/**
 * The VMs of a job's checks (jobVm); null: they run on this machine, because main has none, or has turned them off, or the branch is older than main's. A worktree that has
 * turned main's off itself gets exit 3 until the human has approved that: nothing runs on this machine that was meant for a VM.
 * @param {import("./ctx.js").Ctx} ctx
 * @param {{dir: string, main: ProjectConfig|null, config: ProjectConfig, job: import("./board.js").Job}} of `dir`: the checked worktree; `main`: REPO's config, null: nobody can read it
 * @returns {Promise<import("./config.js").VmSettings|null>}
 */
export async function vmOfJob(ctx, { dir, main, config, job }) {
  const began = async () => {
    const base = await ctx.run("git", ["merge-base", `refs/heads/${main?.mainBranch}`, "HEAD"], { cwd: dir });
    return base.code === 0 ? (await mainConfigAt(ctx, dir, base.stdout.trim()))?.vm : null;
  };
  // Off counts at once, also for open jobs. Only a job that turns them on itself has to show that its checks run there.
  if (config.vm && main?.vmOff && await began()) {
    ctx.err("the main branch has turned `vm` off since this branch began: this runs on this machine itself");
    return null;
  }
  if (config.vm || !main?.vm) return jobVm(main, config);
  if (await began() && !job.approvedCheckChanges?.includes("vm removed"))
    throw new FactoryError("factory/project.json in this worktree has turned `vm` off, and in the main branch it is on: put it back as it is there. A tool that is missing in the VM goes into vm.setup; only the human moves checks back to this machine", 3);
  ctx.err("this branch is older than the main branch's `vm`: this runs on this machine itself until the branch has main in it (factory job rebase)");
  return null;
}

/**
 * The keys (stepKey) of every step the committed config at `rev` has, or null when it has none or a broken one.
 * @param {import("./ctx.js").Ctx} ctx @param {string} cwd @param {string} rev a sha or a full ref @returns {Promise<Set<string>|null>}
 */
export async function stepKeysAt(ctx, cwd, rev) {
  const config = await mainConfigAt(ctx, cwd, rev);
  return config && new Set(stepsFor(config, [], { full: true }).map(stepKey));
}

/**
 * The steps whose command main had where HEAD left it and has no more: main changed it since, the checked code still has the
 * old one. A command the branch changed itself is not among them: main never had it. [] when main or that commit has no valid project.json.
 * A job that builds on another one can have left main at two commits. git names the newest of them first, which says nothing about
 * the command: one that any of them has counts.
 * @param {import("./ctx.js").Ctx} ctx @param {string} cwd the checked worktree @param {Step[]} steps
 * @param {string} main main's sha (mainSha in src/repo.js) @returns {Promise<Step[]>}
 */
export async function outdatedSteps(ctx, cwd, steps, main) {
  if (!steps.length) return [];
  const now = await stepKeysAt(ctx, cwd, main);
  if (!now) return [];
  const bases = (await git(ctx, ["merge-base", "--all", main, "HEAD"], cwd)).trim().split("\n");
  const before = await Promise.all(bases.map((base) => stepKeysAt(ctx, cwd, base)));
  return steps.filter((st) => !now.has(stepKey(st)) && before.some((keys) => keys?.has(stepKey(st))));
}

/**
 * The check changes `ref` makes against main as of their merge base.
 * @param {import("./ctx.js").Ctx} ctx @param {string} cwd a checkout that has both commits
 * @param {string} ref the job's commit (HEAD in its worktree, the tip factory merge merges, refs/heads/<branch>)
 * @param {string} main main's sha (mainSha in src/repo.js), never the short branch name a tag can shadow
 * @returns {Promise<{weakened: Change[], added: Change[]}>}
 */
export async function checkChanges(ctx, cwd, ref, main) {
  const base = (await git(ctx, ["merge-base", main, ref], cwd)).trim();
  /** @type {Change[]} */
  const weakened = [];
  /** @type {Change[]} */
  const added = [];
  const mainConfig = await mainConfigAt(ctx, cwd, base);
  // A broken main config protects nothing. While main has no components the walking skeleton writes the first checks: nothing to weaken.
  if (mainConfig && Object.keys(mainConfig.components).length) {
    const jobText = await configAt(ctx, cwd, ref);
    // Deleted, or factory/ committed as a link or file: every check of main is gone.
    if (jobText === null) weakened.push({ key: "factory/project.json", before: "present", after: "none", ...(mainConfig.releaseBranch === null ? {} : { never: /** @type {const} */ (true) }) });
    else {
      /** @type {ProjectConfig} */
      let job;
      try { job = validateConfig(JSON.parse(jobText)); }
      catch (e) {
        throw new FactoryError(`factory/project.json at ${ref.replace(/^refs\/heads\//, "")} is not valid (${/** @type {Error} */ (e).message.replace(/\s*\n\s*/g, "; ")}): the lead fixes it on the job branch and commits`, 3);
      }
      const m = /** @type {ProjectConfig} */ (mainConfig);
      const change = (/** @type {string} */ key) => ({ key, before: shown(valueAt(m, key)), after: shown(valueAt(job, key)) });
      // A project with staging has its two branches from `factory staging on`: a job that moves one would merge past every check.
      const isNever = (/** @type {string} */ key) => BRANCHES.some((b) => b === key) && (m.releaseBranch ?? job.releaseBranch) !== null;
      weakened.push(...weakenedChecks(m, job).map((key) => ({ ...change(key), ...(isNever(key) ? { never: /** @type {const} */ (true) } : {}) })));
      added.push(...addedChecks(m, job).map(change));
    }
  }
  // A .gitattributes can turn off diffs and merges or add filters: like a weaker check, in any folder.
  const diff = (await git(ctx, ["-c", "core.quotePath=false", "diff", "--name-status", "-z", "--no-renames", base, ref, "--"], cwd)).split("\0");
  for (let i = 0; i + 1 < diff.length; i += 2) {
    const [status, path] = [diff[i], diff[i + 1]];
    if (!status || posix.basename(path) !== ".gitattributes") continue;
    weakened.push({ key: `gitattributes:${path}`, before: status === "A" ? "none" : "present",
      after: status === "D" ? "none" : status === "A" ? "added" : "changed" });
  }
  return { weakened, added };
}

/**
 * The keys JOB/spec.md's `## Check changes` section lists, with their reason: lines "- `<key>` – why", up
 * to the next `## ` heading; "None." or no section: none. HTML comments are dropped first (an unclosed one
 * hides the rest, as when rendered): a hidden section never wins over the one the human reads.
 * @param {string} specText @returns {{key: string, why: string}[]}
 */
export function specCheckChanges(specText) {
  const lines = specText.replace(/<!--[\s\S]*?(?:-->|$)/g, "").split(/\r?\n/);
  const at = lines.findIndex((l) => /^## Check changes\s*$/.test(l));
  if (at < 0) return [];
  /** @type {{key: string, why: string}[]} */
  const entries = [];
  for (const l of lines.slice(at + 1)) {
    if (l.startsWith("## ")) break;
    const m = /^\s*[-*]\s+`([^`]+)`\s*(?:[–—-]\s*)?(.*)$/.exec(l);
    if (m && !entries.some((e) => e.key === m[1])) entries.push({ key: m[1], why: m[2].trim() });
  }
  return entries;
}

/** The changes whose key the human has not approved. @param {Change[]} changes @param {string[]|undefined} approved */
export const unapproved = (changes, approved) => changes.filter((c) => c.never || !(approved ?? []).includes(c.key));
/** What nobody can approve, as a problem; null: none. @param {Change[]} changes */
export const neverText = (changes) => {
  const keys = changes.filter((c) => c.never).map((c) => c.key);
  return keys.length ? `no job may change ${keys.join(" or ")}${keys[0].includes("/") ? "" : " in factory/project.json"}: the lead takes that back on the job branch and commits` : null;
};

/** "`<key>`: <before> → <after>", for decision.md and the gate's problems. @param {Change} c */
export const formatChange = (c) => `\`${c.key}\`: ${c.before} → ${c.after}`;
