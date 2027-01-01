// Where a check step or a test run goes: its queue, that queue's slots and the time limit of one run; and when it waits for free memory.
import { DEFAULT_STEP_QUEUE, loadConfig } from "./config.js";
import { liveHolders } from "./slots.js";

/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */
/** @typedef {import("./config.js").Queue} Queue */

/**
 * REPO's config: it says where a step queues and how long it may run, so a change there counts for every open job at once
 * and a job cannot change its own limits. What runs comes from the checked worktree. null, with a warning, when it cannot be read.
 * @param {import("./ctx.js").Ctx} ctx @param {string} repo @param {string} who what the warning is about: `this check`
 * @returns {Promise<ProjectConfig|null>}
 */
export async function readRepoConfig(ctx, repo, who) {
  try { return await loadConfig(repo); }
  catch (e) {
    ctx.err(`factory/project.json in the main checkout cannot be read (${/** @type {Error} */ (e).message}): ${who} uses the default queues`);
    return null;
  }
}

/** The slot pool of each queue. `long` keeps the pool of older CLIs, so old and new checks never add up to more load.
 * @type {Record<Queue, string>} */
export const POOLS = { short: "check-short", mid: "check-mid", long: "check" };

/**
 * `queue` null: the step takes no slot (setup, with the time limit of mid, and build, with that of long). A step without a
 * component is the repo's gate. A component the config does not have gets the default queues.
 * @param {ProjectConfig} config @param {{component: string|null, kind: string}} step
 * @returns {{queue: Queue|null, slots: number, minutes: number}}
 */
export function placeOf(config, { component, kind }) {
  if (kind === "setup") return { queue: null, slots: 0, minutes: config.queues.mid.minutes };
  if (kind === "build") return { queue: null, slots: 0, minutes: config.queues.long.minutes };
  /** @type {Queue} */
  let queue = kind === "test" ? "long" : "short"; // without a component a test is a step of release.steps
  if (component !== null) {
    const own = Object.hasOwn(config.components, component) ? config.components[component].queue : DEFAULT_STEP_QUEUE;
    queue = own[/** @type {keyof typeof own} */ (kind)];
  }
  return { queue, ...config.queues[queue] };
}

/**
 * Why a mid or long step must not start yet: `5 GB of 8 GB` is free while another mid or long step runs on this
 * machine; null when it may start. With no other one running it may always start, so nothing waits for good
 * as long as every repo has the same `minFreeGb`. A slot of this process is not another one: a check holds one at a time,
 * so this is one it could not give back.
 * @param {Pick<import("./ctx.js").Ctx, "home" | "freeGb">} ctx @param {number} minFreeGb 0: never wait @returns {Promise<string|null>}
 */
export async function memoryHold(ctx, minFreeGb) {
  if (minFreeGb === 0) return null;
  const free = await ctx.freeGb();
  if (free === null || free >= minFreeGb) return null;
  for (const pool of [POOLS.mid, POOLS.long])
    if ((await liveHolders(ctx.home, pool)).some((h) => h.pid !== process.pid)) return `${Math.floor(free)} GB of ${minFreeGb} GB`;
  return null;
}
