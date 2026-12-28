// A warm build start for a new worktree: a copy-on-write copy (btrfs/XFS reflink) of build
// caches from the worktree it branches from. Each worktree still has its own cache; the build
// tool's fingerprints decide what is rebuilt. Without copy-on-write nothing is copied (a cold
// build: slow but correct). Never --reflink=auto (a full copy) and never a shared cache folder.
import { randomBytes } from "node:crypto";
import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { loadJobConfig } from "./config.js";
import { blockedAt, exists, oneLine } from "./files.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {{dir: string, why: "missing"|"exists"|"no copy-on-write"|"a build holds its lock"|"not a real folder of the worktree"}} Skipped */

/** What flock exits with when the time is over; cp uses 1. */
const LOCKED = 75;
/** So long a new worktree waits for a running build, seconds; and a run, whose caller sees nothing of the wait. */
const WAIT = 300, RUN_WAIT = 60;

/**
 * Do the folder and its lock lie in their worktrees, with no link on the way? The entries and the worktrees are the agents' to change, and cp
 * and flock would write where a link points to.
 * @param {string} from @param {string} to @param {string} dir @param {string|null|undefined} lock
 */
async function real(from, to, dir, lock) {
  const src = join(from, dir), dest = join(to, dir), lockFile = join(from, lock ?? dir);
  if (!src.startsWith(from + sep) || !dest.startsWith(to + sep) || !lockFile.startsWith(from + sep)) return false;
  if (await blockedAt(from, src) || await blockedAt(to, dest) || await blockedAt(from, dirname(lockFile))) return false;
  const st = lock ? await lstat(lockFile).catch(() => null) : null;
  return !st || st.isFile();
}

/**
 * The time a copy gets, epoch seconds: just before its worktree was made, so every file of the worktree is newer. A build tool that compares
 * times (Cargo) then builds the worktree's own code again. With the times of the build it was copied from, it would take that code for its own:
 * tests green for code they never saw. The dependencies stay warm.
 * @param {string} worktree
 */
async function beforeAll(worktree) {
  // git writes this file before it checks the first one out, and never again. Without one: older than everything.
  const st = await lstat(join(worktree, ".git")).catch(() => null);
  return st?.isFile() ? Math.floor(st.mtimeMs / 1000) - 1 : 0;
}

/**
 * @param {Ctx} ctx @param {string} from @param {string} to @param {import("./config.js").SeedEntry[]} entries
 * @param {{wait?: number, before?: (dir: string) => void}} [opts] `wait`: seconds, for a running build; `before`: told before each copy
 * @returns {Promise<{seeded: string[], skipped: Skipped[]}>}
 */
export async function seed(ctx, from, to, entries, { wait = WAIT, before } = {}) {
  /** @type {string[]} */
  const seeded = [];
  /** @type {Skipped[]} */
  const skipped = [];
  for (const { dir, lock } of entries) {
    const src = join(from, dir), dest = join(to, dir);
    if (!(await real(from, to, dir, lock))) { skipped.push({ dir, why: "not a real folder of the worktree" }); continue; }
    if (!(await exists(src))) { skipped.push({ dir, why: "missing" }); continue; }
    if (await exists(dest)) { skipped.push({ dir, why: "exists" }); continue; }
    before?.(dir);
    await mkdir(dirname(dest), { recursive: true });
    // Wait for a running build's lock, so no half-written state is copied.
    const lockFile = lock ? join(from, lock) : src;
    // Beside its place, then renamed: nobody builds on half a copy, and a build that began meanwhile stays (a rename onto a full folder fails).
    const copy = `${dest}.seed-${randomBytes(4).toString("hex")}`;
    const r = await ctx.run("flock", ["-E", String(LOCKED), "-w", String(wait), lockFile, "cp", "-aT", "--reflink=always", src, copy]);
    const whole = r.code === 0
      && (await ctx.run("find", [copy, "-exec", "touch", "-h", "-d", `@${await beforeAll(to)}`, "{}", "+"])).code === 0;
    if (whole && await rename(copy, dest).then(() => true, () => false)) { seeded.push(dir); continue; }
    await rm(copy, { recursive: true, force: true });
    skipped.push({ dir, why: whole ? "exists" : r.code === LOCKED ? "a build holds its lock" : "no copy-on-write" });
  }
  return { seeded, skipped };
}

/**
 * Copies the build folders a task worktree does not have from the job worktree: factory task merge deletes them, and the task may get more work.
 * @param {Ctx} ctx @param {string} repo @param {string} from the job worktree @param {string} to where the run works; the job worktree itself: nothing to do
 */
export async function warmBuild(ctx, repo, from, to) {
  if (from === to) return;
  const { skipped } = await seed(ctx, from, to, (await loadJobConfig(repo, to)).seed,
    { wait: RUN_WAIT, before: (dir) => ctx.err(`copying ${oneLine(dir)} from the job worktree, so the build starts warm`) });
  for (const { dir, why } of skipped) if (why !== "missing" && why !== "exists") ctx.err(`${oneLine(dir)} not copied (${why}): the build may start cold`);
}
