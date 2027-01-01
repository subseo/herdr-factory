// The gh program, GitHub's own: releases are the only thing the factory does there, and never without the human's word (src/release.js).
import { FactoryError } from "./errors.js";
import { oneLine } from "./files.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/** @param {Ctx} ctx @param {string} repo @param {string[]} args @param {string} [input] its stdin @returns {Promise<string>} */
export async function gh(ctx, repo, args, input) {
  const r = await ctx.run("gh", args, { cwd: repo, ...(input === undefined ? {} : { input }) });
  if (r.code !== 0) throw new FactoryError(`gh ${args.slice(0, 2).join(" ")} failed: ${oneLine((r.stderr.trim() || r.stdout.trim()) || `exit ${r.code}`).slice(0, 500)}`, 3);
  return r.stdout;
}

/** The same for an answer in JSON. @param {Ctx} ctx @param {string} repo @param {string[]} args @returns {Promise<Record<string, unknown>>} */
export async function ghJson(ctx, repo, args) {
  const text = await gh(ctx, repo, args);
  try { return JSON.parse(text); }
  catch { throw new FactoryError(`gh ${args.slice(0, 2).join(" ")} did not answer in JSON`, 3); }
}

/** @param {Ctx} ctx @param {string} repo */
export const isLoggedIn = async (ctx, repo) => (await ctx.run("gh", ["auth", "status"], { cwd: repo })).code === 0;

/** Does GitHub itself refuse a push to the branch; null: nobody can tell. Read only. @param {Ctx} ctx @param {string} repo @param {string} github owner/repo @param {string} branch @returns {Promise<boolean|null>} */
export async function isProtected(ctx, repo, github, branch) {
  const r = await ghJson(ctx, repo, ["api", `repos/${github}/branches/${encodeURIComponent(branch)}`]).catch(() => null);
  return typeof r?.protected === "boolean" ? r.protected : null;
}
