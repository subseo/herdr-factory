// factory config: the human changes a setting in factory/project.json with one click in the band: the parallel-job limit, the
// queue or the VM size of a step, the network and the build size of the VMs, whether a red e2e step runs only what failed again, and the two lists that say how much is tested before a merge into staging
// (critical, shared). Each call rewrites only that value and commits only that
// file. Manager only: these are the human's decisions. The manager runs `--queue auto` by itself when factory doctor names it: it only fills in what is missing.
import { register } from "../cli.js";
import { NETWORKS, SIZE_KEYS } from "../config.js";
import { FactoryError } from "../errors.js";
import { oneLine } from "../files.js";
import { matchesAny } from "../glob.js";
import { lastFailed } from "../last-failed.js";
import { trackedFiles } from "../later.js";
import { assertManager } from "../manager.js";
import { addKey, commitProjectChange } from "../project-file.js";
import { repoRoot } from "../repo.js";
import { fillSizes, measuredSizes, missingSizes, setSize, sizesData, sizesLine } from "../step-size.js";
import { fillQueues, measuredSteps, MIN_RUNS, missingQueues, queuesLine, setQueue } from "../step-queue.js";

/** @typedef {import("../ctx.js").Ctx} Ctx */
/** @typedef {import("../config.js").ProjectConfig} ProjectConfig */
/** @typedef {import("../config.js").Queue} Queue */
/** @typedef {import("../config.js").Size} Size */
/** @typedef {Promise<import("../cli.js").CommandResult>} Result */

const USAGE = "factory config --max-parallel <n> | --queue auto | --queue <component>.<test|e2e>=<short|mid|long> | --size auto | --size <component>.<test|e2e>=<small|medium|large> | --vm network=<public|all|off> | --vm build=<small|medium|large> | --rerun <component>.e2e=<on|off> | --critical \"<glob>, <glob>\"|none | --shared \"<component>=<glob>, <glob>\"|<component>=none";
const usage = () => new FactoryError(`usage: ${USAGE}`, 2);
const short = (/** @type {string} */ commit) => commit.slice(0, 7);

/** @param {ProjectConfig} config @param {string} component */
const noComponent = (config, component) => new FactoryError(`factory/project.json has no component "${oneLine(component)}" (use ${oneLine(Object.keys(config.components).join(", "))})`, 2);

/** Exit 2 unless the component has a command for this step. @param {ProjectConfig} config @param {string} component @param {"test"|"e2e"} kind */
function assertStep(config, component, kind) {
  if (!Object.hasOwn(config.components, component)) throw noComponent(config, component);
  if (!config.components[component][kind]) throw new FactoryError(`${oneLine(component)} has no ${kind} command in factory/project.json`, 2);
}

/** @param {Ctx} ctx @param {string} repo @param {number} n @returns {Result} */
async function maxParallel(ctx, repo, n) {
  const { commit } = await commitProjectChange(ctx, repo, (raw, config) => {
    if (config.maxParallel === n) return null;
    raw.maxParallel = n;
    return `maxParallel ${n}`;
  });
  return { data: { maxParallel: n, commit }, text: commit ? `maxParallel is ${n} now (${short(commit)})` : `maxParallel is already ${n}: nothing changed` };
}

/** @param {Ctx} ctx @param {string} repo @param {string} component @param {"test"|"e2e"} kind @param {Queue} queue @returns {Result} */
async function oneQueue(ctx, repo, component, kind, queue) {
  const { commit } = await commitProjectChange(ctx, repo, (raw, config) => {
    assertStep(config, component, kind);
    // The default is not enough: a value in the file is the human's, one that is missing gets filled.
    if (raw.components[component].queue?.[kind] === queue) return null;
    setQueue(raw, { component, kind }, queue);
    return `queue ${oneLine(component)} ${kind} ${queue}`;
  });
  const name = `${oneLine(component)} ${kind}`;
  return { data: { component, step: kind, queue, commit },
    text: commit ? `${name} waits in the ${queue} queue now (${short(commit)})` : `${name} is already in the ${queue} queue: nothing changed` };
}

/** @param {Ctx} ctx @param {string} repo @returns {Result} */
async function allQueues(ctx, repo) {
  /** @type {import("../step-queue.js").MeasuredStep[]} */
  let missing = [];
  const { commit } = await commitProjectChange(ctx, repo, async (raw, config) => {
    missing = missingQueues(raw, await measuredSteps(repo, config));
    fillQueues(raw, missing);
    return missing.length ? "queues from measured times" : null;
  });
  return { data: { queues: missing.map((s) => ({ component: s.component, step: s.kind, queue: s.fits, seconds: s.median })), commit },
    text: commit ? `queues written to factory/project.json (${short(commit)}): ${queuesLine(missing)}` : `no step without a queue has ${MIN_RUNS} measured runs: nothing changed` };
}

/** @param {ProjectConfig} config */
function assertVm(config) {
  if (!config.vm && !config.vmOff) throw new FactoryError("factory/project.json has no vm, and sizes are for checks in microVMs: run factory vm init first", 2);
}

/** @param {Ctx} ctx @param {string} repo @param {string} component @param {"test"|"e2e"} kind @param {Size} size @returns {Result} */
async function oneSize(ctx, repo, component, kind, size) {
  const { commit } = await commitProjectChange(ctx, repo, (raw, config) => {
    assertVm(config);
    assertStep(config, component, kind);
    // As with a queue: a value in the file is the human's.
    if (raw.components[component].size?.[kind] === size) return null;
    setSize(raw, { component, kind }, size);
    return `size ${oneLine(component)} ${kind} ${size}`;
  });
  const name = `${oneLine(component)} ${kind}`;
  return { data: { component, step: kind, size, commit },
    text: commit ? `${name} runs in a ${size} VM now (${short(commit)})` : `${name} already runs in a ${size} VM: nothing changed` };
}

/** @param {Ctx} ctx @param {string} repo @returns {Result} */
async function allSizes(ctx, repo) {
  /** @type {import("../step-size.js").StepSize[]} */
  let missing = [];
  const { commit } = await commitProjectChange(ctx, repo, async (raw, config) => {
    assertVm(config);
    missing = missingSizes(raw, await measuredSizes(ctx, repo, config));
    fillSizes(raw, missing);
    return missing.length ? "sizes from measured runs" : null;
  });
  return { data: { sizes: sizesData(missing), commit },
    text: commit ? `sizes written to factory/project.json (${short(commit)}): ${sizesLine(missing)}` : `no step without a size has ${MIN_RUNS} measured runs, and none is short of memory: nothing changed` };
}

/** What `--vm` changes: the key in the file and its values. */
const VM_KEYS = { network: { key: "network", values: /** @type {readonly string[]} */ (NETWORKS) }, build: { key: "buildSize", values: /** @type {readonly string[]} */ (SIZE_KEYS) } };

/** Also while vm is off: it counts from main alone. @param {Ctx} ctx @param {string} repo @param {keyof typeof VM_KEYS} name @param {string} value @returns {Result} */
async function vmSetting(ctx, repo, name, value) {
  const { key } = VM_KEYS[name];
  const { commit } = await commitProjectChange(ctx, repo, (raw, config) => {
    if (!raw.vm) throw new FactoryError("factory/project.json has no vm: run factory vm init first", 2);
    const now = config.vm ?? config.vmOff;
    if (now?.[/** @type {"network"|"buildSize"} */ (key)] === value) return null;
    raw.vm[key] = value;
    return `vm ${name} ${value}`;
  });
  const what = name === "build" ? `the build VM is ${value}` : `the network of the test VMs is ${value}`;
  return { data: { [key]: value, commit }, text: !commit ? `${what} already: nothing changed`
    : `${what} now (${short(commit)}), also for open jobs${name === "network" && value === "off" ? "; setup, gate and build steps still have the internet" : ""}` };
}

/**
 * A check during a job repeats only the red tests by itself (withReruns in last-failed.js): off writes `null`, on takes that away again.
 * @param {Ctx} ctx @param {string} repo @param {string} component @param {boolean} on @returns {Result}
 */
async function rerun(ctx, repo, component, on) {
  /** @type {string|null} */
  let command = null;
  const { commit } = await commitProjectChange(ctx, repo, async (raw, config) => {
    assertStep(config, component, "e2e");
    const c = raw.components[component], { e2e: now, ...others } = c.rerun ?? {};
    if (!on) {
      if (now === null) return null;
      if (Object.hasOwn(c, "rerun")) c.rerun = { ...others, e2e: null };
      else addKey(c, "rerun", { e2e: null });
      return `rerun ${oneLine(component)} e2e off`;
    }
    const offer = await lastFailed(repo, /** @type {string} */ (config.components[component].e2e));
    command = offer.command ?? null;
    if (now != null && now !== command) throw new FactoryError(`${oneLine(component)} e2e has a rerun of its own: ${oneLine(now)}. Turn it off first`, 3);
    if (command === null) throw new FactoryError(`no rerun for ${oneLine(component)} e2e: ${oneLine(offer.why)}. "Rerun only what failed" in docs/manual.md of herdr-factory says how to write your own`, 3);
    if (now !== null) return null;
    if (Object.keys(others).length) c.rerun = others;
    else delete c.rerun;
    return `rerun ${oneLine(component)} e2e on`;
  });
  const name = `rerun of ${oneLine(component)} e2e is`;
  return { data: { component, rerun: command, commit }, text: !commit ? `${name} already ${on ? "on" : "off"}: nothing changed`
    : `${name} ${on ? "on" : "off"} (${short(commit)}): ${on ? "after a red run a check during a job repeats only the red tests" : "a red run repeats the whole step"}. Open jobs use it once they have merged main` };
}

/** "a/**, b/**" or none. @param {string} text @returns {string[]} */
function globsOf(text) {
  const globs = text.split(",").map((g) => g.trim()).filter(Boolean);
  if (!globs.length) throw usage();
  return globs.length === 1 && globs[0] === "none" ? [] : globs;
}

/** The globs no file of the repo fits: most likely a slip. @param {Ctx} ctx @param {string} repo @param {string[]} globs @returns {Promise<string[]>} */
async function unused(ctx, repo, globs) {
  const files = [...(await trackedFiles(ctx, repo)).files];
  return globs.filter((g) => !files.some((f) => matchesAny(f, [g])));
}

/** @param {Ctx} ctx @param {string} repo @param {string[]} globs @returns {Result} */
async function critical(ctx, repo, globs) {
  const { commit } = await commitProjectChange(ctx, repo, (raw, config) => {
    if (JSON.stringify(config.critical) === JSON.stringify(globs)) return null;
    raw.critical = globs;
    return "critical paths";
  });
  const notes = await unused(ctx, repo, globs), what = globs.length ? `a change in ${globs.map(oneLine).join(", ")} is a high risk` : "no place is critical";
  return { data: { critical: globs, commit, unused: notes }, text: [commit ? `${what} now (${short(commit)}), also for open jobs` : `${what} already: nothing changed`, ...notes.map((g) => `note: no file fits ${oneLine(g)}`)].join("\n") };
}

/** @param {Ctx} ctx @param {string} repo @param {string} component @param {string[]} globs @returns {Result} */
async function shared(ctx, repo, component, globs) {
  const { commit } = await commitProjectChange(ctx, repo, (raw, config) => {
    if (!Object.hasOwn(config.components, component)) throw noComponent(config, component);
    if (JSON.stringify(config.components[component].shared) === JSON.stringify(globs)) return null;
    const c = raw.components[component];
    if (Object.hasOwn(c, "shared")) c.shared = globs;
    else addKey(c, "shared", globs);
    return `shared ${oneLine(component)}`;
  });
  const notes = await unused(ctx, repo, globs), what = globs.length ? `${oneLine(component)} only uses ${globs.map(oneLine).join(", ")}` : `${oneLine(component)} owns all its paths`;
  return { data: { component, shared: globs, commit, unused: notes }, text: [commit ? `${what} now (${short(commit)}), also for open jobs` : `${what} already: nothing changed`, ...notes.map((g) => `note: no file fits ${oneLine(g)}`)].join("\n") };
}

register("config", {
  summary: "Change maxParallel, the queue or the VM size of a check step, the network and build size of the VMs, the rerun of an e2e step, the critical places or what a component only uses in factory/project.json and commit that one file (manager only)",
  usage: USAGE,
  options: { "max-parallel": { type: "string" }, queue: { type: "string" }, size: { type: "string" }, vm: { type: "string" }, rerun: { type: "string" }, critical: { type: "string" }, shared: { type: "string" } },
  async run(ctx, { values }) {
    const given = Object.entries(values).filter(([key, v]) => ["max-parallel", "queue", "size", "vm", "rerun", "critical", "shared"].includes(key) && v !== undefined);
    if (given.length !== 1) throw usage();
    const [option, value] = /** @type {[string, string]} */ (given[0]);
    /** @type {(repo: string) => Result} */
    let change;
    if (option === "max-parallel") {
      if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value)))
        throw new FactoryError(`--max-parallel must be a whole number of 1 or more, not "${value}"`, 2);
      change = (repo) => maxParallel(ctx, repo, Number(value));
    } else if (option === "critical") {
      const globs = globsOf(value);
      change = (repo) => critical(ctx, repo, globs);
    } else if (option === "shared") {
      const [, component, list] = /^([^=]+)=(.+)$/.exec(value) ?? [];
      if (!component) throw usage();
      const globs = globsOf(list);
      change = (repo) => shared(ctx, repo, component, globs);
    } else if (option === "rerun") {
      const m = /^(.+)\.e2e=(on|off)$/.exec(value);
      if (!m) throw usage();
      change = (repo) => rerun(ctx, repo, m[1], m[2] === "on");
    } else if (option === "vm") {
      const [, name, to] = /^(network|build)=(\w+)$/.exec(value) ?? [], of = /** @type {keyof typeof VM_KEYS} */ (name);
      if (!name || !VM_KEYS[of].values.includes(to)) throw usage();
      change = (repo) => vmSetting(ctx, repo, of, to);
    } else if (option === "size") {
      const m = /^(.+)\.(test|e2e)=(small|medium|large)$/.exec(value);
      if (value !== "auto" && !m) throw usage();
      change = (repo) => m ? oneSize(ctx, repo, m[1], /** @type {"test"|"e2e"} */ (m[2]), /** @type {Size} */ (m[3])) : allSizes(ctx, repo);
    } else if (value === "auto") change = (repo) => allQueues(ctx, repo);
    else {
      const m = /^(.+)\.(test|e2e)=(short|mid|long)$/.exec(value);
      if (!m) throw usage();
      change = (repo) => oneQueue(ctx, repo, m[1], /** @type {"test"|"e2e"} */ (m[2]), /** @type {Queue} */ (m[3]));
    }
    const repo = await repoRoot(ctx);
    await assertManager(ctx, repo, "factory config");
    return change(repo);
  },
});
