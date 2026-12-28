// Starts `factory watch` in its own background terminal, one per repo.
import { hcList, hcRun, ownTerminal } from "./herdr.js";
import { projectCode } from "./project-code.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/** The repo's live watch terminal, if any. @param {Ctx} ctx @param {string} repo */
export async function findWatch(ctx, repo) {
  const name = `watch-${await projectCode(ctx, repo)}`;
  return { name, terminal: (await hcList(ctx)).find((t) => ownTerminal(t, name, [repo])) ?? null };
}

/** Starts the watch unless it runs. Never throws: a lead's start does not depend on it. @param {Ctx} ctx @param {string} repo @returns {Promise<string|null>} a warning */
export async function startWatch(ctx, repo) {
  try {
    const { name, terminal } = await findWatch(ctx, repo);
    if (!terminal) await hcRun(ctx, { name, cwd: repo, noParent: true, rm: true, argv: ["factory", "watch"] });
    return null;
  } catch (e) {
    // hc names are unique: another start may have won the race for it.
    if (await findWatch(ctx, repo).then((w) => w.terminal, () => null)) return null;
    return `factory watch did not start (nobody reports a stalled job): ${/** @type {Error} */ (e).message}`;
  }
}

/**
 * Ends the repo's live watch and starts a new one: it still runs the version it was started with. Without a live watch
 * nothing happens. Never throws: the update is done, whatever becomes of the watch.
 * @param {Ctx} ctx @param {string} repo @returns {Promise<{restarted: boolean, warning: string|null}>}
 */
export async function restartWatch(ctx, repo) {
  const failed = (/** @type {string} */ why) => ({ restarted: false,
    warning: `factory watch still runs the old version or did not start (${why}): end its terminal, then run factory watch` });
  try {
    const { terminal } = await findWatch(ctx, repo);
    if (!terminal) return { restarted: false, warning: null };
    // An older hc names no folder: then the name alone says it is ours, too little to end it.
    if (!terminal.cwd) return failed("hc does not say in which folder it runs");
    const r = await ctx.run("hc", ["kill", terminal.address]);
    if (r.code !== 0) return failed(`hc kill failed: ${r.stderr.trim()}`);
    // A new watch that still sees the old one ends at once.
    for (let i = 0; (await findWatch(ctx, repo)).terminal; i++) {
      if (i === 10) return failed(`${terminal.address} does not end`);
      await ctx.sleep(500);
    }
    const warning = await startWatch(ctx, repo);
    return warning ? failed(warning) : { restarted: true, warning: null };
  } catch (e) { return failed(/** @type {Error} */ (e).message); }
}
