// When a capability is done in a project with staging: not with the merge of its last feature, but once a check of everything was green at a commit that holds it.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { lockBacklog, parseBacklog } from "./backlog.js";
import { readBoard } from "./board.js";
import { capPath, capProgress, parseCap, setStatus } from "./capabilities.js";
import { loadConfig } from "./config.js";
import { FactoryError } from "./errors.js";
import { readPlainText, readText, writeTextAtomic } from "./files.js";
import { currentBranch, git, headSha, mainSha } from "./repo.js";
import { isStaging, sameCode, stagingOf, wantCheck } from "./staging.js";
import { tellManager } from "./tell-manager.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/** Built, and its document does not say done yet. @param {string} repo @returns {Promise<string[]>} ids */
export const builtCaps = async (repo) => (await capProgress(repo)).filter((c) => c.done && c.status !== "done").map((c) => c.id);

/** @param {string} id @param {string} branch */
export const builtText = (id, branch) => `capability ${id}: built, waits for the check of ${branch}`;

/**
 * Sets one file's text in a commit of its own on REPO's branch. Neither what the human has staged nor what they edit in that file gets into it: it is made beside REPO's index.
 * @param {Ctx} ctx @param {string} repo @param {string} path @param {string} text @param {string} message @returns {Promise<string>} the commit
 */
async function commitText(ctx, repo, path, text, message) {
  const head = await headSha(ctx, repo), index = (await git(ctx, ["rev-parse", "--path-format=absolute", "--git-path", `factory-index-${process.pid}`], repo)).trim();
  const blob = await ctx.run("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: text });
  if (blob.code !== 0) throw new FactoryError(`git hash-object failed in ${repo}:\n${blob.stderr.trim()}`);
  const inIndex = async (/** @type {string[]} */ ...args) => {
    const r = await ctx.run("env", [`GIT_INDEX_FILE=${index}`, "git", ...args], { cwd: repo });
    if (r.code !== 0) throw new FactoryError(`git ${args[0]} failed in ${repo}:\n${r.stderr.trim()}`);
    return r.stdout.trim();
  };
  try {
    await inIndex("read-tree", head);
    await inIndex("update-index", "--add", "--cacheinfo", `100644,${blob.stdout.trim()},${path}`);
    const commit = (await git(ctx, ["commit-tree", await inIndex("write-tree"), "-p", head, "-m", message], repo)).trim();
    // REPO's own index follows first, unless the human has staged something there: else the new commit would look like an edit taken back.
    const isStaged = (await ctx.run("git", ["diff", "--cached", "--quiet", "HEAD", "--", path], { cwd: repo })).code !== 0;
    await git(ctx, ["update-ref", "-m", message, "HEAD", commit, head], repo);
    if (!isStaged) await git(ctx, ["update-index", "--cacheinfo", `100644,${blob.stdout.trim()},${path}`], repo);
    return commit;
  } finally { await rm(index, { force: true }); }
}

/**
 * Marks as done what a green check has seen, and asks for a check for what it has not. Called after each green check and each merge.
 * @param {Ctx} ctx @param {string} repo @param {{tell?: boolean}} [opts] `tell`: the manager hears what is done, they wait for it @returns {Promise<{done: string[], waits: string[]}>}
 */
export async function settleCaps(ctx, repo, { tell = false } = {}) {
  const config = await loadConfig(repo), none = { done: [], waits: [] };
  if (!isStaging(config)) return none;
  const { green } = stagingOf(await readBoard(repo)), tip = await mainSha(ctx, repo, config.mainBranch), built = await builtCaps(repo);
  if (!built.length || await currentBranch(ctx, repo) !== config.mainBranch) return { ...none, waits: built };
  return lockBacklog(repo, async () => {
    // The last merges may have brought nothing a check reads: then what was green says everything about them too.
    const at = green && await sameCode(ctx, repo, green.sha, tip) ? tip : green?.sha;
    /** @type {string[]} */ const done = [];
    /** @type {string[]} */ const waits = [];
    const lines = parseBacklog(await readText(join(repo, "factory/backlog.md")) ?? "");
    for (const id of await builtCaps(repo)) {
      const path = `factory/capabilities/${id}.md`, own = lines.filter((l) => l.cap === id && l.jobId).map((l) => `factory/history/${l.jobId}`);
      const seen = at !== undefined && (await Promise.all(own.map((p) => ctx.run("git", ["cat-file", "-e", `${at}:${p}`], { cwd: repo })))).every((r) => r.code === 0);
      const inGit = await ctx.run("git", ["show", `HEAD:${path}`], { cwd: repo });
      // A document nobody has committed is not ours to commit, and no check changes that.
      if (inGit.code !== 0) continue;
      if (parseCap(inGit.stdout).status === "done") {
        // An edit of the human's, or the file did not follow its commit.
        const local = await readPlainText(capPath(repo, id));
        if (local !== null) await writeTextAtomic(capPath(repo, id), setStatus(local, "done"));
        continue;
      }
      if (!seen) { waits.push(id); continue; }
      const text = setStatus(inGit.stdout, "done"), file = capPath(repo, id), local = await readPlainText(file);
      await commitText(ctx, repo, path, text, `factory: capability ${id} done`);
      // An edit nobody has committed stays in the working tree; only its Status line follows.
      if (local !== null) await writeTextAtomic(file, local === inGit.stdout ? text : setStatus(local, "done"));
      done.push(id);
    }
    return { done, waits };
  }).then(async (r) => {
    if (r.waits.length) await wantCheck(ctx, repo, `capability ${r.waits.join(", ")} is built`);
    if (tell && r.done.length) await tellManager(ctx, repo, r.done.map((id) => `capability ${id} done`).join(". "));
    return r;
  });
}
