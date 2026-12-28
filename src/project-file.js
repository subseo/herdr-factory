// Changing factory/project.json in REPO: every other field and the indent stay. factory config commits each change by itself.
import { join } from "node:path";
import { loadConfig, validateConfig } from "./config.js";
import { FactoryError } from "./errors.js";
import { readCommittedText, readPlainBytes, writeTextAtomic } from "./files.js";
import { withLock } from "./lock.js";
import { currentBranch, git, headSha } from "./repo.js";

/** @typedef {import("./step-queue.js").RawProject} RawProject */

const FILE = "factory/project.json";

/** The file as written. Exit 3 when it is no plain file. @param {string} repo @returns {Promise<{raw: RawProject, text: string, indent: string}>} */
export async function readProjectFile(repo) {
  const text = (await readCommittedText(join(repo, FILE), FILE)) ?? "{}";
  return { raw: JSON.parse(text), text, indent: /^([ \t]+)"/m.exec(text)?.[1] ?? "  " };
}

/** @param {RawProject} raw @param {string} indent */
export const projectText = (raw, indent) => JSON.stringify(raw, null, indent) + "\n";

/**
 * Writes `raw`, unless the file is no longer what was read (`text`): a merge or an edit came in between, and its lines would go.
 * @param {string} repo @param {{raw: RawProject, text: string, indent: string}} file @returns {Promise<string>} what the file has now
 */
export async function writeProjectFile(repo, { raw, text, indent }) {
  if ((await readProjectFile(repo)).text !== text) throw new FactoryError(`${FILE} has changed while this command ran: run it again`, 3);
  const written = projectText(raw, indent);
  await writeTextAtomic(join(repo, FILE), written);
  return written;
}

/**
 * Adds a key to a component, right before its `paths`: neighbours a job hardly ever changes. Behind the last key it would change the line above
 * (a comma) and stand where a job adds its own key or component: git merge then has a conflict in a change that needs no rebase. @param {RawProject} component @param {string} key @param {unknown} value
 */
export function addKey(component, key, value) {
  const all = Object.entries(component), behind = all.slice(Math.max(0, all.findIndex(([k]) => k === "paths")));
  for (const [k] of behind) delete component[k];
  Object.assign(component, { [key]: value }, Object.fromEntries(behind));
}

/** Two clicks in the band, or one during factory update, run one after the other. @template T @param {string} repo @param {() => Promise<T>} fn @returns {Promise<T>} */
export const lockProjectFile = (repo, fn) => withLock(join(repo, `${FILE}.lock`), fn, `another factory command is changing ${FILE}: run this again`);

/**
 * One change of the human's, as a commit with only this file on the main branch. Refuses (exit 3) off main, with staged files and when the
 * file differs from HEAD. When the commit fails (a hook, an open merge) the file has its old bytes again.
 * @param {import("./ctx.js").Ctx} ctx @param {string} repo
 * @param {(raw: RawProject, config: import("./config.js").ProjectConfig) => string|null|Promise<string|null>} change edits `raw` and says what it did,
 *   for the commit's subject; null: nothing to do
 * @returns {Promise<{commit: string|null}>}
 */
export const commitProjectChange = (ctx, repo, change) => lockProjectFile(repo, async () => {
  const config = await loadConfig(repo);
  const branch = await currentBranch(ctx, repo);
  if (branch !== config.mainBranch) throw new FactoryError(`REPO is on ${branch}, not ${config.mainBranch}: switch to ${config.mainBranch} first`, 3);
  const staged = (await git(ctx, ["diff", "--cached", "--name-only"], repo)).trim();
  if (staged) throw new FactoryError(`files are staged in REPO (${staged.split("\n").join(", ")}): commit or unstage them first`, 3, { staged: staged.split("\n") });
  const differs = await ctx.run("git", ["diff", "--quiet", "HEAD", "--", FILE], { cwd: repo });
  if (differs.code !== 0) throw new FactoryError(`${FILE} differs from HEAD: commit or restore it first`, 3);
  const path = join(repo, FILE);
  const original = await readPlainBytes(path);
  const file = await readProjectFile(repo);
  const did = await change(file.raw, config);
  if (did === null) return { commit: null };
  validateConfig(file.raw);
  const written = await writeProjectFile(repo, file);
  try {
    await git(ctx, ["commit", "-q", "-m", `chore(factory): ${did}`, "--", FILE], repo);
  } catch (e) {
    // Put the original bytes back, but only when the file is still what this command wrote.
    const now = await readPlainBytes(path);
    const isOurs = original && now?.toString("utf8") === written;
    if (isOurs) await writeTextAtomic(path, original);
    throw new FactoryError(`${FILE} ${isOurs ? "was restored" : "has changed meanwhile and was left as it is"}; the commit failed: ${/** @type {Error} */ (e).message}`, 3);
  }
  return { commit: await headSha(ctx, repo) };
});
