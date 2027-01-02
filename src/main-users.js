// Which scripts of a project compare with its main branch. With a staging branch that is the last release: such a script sees every job since then as one change, and a VM
// has no branch of that name. Best effort, for a note: it reads lines, not programs.
import { oneLine, someOf } from "./files.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

const CONFIG = "factory/project.json";
const SCRIPTS = ["*.sh", "*.bash", "*.zsh", "*.mjs", "*.cjs", "*.js", "*.ts", "*.py", "*.rb", "*.pl", "*Makefile", "*justfile", "*package.json"].map((p) => `:(top,glob)**/${p}`);
/** The kit's own files, and what runs on GitHub: there main is main. */
const OTHERS = ["factory", ".claude", ".agents", ".codex", ".github"].map((p) => `:(top,exclude)${p}`);
/** A test makes repos of its own, with a main of their own. */
const TEST = /(?:^|\/)(?:tests?|__tests__|fixtures)\/|[._](?:test|spec)\.\w+$|(?:^|\/)test_[^/]*$/;
const COMMENT = /^\s*(?:#|\/\/|\*|\/\*)/;

/** Does a line compare something with this branch: merge-base or diff, a range, or its full name in a git command. Only to read it (`git log main`, `git show main:a`) is often
 *  a script that made the repo itself. @param {string} branch @returns {(line: string) => boolean} */
function comparesWith(branch) {
  const word = branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), end = "(?![\\w/-]|\\.\\w)", start = "(?<![\\w./-])";
  const compares = new RegExp(`\\bgit\\b.*(?:\\b(?:merge-base|diff)\\b.*${start}${word}${end}|${start}${word}\\.\\.|(?<![\\w/-])(?:refs/heads|refs/remotes/origin|origin)/${word}${end})`);
  // A longer line is no script somebody wrote, and would take the pattern long.
  return (line) => line.length <= 1000 && !COMMENT.test(line) && compares.test(line);
}

/** The tracked files that do, sorted, factory/project.json too. [] when git does not say. @param {Ctx} ctx @param {string} repo @param {string} branch @returns {Promise<string[]>} */
export async function mainUsers(ctx, repo, branch) {
  const lines = async (/** @type {string[]} */ ...where) => {
    const { code, stdout } = await ctx.run("git", ["grep", "-I", "-z", "-F", "--no-line-number", "--no-column", "--no-color", "-e", branch, "--", ...where], { cwd: repo });
    return code ? [] : stdout.split("\n").filter(Boolean).map((l) => l.split("\0"));
  };
  const compares = comparesWith(branch), found = [...await lines(...SCRIPTS, ...OTHERS), ...await lines(`:(top)${CONFIG}`)];
  return [...new Set(found.filter(([file, text]) => !TEST.test(file) && compares(text ?? "")).map(([file]) => file))].sort();
}

/** Those a step names: the settings themselves, and each file whose path stands in a command. @param {string[]} files @param {import("./config.js").ProjectConfig} config */
export function inSteps(files, { gate, release, components }) {
  const words = [gate, release.steps.map((s) => s.command), Object.values(components).map((c) => [c.setup, c.gate, c.build, c.test, c.e2e])].flat(3)
    .filter((c) => typeof c === "string").flatMap((c) => c.split(/[\s"'`;&|()<>=]+/)).map((w) => w.replace(/^(?:\.\/)+/, ""));
  return files.filter((f) => f === CONFIG || words.includes(f));
}

/** What to say of them; null for none. @param {string[]} files @param {string} branch the release branch @param {string} staging @returns {string|null} */
export const mainUsersNote = (files, branch, staging) => !files.length ? null
  : `${someOf(files.map(oneLine), 5)} ${files.length === 1 ? "goes" : "go"} by ${branch}: that is the last release now, and in a VM there is no such branch. Look at each: one that looks for the change of a job asks about ${staging}. `
    + "One that leaves out a step nothing has changed for: take it out of the step, factory check chooses the steps itself, and a repair needs them all";
