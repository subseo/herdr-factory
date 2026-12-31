// The code a check is about, and its way into a VM. A git tree of the worktree as it is now (uncommitted and new files too) is written with an
// index and an object folder of its own: neither the worktree nor its repo changes, and later edits change nothing about the check. The VM reads
// both object folders through read-only mounts and changes only the files that differ, so build tools see the right times.
import { randomBytes } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FactoryError } from "./errors.js";
import { exists, oneLine, readJson, writeJsonAtomic } from "./files.js";
import { isGone, ownId } from "./process-id.js";
import { git, headSha, mainSha } from "./repo.js";
import { shWord } from "./send.js";
import { GUEST, runInVm, vmHome } from "./vm.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/**
 * `state`: a commit with everything in the worktree, `head`: the worktree's own; the same one when nothing is uncommitted (`clean`). `tree`: names the
 * content. `folder`: the check's own, which goes with `dispose`; `src`, `objects`: the folders the VM reads. `files`: path → blob. `dispose`: removes what was written for it.
 * @typedef {{folder: string, src: string, objects: string, state: string, head: string, main: string, tree: string, clean: boolean, branch: string, mainBranch: string,
 *   git: (args: string[]) => Promise<string>, files: () => Promise<Map<string, string>>, dispose: () => Promise<void>}} CodeState
 */

/** Nobody signs it, and it never leaves the VM. */
const AS_FACTORY = ["-c", "user.name=factory", "-c", "user.email=factory@localhost", "-c", "commit.gpgSign=false"];
/** The VM's index of `state`; its usual one is that of HEAD, so that uncommitted is uncommitted there too. */
const INDEX = ".git/factory.index";

/** @param {Pick<Ctx, "home">} ctx */
const codeRoot = (ctx) => join(vmHome(ctx), "code");

/** git with an environment. @param {Ctx} ctx @param {string} dir @param {Record<string, string>} env @param {string[]} args */
async function gitWith(ctx, dir, env, args) {
  const r = await ctx.run("env", [...Object.entries(env).map(([key, value]) => `${key}=${value}`), "git", ...args], { cwd: dir });
  if (r.code !== 0) throw new FactoryError(`the code in ${dir} could not be read (git ${args.find((a) => /^[a-z]/.test(a) && !a.includes("="))}): ${oneLine(r.stderr.trim()).slice(0, 500)}`, 3);
  return r.stdout;
}

/**
 * @param {Ctx} ctx @param {string} dir a worktree's root
 * @param {{branch: string, mainBranch: string, commit?: string}} opts `commit`: that one instead of what the worktree has @returns {Promise<CodeState>}
 */
export async function snapshotCode(ctx, dir, { branch, mainBranch, commit }) {
  const path = async (/** @type {string} */ name) => (await git(ctx, ["rev-parse", "--path-format=absolute", "--git-path", name], dir)).trim();
  const [objects, index, alternates, shallow] = await Promise.all(["objects", "index", "objects/info/alternates", "shallow"].map(path));
  if (await exists(alternates)) throw new FactoryError(`the repo borrows objects from another one (${alternates}), and a VM cannot read them: run git repack -a -d, then delete that file`, 3);
  if (await exists(shallow)) throw new FactoryError("the repo is a shallow clone, and a VM needs its whole history: run git fetch --unshallow", 3);
  const folder = join(codeRoot(ctx), randomBytes(6).toString("hex")), src = join(folder, "src"), own = join(folder, "index");
  await mkdir(folder, { recursive: true });
  const stays = ctx.removeAtExit(folder);
  const dispose = async () => {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
    stays();
  };
  try {
    await writeJsonAtomic(join(folder, "owner.json"), ownId());
    const format = (await git(ctx, ["rev-parse", "--show-object-format"], dir)).trim();
    await git(ctx, ["init", "-q", "--bare", `--object-format=${format}`, src], dir);
    const env = { GIT_INDEX_FILE: own, GIT_OBJECT_DIRECTORY: join(src, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
    const inSrc = (/** @type {string[]} */ args) => gitWith(ctx, dir, env, args);
    const head = commit ?? await headSha(ctx, dir), main = await mainSha(ctx, dir, mainBranch);
    let state = head;
    if (!commit) {
      // With the times git knows, so only changed files are read. A new repo has none.
      await copyFile(index, own).catch(() => {});
      // Not newer than the original: git reads a file again that has the time of its index, because it may have changed in the same moment.
      await stat(index).then(({ mtimeMs }) => utimes(own, Math.floor(mtimeMs / 1000), Math.floor(mtimeMs / 1000))).catch(() => {});
      // A file that went between the listing and the reading fails it once.
      await inSrc(["add", "-A"]).catch(() => inSrc(["add", "-A"]));
      const tree = (await inSrc(["write-tree"])).trim();
      if (tree !== (await inSrc(["rev-parse", `${head}^{tree}`])).trim()) state = (await inSrc([...AS_FACTORY, "commit-tree", "-p", head, "-m", "the worktree", tree])).trim();
    }
    const tree = (await inSrc(["rev-parse", `${state}^{tree}`])).trim();
    for (const [name, sha] of Object.entries({ state, head, main })) await writeFile(join(src, "refs/heads", name), `${sha}\n`);
    // As the VM sees it; on this machine every call gets the folder by its environment.
    await writeFile(join(src, "objects/info/alternates"), `${GUEST.objects}\n`);
    return { folder, src, objects, state, head, main, tree, clean: state === head, branch, mainBranch, git: inSrc, dispose,
      files: async () => new Map((await inSrc(["ls-tree", "-r", "-z", "--full-tree", state])).split("\0").filter(Boolean).map((line) => {
        const tab = line.indexOf("\t");
        return [line.slice(tab + 1), line.slice(0, tab).split(" ")[2]];
      })) };
  } catch (e) {
    await dispose();
    throw e;
  }
}

/** How often the code is read again when it changes at the same moment. */
const LOOKS = 3;

/**
 * Reads the code and what a check needs to know of the worktree beside it, both of the same moment.
 * @template T @param {Ctx} ctx @param {string} dir @param {{branch: string, mainBranch: string}} names `branch`: when the worktree has none
 * @param {(code: CodeState) => Promise<T>} read @returns {Promise<{code: CodeState, read: T}>}
 */
export async function readCode(ctx, dir, names, read) {
  const branch = (await git(ctx, ["branch", "--show-current"], dir)).trim() || names.branch;
  for (let look = 1; ; look++) {
    const code = await snapshotCode(ctx, dir, { ...names, branch });
    let same = false;
    try {
      const got = await read(code), after = await snapshotCode(ctx, dir, { ...names, branch });
      same = after.tree === code.tree && after.head === code.head;
      await after.dispose();
      if (same) return { code, read: got };
    } finally { if (!same) await code.dispose(); }
    if (look === LOOKS) throw new FactoryError("the worktree changes all the time: run the check again when nobody writes there", 3);
  }
}

/** Removes the folders of commands that were killed. @param {Pick<Ctx, "home">} ctx */
export async function sweepCode(ctx) {
  const root = codeRoot(ctx);
  for (const name of await readdir(root).catch(() => /** @type {string[]} */ ([]))) {
    const folder = join(root, name), id = await readJson(join(folder, "owner.json"), null).catch(() => null);
    const left = id === null ? await lstat(folder).then((s) => Date.now() - s.mtimeMs > 60 * 60_000, () => false) : isGone(id);
    if (left) await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Makes the repo in the VM exactly this code: what git ignores stays (the build), everything else goes when the worktree does not have it.
 * @param {Ctx} ctx @param {string} vm @param {CodeState} code @param {{root?: boolean, logFile?: string}} [opts]
 */
export async function bringIn(ctx, vm, { branch, mainBranch }, opts = {}) {
  const ref = (/** @type {string} */ name) => shWord(`refs/heads/${name}`);
  const r = await runInVm(ctx, vm, `set -e
[ -d .git ] || git init -q .
rm -f .git/index.lock ${INDEX}.lock
git fetch -q --no-tags ${GUEST.src} '+refs/heads/*:refs/factory/*'
(
  export GIT_INDEX_FILE=${INDEX}
  [ ! -f ${INDEX} ] || git update-index -q --refresh >/dev/null || :
  git read-tree --reset -u refs/factory/state
  git clean -ffdq
)
git update-ref --no-deref HEAD refs/factory/head
git update-ref ${ref(mainBranch)} refs/factory/main
git update-ref ${ref(branch)} refs/factory/head
git symbolic-ref HEAD ${ref(branch)}
git read-tree --reset HEAD
git update-index -q --refresh >/dev/null || :`, { ...opts, env: { HOME: GUEST.home } });
  if (r.code !== 0) throw new FactoryError(`the code did not get into the VM: ${oneLine((r.stderr || r.stdout).trim()).slice(-500)}`, 3);
}

/**
 * What a step left in the VM that the worktree does not have, sorted. `changed`: tracked files, and what runs after it sees code the worktree has not;
 * `stray`: new files and folders git does not ignore, which are gone in the next VM.
 * @param {Ctx} ctx @param {string} vm @returns {Promise<{changed: string[], stray: string[]}>}
 */
export async function changedInVm(ctx, vm) {
  const r = await runInVm(ctx, vm, `export GIT_INDEX_FILE=${INDEX}; git update-index -q --refresh >/dev/null; git diff-files --name-only -z && printf '//\\0' && git ls-files --others --exclude-standard --directory --no-empty-directory -z`, { env: { HOME: GUEST.home } });
  if (r.code !== 0) throw new FactoryError(`the files in the VM could not be compared: ${oneLine(r.stderr.trim()).slice(-500)}`, 3);
  // No path is called `//`.
  const names = r.stdout.split("\0").filter(Boolean), end = names.indexOf("//");
  return { changed: names.slice(0, end).sort(), stray: names.slice(end + 1).sort() };
}
