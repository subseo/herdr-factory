// The code a check or a live run sees in a worktree: names for it (stamp, fingerprint, treeId) that tell whether it changed,
// and the untracked files the runs write, which are output and not a change.
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { checkOutputs } from "./check-partial.js";
import { pathBlobs } from "./component-keys.js";
import { git, headSha, trackedDiff, untrackedFiles } from "./repo.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/** What the worktree holds beyond HEAD: changed and untracked files. Equal fingerprints at the same HEAD mean nothing was edited. */
/**
 * What the worktree holds beyond HEAD. `outputs`: untracked files an earlier check or live run of
 * the job wrote (a test report git does not ignore): output, not code, so left out.
 * @param {Ctx} ctx @param {string} dir @param {Set<string>} [outputs]
 */
export async function fingerprint(ctx, dir, outputs = new Set()) {
  const all = await git(ctx, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], dir);
  const status = outputs.size ? all.split("\0").filter((e) => !(e.startsWith("?? ") && outputs.has(e.slice(3)))).join("\0") : all;
  return createHash("sha256").update(status).update("\0").update(await trackedDiff(ctx, dir)).digest("hex");
}

/**
 * The untracked files in `dir` and when they were last written.
 * @param {Ctx} ctx @param {string} dir @returns {Promise<Map<string, number|null>>}
 */
export async function untrackedStamps(ctx, dir) {
  /** @type {Map<string, number|null>} */
  const out = new Map();
  for (const f of await untrackedFiles(ctx, dir)) out.set(f, (await lstat(join(dir, f)).catch(() => null))?.mtimeMs ?? null);
  return out;
}

/**
 * The untracked files of `now` that are new or were written again since `before`.
 * @param {Map<string, number|null>} before @param {Map<string, number|null>} now
 */
export const written = (before, now) => [...now].filter(([f, at]) => !before.has(f) || before.get(f) !== at).map(([f]) => f);

/**
 * The files two maps (path → what the file is) do not have alike: those of `now` that are new or changed, then those that are gone.
 * @template T @param {Map<string, T>} before @param {Map<string, T>} now
 */
export const differing = (before, now) => [...new Set([...now.keys(), ...before.keys()])].filter((f) => before.has(f) !== now.has(f) || before.get(f) !== now.get(f));

/**
 * The untracked files written since `before` was taken: new ones, and old ones written again (a
 * report a manual test run left that the steps rewrite). A file nobody touched is not output.
 * @param {Ctx} ctx @param {string} dir @param {Map<string, number|null>} before @returns {Promise<string[]>}
 */
export const writtenSince = async (ctx, dir, before) => written(before, await untrackedStamps(ctx, dir));

/**
 * `files` without the untracked files the job's checks left in `dir`: output, not a change.
 * @param {Ctx} ctx @param {string} jobDir @param {string} dir @param {string[]} files @returns {Promise<string[]>}
 */
export async function withoutOutputs(ctx, jobDir, dir, files) {
  const outputs = await checkOutputs(jobDir, dir);
  if (!outputs.size) return files;
  const untracked = new Set(await untrackedFiles(ctx, dir));
  return files.filter((f) => !(outputs.has(f) && untracked.has(f)));
}

/** The fingerprint of a worktree that holds nothing beyond HEAD. */
export const CLEAN_TREE = createHash("sha256").update("").update("\0").update("").digest("hex");

/** The stamp (`changes`) of a worktree whose tracked files are as in HEAD. */
export const NO_CHANGES = createHash("sha256").update("").digest("hex");

/**
 * Names the code a check ran on: the committed tree plus what the worktree holds beyond HEAD.
 * Steps that passed on the same treeId, in any worktree of the job, need not run again.
 * @param {Ctx} ctx @param {string} dir
 */
export async function treeId(ctx, dir) {
  const tree = (await git(ctx, ["rev-parse", "HEAD^{tree}"], dir)).trim();
  const hash = createHash("sha256").update(tree).update("\0").update(await fingerprint(ctx, dir));
  // The fingerprint only names the untracked files. Without one the id stays what older CLIs wrote.
  for (const [path, sha] of await pathBlobs(ctx, dir, await untrackedFiles(ctx, dir))) hash.update(`\0${path}\0${sha}`);
  return hash.digest("hex");
}

/**
 * The commit and the changed tracked files of a worktree now: equal stamps mean nobody changed them in between. Untracked
 * files are not in it.
 * @param {Ctx} ctx @param {string} dir @returns {Promise<{head: string, changes: string}>}
 */
export async function codeStamp(ctx, dir) {
  const head = await headSha(ctx, dir);
  return { head, changes: createHash("sha256").update(await trackedDiff(ctx, dir)).digest("hex") };
}

/**
 * The tracked files that differ from HEAD, each with its content and mode now: two of these name the files whose change made two
 * stamps differ.
 * @param {Ctx} ctx @param {string} dir @returns {Promise<Map<string, string>>}
 */
export async function trackedChanges(ctx, dir) {
  const files = (await git(ctx, ["diff", "HEAD", "--name-only", "-z", "--no-renames", "--no-ext-diff"], dir)).split("\0").filter(Boolean);
  /** @type {Map<string, string>} */
  const out = new Map();
  for (const [path, sha] of await pathBlobs(ctx, dir, files)) out.set(path, `${sha} ${(await lstat(join(dir, path)).catch(() => null))?.mode}`);
  return out;
}

/**
 * What a check's looks at the tracked files saw beside `first`, the stamp of its first look: it tells about an edit that was taken back,
 * which the last look alone cannot. The names cost git calls, so only a look that differs reads them.
 * @param {Ctx} ctx @param {string} dir @param {string} first
 */
export function otherLooks(ctx, dir, first) {
  /** The tracked files of each other stamp. @type {Map<string, Map<string, string>>} */
  const others = new Map();
  return {
    /** @param {string} changes the look's stamp */
    async add(changes) {
      if (changes !== first && !others.has(changes)) others.set(changes, await trackedChanges(ctx, dir));
    },
    /**
     * For a worktree that ends as it was at the first look, or as HEAD: the files that were not so at another look; null: no look differed
     * from the first. Without a name when they were back before it was read.
     * @param {string[]} atFirst the files that the first look had and the end has not @returns {Promise<string[]|null>}
     */
    async back(atFirst) {
      if (!others.size) return null;
      const now = await trackedChanges(ctx, dir);
      return [...new Set([...atFirst, ...[...others.values()].flatMap((then) => differing(then, now))])];
    },
  };
}
