// factory/project.json: load it, check it, fill in the defaults.
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { FactoryError } from "./errors.js";
import { isObject, isStrings, oneLine } from "./files.js";

/** @typedef {"short"|"mid"|"long"} Queue */
/** @typedef {{test?: string|null, e2e?: string|null}} Rerun per step the command that runs only what failed; null: off, the whole step runs again */
/** @typedef {{paths: string[], setup: string|null, build: string|null, gate: string[], test: string|null, e2e: string|null,
 *   queue: {gate: Queue, test: Queue, e2e: Queue}, size: {test?: Size, e2e?: Size}, rerun: Rerun|null, pick: {e2e: boolean}, inTask: InTask, shared: string[]|null}} Component
 *   `shared`: the part of `paths` the component only uses and another one owns (src/needs.js), null: nobody has said; `queue`: where each kind of step waits; `build`: compiles the tests without running them, `size`: how large the VM of a step is (both only with
 *   `vm`); `pick`: does the check of a task run only the tests its changes can concern (src/ui-run.js) */
/** How large a VM is (src/vm-pool.js has the cores and the memory). @typedef {"small"|"medium"|"large"} Size */
/** The VMs the checks run in. `setup`: installs the tools, as root, once per base; `start`: runs in the background of each VM, a layer holds no processes;
 *  `network`: public is the internet without the local network; `env`: the variables of this machine a step gets, by name.
 *  @typedef {{image: string, setup: string[], start: string[], network: "public"|"all"|"off", user: "factory"|"root", env: string[], diskGb: number, buildSize: Size}} VmSettings */
/** What the check of a task does with a step, whatever its budget says (src/task-budget.js). @typedef {{test?: "always"|"never", e2e?: "always"|"never"}} InTask */
/** @typedef {{always?: boolean, paths?: string[]}} ReviewerRule */
/** @typedef {{dir: string, lock: string|null}} SeedEntry */
/**
 * @typedef {object} ProjectConfig
 * @property {1} version
 * @property {string} mainBranch the branch every job starts from and merges into
 * @property {string|null} releaseBranch the one the human uses, changed only by a release (src/release.js); null: there is no staging, mainBranch is that branch
 * @property {{every: number}} staging after so many merges mainBranch is checked as a whole (src/staging.js)
 * @property {{steps: {name: string, command: string}[]}} release what only the check of a release runs
 * @property {number} maxParallel
 * @property {number} [maxChecks] outdated: queues.long.slots when that is missing; there only when the file sets it
 * @property {Record<Queue, {slots: number, minutes: number}>} queues   steps that run at once on this machine, and the time limit of one run
 * @property {boolean} tempInRam test steps have their temp folder in RAM when the machine has room (src/ram-temp.js)
 * @property {number} minFreeGb a mid or long step waits for this much free memory while another one runs; 0: no such wait
 * @property {number} taskBudget minutes of test steps in the check of a task, the others are left for the job's check; 0: no such budget
 * @property {VmSettings|null} vm null: the checks run on this machine
 * @property {VmSettings|null} vmOff the same with `on: false`: only `factory vm` reads it, the checks run on this machine
 * @property {{vm: boolean}} live does factory live run in a VM too
 * @property {number} maxLive app runs (live environments) at once on this machine
 * @property {Record<string, Component>} components
 * @property {string[]} gate
 * @property {string[]} ignore   files that count for no component (docs): a change of only these runs just the repo gate
 * @property {Record<string, ReviewerRule>} reviewers
 * @property {SeedEntry[]} seed
 * @property {string|null} screenshots
 * @property {Record<string, string>} models
 * @property {Record<string, ClaudeEffort>} effort   the project's own efforts per role (keys of DEFAULT_MODELS)
 * @property {string[]} hotspots   files two parallel jobs must not both change (factory overlap)
 * @property {string[]|null} critical   the places where a fault costs most: rights, secrets, deletion, backup (src/risk.js); null: nobody has said, [] : none, on purpose
 * @property {Record<string, {paths: string[]}>} lanes   review focus by diff: docs (all files match), migrations, perf (any file)
 * @property {{render: string|null}} design   the design check: `render` screenshots one artboard
 *   (`{html}`, `{png}`, `{width}`, `{height}`), run by factory design render
 * @property {{start: string}} [app]   how factory app starts the app for a manual check (`{dataDir}`: its data folder)
 */

/** @type {Queue[]} */
export const QUEUE_KEYS = ["short", "mid", "long"];

/** @type {Record<Queue, {slots: number, minutes: number}>} */
export const DEFAULT_QUEUES = { short: { slots: 4, minutes: 10 }, mid: { slots: 2, minutes: 20 }, long: { slots: 2, minutes: 30 } };

/** The queue of a component's step when the file names none. @type {Component["queue"]} */
export const DEFAULT_STEP_QUEUE = { gate: "short", test: "long", e2e: "long" };

/** @type {Size[]} */
export const SIZE_KEYS = ["small", "medium", "large"];
export const NETWORKS = ["public", "all", "off"];

/** In the order the panel shows them. */
export const REVIEWER_KEYS = ["security", "ux", "ui", "code", "architecture"];

/** @type {Record<string, string>} */
export const REVIEWER_AGENTS = Object.fromEntries(REVIEWER_KEYS.map((k) =>
  [k, k === "architecture" ? "factory-architect" : `factory-${k}-reviewer`]));

/** The preset role per review lane. The architecture review has its own (architecture-reviewer), so it can run on
 *  another model than the architect's planning. @type {Record<string, string>} */
export const REVIEWER_ROLES = Object.fromEntries(REVIEWER_KEYS.map((k) => [k, `${k}-reviewer`]));

/** The preset role per key of a codex reviewer's terminal (jobNames().rev, factory agent start): the review lanes,
 *  the approver and the spec review. @type {Record<string, string>} */
export const REV_ROLES = { ...REVIEWER_ROLES, approver: "approver", spec: "spec-reviewer" };

/** @type {Record<string, string>} */
export const DEFAULT_MODELS = { lead: "sonnet", developer: "opus", "spec-writer": "opus", architect: "opus",
  security: "opus", approver: "opus", code: "sonnet", ux: "sonnet", ui: "sonnet", "capability-planner": "opus",
  designer: "opus", recon: "sonnet", "spec-reviewer": "opus", debugger: "opus" };

/** @typedef {"low"|"medium"|"high"|"xhigh"|"max"} ClaudeEffort */

/** The effort levels Claude Code knows. @type {ClaudeEffort[]} */
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** Effort per role of the Claude agents, same keys as DEFAULT_MODELS. @type {Record<string, ClaudeEffort>} */
export const DEFAULT_EFFORT = { lead: "medium", developer: "medium", "spec-writer": "medium", architect: "medium",
  security: "high", approver: "medium", code: "medium", ux: "medium", ui: "medium", "capability-planner": "medium",
  designer: "medium", recon: "medium", "spec-reviewer": "high", debugger: "high" };

/** Files that count for no component (docs): a change of only these runs just the repo gate. */
export const DEFAULT_IGNORE = ["**/*.md", "**/*.mdx"];

/** Files where parallel jobs collide in ways git can't merge well: schemas and shared types. No manifests: git merges them almost always. */
export const DEFAULT_HOTSPOTS = ["**/migrations/**", "**/*.d.ts", "**/types.*"];

const MANIFESTS = ["package.json", "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb",
  "Cargo.toml", "Cargo.lock", "go.mod", "go.sum", "pyproject.toml", "poetry.lock", "uv.lock",
  "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"];
/** Is the path (or glob) a manifest or lockfile, by its file name? @param {string} path */
export const isManifest = (path) => MANIFESTS.includes(path.split("/").at(-1) ?? "");

/** Review lanes: what a diff needs beyond the usual review. */
export const LANE_KEYS = ["docs", "migrations", "perf"];
/** @type {Record<string, {paths: string[]}>} */
export const DEFAULT_LANES = { docs: { paths: ["**/*.md", "**/*.mdx", "docs/**"] },
  migrations: { paths: ["**/migrations/**", "**/*.sql"] }, perf: { paths: [] } };

/** The `vm` of the file with its defaults; null when it has none. @param {any} raw parsed JSON @param {(path: string, msg: string) => void} bad @returns {VmSettings|null} */
function vmSettings(raw, bad) {
  if (raw == null) return null;
  if (!isObject(raw)) { bad("vm", "must be an object"); return null; }
  const { image, setup = [], start = [], network = "public", user = "factory", env = [], diskGb = 100, buildSize = "large", on = true, ...rest } = /** @type {Record<string, any>} */ (raw);
  for (const key of Object.keys(rest)) bad(`vm.${key}`, "unknown key (use on, image, setup, start, network, user, env, diskGb, buildSize)");
  // It becomes a word of a command line: never an option.
  if (typeof image !== "string" || !/^\w[\w./:@-]*$/.test(image)) bad("vm.image", "must be the name of an image, such as fedora:43");
  if (!isStrings(setup)) bad("vm.setup", "must be an array of strings");
  if (!isStrings(start)) bad("vm.start", "must be an array of strings");
  if (!NETWORKS.includes(network)) bad("vm.network", `must be one of ${NETWORKS.join(", ")}`);
  if (user !== "factory" && user !== "root") bad("vm.user", "must be factory or root");
  if (!isStrings(env) || !env.every((name) => /^[A-Za-z_]\w*$/.test(name))) bad("vm.env", "must be an array of names of variables");
  if (!Number.isInteger(diskGb) || diskGb < 10) bad("vm.diskGb", "must be an integer ≥ 10");
  if (!SIZE_KEYS.includes(buildSize)) bad("vm.buildSize", `must be one of ${SIZE_KEYS.join(", ")}`);
  if (typeof on !== "boolean") bad("vm.on", "must be true or false");
  return { image, setup, start, network, user, env, diskGb, buildSize };
}

/** One cargo command that runs tests, and nothing else on its line. */
const CARGO_TEST = /^((?:cd [\w./-]+ && )?cargo (?:\+[\w.-]+ )?test\b[^;&|<>`$()\n]*)$/;
/**
 * What compiles a component's tests without running them: its `build`, else the plain `cargo test` of a step with `--no-run`.
 * @param {Pick<Component, "build"|"test"|"e2e">} component @returns {string[]}
 */
export function buildsOf({ build, test, e2e }) {
  if (build) return [build];
  const derived = [test, e2e].flatMap((command) => {
    const [, all] = CARGO_TEST.exec(command?.trim() ?? "") ?? [], own = all?.split(/ -- | --$/)[0].trim();
    return own && !/ --(?:no-run|doc)\b/.test(own) ? [`${own} --no-run`] : [];
  });
  return [...new Set(derived)];
}

/** `cargo test` or `cargo nextest` where a shell starts a command. */
const STARTS_TESTS = /(?:^|[;&|({"'\n]|\b(?:then|do|else|exec|env|time)\s)\s*(?:\w+=\S*\s+)*cargo\s+(?:\+\S+\s+)?(?:-\S+\s+)*(?:test|nextest)\b(?![\w-])/;
/** Components with such a step and no build, as nobody can make one of their command: each test VM compiles everything then. @param {ProjectConfig} config @returns {string|null} what the human is told */
export function coldTests({ components }) {
  const isCold = (/** @type {string|null} */ command) => !!command && STARTS_TESTS.test(command) && !CARGO_TEST.test(command.trim());
  const names = Object.entries(components).flatMap(([name, c]) => !buildsOf(c).length && [c.test, c.e2e].some(isCold) ? [name] : []);
  return names.length ? `${names.map(oneLine).join(", ")}: no warm build, so each test VM compiles everything: set components.<name>.build in factory/project.json to what compiles the tests, such as cargo test --workspace --no-run` : null;
}

/**
 * The VMs of a job's checks: what is in them comes with the job's code, as its commands do, and needs the human's OK (weakenedChecks). What they
 * reach of this machine and its network, and how much of it the build takes, is main's alone, also while main has them off.
 * @param {ProjectConfig|null} main @param {ProjectConfig} job @returns {VmSettings|null}
 */
export function jobVm(main, job) {
  if (!job.vm) return null;
  const { network, user, env, buildSize } = main?.vm ?? main?.vmOff ?? { ...job.vm, network: /** @type {const} */ ("public"), user: /** @type {const} */ ("factory"), env: [] };
  return { ...job.vm, network, user, env, buildSize };
}

/** As git check-ref-format would say, for a name this tool pushes to or writes into a hook. @param {unknown} v @returns {v is string} */
const isBranchName = (v) => typeof v === "string" && /^[^\s\x00-\x1f\x7f~^:?*[\\]+$/.test(v) && !/^[-/]|\/$|\/\/|\.\.|@\{|\.$|^@$/.test(v) && v.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));

/** @param {unknown} raw @returns {ProjectConfig} */
export function validateConfig(raw) {
  /** @type {string[]} */
  const problems = [];
  const bad = (/** @type {string} */ path, /** @type {string} */ msg) => problems.push(`${path}: ${msg}`);
  if (!isObject(raw)) throw new FactoryError("factory/project.json: must be a JSON object");
  // any: parsed JSON, every field is checked below before it is used.
  const r = /** @type {Record<string, any>} */ (raw);

  if (r.version !== 1) bad("version", "must be 1");
  const mainBranch = r.mainBranch ?? "main";
  if (typeof mainBranch !== "string" || !mainBranch) bad("mainBranch", "must be a branch name");
  const releaseBranch = r.releaseBranch ?? null;
  if (releaseBranch !== null) {
    if (!isBranchName(releaseBranch)) bad("releaseBranch", "must be a branch name");
    else if (releaseBranch === mainBranch) bad("releaseBranch", "must be another branch than mainBranch");
    if (typeof mainBranch === "string" && mainBranch && !isBranchName(mainBranch)) bad("mainBranch", "must be a branch name");
  }
  const staging = { every: r.staging?.every ?? 10 };
  if (r.staging != null && !isObject(r.staging)) bad("staging", "must be an object");
  else {
    for (const key of Object.keys(r.staging ?? {})) if (key !== "every") bad(`staging.${key}`, "unknown key (use every)");
    if (!Number.isInteger(staging.every) || staging.every < 1 || staging.every > 50) bad("staging.every", "must be an integer from 1 to 50");
  }
  const release = { steps: r.release?.steps ?? [] };
  if (r.release != null && !isObject(r.release)) bad("release", "must be an object");
  else {
    for (const key of Object.keys(r.release ?? {})) if (key !== "steps") bad(`release.${key}`, "unknown key (use steps)");
    const isText = (/** @type {unknown} */ v) => typeof v === "string" && v.trim() !== "";
    if (!Array.isArray(release.steps) || !release.steps.every((/** @type {unknown} */ st) => isObject(st) && isText(st.name) && isText(st.command)))
      bad("release.steps", 'must be an array of {"name": string, "command": string}');
    else if (new Set(release.steps.map((/** @type {{name: string}} */ st) => st.name)).size < release.steps.length) bad("release.steps", "two steps have the same name");
  }
  const maxParallel = r.maxParallel ?? 3;
  if (!Number.isInteger(maxParallel) || maxParallel < 1) bad("maxParallel", "must be an integer ≥ 1");
  const maxChecks = r.maxChecks ?? undefined;
  if (maxChecks !== undefined && (!Number.isInteger(maxChecks) || maxChecks < 1)) bad("maxChecks", "must be an integer ≥ 1");
  const maxLive = r.maxLive ?? 1;
  if (!Number.isInteger(maxLive) || maxLive < 1) bad("maxLive", "must be an integer ≥ 1");

  const queues = structuredClone(DEFAULT_QUEUES);
  if (maxChecks !== undefined) queues.long.slots = maxChecks;
  if (r.queues != null && !isObject(r.queues)) bad("queues", "must be an object");
  else for (const [name, q] of Object.entries(r.queues ?? {})) {
    const at = `queues.${name}`;
    const key = QUEUE_KEYS.find((k) => k === name);
    if (!key) { bad(at, `unknown queue (use ${QUEUE_KEYS.join(", ")})`); continue; }
    if (!isObject(q)) { bad(at, "must be an object"); continue; }
    for (const field of Object.keys(q)) if (field !== "slots" && field !== "minutes") bad(`${at}.${field}`, "unknown key (use slots, minutes)");
    for (const field of /** @type {const} */ (["slots", "minutes"])) {
      const v = q[field] ?? queues[key][field];
      if (!Number.isInteger(v) || v < 1) bad(`${at}.${field}`, "must be an integer ≥ 1");
      else queues[key][field] = v;
    }
  }
  const minFreeGb = r.minFreeGb ?? 8;
  if (!Number.isFinite(minFreeGb) || minFreeGb < 0) bad("minFreeGb", "must be a number ≥ 0");
  const tempInRam = r.tempInRam ?? true;
  if (typeof tempInRam !== "boolean") bad("tempInRam", "must be true or false");
  const taskBudget = r.taskBudget ?? 5;
  if (!Number.isFinite(taskBudget) || taskBudget < 0) bad("taskBudget", "must be a number ≥ 0");

  const allVm = vmSettings(r.vm, bad), vm = r.vm?.on === false ? null : allVm, vmOff = vm ? null : allVm;
  const live = { vm: r.live?.vm ?? false };
  if (r.live != null && !isObject(r.live)) bad("live", "must be an object");
  else if (typeof live.vm !== "boolean") bad("live.vm", "must be true or false");

  /** @type {Record<string, Component>} */
  const components = {};
  if (r.components !== undefined && !isObject(r.components)) bad("components", "must be an object");
  for (const [name, c] of Object.entries(isObject(r.components) ? r.components : {})) {
    const at = `components.${name}`;
    if (!isObject(c)) { bad(at, "must be an object"); continue; }
    if (!isStrings(c.paths) || c.paths.length === 0) bad(`${at}.paths`, "must be a non-empty array of strings");
    for (const key of ["setup", "build", "test", "e2e"])
      if (c[key] != null && typeof c[key] !== "string") bad(`${at}.${key}`, "must be a string or null");
    if (c.gate !== undefined && !isStrings(c.gate)) bad(`${at}.gate`, "must be an array of strings");
    const queue = { ...DEFAULT_STEP_QUEUE };
    if (c.queue != null && !isObject(c.queue)) bad(`${at}.queue`, "must be an object");
    else for (const [step, value] of Object.entries(c.queue ?? {})) {
      const kind = /** @type {(keyof Component["queue"])[]} */ (["gate", "test", "e2e"]).find((k) => k === step);
      const to = QUEUE_KEYS.find((k) => k === value);
      if (!kind) bad(`${at}.queue.${step}`, `unknown step (use ${Object.keys(DEFAULT_STEP_QUEUE).join(", ")})`);
      else if (!to) bad(`${at}.queue.${step}`, `must be one of ${QUEUE_KEYS.join(", ")}`);
      else queue[kind] = to;
    }
    /** @type {Rerun} */
    const rerun = {};
    if (c.rerun != null && !isObject(c.rerun)) bad(`${at}.rerun`, "must be an object");
    else for (const [step, command] of Object.entries(c.rerun ?? {})) {
      const kind = /** @type {(keyof Rerun)[]} */ (["test", "e2e"]).find((k) => k === step);
      if (!kind) bad(`${at}.rerun.${step}`, "unknown step (use test, e2e)");
      else if (command === null) rerun[kind] = null;
      else if (typeof command !== "string" || !command.trim()) bad(`${at}.rerun.${step}`, "must be a command");
      else rerun[kind] = command;
    }
    const pick = { e2e: true };
    if (c.pick != null && !isObject(c.pick)) bad(`${at}.pick`, "must be an object");
    else for (const [step, on] of Object.entries(c.pick ?? {})) {
      if (step !== "e2e") bad(`${at}.pick.${step}`, "unknown step (use e2e)");
      else if (typeof on !== "boolean") bad(`${at}.pick.e2e`, "must be true or false");
      else pick.e2e = on;
    }
    /** @type {InTask} */
    const inTask = {};
    if (c.inTask != null && !isObject(c.inTask)) bad(`${at}.inTask`, "must be an object");
    else for (const [step, value] of Object.entries(c.inTask ?? {})) {
      if (step !== "test" && step !== "e2e") bad(`${at}.inTask.${step}`, "unknown step (use test, e2e)");
      else if (value !== "always" && value !== "never") bad(`${at}.inTask.${step}`, "must be always or never");
      else inTask[step] = value;
    }
    const shared = c.shared ?? null;
    if (shared !== null && !isStrings(shared)) bad(`${at}.shared`, "must be an array of globs");
    /** @type {Component["size"]} */
    const size = {};
    if (c.size != null && !isObject(c.size)) bad(`${at}.size`, "must be an object");
    else for (const [step, value] of Object.entries(c.size ?? {})) {
      const to = SIZE_KEYS.find((k) => k === value);
      if (step !== "test" && step !== "e2e") bad(`${at}.size.${step}`, "unknown step (use test, e2e)");
      else if (!to) bad(`${at}.size.${step}`, `must be one of ${SIZE_KEYS.join(", ")}`);
      else size[step] = to;
    }
    components[name] = { paths: c.paths, setup: c.setup ?? null, build: c.build ?? null, size, gate: c.gate ?? [], test: c.test ?? null, e2e: c.e2e ?? null, queue,
      rerun: Object.keys(rerun).length ? rerun : null, pick, inTask, shared };
  }

  const gate = r.gate ?? [];
  if (!isStrings(gate)) bad("gate", "must be an array of strings");

  const reviewers = r.reviewers ?? { code: { always: true }, architecture: { always: true } };
  if (!isObject(reviewers)) bad("reviewers", "must be an object");
  else for (const [key, rule] of Object.entries(reviewers)) {
    if (!REVIEWER_KEYS.includes(key)) bad(`reviewers.${key}`, `unknown reviewer (use ${REVIEWER_KEYS.join(", ")})`);
    else if (!isObject(rule) || (rule.always !== true && !isStrings(rule.paths)))
      bad(`reviewers.${key}`, 'must be {"always": true} or {"paths": [globs]}');
  }

  const seed = r.seed ?? [];
  if (!Array.isArray(seed) || !seed.every((s) => isObject(s) && typeof s.dir === "string" && (s.lock == null || typeof s.lock === "string")))
    bad("seed", 'must be an array of {"dir": string, "lock": string|null}');

  const screenshots = r.screenshots ?? null;
  if (screenshots !== null && typeof screenshots !== "string") bad("screenshots", "must be a glob or null");
  const models = r.models ?? {};
  if (!isObject(models) || !Object.values(models).every((m) => typeof m === "string")) bad("models", "must map roles to model names");
  else for (const role of Object.keys(models))
    if (!Object.hasOwn(DEFAULT_MODELS, role)) bad(`models.${role}`, `unknown role (use ${Object.keys(DEFAULT_MODELS).join(", ")})`);

  const effort = r.effort ?? {};
  if (!isObject(effort)) bad("effort", "must map roles to levels");
  else for (const [role, level] of Object.entries(effort)) {
    if (!Object.hasOwn(DEFAULT_EFFORT, role)) bad(`effort.${role}`, `unknown role (use ${Object.keys(DEFAULT_EFFORT).join(", ")})`);
    else if (!CLAUDE_EFFORTS.includes(level)) bad(`effort.${role}`, `must be one of ${CLAUDE_EFFORTS.join(", ")}`);
  }

  const ignore = r.ignore ?? DEFAULT_IGNORE;
  if (!isStrings(ignore)) bad("ignore", "must be an array of globs");

  const hotspots = r.hotspots ?? DEFAULT_HOTSPOTS;
  if (!isStrings(hotspots)) bad("hotspots", "must be an array of globs");

  const critical = r.critical ?? null;
  if (critical !== null && !isStrings(critical)) bad("critical", "must be an array of globs");

  /** @type {Record<string, {paths: string[]}>} */
  const lanes = { ...DEFAULT_LANES };
  if (r.lanes !== undefined && !isObject(r.lanes)) bad("lanes", "must be an object");
  else for (const [key, lane] of Object.entries(r.lanes ?? {})) {
    if (!LANE_KEYS.includes(key)) bad(`lanes.${key}`, `unknown lane (use ${LANE_KEYS.join(", ")})`);
    else if (!isObject(lane) || !isStrings(lane.paths)) bad(`lanes.${key}`, 'must be {"paths": [globs]}');
    else lanes[key] = { paths: lane.paths };
  }

  /** @type {{render: string|null}} */
  const design = { render: null };
  if (r.design !== undefined && !isObject(r.design)) bad("design", "must be an object");
  else if (r.design?.render != null && typeof r.design.render !== "string") bad("design.render", "must be a string or null");
  else design.render = r.design?.render ?? null;

  /** @type {{start: string}|undefined} */
  let app;
  if (r.app !== undefined) {
    if (!isObject(r.app) || typeof r.app.start !== "string" || !r.app.start.trim()) bad("app.start", "must be a non-empty string");
    else app = { start: r.app.start };
  }

  if (problems.length) throw new FactoryError(`factory/project.json has problems:\n  ${problems.join("\n  ")}`);
  // any: seed entries were checked above (dir, lock).
  return { version: 1, mainBranch, releaseBranch, staging, release: { steps: release.steps.map((/** @type {{name: string, command: string}} */ { name, command }) => ({ name, command })) }, maxParallel, ...(maxChecks !== undefined ? { maxChecks } : {}), queues, minFreeGb, tempInRam, taskBudget, vm, vmOff, live, maxLive, components, gate, ignore, reviewers,
    seed: seed.map((/** @type {any} */ s) => ({ dir: s.dir, lock: s.lock ?? null })), screenshots, models, effort, hotspots, critical, lanes, design, ...(app ? { app } : {}) };
}

/** The config a job's code defines (a job may add components: the walking skeleton does), else REPO's. */
/** @param {string} repo @param {string} worktree @returns {Promise<ProjectConfig>} */
export const loadJobConfig = async (repo, worktree) =>
  loadConfig((await access(join(worktree, "factory/project.json")).then(() => true, () => false)) ? worktree : repo);

/** Where jobs merge and what a release changes. */
export const BRANCHES = /** @type {const} */ (["mainBranch", "releaseBranch"]);

/**
 * What a job's config changes in the main branch's checks: removed components, changed commands, anything about its VMs,
 * narrowed paths, dropped gate steps, reviewer rules and hotspots, weaker review lanes, another mainBranch.
 * A reviewer rule is weaker when it loses `always` or any of main's paths, even when the job sets
 * `always`: later rounds re-review an `always` lane only by its paths (src/review-rounds.js).
 * Additions are fine (for the docs lane, removals are): addedChecks names them.
 * @param {ProjectConfig} main @param {ProjectConfig} job @returns {string[]} the changed keys
 */
export function weakenedChecks(main, job) {
  const missing = (/** @type {string[]} */ a, /** @type {string[]} */ b) => a.some((x) => !b.includes(x));
  const isStaging = main.releaseBranch !== null;
  /** @type {string[]} */
  const out = [];
  for (const [name, c] of Object.entries(main.components)) {
    const j = job.components[name];
    if (!j) { out.push(`components.${name} removed`); continue; }
    // A test or e2e command where main had none is an added check (addedChecks); setup is not a
    // check but any shell run before the checks, so every setup change is the human's.
    for (const key of /** @type {const} */ (["setup", "test", "e2e"]))
      if ((key === "setup" || c[key]) && c[key] !== j[key]) out.push(`components.${name}.${key}`);
    // It runs before the tests, as setup does.
    if (c.build !== j.build) out.push(`components.${name}.build`);
    // A rerun command decides whether a red step turns green during the job: a job must not bring its own. Without one only the command factory
    // works out itself can run. Main's `null` (off) is the human's: the merge would carry its removal to main.
    const isOnAgain = c.rerun?.e2e === null && j.e2e !== null && j.rerun?.e2e === undefined;
    if (isOnAgain || /** @type {const} */ (["test", "e2e"]).some((key) => j.rerun?.[key] && j.rerun[key] !== c.rerun?.[key])) out.push(`components.${name}.rerun`);
    if (missing(c.gate, j.gate)) out.push(`components.${name}.gate`);
    if (missing(c.paths, j.paths)) out.push(`components.${name}.paths`);
    // What a component only uses is tested less before a merge into staging.
    if (missing(j.shared ?? [], c.shared ?? [])) out.push(`components.${name}.shared`);
    // With staging these say how much a job is checked. They are read from main alone, but the merge makes the job's main's.
    if (isStaging && /** @type {const} */ (["test", "e2e"]).some((key) => c.inTask[key] === "always" && j.inTask[key] !== "always")) out.push(`components.${name}.inTask`);
    if (isStaging && c.pick.e2e === false && j.pick.e2e !== false) out.push(`components.${name}.pick`);
  }
  for (const [name, { shared }] of Object.entries(job.components)) if (!Object.hasOwn(main.components, name) && shared?.length) out.push(`components.${name}.shared`);
  // 0: no test step is ever left out.
  if (isStaging && main.taskBudget === 0 && job.taskBudget !== 0) out.push("taskBudget");
  // What is in the VMs decides what a green step means. network, user, env and buildSize count only from main (jobVm), but the merge makes the job's main's;
  // and what is written while it is off counts as soon as somebody turns it on.
  const vm = main.vm ?? main.vmOff, own = job.vm ?? job.vmOff;
  if (main.vm && !job.vm) out.push("vm removed");
  else if (own && (!vm || (!main.vm && job.vm))) out.push("vm");
  else if (own) for (const key of /** @type {const} */ (["image", "setup", "start", "network", "user", "env", "diskGb", "buildSize"]))
    if (JSON.stringify(vm?.[key]) !== JSON.stringify(own[key])) out.push(`vm.${key}`);
  if (main.live.vm !== job.live.vm) out.push("live.vm");
  for (const key of BRANCHES) if (main[key] !== job[key]) out.push(key);
  if (main.staging.every !== job.staging.every) out.push("staging.every");
  // A new one too: it runs on the human's word for a release, and without VMs on their machine.
  if (JSON.stringify(main.release.steps) !== JSON.stringify(job.release.steps)) out.push("release.steps");
  // The start command runs on the human's machine at a manual check: any new or changed one is theirs to approve.
  if (job.app && job.app.start !== main.app?.start) out.push("app.start");
  if (missing(main.gate, job.gate)) out.push("gate");
  if (missing(job.ignore, main.ignore)) out.push("ignore"); // more ignored files = fewer checks
  if (missing(main.hotspots, job.hotspots)) out.push("hotspots");
  // Without a list the security reviewer's paths count, which is usually more: the first list is the human's too.
  if (main.critical ? !job.critical || missing(main.critical, job.critical) : job.critical) out.push("critical");
  // A docs glob main lacks turns more diffs into "docs only" (code reviewer only); a missing
  // migrations or perf glob drops what those lanes add.
  for (const key of LANE_KEYS) {
    const m = main.lanes[key]?.paths ?? [], j = job.lanes[key]?.paths ?? [];
    if (key === "docs" ? missing(j, m) : missing(m, j)) out.push(`lanes.${key}`);
  }
  for (const [key, rule] of Object.entries(main.reviewers)) {
    const j = job.reviewers[key];
    // While nobody has written `critical`, the security reviewer's paths are the high risk (src/risk.js), and without paths that is every file.
    const isNarrower = isStaging && key === "security" && !main.critical && rule.always && !rule.paths?.length && !!j?.paths?.length;
    if (!j || (rule.always && !j.always) || missing(rule.paths ?? [], j.paths ?? []) || isNarrower) out.push(`reviewers.${key}`);
  }
  return out;
}

/**
 * The checks a job's config adds to the main branch's: a new component, a new gate step (of a
 * component or the repo), a test or e2e command where main had none. They need no human. A new
 * setup command is not a check: weakenedChecks names it.
 * @param {ProjectConfig} main @param {ProjectConfig} job @returns {string[]} the added keys
 */
export function addedChecks(main, job) {
  const extra = (/** @type {string[]} */ a, /** @type {string[]} */ b) => a.some((x) => !b.includes(x));
  /** @type {string[]} */
  const out = [];
  for (const [name, j] of Object.entries(job.components)) {
    const c = main.components[name];
    if (!c) { out.push(`components.${name}`); continue; }
    for (const key of /** @type {const} */ (["test", "e2e"])) if (!c[key] && j[key]) out.push(`components.${name}.${key}`);
    if (extra(j.gate, c.gate)) out.push(`components.${name}.gate`);
  }
  if (extra(job.gate, main.gate)) out.push("gate");
  return out;
}

/** @param {string} repo @returns {Promise<ProjectConfig>} */
export async function loadConfig(repo) {
  let text;
  try { text = await readFile(join(repo, "factory/project.json"), "utf8"); }
  catch { throw new FactoryError("no factory/project.json – run factory init", 2); }
  let raw;
  try { raw = JSON.parse(text); }
  catch (e) { throw new FactoryError(`factory/project.json is not valid JSON: ${/** @type {Error} */ (e).message}`); }
  return validateConfig(raw);
}
