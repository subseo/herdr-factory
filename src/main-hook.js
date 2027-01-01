// Nobody pushes to the release branch: a pre-push hook in the human's own checkout (factory worktrees cannot push at all, src/push-guard.js).
// A hook that is there, or a hooks folder that is not this repo's own, is never changed: the human adds the lines.
import { chmod, lstat, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readPlainText, writeTextAtomic } from "./files.js";
import { git } from "./repo.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

const HEAD = "# factory: only a release changes the release branch";

/** What stops the push. It gives the hook behind it its input back. @param {string} branch */
export const hookLines = (branch) => `${HEAD}
factory_pushes=$(cat)
case "$factory_pushes" in *' refs/heads/${branch.replaceAll("'", "'\\''")} '*)
  echo "Nobody pushes to the release branch: a release does that, with a pull request (factory release <version>)." >&2
  exit 1 ;;
esac
exec <<FACTORY_PUSHES
$factory_pushes
FACTORY_PUSHES
`;

/** @param {string} branch */
const hookText = (branch) => `#!/bin/sh\n${hookLines(branch)}exit 0\n`;

/**
 * @param {Ctx} ctx @param {string} repo @param {string} branch
 * @returns {Promise<{path: string, state: "on"|"missing"|"foreign"|"old"}>} `old`: ours, for another branch or an older one; `foreign`: somebody else's hook or folder, without the lines
 */
export async function hookState(ctx, repo, branch) {
  const [dir, common] = (await git(ctx, ["rev-parse", "--path-format=absolute", "--git-path", "hooks", "--git-common-dir"], repo)).trim().split("\n");
  const path = join(dir, "pre-push"), there = await lstat(path).catch(() => null), text = there ? await readPlainText(path) : null;
  if (text?.includes(hookLines(branch)) && there && there.mode & 0o100) return { path, state: "on" };
  if (text !== null && text.startsWith(`#!/bin/sh\n${HEAD}\n`) && text.endsWith("FACTORY_PUSHES\nexit 0\n")) return { path, state: "old" };
  return { path, state: there || dir !== join(common, "hooks") ? "foreign" : "missing" };
}

/** @param {Ctx} ctx @param {string} repo @param {string} branch @returns {Promise<string|null>} what the human has to do, null: nothing */
export async function putHook(ctx, repo, branch) {
  const { path, state } = await hookState(ctx, repo, branch);
  if (state === "on") return null;
  if (state === "foreign") return hookHint(path, branch);
  await mkdir(dirname(path), { recursive: true });
  await writeTextAtomic(path, hookText(branch));
  await chmod(path, 0o755);
  return null;
}

/** @param {string} path @param {string} branch */
export const hookHint = (path, branch) => `${path} is not the factory's, so it stays as it is: put these lines at its beginning, behind #!/bin/sh, then nobody pushes to ${branch} by mistake:\n${hookLines(branch)}`;
