// The oldest git the factory supports. The push guard (src/push-guard.js) resets a push URL
// from the shared, global or system config with an empty `remote.<name>.pushurl` value, which
// git honours only from 2.46.0 on, and it calls the `git config get/set/unset` subcommands,
// also new in 2.46.0 (the `--get`/`--add`/`--unset-all` modes are deprecated there). So the
// guard and `factory doctor` check the version instead of relying on what an old git does.
import { FactoryError } from "./errors.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/** The oldest git the factory supports: the push guard needs the empty pushurl reset and
 *  the `git config get/set/unset` subcommands, both new in git 2.46.0. */
export const MIN_GIT = "2.46";

const NEEDS = `the factory needs git ${MIN_GIT} or newer to block git push in its worktrees; install a newer git (Ubuntu 24.04 ships 2.43: add ppa:git-core/ppa)`;

/** "git version 2.43.0" → [2, 43, 0]. Also "2.39.3 (Apple Git-146)", "2.45.1.windows.1",
 *  "2.46.0.rc0" → [2, 46, 0], "2.46" → [2, 46, 0]. No "git version <n>.<n>" → null.
 *  @param {string} text output of `git --version` @returns {[number, number, number] | null} */
export function parseGitVersion(text) {
  const m = /^git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

/** null when `text` names git >= MIN_GIT, else the one-sentence problem (texts in spec AC2).
 *  @param {string} text output of `git --version` @returns {string | null} */
export function gitVersionProblem(text) {
  const found = parseGitVersion(text);
  if (!found) return `could not read the git version from git --version ("${text.split("\n")[0].trim()}"): ${NEEDS}`;
  const min = /** @type {number[]} */ (parseGitVersion(`git version ${MIN_GIT}`));
  const diff = found.map((n, i) => n - min[i]).find((d) => d !== 0) ?? 0;
  return diff < 0 ? `git ${found.join(".")} is too old: ${NEEDS}` : null;
}

/** Runs `git --version` through ctx.run; throws FactoryError(problem, 3) when the git is too
 *  old or its version is unreadable (a failed run counts as unreadable, stdout "").
 *  @param {Ctx} ctx @returns {Promise<void>} */
export async function requireGitVersion(ctx) {
  const r = await ctx.run("git", ["--version"]);
  const problem = gitVersionProblem(r.code === 0 ? r.stdout : "");
  if (problem) throw new FactoryError(problem, 3);
}
