// The entries a merge or a release adds to factory/decisions.md.
import { git } from "./repo.js";

/**
 * The `## ` headings the merge added to factory/decisions.md: an architect's `## decisions.md update`
 * is applied by a developer, and the human should see it at the merge.
 * @param {import("./ctx.js").Ctx} ctx @param {string} repo @param {string} before main's sha before the merge
 * @param {string} [after] the merge commit
 * @returns {Promise<string[]>}
 */
export async function newDecisions(ctx, repo, before, after = "HEAD") {
  const diff = await git(ctx, ["diff", "--unified=0", "--no-ext-diff", "--no-textconv", "--no-color", before, after,
    "--", "factory/decisions.md"], repo);
  // Branch text for the manager's context: one short line each.
  return diff.split("\n").filter((l) => l.startsWith("+## ")).map((l) => l.slice(1).trim().slice(0, 120));
}
