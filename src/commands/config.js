// factory config: the human changes a setting in factory/project.json with one click in the band: the parallel-job limit, the
// queue of a step, or whether a red e2e step runs only what failed again. Each call rewrites only that value and commits only that
// file. Manager only: these are the human's decisions. The manager runs `--queue auto` by itself when factory doctor names it: it only fills in what is missing.
import { register } from "../cli.js";
import { FactoryError } from "../errors.js";
import { oneLine } from "../files.js";
import { lastFailed } from "../last-failed.js";
import { assertManager } from "../manager.js";
import { addKey, commitProjectChange } from "../project-file.js";
import { repoRoot } from "../repo.js";
import { fillQueues, measuredSteps, MIN_RUNS, missingQueues, queuesLine, setQueue } from "../step-queue.js";

/** @typedef {import("../ctx.js").Ctx} Ctx */
/** @typedef {import("../config.js").ProjectConfig} ProjectConfig */
/** @typedef {import("../config.js").Queue} Queue */
/** @typedef {Promise<import("../cli.js").CommandResult>} Result */

const USAGE = "factory config --max-parallel <n> | --queue auto | --queue <component>.<test|e2e>=<short|mid|long> | --rerun <component>.e2e=<on|off>";
const usage = () => new FactoryError(`usage: ${USAGE}`, 2);
const short = (/** @type {string} */ commit) => commit.slice(0, 7);

/** Exit 2 unless the component has a command for this step. @param {ProjectConfig} config @param {string} component @param {"test"|"e2e"} kind */
function assertStep(config, component, kind) {
  if (!Object.hasOwn(config.components, component))
    throw new FactoryError(`factory/project.json has no component "${oneLine(component)}" (use ${oneLine(Object.keys(config.components).join(", "))})`, 2);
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

register("config", {
  summary: "Change maxParallel, the queue of a check step or the rerun of an e2e step in factory/project.json and commit that one file (manager only)",
  usage: USAGE,
  options: { "max-parallel": { type: "string" }, queue: { type: "string" }, rerun: { type: "string" } },
  async run(ctx, { values }) {
    const given = Object.entries(values).filter(([key, v]) => ["max-parallel", "queue", "rerun"].includes(key) && v !== undefined);
    if (given.length !== 1) throw usage();
    const [option, value] = /** @type {[string, string]} */ (given[0]);
    /** @type {(repo: string) => Result} */
    let change;
    if (option === "max-parallel") {
      if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value)))
        throw new FactoryError(`--max-parallel must be a whole number of 1 or more, not "${value}"`, 2);
      change = (repo) => maxParallel(ctx, repo, Number(value));
    } else if (option === "rerun") {
      const m = /^(.+)\.e2e=(on|off)$/.exec(value);
      if (!m) throw usage();
      change = (repo) => rerun(ctx, repo, m[1], m[2] === "on");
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
