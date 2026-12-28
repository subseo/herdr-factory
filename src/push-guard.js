// The git-level push guard: every factory worktree gets a push URL that cannot work for each
// remote, so any `git push` an agent runs there fails inside git, whatever the command looks
// like and under any harness. It writes only the worktree's own config.worktree (plus
// extensions.worktreeConfig in the shared config, which that file needs): the human's main
// checkout reads the shared config as before and keeps pushing.
import { join } from "node:path";
import { FactoryError } from "./errors.js";
import { exists } from "./files.js";
import { requireGitVersion } from "./git-version.js";
import { git } from "./repo.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/** The push URL every remote gets in a factory worktree. A local path that never exists, so
 *  git's own error ("… does not appear to be a git repository") explains itself. No ';' or '#'. */
export const PUSH_GUARD_URL = "/factory-no-push: agents never push, the human pushes from the main checkout";

/** user:password in a URL becomes ***, so a refusal never prints credentials. @param {string} url */
const maskUrl = (url) => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1***@");

/** @param {Ctx} ctx @param {string} dir @returns {Promise<string[]>} */
const remotes = async (ctx, dir) => (await git(ctx, ["remote"], dir)).split("\n").map((r) => r.trim()).filter(Boolean);

/**
 * Remotes whose effective push URLs in `worktree` are not exactly [PUSH_GUARD_URL], read with
 * `git remote get-url --push --all <r>` (what git push uses, after insteadOf rewrites).
 * A remote whose get-url fails counts as a gap (fail closed). No remotes: [].
 * @param {Ctx} ctx @param {string} worktree
 * @returns {Promise<{remote: string, urls: string[]}[]>}
 */
export async function pushGuardGaps(ctx, worktree) {
  /** @type {{remote: string, urls: string[]}[]} */
  const gaps = [];
  for (const remote of await remotes(ctx, worktree)) {
    const r = await ctx.run("git", ["remote", "get-url", "--push", "--all", remote], { cwd: worktree });
    const urls = r.code === 0 ? r.stdout.split("\n").filter(Boolean) : [];
    if (r.code !== 0 || urls.length !== 1 || urls[0] !== PUSH_GUARD_URL) gaps.push({ remote, urls });
  }
  return gaps;
}

/** @param {Ctx} ctx @param {string} dir */
const extensionOn = async (ctx, dir) => {
  const r = await ctx.run("git", ["config", "get", "--local", "--type=bool", "extensions.worktreeConfig"], { cwd: dir });
  return r.code === 0 && r.stdout.trim() === "true";
};

/**
 * Why this repo cannot take extensions.worktreeConfig, or null: the shared config (`git config
 * --local`) sets core.worktree, or core.bare = true, or (while the extension is off) the main
 * checkout has a config.worktree that turning it on would activate. Read only.
 * @param {Ctx} ctx @param {string} dir any worktree of the repo
 * @returns {Promise<string|null>} the exit-3 message (same text in guardPushes and doctor)
 */
export async function guardBlocker(ctx, dir) {
  const common = (await git(ctx, ["rev-parse", "--path-format=absolute", "--git-common-dir"], dir)).trim();
  // With the extension git would read these from the main worktree's config.worktree only.
  const advice = (/** @type {string} */ key) =>
    `cannot block git push in worktrees: ${common}/config sets ${key}; move it to ${common}/config.worktree (git help worktree), then start again`;
  if ((await ctx.run("git", ["config", "get", "--local", "core.worktree"], { cwd: dir })).code === 0) return advice("core.worktree");
  const bare = await ctx.run("git", ["config", "get", "--local", "--type=bool", "core.bare"], { cwd: dir });
  if (bare.code === 0 && bare.stdout.trim() === "true") return advice("core.bare = true");
  if (!(await extensionOn(ctx, dir)) && await exists(join(common, "config.worktree")))
    return `cannot block git push in worktrees: ${common}/config.worktree exists and turning on extensions.worktreeConfig would make the main checkout read it; move its settings to ${common}/config or delete it, then start again`;
  return null;
}

/**
 * Block git push from a linked worktree. Idempotent: writes only what is missing.
 * With remotes it first requires git 2.46 or newer (exit 3, nothing read or written).
 * @param {Ctx} ctx @param {string} worktree @returns {Promise<string[]>} the remotes guarded
 */
export async function guardPushes(ctx, worktree) {
  const names = await remotes(ctx, worktree);
  if (!names.length) return [];
  // Before any config read: an old git would not honour the empty pushurl reset below.
  await requireGitVersion(ctx);
  const [gitDir, commonDir] = (await git(ctx, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], worktree))
    .split("\n").map((l) => l.trim());
  // A bug that passes REPO must never block the human's own pushes.
  if (gitDir === commonDir)
    throw new FactoryError(`${worktree} is the main checkout: the push guard is only for factory worktrees`, 1);
  const gaps = await pushGuardGaps(ctx, worktree);
  if (!gaps.length) return names;

  if (!(await extensionOn(ctx, worktree))) {
    const blocker = await guardBlocker(ctx, worktree);
    if (blocker) throw new FactoryError(blocker, 3);
    // Two starts at once may race on the config lock: fine as long as it reads true afterwards.
    await ctx.run("git", ["config", "set", "--local", "extensions.worktreeConfig", "true"], { cwd: worktree });
    // Without it `git config set --worktree` would write the shared config.
    if (!(await extensionOn(ctx, worktree)))
      throw new FactoryError(`could not turn on extensions.worktreeConfig in ${commonDir}/config: check that file, then start again`);
  }

  for (const { remote } of gaps) {
    const key = `remote.${remote}.pushurl`;
    const unset = await ctx.run("git", ["config", "unset", "--worktree", "--all", key], { cwd: worktree });
    // 5: nothing to unset.
    if (unset.code !== 0 && unset.code !== 5) throw new FactoryError(`git config unset --worktree --all ${key} failed in ${worktree}:\n${unset.stderr.trim()}`);
    // A push URL from the shared, global or system config would still be pushed to: an empty value resets the list.
    if ((await ctx.run("git", ["config", "get", "--all", key], { cwd: worktree })).code === 0)
      await git(ctx, ["config", "set", "--worktree", "--append", key, ""], worktree);
    await git(ctx, ["config", "set", "--worktree", "--append", key, PUSH_GUARD_URL], worktree);
  }

  const left = (await pushGuardGaps(ctx, worktree)).map(({ remote, urls }) => ({ remote, urls: urls.map(maskUrl) }));
  if (left.length)
    throw new FactoryError(left.map(({ remote, urls }) => `git push is still possible from ${worktree} to remote ${remote} (push URL: ${urls.join(", ") || "none"})`).join("; ")
      + `: check url.*.insteadOf and ${left.map(({ remote }) => `remote.${remote}.pushurl`).join(", ")} in your git config, then start again`, 3,
    { gaps: left });
  return names;
}
