// Review job targets (factory job new --review): checking them in REPO and listing their files,
// so `job new`, `reviewers <job> audit` and the tests agree on what a target means.
import { FactoryError } from "./errors.js";
import { git, mainSha } from "./repo.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/** @param {string} target */
export const isRange = (target) => target.includes("..");

/** The two sides of a range: split at "..." or else at "..". @param {string} range */
const sides = (range) => {
  const sep = range.includes("...") ? "..." : "..";
  const at = range.indexOf(sep);
  return [range.slice(0, at), range.slice(at + sep.length)];
};

/** @param {Ctx} ctx @param {string} cwd @param {string} rev */
const isCommit = async (ctx, cwd, rev) =>
  (await ctx.run("git", ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { cwd })).code === 0;

/** @param {Ctx} ctx @param {string} cwd @param {string} path */
const trackedFiles = async (ctx, cwd, path) =>
  (await git(ctx, ["ls-files", "-z", "--", path], cwd)).split("\0").filter(Boolean);

/** Checks `factory job new --review` targets in `cwd` (REPO, on main); returns them normalized:
 *  a range (`A..B`, `A...B`) as typed, a path or glob as typed, a single commit C as `C^..C`.
 *  Throws FactoryError exit 2 at the first bad one; never writes.
 *  @param {Ctx} ctx @param {string} cwd @param {string} mainBranch (for the message) @param {string[]} targets
 *  @returns {Promise<string[]>} */
export async function checkTargets(ctx, cwd, mainBranch, targets) {
  const bad = (/** @type {string} */ t, /** @type {string} */ why) =>
    new FactoryError(`review target "${t}": ${why}`, 2);
  /** @type {string[]} */
  const out = [];
  for (const t of targets) {
    // Before any git call: git would read it as an option.
    if (t.startsWith("-")) throw bad(t, 'a target never starts with "-": name a range (A^..A), a commit or a path');
    if (isRange(t)) {
      for (const side of sides(t)) {
        if (!side || side.startsWith("-"))
          throw bad(t, "a range needs a commit on both sides: write it as A..B (one commit C: C^..C)");
        if (!(await isCommit(ctx, cwd, side)))
          throw bad(t, `git can't resolve "${side}" in ${cwd}: name a commit or branch that exists there`);
      }
      out.push(t);
    } else if ((await trackedFiles(ctx, cwd, t)).length) out.push(t);
    else if (await isCommit(ctx, cwd, t)) out.push(`${t}^..${t}`);
    else throw bad(t, `no tracked file on ${mainBranch} and no commit: name a path git ls-files lists, a commit or a range`);
  }
  return out;
}

/** The files of the targets, sorted, each once: for a range `git diff --name-only -z <range> --`,
 *  only files that exist at the job's base (`git merge-base <mainBranch> HEAD`, listed with
 *  `git ls-tree -r --name-only -z <base>`); for a path `git ls-files -z -- <path>`.
 *  Throws FactoryError exit 3 for a target that starts with "-", before any git call.
 *  @param {Ctx} ctx @param {string} cwd the job worktree (or REPO) @param {string} mainBranch
 *  @param {string[]} targets normalized @returns {Promise<string[]>} */
export async function targetFiles(ctx, cwd, mainBranch, targets) {
  // The targets come from board.json, which a person may edit: git must never read one as an option.
  const bad = targets.find((t) => t.startsWith("-"));
  if (bad !== undefined)
    throw new FactoryError(`review target "${bad}": starts with "-", so git would read it as an option: fix the job's review targets in factory/board.json`, 3);
  /** @type {Set<string>|null} */
  let atBase = null;
  const files = new Set();
  for (const t of targets) {
    if (!isRange(t)) {
      for (const f of await trackedFiles(ctx, cwd, t)) files.add(f);
      continue;
    }
    if (!atBase) {
      const base = (await git(ctx, ["merge-base", await mainSha(ctx, cwd, mainBranch), "HEAD"], cwd)).trim();
      atBase = new Set((await git(ctx, ["ls-tree", "-r", "--name-only", "-z", base], cwd)).split("\0").filter(Boolean));
    }
    for (const f of (await git(ctx, ["diff", "--name-only", "-z", t, "--"], cwd)).split("\0").filter(Boolean))
      if (atBase.has(f)) files.add(f);
  }
  return [...files].sort();
}
