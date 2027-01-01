// A program of the factory that works in the background without a model, one per repo, in a terminal of its own (factory staging run, factory release run).
import { hcRun } from "./herdr.js";
import { projectCode } from "./project-code.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/** Starts it. hc names are unique: another start may have won the race for it (then it `runs`), or the terminal of the last one is just closing.
 *  @param {Ctx} ctx @param {string} repo @param {{name: string, argv: string[], runs: () => Promise<boolean>}} program */
export async function startProgram(ctx, repo, { name, argv, runs }) {
  for (let tries = 1; ; tries++) {
    try {
      await hcRun(ctx, { name: await programName(ctx, repo, name), cwd: repo, noParent: true, rm: true, argv });
      return;
    } catch (e) {
      if (await runs()) return;
      if (tries === 5) throw e;
      await ctx.sleep(1000);
    }
  }
}

/** @param {Ctx} ctx @param {string} repo @param {string} name */
export const programName = async (ctx, repo, name) => `${name}-${await projectCode(ctx, repo)}`;
