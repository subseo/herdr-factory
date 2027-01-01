// Where a branch of the human's repo lives on the net: the remote it follows and, when that is GitHub, the repo's name there.
import { FactoryError } from "./errors.js";
import { oneLine } from "./files.js";
import { git } from "./repo.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** `github`: owner/repo, null when it is another host. @typedef {{name: string, github: string|null}} Remote */

/** @param {string} url @returns {string|null} */
export function githubName(url) {
  const m = /^(?:https?:\/\/(?:[^/@]*@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/** The remote a branch follows, else origin, else the only one; null without any. @param {Ctx} ctx @param {string} repo @param {string} branch @returns {Promise<Remote|null>} */
export async function remoteOf(ctx, repo, branch) {
  const all = (await git(ctx, ["remote"], repo)).split("\n").map((r) => r.trim()).filter(Boolean);
  const set = (await ctx.run("git", ["config", "get", `branch.${branch}.remote`], { cwd: repo })).stdout.trim();
  const name = all.includes(set) ? set : all.includes("origin") ? "origin" : all.length === 1 ? all[0] : null;
  if (name === null) return null;
  return { name, github: githubName((await ctx.run("git", ["remote", "get-url", name], { cwd: repo })).stdout) };
}

/** Where a push to the remote goes: every address it has for that. @param {Ctx} ctx @param {string} repo @param {string} name @returns {Promise<(string|null)[]>} by GitHub name */
export const pushTargets = async (ctx, repo, name) =>
  (await ctx.run("git", ["remote", "get-url", "--push", "--all", name], { cwd: repo })).stdout.split("\n").filter((l) => l.trim()).map(githubName);

/** The remote's branch as it is there now; null: it has none of that name. The commits come along. @param {Ctx} ctx @param {string} repo @param {Remote} remote @param {string} branch @returns {Promise<string|null>} */
export async function fetchBranch(ctx, repo, remote, branch) {
  const ref = `refs/heads/${branch}`, list = await ctx.run("git", ["ls-remote", "--exit-code", remote.name, ref], { cwd: repo });
  if (list.code === 2) return null;
  const sha = /^([0-9a-f]{40,64})\t/.exec(list.stdout)?.[1];
  const got = list.code !== 0 || !sha ? list : await ctx.run("git", ["fetch", "-q", "--no-tags", remote.name, ref], { cwd: repo });
  if (got.code !== 0 || !sha) throw new FactoryError(`git could not reach ${remote.name}: ${oneLine(got.stderr.trim()).slice(0, 300)}`, 3);
  return sha;
}
